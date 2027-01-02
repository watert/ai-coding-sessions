/**
 * Grok Dashboard (grok.com/dashboard/usage) 账单明细外挂补充层
 *
 * 背景：Grok Build Desktop (prev Cursor) 本地 session.sqlite 无 billed usage；
 * Dashboard 的 `/dashboard/api/dashboard/v2/query-billing-items` 与 Export CSV
 * 均提供逐次请求的毫秒级时间戳 + 4 项精确 token（input/cacheWrite/cacheRead/output）。
 *
 * 本模块只读叠加，不改写原始 session.sqlite：
 * - 存储：按自然月 (UTC YYYY-MM) 分片落盘 ~/data/cursor-billing-events/YYYY-MM.jsonl
 *   （env: CURSOR_BILLING_DIR；兼容单文件 CURSOR_BILLING_PATH=*.jsonl）
 * - 查询：按 session 时间窗仅按需加载对应 1~2 个月份文件（每文件独立 mtime+size 缓存）
 * - 对齐：按 product='cursor' + 时间窗 + 模型前缀 + LLM 响应完成时刻 1:1 贴到 assistant step
 */

import fs from 'fs';
import path from 'path';
import { resolveHomeDir } from '../lib/home-paths';
import { splitLines } from '../lib/jsonl-cache';
import type { UnifiedMessage } from './types';

// ==================== 类型 ====================

export interface CursorBillingEvent {
  billingItemId: string;
  eventTime: string;
  eventTimeMs: number;
  product: string;
  usageType?: string;
  model: string;
  inputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  contractedUsd?: number;
}

export interface UpsertBillingMonthSummary {
  added: number;
  updated: number;
  total: number;
  path: string;
}

export interface UpsertBillingResult {
  added: number;
  updated: number;
  total: number;
  path: string;
  months: Record<string, UpsertBillingMonthSummary>;
}

// ==================== 路径 & 月度分片缓存 ====================

const MONTH_FILE_RE = /^(\d{4}-\d{2})\.jsonl$/;

/** UTC 自然月键 YYYY-MM */
export function billingMonthKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}

/** 计算时间窗 [startMs - 15s, endMs + 60s] 覆盖的全部 UTC 月份键（一般 1 个，跨月最多 2 个） */
export function billingMonthKeysForRange(startMs: number, endMs: number): string[] {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= 0) return [];
  const lo = Math.max(0, startMs - 15_000);
  const hi = Math.max(lo, endMs + 60_000);
  const startDate = new Date(lo);
  const endDate = new Date(hi);
  let y = startDate.getUTCFullYear();
  let m = startDate.getUTCMonth();
  const endY = endDate.getUTCFullYear();
  const endM = endDate.getUTCMonth();
  const keys: string[] = [];
  while (y < endY || (y === endY && m <= endM)) {
    keys.push(`${y}-${String(m + 1).padStart(2, '0')}`);
    m++;
    if (m >= 12) {
      m = 0;
      y++;
    }
    if (keys.length > 36) break;
  }
  return keys;
}

/** 默认按自然月分片目录：CURSOR_BILLING_DIR → ~/data/cursor-billing-events */
export function resolveCursorBillingDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.CURSOR_BILLING_DIR?.trim();
  if (dir) return path.resolve(dir);
  const legacy = env.CURSOR_BILLING_PATH?.trim();
  if (legacy && !legacy.endsWith('.jsonl')) return path.resolve(legacy);
  return path.join(resolveHomeDir(env), 'data', 'cursor-billing-events');
}

/** 兼容入口：若 CURSOR_BILLING_PATH 显式指向 *.jsonl 则返回单文件，否则返回月度分片目录 */
export function resolveCursorBillingPath(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.CURSOR_BILLING_PATH?.trim();
  if (custom) return path.resolve(custom);
  return resolveCursorBillingDir(env);
}

function isSingleFileTarget(target: string): boolean {
  return target.endsWith('.jsonl');
}

type CacheEntry = { mtimeMs: number; size: number; events: CursorBillingEvent[] };
const fileCache = new Map<string, CacheEntry>();

export function clearCursorBillingCache(): void {
  fileCache.clear();
}

function readBillingJsonlFile(filePath: string): CursorBillingEvent[] {
  let st: fs.Stats;
  try {
    st = fs.statSync(filePath);
  } catch {
    return [];
  }
  if (!st.isFile()) return [];
  const cached = fileCache.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.events;
  }

  const events: CursorBillingEvent[] = [];
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    for (const line of splitLines(raw)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed) as CursorBillingEvent;
        if (obj?.billingItemId && Number.isFinite(obj.eventTimeMs)) {
          events.push(obj);
        }
      } catch {}
    }
  } catch {
    return [];
  }

  events.sort((a, b) => a.eventTimeMs - b.eventTimeMs);
  fileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, events });
  return events;
}

