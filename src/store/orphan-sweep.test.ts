/**
 * 轻量 orphan 对账：集合差 + 虚拟子 session 保留 / 级联
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initStoreDb, closeStoreDb, getStoreDb } from './db';
import { upsertSession } from './upsert';
import { loadMeta } from './meta';
import {
  computeOrphanIds,
  shouldSweepOrphans,
  sweepOrphans,
  ORPHAN_SWEEP_INTERVAL_MS,
} from './orphan-sweep';
import type { UnifiedSessionInfo } from '../sources/types';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-sweep-'));
const dbPath = path.join(tmpDir, 'test.sqlite');
const metaPath = path.join(tmpDir, 'test.meta.json');

function makeSession(id: string, extra: Partial<UnifiedSessionInfo> = {}): UnifiedSessionInfo {
  return {
    id,
    project_id: 'p',
    slug: id,
    directory: '/tmp',
    title: 't',
    version: '1',
    time_created: 1_700_000_000_000,
    time_updated: 1_700_000_100_000,
    source: 'claude',
    total_tokens: 10,
    total_input: 5,
    total_output: 5,
    total_messages: 1,
    total_user_messages: 1,
    models_used: 'x',
    last_active_at_iso: new Date(1_700_000_100_000).toISOString(),
    first_active_at_iso: new Date(1_700_000_000_000).toISOString(),
    ...extra,
  };
}

const now = 1_800_000_000_000;
const old = now - 60 * 60_000;

describe('computeOrphanIds', () => {
  test('无 parent 且不在 liveIds → orphan；recent 内跳过', () => {
    const r = computeOrphanIds({
      cached: [
        { session_id: 'gone', ts: old },
        { session_id: 'live', ts: old },
        { session_id: 'fresh', ts: now - 10_000 },
      ],
      liveIds: new Set(['live']),
      now,
      graceMs: 5 * 60_000,
    });
    expect(r.orphanIds).toEqual(['gone']);
    expect(r.skippedRecent).toBe(1);
  });

  test('虚拟子 session：parent 存活 → 保留；parent 消失 → 级联 orphan', () => {
    const kept = computeOrphanIds({
      cached: [
        { session_id: 'parent-live', ts: old },
        { session_id: 'child', parent_id: 'parent-live', ts: old },
      ],
      liveIds: new Set(['parent-live']),
      now,
      graceMs: 0,
    });
    expect(kept.orphanIds).toEqual([]);
    expect(kept.keptChildren).toBe(1);

    const cascade = computeOrphanIds({
      cached: [
        { session_id: 'parent-gone', ts: old },
        { session_id: 'child', parent_id: 'parent-gone', ts: old },
      ],
      liveIds: new Set<string>(),
      now,
      graceMs: 0,
    });
    expect(cascade.orphanIds.sort()).toEqual(['child', 'parent-gone']);
  });

  test('parent 不在缓存且不在 liveIds → 子 orphan；环不误标', () => {
    const r = computeOrphanIds({
      cached: [
        { session_id: 'child', parent_id: 'missing-parent', ts: old },
        { session_id: 'a', parent_id: 'b', ts: old },
        { session_id: 'b', parent_id: 'a', ts: old },
      ],
      liveIds: new Set<string>(),
      now,
      graceMs: 0,
    });
    expect(r.orphanIds).toEqual(['child']);
  });
});

describe('shouldSweepOrphans', () => {
  test('从未扫 / 超间隔才扫', () => {
    expect(shouldSweepOrphans({ last_orphan_sweep_at: null }, now)).toBe(true);
    expect(shouldSweepOrphans({ last_orphan_sweep_at: now - 1000 }, now)).toBe(false);
    expect(
      shouldSweepOrphans({ last_orphan_sweep_at: now - ORPHAN_SWEEP_INTERVAL_MS - 1 }, now),
    ).toBe(true);
    // 手动 fresh：interval<=0 无视间隔强制扫
    expect(shouldSweepOrphans({ last_orphan_sweep_at: now }, now, 0)).toBe(true);
  });
});

describe('sweepOrphans', () => {
  beforeAll(async () => {
    await initStoreDb({ dbPath, metaPath });
    const t = old;
    upsertSession(makeSession('gone-claude', { time_updated: t, last_active_at_iso: new Date(t).toISOString() }));
    upsertSession(makeSession('live-claude', { time_updated: t, last_active_at_iso: new Date(t).toISOString() }));
    upsertSession(
      makeSession('virtual-child', {
        source: 'kimi',
        parent_id: 'live-kimi',
        time_updated: t,
        last_active_at_iso: new Date(t).toISOString(),
      }),
    );
  });

  afterAll(() => {
    closeStoreDb();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  test('注入 refs：标掉源侧消失的，保留虚拟子 session，记录 meta', async () => {
    const r = await sweepOrphans({
      dbPath,
      metaPath,
      now,
      graceMs: 0,
      refsProvider: async () => ({
        refs: [
          { source: 'claude', session_id: 'live-claude', dirty_mark: '1' },
          { source: 'kimi', session_id: 'live-kimi', dirty_mark: '1' },
        ],
        errors: {},
      }),
    });
    expect(r.ok).toBe(true);
    expect(r.orphaned).toBe(1);
    const db = getStoreDb();
    const row = db
      .prepare(`SELECT orphaned_at FROM sessions WHERE source='claude' AND session_id='gone-claude'`)
      .get() as { orphaned_at: number | null };
    expect(row.orphaned_at).toBe(now);
    const child = db
      .prepare(`SELECT orphaned_at FROM sessions WHERE source='kimi' AND session_id='virtual-child'`)
      .get() as { orphaned_at: number | null };
    expect(child.orphaned_at).toBeNull();
    expect(loadMeta(metaPath).last_orphan_sweep_at).toBe(now);
  });

  test('onlyInProgress：只判 in-progress 行，且只扫有候选的源；不刷全量时间戳', async () => {
    const t = old;
    upsertSession(
      makeSession('ip-gone', {
        time_updated: t,
        last_active_at_iso: new Date(t).toISOString(),
        session_status: 'in-progress',
      }),
    );
    upsertSession(
      makeSession('done-gone', {
        time_updated: t,
        last_active_at_iso: new Date(t).toISOString(),
        session_status: 'done',
      }),
    );
    // 历史卡在 in-progress 的异常行（超过 24h）不参与轻量档
    const old2 = now - 48 * 60 * 60_000;
    upsertSession(
      makeSession('ip-old', {
        time_updated: old2,
        last_active_at_iso: new Date(old2).toISOString(),
        session_status: 'in-progress',
      }),
    );
    const calls: string[] = [];
    const sweepNow = now + 5000;
    const r = await sweepOrphans({
      dbPath,
      metaPath,
      now: sweepNow,
      graceMs: 0,
      onlyInProgress: true,
      withinMs: 24 * 60 * 60_000,
      refsProvider: async (o) => {
        calls.push(String(o?.source));
        return {
          refs: [{ source: 'claude', session_id: 'live-claude', dirty_mark: '1' }],
          errors: {},
        };
      },
    });
    expect(calls).toEqual(['claude']);
    expect(r.bySource.find((s) => s.source === 'claude')?.orphaned).toBe(1);
    const db = getStoreDb();
    const ip = db
      .prepare(`SELECT orphaned_at FROM sessions WHERE source='claude' AND session_id='ip-gone'`)
      .get() as { orphaned_at: number | null };
    const done = db
      .prepare(`SELECT orphaned_at FROM sessions WHERE source='claude' AND session_id='done-gone'`)
      .get() as { orphaned_at: number | null };
    const ipOld = db
      .prepare(`SELECT orphaned_at FROM sessions WHERE source='claude' AND session_id='ip-old'`)
      .get() as { orphaned_at: number | null };
    expect(ip.orphaned_at).toBe(sweepNow);
    expect(done.orphaned_at).toBeNull();
    expect(ipOld.orphaned_at).toBeNull();
    const meta = loadMeta(metaPath);
    expect(meta.last_orphan_sweep_at).toBe(sweepNow);
    expect(meta.last_full_orphan_sweep_at).toBe(now);
  });

  test('源扫描失败或空 refs → 跳过该源不误标', async () => {
    const r = await sweepOrphans({
      dbPath,
      metaPath,
      now: now + 1000,
      graceMs: 0,
      refsProvider: async () => ({
        refs: [],
        errors: { kimi: 'scan failed' },
      }),
    });
    expect(r.ok).toBe(false);
    expect(r.orphaned).toBe(0);
    const byClaude = r.bySource.find((s) => s.source === 'claude');
    expect(byClaude?.error).toContain('empty refs');
  });
});
