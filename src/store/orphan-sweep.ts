/**
 * 轻量 orphan 对账（不 convert 正文）
 *
 * 增量 sync 只 upsert 源侧仍存在的脏 session，不会发现「源侧被删」；
 * full sync 才会 markOrphans，但 full 要全量 convert，太贵没人天天跑。
 * 这里只做集合差：listRefs 全量 id vs 缓存非 orphan 行，把源侧消失的标 orphaned_at。
 *
 * 两档：
 * - in-progress 快速对账（高频 2min）：只判 status='in-progress' 的缓存行，只扫有候选的源；
 *   源侧无候选的源直接跳过；pi 走 sessionId→路径映射 stat 确认，不 walk 目录。
 * - 全量对账（低频 5min / 手动 fresh）：扫全源全部缓存行。
 *
 * 虚拟子 session（kimi/workbuddy/pi/qoder 等 convert 时由 parent 合成的子会话）
 * 不在 refs 里：parent 存活则保留；parent 消失则级联标 orphan。
 */

import fs from 'node:fs';
import { ALL_SOURCES, type SourceId } from './schema';
import {
  listRefsDetailed,
  type ListRefsDetailedResult,
  type ListRefsOptions,
  type SessionRef,
} from './list-refs';
import { initStoreDb, getStoreDb } from './db';
import { loadMeta, saveMeta } from './meta';
import { markOrphanIds, countStats } from './upsert';
import { getPiSessionPath } from '../sources/pi-code';

/** in-progress 快速对账间隔：2min（只扫 24h 内 ongoing 候选的源，热路径 ~30ms） */
export const ORPHAN_SWEEP_INTERVAL_MS = 2 * 60_000;
/** 全量对账间隔：5min 兜底（清 done / 历史 session 的删除；实测 ~0.25s） */
export const FULL_ORPHAN_SWEEP_INTERVAL_MS = 5 * 60_000;
/** 快速档只判活跃窗口内的 session：源侧历史「卡在 in-progress」的异常行不参与高频扫描 */
export const IN_PROGRESS_SWEEP_WINDOW_MS = 24 * 60 * 60_000;
/** 最近更新过的 session 先不动，避免与写入/枚举竞态 */
export const ORPHAN_SWEEP_GRACE_MS = 2 * 60_000;

export interface OrphanSweepOptions {
  source?: SourceId | 'all';
  dbPath?: string;
  metaPath?: string;
  graceMs?: number;
  now?: number;
  /** true = 只判缓存中 status='in-progress' 的行（快速档） */
  onlyInProgress?: boolean;
  /** 只判最近 withinMs 内有活动的行（快速档传 24h；历史卡死 in-progress 不参与） */
  withinMs?: number;
  /** 测试注入；默认 listRefsDetailed */
  refsProvider?: (opts?: ListRefsOptions) => Promise<ListRefsDetailedResult>;
}

export interface OrphanSweepSourceResult {
  source: SourceId;
  refs: number;
  cached: number;
  orphaned: number;
  /** parent 存活、判定为虚拟子 session 而保留的数量 */
  kept_children: number;
  skipped_recent: number;
  error?: string;
}

export interface OrphanSweepResult {
  ok: boolean;
  bySource: OrphanSweepSourceResult[];
  orphaned: number;
  duration_ms: number;
}

export interface CachedSessionLite {
  session_id: string;
  parent_id?: string | null;
  /** last_active_at / time_updated */
  ts?: number | null;
}

/** 间隔闸：meta 从未对账或已过期才跑；intervalMs<=0 表示强制（手动 fresh） */
export function shouldSweepOrphans(
  meta: { last_orphan_sweep_at?: number | null },
  now: number,
  intervalMs = ORPHAN_SWEEP_INTERVAL_MS,
): boolean {
  if (intervalMs <= 0) return true;
  const last = meta.last_orphan_sweep_at;
  if (last == null) return true;
  return now - last >= intervalMs;
}

/**
 * 纯函数：从缓存非 orphan 行里算源侧已消失的 id。
 * - 无 parent_id 且不在 liveIds → orphan
 * - 有 parent_id 且 parent 在 liveIds → 视为虚拟子 session，保留
 * - 有 parent_id 但 parent 也已消失 → 级联 orphan
 * - 最近 graceMs 内更新过的行保留，避免刚写入还没被 refs 枚举到
 */