function writeBillingJsonlFileAtomic(filePath: string, events: CursorBillingEvent[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const body = events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : '');
  fs.writeFileSync(tmp, body, 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    try { fs.unlinkSync(filePath); } catch {}
    fs.renameSync(tmp, filePath);
  }
  fileCache.delete(filePath);
}

function listMonthFiles(dirPath: string): Array<{ month: string; filePath: string }> {
  let entries: string[];
  try {
    entries = fs.readdirSync(dirPath);
  } catch {
    return [];
  }
  const out: Array<{ month: string; filePath: string }> = [];
  for (const name of entries) {
    const m = name.match(MONTH_FILE_RE);
    if (m) out.push({ month: m[1], filePath: path.join(dirPath, name) });
  }
  out.sort((a, b) => a.month.localeCompare(b.month));
  return out;
}

/** 按时间窗按需加载对应月份分片（默认最多读 1~2 个月文件） */
export function loadCursorBillingEventsForRange(
  startMs: number,
  endMs: number,
  target: string = resolveCursorBillingPath(),
): CursorBillingEvent[] {
  if (isSingleFileTarget(target)) {
    return readBillingJsonlFile(target);
  }
  const months = billingMonthKeysForRange(startMs, endMs);
  if (!months.length) return [];
  const merged: CursorBillingEvent[] = [];
  for (const mk of months) {
    const batch = readBillingJsonlFile(path.join(target, `${mk}.jsonl`));
    for (const ev of batch) merged.push(ev);
  }
  if (months.length > 1) merged.sort((a, b) => a.eventTimeMs - b.eventTimeMs);
  return merged;
}

/** 全量加载目录下所有月度分片（或单文件） */
export function loadCursorBillingEvents(
  target: string = resolveCursorBillingPath(),
): CursorBillingEvent[] {
  if (isSingleFileTarget(target)) {
    return readBillingJsonlFile(target);
  }
  const files = listMonthFiles(target);
  if (!files.length) return [];
  const all: CursorBillingEvent[] = [];
  for (const f of files) {
    const batch = readBillingJsonlFile(f.filePath);
    for (const ev of batch) all.push(ev);
  }
  return all;
}

/** 仅读取最新 1~2 个月文件的尾部 billingItemId，供增量拉取早停使用 */
export function getLatestCursorBillingIds(
  limit = 50,
  target: string = resolveCursorBillingPath(),
): string[] {
  if (isSingleFileTarget(target)) {
    return readBillingJsonlFile(target).slice(-limit).map((e) => e.billingItemId);
  }
  const files = listMonthFiles(target);
  if (!files.length) return [];
  const tail: CursorBillingEvent[] = [];
  for (let i = files.length - 1; i >= 0 && tail.length < limit; i--) {
    const batch = readBillingJsonlFile(files[i].filePath);
    for (let j = batch.length - 1; j >= 0 && tail.length < limit; j--) {
      tail.push(batch[j]);
    }
  }
  return tail.map((e) => e.billingItemId);
}

function upsertSingleFile(
  incoming: CursorBillingEvent[],
  filePath: string,
): UpsertBillingMonthSummary {
  const existing = readBillingJsonlFile(filePath);
  const byId = new Map<string, CursorBillingEvent>();
  for (const ev of existing) byId.set(ev.billingItemId, ev);

  let added = 0;
  let updated = 0;
  for (const ev of incoming) {
    if (!ev?.billingItemId || !Number.isFinite(ev.eventTimeMs)) continue;
    const prev = byId.get(ev.billingItemId);
    if (!prev) {
      added++;
      byId.set(ev.billingItemId, ev);
    } else if (JSON.stringify(prev) !== JSON.stringify(ev)) {
      updated++;
      byId.set(ev.billingItemId, ev);
    }
  }

  const merged = Array.from(byId.values()).sort((a, b) => a.eventTimeMs - b.eventTimeMs);
  if (added > 0 || updated > 0 || !fs.existsSync(filePath)) {
    writeBillingJsonlFileAtomic(filePath, merged);
  }
  return { added, updated, total: merged.length, path: filePath };
}

/** 按自然月分片去重落盘（仅重写有变更的月份文件）；若 target 以 .jsonl 结尾则写单文件 */
export function upsertCursorBillingEvents(
  incoming: CursorBillingEvent[],
  target: string = resolveCursorBillingPath(),
): UpsertBillingResult {
  if (isSingleFileTarget(target)) {
    const one = upsertSingleFile(incoming, target);
    return { added: one.added, updated: one.updated, total: one.total, path: target, months: {} };
  }

  fs.mkdirSync(target, { recursive: true });
  const byMonth = new Map<string, CursorBillingEvent[]>();
  for (const ev of incoming) {
    if (!ev?.billingItemId || !Number.isFinite(ev.eventTimeMs)) continue;
    const mk = billingMonthKey(ev.eventTimeMs);
    let arr = byMonth.get(mk);
    if (!arr) {
      arr = [];
      byMonth.set(mk, arr);
    }
    arr.push(ev);
  }

  let added = 0;
  let updated = 0;
  const months: Record<string, UpsertBillingMonthSummary> = {};
  for (const [mk, batch] of Array.from(byMonth.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    const res = upsertSingleFile(batch, path.join(target, `${mk}.jsonl`));
    added += res.added;
    updated += res.updated;
    months[mk] = res;
  }

  let total = 0;
  for (const f of listMonthFiles(target)) {
    total += readBillingJsonlFile(f.filePath).length;
  }
  return { added, updated, total, path: target, months };
}

// ==================== API / CSV 解析 ====================

function toInt(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function parseUsageMap(raw: unknown): {
  inputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
} {
  let obj: Record<string, unknown> | null = null;
  if (raw && typeof raw === 'object') {
    obj = raw as Record<string, unknown>;
  } else if (typeof raw === 'string' && raw.trim()) {
    try {
      obj = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      obj = null;
    }
  }
  if (!obj) return { inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0 };
  return {
    inputTokens: toInt(obj['prompt-text-tokens']),
    cacheWriteTokens: toInt(obj['cache-write-text-tokens']),
    cacheReadTokens: toInt(obj['cached-prompt-text-tokens']),
    outputTokens: toInt(obj['completion-text-tokens']),
  };
}

/** 解析 /dashboard/api/dashboard/v2/query-billing-items 返回的 data[] */
export function parseGrokBillingApiItems(items: any[]): CursorBillingEvent[] {
  const out: CursorBillingEvent[] = [];
  if (!Array.isArray(items)) return out;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.billingItemId || '').trim();
    const eventTime = String(item.eventTime || '').trim();
    const eventTimeMs = Date.parse(eventTime);
    if (!id || !Number.isFinite(eventTimeMs)) continue;
    const u = parseUsageMap(item.usage);
    const sum = u.inputTokens + u.cacheWriteTokens + u.cacheReadTokens + u.outputTokens;
    const totalTokens = toInt(item.totalTokens) || sum;
    const contracted = Number(item.pricing?.contracted);
    out.push({
      billingItemId: id,
      eventTime,
      eventTimeMs,
      product: String(item.product || '').trim(),
      usageType: item.usageType ? String(item.usageType).trim() : undefined,
      model: String(item.displayExtras?.model || item.model || '').trim(),
      ...u,
      totalTokens,
      ...(Number.isFinite(contracted) && contracted > 0 ? { contractedUsd: contracted } : {}),
    });
  }
  return out;
}

function parseCsvRow(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQ = false;
      } else {
        cur += ch;
      }
    } else {
      if (ch === '"') inQ = true;
      else if (ch === ',') {
        out.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
  }
  out.push(cur);
  return out;
}

/** 解析 Dashboard 导出的 personal-unified-usage-*.csv */
export function parseGrokBillingCsv(csvText: string): CursorBillingEvent[] {
  const lines = splitLines(csvText).filter((l) => l.trim());
  if (lines.length < 2) return [];
  const header = parseCsvRow(lines[0]).map((h) => h.trim().toLowerCase());
  const col = (name: string) => header.indexOf(name.toLowerCase());
  const iId = col('billing item id');
  const iTime = col('event time');
  const iProd = col('product');
  const iType = col('usage type');
  const iUsage = col('usage');
  const iCost = col('pricing contracted');
  const iModel = col('model');
  if (iId < 0 || iTime < 0 || iProd < 0 || iUsage < 0) return [];

  const out: CursorBillingEvent[] = [];
  for (let r = 1; r < lines.length; r++) {
    const cols = parseCsvRow(lines[r]);
    const id = (cols[iId] || '').trim();
    const eventTime = (cols[iTime] || '').trim();
    const eventTimeMs = Date.parse(eventTime);
    if (!id || !Number.isFinite(eventTimeMs)) continue;
    const u = parseUsageMap(cols[iUsage]);
    const totalTokens = u.inputTokens + u.cacheWriteTokens + u.cacheReadTokens + u.outputTokens;
    const contracted = iCost >= 0 ? Number(cols[iCost]) : NaN;
    out.push({
      billingItemId: id,
      eventTime,
      eventTimeMs,
      product: (cols[iProd] || '').trim(),
      usageType: iType >= 0 && cols[iType] ? cols[iType].trim() : undefined,
      model: iModel >= 0 ? (cols[iModel] || '').trim() : '',
      ...u,
      totalTokens,
      ...(Number.isFinite(contracted) && contracted > 0 ? { contractedUsd: contracted } : {}),
    });
  }
  return out;
}