export function computeOrphanIds(input: {
  cached: CachedSessionLite[];
  liveIds: Set<string>;
  now?: number;
  graceMs?: number;
}): { orphanIds: string[]; keptChildren: number; skippedRecent: number } {
  const now = input.now ?? Date.now();
  const graceMs = input.graceMs ?? ORPHAN_SWEEP_GRACE_MS;
  const cachedMap = new Map(input.cached.map((r) => [r.session_id, r]));
  const decisions = new Map<string, 'orphan' | 'keep'>();

  const isRecent = (row: CachedSessionLite) =>
    graceMs > 0 && (row.ts ?? 0) > now - graceMs;

  const decide = (id: string, stack: Set<string>): 'orphan' | 'keep' => {
    if (input.liveIds.has(id)) return 'keep';
    const memo = decisions.get(id);
    if (memo) return memo;
    if (stack.has(id)) return 'keep'; // 环保护
    stack.add(id);
    let res: 'orphan' | 'keep';
    const row = cachedMap.get(id);
    if (!row) {
      // 非 orphan 缓存里找不到、源侧也没有：已 orphan 或父行缺失，按消失处理
      res = 'orphan';
    } else if (isRecent(row)) {
      res = 'keep';
    } else if (!row.parent_id) {
      res = 'orphan';
    } else if (input.liveIds.has(row.parent_id)) {
      res = 'keep';
    } else {
      res = decide(row.parent_id, stack) === 'orphan' ? 'orphan' : 'keep';
    }
    stack.delete(id);
    decisions.set(id, res);
    return res;
  };

  const orphanIds: string[] = [];
  let keptChildren = 0;
  let skippedRecent = 0;
  for (const row of input.cached) {
    if (input.liveIds.has(row.session_id)) continue;
    if (isRecent(row)) {
      skippedRecent++;
      continue;
    }
    if (decide(row.session_id, new Set()) === 'orphan') orphanIds.push(row.session_id);
    else keptChildren++;
  }
  return { orphanIds, keptChildren, skippedRecent };
}

/**
 * pi 快速存活判定：用历史扫描留下的 sessionId→路径映射逐个 stat，
 * 避免为 4 条 in-progress 候选 walk 2800 个目录。路径未知返回 null 回退全量 refs。
 */
function piFastLiveIds(rows: CachedSessionLite[]): Set<string> | null {
  const needed = new Set<string>();
  for (const r of rows) {
    needed.add(r.session_id);
    if (r.parent_id) needed.add(r.parent_id);
  }
  const alive = new Set<string>();
  for (const id of needed) {
    const p = getPiSessionPath(id);
    if (!p) return null;
    if (fs.existsSync(p)) alive.add(id);
  }
  return alive;
}