// ==================== 会话匹配 & 步级对齐 ====================

/** 剥离 provider 前缀和 effort/档位后缀，便于比对 claude-opus-5-6 ↔ claude-opus-5-6-high */
export function normalizeBillingModelBase(raw?: string | null): string {
  const s = (raw || '').trim().toLowerCase();
  if (!s) return '';
  const bare = s.includes('/') ? s.slice(s.lastIndexOf('/') + 1) : s;
  return bare.replace(/-(?:low|medium|high|xhigh|fast|default)$/i, '');
}

export function billingModelsCompatible(sessionModel?: string | null, billingModel?: string | null): boolean {
  const sm = normalizeBillingModelBase(sessionModel);
  const bm = normalizeBillingModelBase(billingModel);
  if (!sm || sm === 'default' || sm === 'auto' || !bm) return true;
  return sm === bm || bm.startsWith(sm) || sm.startsWith(bm);
}

export function filterBillingEventsForSession(
  events: CursorBillingEvent[],
  opts: { startMs: number; endMs: number; modelHint?: string | null },
): CursorBillingEvent[] {
  if (!events.length || !opts.startMs || !opts.endMs) return [];
  const lo = opts.startMs - 15_000;
  const hi = opts.endMs + 60_000;
  return events.filter(
    (e) =>
      e.product === 'cursor' &&
      e.eventTimeMs >= lo &&
      e.eventTimeMs <= hi &&
      billingModelsCompatible(opts.modelHint, e.model),
  );
}

/** 供 list-refs / cursor-code 拼接到 dirtyMark，仅按需读目标月份分片 */
export function getCursorBillingFingerprintForSession(
  opts: { startMs: number; endMs: number; modelHint?: string | null },
  target?: string,
): string {
  if (!opts.startMs || !opts.endMs) return '';
  const events = loadCursorBillingEventsForRange(opts.startMs, opts.endMs, target);
  if (!events.length) return '';
  const hits = filterBillingEventsForSession(events, opts);
  if (!hits.length) return '';
  let sum = 0;
  for (const h of hits) sum += h.totalTokens;
  return `b${hits.length}:${sum}`;
}

/** 计算 assistant step 的 LLM 响应结束参考时刻（避开尾部 Shell 工具执行耗时） */
function assistantAnchorMs(msg: UnifiedMessage): number {
  let lastTextOrReasonEnd = 0;
  let firstToolStart = 0;
  for (const p of msg.parts || []) {
    if (p.type === 'text' || p.type === 'reasoning') {
      const end = (p as any).time?.end || (p as any).time?.start || 0;
      if (end > lastTextOrReasonEnd) lastTextOrReasonEnd = end;
    } else if (p.type === 'tool') {
      const st = (p.state as any)?.time?.start || 0;
      if (st && (!firstToolStart || st < firstToolStart)) firstToolStart = st;
    }
  }
  if (lastTextOrReasonEnd > 0) return lastTextOrReasonEnd;
  if (firstToolStart > 0) return firstToolStart;
  return msg.info.time?.completed || msg.info.time?.created || 0;
}

/**
 * 将本地账单事件 1:1 对齐到 Cursor/Grok Build Desktop 会话的 assistant 消息上。
 * 按 session 时间窗仅按需加载对应自然月分片；匹配成功后写入真实 4 项 tokens，
 * 下游 stats / usage_by_day / pricing 自动升级为 usage_source='real'。
 */
export function applyCursorBillingToMessages(
  messages: UnifiedMessage[],
  opts: {
    sessionStartMs: number;
    sessionEndMs: number;
    modelHint?: string | null;
    events?: CursorBillingEvent[];
    billingPath?: string;
  },
): { messages: UnifiedMessage[]; matchedCount: number; matchedEvents: CursorBillingEvent[] } {
  if (!messages.length) {
    return { messages, matchedCount: 0, matchedEvents: [] };
  }

  let minMsgTs = opts.sessionStartMs || Infinity;
  let maxMsgTs = opts.sessionEndMs || 0;
  const asstIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const c = m.info.time?.created || 0;
    const e = m.info.time?.completed || c;
    if (c && c < minMsgTs) minMsgTs = c;
    if (e && e > maxMsgTs) maxMsgTs = e;
    if (m.info.role === 'assistant') asstIndices.push(i);
  }
  if (!asstIndices.length || !Number.isFinite(minMsgTs) || !maxMsgTs) {
    return { messages, matchedCount: 0, matchedEvents: [] };
  }

  const allEvents =
    opts.events ?? loadCursorBillingEventsForRange(minMsgTs, maxMsgTs, opts.billingPath);
  if (!allEvents.length) {
    return { messages, matchedCount: 0, matchedEvents: [] };
  }

  const candidates = filterBillingEventsForSession(allEvents, {
    startMs: minMsgTs,
    endMs: maxMsgTs,
    modelHint: opts.modelHint,
  });
  if (!candidates.length) {
    return { messages, matchedCount: 0, matchedEvents: [] };
  }

  const anchors = asstIndices.map((idx) => assistantAnchorMs(messages[idx]));
  const assignments = new Map<number, CursorBillingEvent>();

  // 快速路径：数量严格相等且逐条在容差内 → 直接保序 1:1 绑定
  const exact1to1 =
    candidates.length === asstIndices.length &&
    candidates.every((ev, k) => {
      const a = anchors[k];
      if (!a) return true;
      return ev.eventTimeMs >= a - 15_000 && ev.eventTimeMs <= a + 60_000;
    });

  if (exact1to1) {
    for (let k = 0; k < asstIndices.length; k++) {
      assignments.set(asstIndices[k], candidates[k]);
    }
  } else {
    // 通用路径：顺序单调贪心，优先找距 LLM 响应结束时刻最近的事件
    let cursor = 0;
    for (let k = 0; k < asstIndices.length && cursor < candidates.length; k++) {
      const msgIdx = asstIndices[k];
      const anchor = anchors[k];
      if (!anchor) continue;
      const nextStart =
        k + 1 < asstIndices.length ? messages[asstIndices[k + 1]].info.time?.created || 0 : 0;
      const lo = anchor - 5_000;
      const hi = nextStart > anchor ? Math.min(anchor + 30_000, nextStart + 5_000) : anchor + 30_000;

      let bestJ = -1;
      let bestDist = Infinity;
      for (let j = cursor; j < candidates.length; j++) {
        const t = candidates[j].eventTimeMs;
        if (t < lo) continue;
        if (t > hi) break;
        const dist = Math.abs(t - anchor);
        if (dist < bestDist) {
          bestDist = dist;
          bestJ = j;
        }
      }
      if (bestJ >= 0) {
        assignments.set(msgIdx, candidates[bestJ]);
        cursor = bestJ + 1;
      }
    }
  }

  if (!assignments.size) {
    return { messages, matchedCount: 0, matchedEvents: [] };
  }

  const next = messages.slice();
  const matchedEvents: CursorBillingEvent[] = [];
  for (const [msgIdx, ev] of assignments.entries()) {
    matchedEvents.push(ev);
    const orig = next[msgIdx];
    const info: any = { ...orig.info };
    const total = ev.inputTokens + ev.cacheWriteTokens + ev.cacheReadTokens + ev.outputTokens;
    const ctxInput = ev.inputTokens + ev.cacheWriteTokens;
    info.tokens = {
      total,
      input: ev.inputTokens,
      output: ev.outputTokens,
      reasoning: 0,
      cache: { read: ev.cacheReadTokens, write: ev.cacheWriteTokens },
      context: {
        total: ctxInput + ev.cacheReadTokens,
        input: ctxInput,
        cacheRead: ev.cacheReadTokens,
      },
    };
    delete info.cursorContextEstimate;

    // 若本地模型缺失/为 default，用账单记录的底座模型名回填
    const baseModel = normalizeBillingModelBase(ev.model);
    if (baseModel && (!info.modelID || info.modelID === 'default')) {
      info.modelID = baseModel;
      info.model = { providerID: info.providerID || 'cursor', modelID: baseModel };
    }
    next[msgIdx] = { ...orig, info };
  }

  return { messages: next, matchedCount: matchedEvents.length, matchedEvents };
}