export async function sweepOrphans(opts: OrphanSweepOptions = {}): Promise<OrphanSweepResult> {
  const t0 = Date.now();
  const now = opts.now ?? t0;
  const paths = await initStoreDb({ dbPath: opts.dbPath, metaPath: opts.metaPath });
  const source = opts.source && opts.source !== 'all' ? opts.source : 'all';
  const provider = opts.refsProvider ?? listRefsDetailed;
  const onlyInProgress = !!opts.onlyInProgress;
  const fullDetailed = onlyInProgress ? null : await provider({ source, light: true });
  const db = getStoreDb();

  // 先查各源缓存候选行（in-progress 档只查 ongoing；withinMs 档只查活跃窗口内）
  const rowsBySource = new Map<SourceId, CachedSessionLite[]>();
  const cutoff = opts.withinMs != null ? now - opts.withinMs : null;
  for (const src of ALL_SOURCES) {
    if (source !== 'all' && source !== src) continue;
    const where = [`source = ?`, `orphaned_at IS NULL`];
    const params: Array<string | number> = [src];
    if (onlyInProgress) where.push(`status = 'in-progress'`);
    if (cutoff != null) {
      where.push(`COALESCE(last_active_at, time_updated, 0) >= ?`);
      params.push(cutoff);
    }
    const rows = db
      .prepare(
        `SELECT session_id,
                json_extract(payload, '$.parent_id') AS parent_id,
                COALESCE(last_active_at, time_updated, 0) AS ts
         FROM sessions WHERE ${where.join(' AND ')}`,
      )
      .all(...params) as CachedSessionLite[];
    rowsBySource.set(src, rows);
  }

  // in-progress 档：只并行扫有候选的源；pi 若路径映射齐全则免 refs 扫描
  const ipRefs = new Map<SourceId, { refs: SessionRef[]; error?: string }>();
  const piFastBySource = new Map<SourceId, Set<string>>();
  if (onlyInProgress) {
    const toScan: SourceId[] = [];
    for (const [src, rows] of rowsBySource) {
      if (rows.length === 0) continue; // 零候选源（mmx/dsh 等）直接跳过
      if (src === 'pi' && !opts.refsProvider) {
        const fast = piFastLiveIds(rows);
        if (fast) {
          piFastBySource.set(src, fast);
          continue;
        }
      }
      toScan.push(src);
    }
    await Promise.all(
      toScan.map(async (src) => {
        try {
          const det = await provider({ source: src, light: true });
          ipRefs.set(src, {
            refs: det.refs.filter((r) => r.source === src),
            error: det.errors[src],
          });
        } catch (e) {
          ipRefs.set(src, { refs: [], error: e instanceof Error ? e.message : String(e) });
        }
      }),
    );
  }

  const bySource: OrphanSweepSourceResult[] = [];
  let total = 0;

  for (const src of ALL_SOURCES) {
    if (source !== 'all' && source !== src) continue;
    const rows = rowsBySource.get(src) ?? [];

    // in-progress 档：没有候选的源直接跳过
    if (onlyInProgress && rows.length === 0) {
      bySource.push({
        source: src,
        refs: 0,
        cached: 0,
        orphaned: 0,
        kept_children: 0,
        skipped_recent: 0,
      });
      continue;
    }

    // pi 快速路径：路径映射直接判定，不 walk 目录
    const piFast = piFastBySource.get(src);
    if (piFast) {
      const { orphanIds, keptChildren, skippedRecent } = computeOrphanIds({
        cached: rows,
        liveIds: piFast,
        now,
        graceMs: opts.graceMs,
      });
      const n = markOrphanIds(src, orphanIds, now);
      total += n;
      bySource.push({
        source: src,
        refs: piFast.size,
        cached: rows.length,
        orphaned: n,
        kept_children: keptChildren,
        skipped_recent: skippedRecent,
      });
      continue;
    }

    let refs: SessionRef[] = [];
    let err: string | undefined;
    if (onlyInProgress) {
      const r = ipRefs.get(src);
      refs = r?.refs ?? [];
      err = r?.error;
    } else {
      err = fullDetailed!.errors[src];
      refs = fullDetailed!.refs.filter((r) => r.source === src);
    }

    if (err) {
      bySource.push({
        source: src,
        refs: 0,
        cached: rows.length,
        orphaned: 0,
        kept_children: 0,
        skipped_recent: 0,
        error: err,
      });
      continue;
    }

    // 源扫描静默返回空（目录缺失 / 源库打不开）时不判定，避免整源误标
    if (refs.length === 0 && rows.length > 0) {
      bySource.push({
        source: src,
        refs: 0,
        cached: rows.length,
        orphaned: 0,
        kept_children: 0,
        skipped_recent: 0,
        error: 'empty refs with cached rows; skip',
      });
      continue;
    }

    const liveIds = new Set(refs.map((r) => r.session_id));
    const { orphanIds, keptChildren, skippedRecent } = computeOrphanIds({
      cached: rows,
      liveIds,
      now,
      graceMs: opts.graceMs,
    });
    const n = markOrphanIds(src, orphanIds, now);
    total += n;
    bySource.push({
      source: src,
      refs: refs.length,
      cached: rows.length,
      orphaned: n,
      kept_children: keptChildren,
      skipped_recent: skippedRecent,
    });
  }

  const meta = loadMeta(paths.metaPath);
  meta.last_orphan_sweep_at = now;
  if (!onlyInProgress) meta.last_full_orphan_sweep_at = now;
  meta.stats = countStats();
  saveMeta(meta, paths.metaPath);

  return {
    ok: bySource.every((s) => !s.error),
    bySource,
    orphaned: total,
    duration_ms: Date.now() - t0,
  };
}
