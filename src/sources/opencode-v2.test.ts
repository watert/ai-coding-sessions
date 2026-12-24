/**
 * OpenCode v2 存储读取层（session_v2 / session_message）测试。
 *
 * 核心手法：同一份逻辑会话数据分别落成 v1 三表与 v2 两表，两条读取路径逐字段对拍。
 * 已知不可对拍项（v2 固有差异，用独立用例断言其自身行为）：
 * - v2 text content 无时间戳 → 纯 text 无 reasoning 的消息不给 TTFT/decode 窗口（不造假）
 * - v2 的 compaction 是单行类型（v1 是 user 触发 part + assistant 摘要两条）
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  initOpencodeDb,
  getSessionList,
  getSessionDetail,
  getSessionStats,
  closeOpencodeDb,
  getOpencodeSchemaVersion,
} from './opencode';
import {
  createOpencodeV1LogicalFixture,
  createOpencodeV2SharedFixture,
  createOpencodeV2Fixture,
  createOpencodeV2PartsFixture,
  SHARED_SESSION_IDS,
  V2_ONLY_SESSIONS,
  BASIC_SESSION_ID,
  MULTI_SESSION_ID,
  EDIT_SESSION_ID,
  SPAWN_PARENT_ID,
  SPAWN_CHILD_ID,
  COMPACT_SESSION_ID,
  ABORT_SESSION_ID,
  V2_FILES_SESSION_ID,
  MULTI_EXPECT,
  type OcFixture,
} from './__fixtures__/opencode-v2';
import { listRefs } from '../store/list-refs';
import { normalizeV2Messages, determineV2SessionStatus, type V2MessageRow } from './opencode-v2';

/** 对拍用字段（两版本应当逐值相同） */
const SCALAR_FIELDS = [
  'session_title', 'session_dir', 'parent_id', 'project_id', 'project_name', 'project_worktree',
  'total_messages', 'total_user_messages', 'total_tool_calls', 'total_tool_calls_success',
  'total_tool_calls_failed', 'total_tokens', 'total_input', 'total_output', 'total_reasoning',
  'total_cache_read', 'total_cache_write', 'max_context_tokens', 'compact_count', 'time_compacting',
  'session_time_created', 'session_time_updated', 'session_status', 'models_used',
] as const;

/**
 * 已知不可对拍字段（真机同构差异，非实现缺陷）：
 * v1 的 compaction 是「user 触发消息 + assistant 摘要消息」两条，且摘要消息带 tokens；
 * v2 归一化成单行，该行不记 tokens（真机实测 data 无 tokens 字段）→
 * - 条数 / 用户计数差 1
 * - 该轮 context 峰值无法参与 max_context 的 MAX
 * - 逐日 usage_by_day 少该轮 token（会话级 total_tokens 走预聚合列，已对齐）
 */
const FIELD_EXCEPTIONS: Record<string, string[]> = {
  ses_ocfix_comp: ['total_messages', 'total_user_messages', 'max_context_tokens', 'usage_by_day'],
};
const skipField = (id: string, f: string) => FIELD_EXCEPTIONS[id]?.includes(f) ?? false;

/**
 * usage_by_day 归一化：剔除 0-token 的 model 条目。
 * 真机 v1 的 user 消息带 model.modelID（记录当时的模型选择），v2 的 user 消息不带 →
 * v1 的 byModel 会多出纯 0 token 的条目，token/日期聚合本身一致。
 */
const normUsageByDay = (days: any[] | undefined) => (days || []).map((d) => ({
  ...d,
  byModel: (d.byModel || []).filter((m: any) => (m.tokens || 0) > 0),
}));

/**
 * fixture 在模块加载阶段建好，不占用 bun test 的 beforeAll hook 超时预算（默认 5s）；
 * Windows 上新建/写入多个 SQLite 库可能明显慢于 POSIX，放 hook 里容易触发 hook timed out。
 */
const v1: OcFixture = createOpencodeV1LogicalFixture();
const v2: OcFixture = createOpencodeV2SharedFixture();
const v2WithIdle: OcFixture = createOpencodeV2Fixture();
const v2Parts: OcFixture = createOpencodeV2PartsFixture();

describe('OpenCode v2 (session_v2 / session_message)', () => {
  let prevDb: string | undefined;

  /** 切库：schema 版本缓存在连接上，必须先 close 再 init（用 OPENCODE_DB_PATH 固定路径） */
  const useDb = async (dbPath: string) => {
    process.env.OPENCODE_DB_PATH = dbPath;
    closeOpencodeDb();
    await initOpencodeDb();
  };

  const pick = (list: Array<{ session_id: string }>, id: string) => list.find((s) => s.session_id === id)!;

  beforeAll(() => {
    prevDb = process.env.OPENCODE_DB_PATH;
  });

  afterAll(() => {
    closeOpencodeDb();
    if (prevDb === undefined) delete process.env.OPENCODE_DB_PATH;
    else process.env.OPENCODE_DB_PATH = prevDb;
    for (const fx of [v1, v2, v2WithIdle, v2Parts]) {
      try {
        rmSync(fx.dir, { recursive: true, force: true });
      } catch {
        // Windows 上句柄释放可能滞后，清理失败不影响断言结果
      }
    }
  });

  it('版本探测：只有 v1 表 → v1；只有 v2 表 → v2；两表共存取仍在写入的那张', async () => {
    await useDb(v1.dbPath);
    expect(getOpencodeSchemaVersion()).toBe('v1');
    await useDb(v2.dbPath);
    expect(getOpencodeSchemaVersion()).toBe('v2');

    // 回滚 stable 场景：旧表恢复写入而 session_v2 停写 → 必须走回 v1
    const dir = mkdtempSync(path.join(tmpdir(), 'acs-ocfix-ver-'));
    const dbPath = path.join(dir, 'opencode.db');
    const db = new Database(dbPath, { create: true });
    db.exec(`
      CREATE TABLE session (id text PRIMARY KEY, time_updated integer NOT NULL);
      CREATE TABLE session_v2 (id text PRIMARY KEY, time_updated integer NOT NULL);
    `);
    db.prepare('INSERT INTO session (id, time_updated) VALUES (?, ?)').run('s1', 2000);
    db.prepare('INSERT INTO session_v2 (id, time_updated) VALUES (?, ?)').run('s1', 1000);
    db.close();
    await useDb(dbPath);
    expect(getOpencodeSchemaVersion()).toBe('v1');

    // 反向：v2 恢复写入 → 回到 v2
    const db2 = new Database(dbPath);
    db2.prepare('UPDATE session_v2 SET time_updated = ? WHERE id = ?').run(3000, 's1');
    db2.close();
    await useDb(dbPath);
    expect(getOpencodeSchemaVersion()).toBe('v2');
  });

  it('list（full）与 v1 逐字段对拍', async () => {
    await useDb(v1.dbPath);
    const a = getSessionList();
    await useDb(v2.dbPath);
    const b = getSessionList();

    expect(b.total).toBe(a.total);
    for (const id of SHARED_SESSION_IDS) {
      const x = pick(a.list, id) as any;
      const y = pick(b.list, id) as any;
      expect(y, `v2 list 缺 session ${id}`).toBeTruthy();
      for (const f of SCALAR_FIELDS) {
        if (skipField(id, f)) continue;
        expect(y[f], `${id}.${f}`).toEqual(x[f]);
      }
      // last_active_at 允许 1s 抖动：v2 的 compaction 单行只记触发时刻（真机无 time.completed），
      // v1 的摘要 assistant 消息带完成时间 → 该会话的末活跃时刻略有前移
      expect(
        Math.abs(new Date(y.last_active_at).getTime() - new Date(x.last_active_at).getTime()),
        `${id}.last_active_at Δ`,
      ).toBeLessThanOrEqual(1000);
      expect(y.editDiffs, `${id}.editDiffs`).toEqual(x.editDiffs);
      expect(y.pricing?.usd, `${id}.pricing.usd`).toBeCloseTo(x.pricing?.usd ?? 0, 10);
      expect(y.spawn_group_id, `${id}.spawn_group_id`).toBe(x.spawn_group_id);
      expect(y.userParts?.map((p: any) => p.text), `${id}.userParts`).toEqual(x.userParts?.map((p: any) => p.text));
    }
  });

  it('list（compact）与 v1 逐字段对拍（含 usage_by_day / span_days）', async () => {
    await useDb(v1.dbPath);
    const a = getSessionList(undefined, undefined, true);
    await useDb(v2.dbPath);
    const b = getSessionList(undefined, undefined, true);

    for (const id of SHARED_SESSION_IDS) {
      const x = pick(a.list, id) as any;
      const y = pick(b.list, id) as any;
      for (const f of SCALAR_FIELDS) {
        if (skipField(id, f)) continue;
        expect(y[f], `${id}.${f}`).toEqual(x[f]);
      }
      // last_active_at 允许 1s 抖动：v2 的 compaction 单行只记触发时刻（真机无 time.completed），
      // v1 的摘要 assistant 消息带完成时间 → 该会话的末活跃时刻略有前移
      expect(
        Math.abs(new Date(y.last_active_at).getTime() - new Date(x.last_active_at).getTime()),
        `${id}.last_active_at Δ`,
      ).toBeLessThanOrEqual(1000);
      if (!skipField(id, 'usage_by_day')) {
        expect(normUsageByDay(y.usage_by_day), `${id}.usage_by_day`).toEqual(normUsageByDay(x.usage_by_day));
      }
      expect(y.span_days, `${id}.span_days`).toBe(x.span_days);
      expect(y.first_active_at_iso, `${id}.first_active_at_iso`).toBe(x.first_active_at_iso);
      expect(y.user_messages_by_day, `${id}.user_messages_by_day`).toEqual(x.user_messages_by_day);
      expect(y.bashSignals, `${id}.bashSignals`).toEqual(x.bashSignals);
      expect(y.deliverableSignals, `${id}.deliverableSignals`).toEqual(x.deliverableSignals);
    }
  });

  it('多步 agent loop 的 TTFT / decode / TPS 与 v1 同口径', async () => {
    await useDb(v2.dbPath);
    const item = pick(getSessionList().list, MULTI_SESSION_ID) as any;
    expect(item.latency_list).toEqual(MULTI_EXPECT.ttftList);
    expect(item.assistant_tps_list).toHaveLength(MULTI_EXPECT.tpsList.length);
    item.assistant_tps_list.forEach((v: number, i: number) => {
      expect(v).toBeCloseTo(MULTI_EXPECT.tpsList[i], 6);
    });
    expect(item.avg_latency_ms).toBe(MULTI_EXPECT.avgLatencyMs);
    expect(item.avg_tps).toBe(MULTI_EXPECT.avgTps);

    const detail = getSessionDetail(MULTI_SESSION_ID)!;
    const asst = detail.messages.filter((m) => m.info.role === 'assistant');
    expect(asst).toHaveLength(3);
    asst.forEach((m, i) => {
      expect(m.info.tps?.decode).toBeCloseTo(Number(MULTI_EXPECT.tpsList[i].toFixed(2)), 2);
    });
  });

  it('tool 计数与 soft-error：硬失败计 failed，中断类（aborted）计 success', async () => {
    await useDb(v2.dbPath);
    const item = pick(getSessionList().list, EDIT_SESSION_ID) as any;
    // edit + write + git + tsc(hard fail) + aborted(soft)
    expect(item.total_tool_calls).toBe(5);
    expect(item.total_tool_calls_failed).toBe(1);
    expect(item.total_tool_calls_success).toBe(4);
    expect(item.editDiffs.deletions).toBe(1);
    expect(item.editDiffs.filesChanged).toBe(2);
    // edit 的 +3 行 + write 整文件（input.content 4 行，v1 同口径兜底）
    expect(item.editDiffs.additions).toBe(7);
  });

  it('v2 metadata.files[].patch（2026-09-22 后新 schema）能算出 diff 行数', async () => {
    await useDb(v2WithIdle.dbPath);
    const item = pick(getSessionList().list, V2_FILES_SESSION_ID) as any;
    // edit1 +3/-1、edit2 +1/-1、write 走 input.content 兜底 +3（a/b/尾换行）
    expect(item.editDiffs).toEqual({
      additions: 7,
      deletions: 2,
      filesChanged: 3,
      files: [
        '/tmp/acs-ocfixture/src/files1.ts',
        '/tmp/acs-ocfixture/src/files2.ts',
        '/tmp/acs-ocfixture/docs/files-note.md',
      ],
    });
    const detail = getSessionDetail(V2_FILES_SESSION_ID)!;
    expect(detail.editDiffs.additions).toBe(7);
    expect(detail.editDiffs.deletions).toBe(2);
  });

  it('aborted 会话：error 归一化后判 aborted（与 v1 一致）', async () => {
    await useDb(v1.dbPath);
    const a = pick(getSessionList().list, ABORT_SESSION_ID) as any;
    await useDb(v2.dbPath);
    const b = pick(getSessionList().list, ABORT_SESSION_ID) as any;
    expect(a.session_status).toBe('aborted');
    expect(b.session_status).toBe('aborted');
  });

  it('spawn_group_id：父子会话推导与 v1 一致', async () => {
    await useDb(v1.dbPath);
    const a = pick(getSessionList().list, SPAWN_CHILD_ID) as any;
    const aParent = pick(getSessionList().list, SPAWN_PARENT_ID) as any;
    await useDb(v2.dbPath);
    const b = pick(getSessionList().list, SPAWN_CHILD_ID) as any;
    const bParent = pick(getSessionList().list, SPAWN_PARENT_ID) as any;
    expect(a.spawn_group_id).toBeTruthy();
    expect(b.spawn_group_id).toBe(a.spawn_group_id);
    expect(aParent.spawn_group_id).toBeUndefined();
    expect(bParent.spawn_group_id).toBeUndefined();
  });

  it('detail 与 v1 对拍（diff / 状态 / 消息结构）', async () => {
    await useDb(v1.dbPath);
    const a = getSessionDetail(EDIT_SESSION_ID)!;
    await useDb(v2.dbPath);
    const b = getSessionDetail(EDIT_SESSION_ID)!;

    expect(b.info.id).toBe(a.info.id);
    expect(b.info.title).toBe(a.info.title);
    expect(b.info.session_status).toBe(a.info.session_status);
    expect(b.messages.length).toBe(a.messages.length);
    expect(b.messages.map((m) => m.info.role)).toEqual(a.messages.map((m) => m.info.role));
    expect(b.editDiffs).toEqual(a.editDiffs);
    expect(b.pricing?.usd).toBeCloseTo(a.pricing?.usd ?? 0, 10);
    expect(b.deliverableSignals).toEqual(a.deliverableSignals);
    expect(b.messages.map((m) => m.parts.length)).toEqual(a.messages.map((m) => m.parts.length));
  });

  it('compaction：v2 单行归一化后仍能识别 compaction 与摘要时间', async () => {
    await useDb(v2.dbPath);
    const detail = getSessionDetail(COMPACT_SESSION_ID)!;
    expect(detail).toBeTruthy();
    const compactMsgs = detail.messages.filter((m) => m.info.compaction);
    expect(compactMsgs.length).toBeGreaterThanOrEqual(1);
    expect(detail.info.time_compacting).toBeTruthy();

    const item = pick(getSessionList().list, COMPACT_SESSION_ID) as any;
    expect(item.compact_count).toBeGreaterThanOrEqual(1);
  });

  it('stats：v1 与 v2 的每日聚合一致', async () => {
    await useDb(v1.dbPath);
    const a = getSessionStats(60).data;
    await useDb(v2.dbPath);
    const b = getSessionStats(60).data;

    // v2 fixture 多一个 idle 会话时不影响 shared 统计对比：按日期对齐后逐值比较
    expect(b.length).toBe(a.length);
    b.forEach((row, i) => {
      expect(row.date).toBe(a[i].date);
      expect(row.totalTokens).toBe(a[i].totalTokens);
      // 条数/用户数：compaction 会话在 v2 少一行（见 FIELD_EXCEPTIONS），fixture 每天最多 1 个
      expect(Math.abs(a[i].totalMsgs - row.totalMsgs)).toBeLessThanOrEqual(1);
      expect(Math.abs(a[i].totalUserPrompts - row.totalUserPrompts)).toBeLessThanOrEqual(1);
      expect(row.totalFileDiff).toEqual(a[i].totalFileDiff);
    });
  });

  it('v2 idle outcome 覆盖：只有 user 消息但轮次已成功结束 → done', async () => {
    await useDb(v2WithIdle.dbPath);
    const item = pick(getSessionList().list, 'ses_ocfix_v2_idle') as any;
    expect(item.session_status).toBe('done');
    const detail = getSessionDetail('ses_ocfix_v2_idle')!;
    expect(detail.info.session_status).toBe('done');
  });

  it('日期过滤语义与 v1 一致（区间重叠 / 空区间）', async () => {
    await useDb(v2.dbPath);
    const all = getSessionList();
    const hit = getSessionList('2026-01-01', '2099-12-31');
    expect(hit.total).toBe(all.total);
    const miss = getSessionList('2020-01-01', '2020-12-31');
    expect(miss.total).toBe(0);
    const single = pick(getSessionList(undefined, undefined).list, BASIC_SESSION_ID) as any;
    const day = new Date(single.session_time_updated).toISOString().slice(0, 10);
    const byDay = getSessionList(day, day);
    expect(byDay.list.some((s) => s.session_id === BASIC_SESSION_ID)).toBe(true);
  });

  it('模型过滤与 sessionIds 收窄可用', async () => {
    await useDb(v2.dbPath);
    const byModel = getSessionList(undefined, undefined, false, ['fixture-model']);
    expect(byModel.total).toBeGreaterThan(0);
    const none = getSessionList(undefined, undefined, false, ['no-such-model']);
    expect(none.total).toBe(0);
    const narrowed = getSessionList(undefined, undefined, false, undefined, [BASIC_SESSION_ID]);
    expect(narrowed.total).toBe(1);
    expect(narrowed.list[0].session_id).toBe(BASIC_SESSION_ID);
  });

  it('listRefs 脏检测读 v2 表（守护「v2 新会话永远进不了缓存」回归）', async () => {
    await useDb(v1.dbPath);
    const a = await listRefs({ source: 'opencode' });
    await useDb(v2.dbPath);
    const b = await listRefs({ source: 'opencode' });

    expect(b.length).toBeGreaterThan(0);
    // 两条路径枚举到的会话集合一致（v2 的 session_v2 是 session 的超集，fixture 同数据）
    expect([...b.map((r) => r.session_id)].sort()).toEqual([...a.map((r) => r.session_id)].sort());
    // dirty_mark 必须是真实 time_updated（否则脏检测恒不触发）
    expect(b.every((r) => Number(r.dirty_mark) > 0)).toBe(true);
    expect(b.every((r) => r.source === 'opencode')).toBe(true);
  });

  it('listRefs 脏标记含 time_idle 与消息流（守护「v2 会话跑完/进行中状态永不进缓存」回归）', async () => {
    // 真机：subagent 的 session_v2.time_updated 全程冻结在 spawn 值，跑完只写 time_idle；
    // 主会话 time_updated 也落后于消息流 —— 脏标记必须取 max(time_updated, time_idle, msg_time)
    await useDb(v2WithIdle.dbPath);
    const refs = await listRefs({ source: 'opencode' });
    const late = refs.find((r) => r.session_id === 'ses_ocfix_v2_idle_late')!;
    const spec = V2_ONLY_SESSIONS.find((s) => s.id === 'ses_ocfix_v2_idle_late')!;
    expect(late, 'v2 fixture 缺 ses_ocfix_v2_idle_late').toBeTruthy();
    expect(late.dirty_mark).toBe(String(spec.idleAt));
    expect(late.time_updated).toBe(spec.idleAt);
    // 普通 idle 会话：time_idle == time_updated，脏标记不退化
    const idle = refs.find((r) => r.session_id === 'ses_ocfix_v2_idle')!;
    expect(Number(idle.dirty_mark)).toBeGreaterThan(0);
  });

  it('idle 后出现新消息 → 旧 idle outcome 作废（守护「新一轮进行中被误判 done」回归）', () => {
    const mkRow = (id: string, type: string, seq: number, ts: number, data: unknown): V2MessageRow => ({
      id, session_id: 'ses_x', type, seq, time_created: ts, time_updated: ts, data: JSON.stringify(data),
    });
    const rows = [
      mkRow('m1', 'user', 1, 1000, { time: { created: 1000 }, text: 'turn1', files: [], agents: [] }),
      mkRow('m2', 'assistant', 2, 2000, {
        time: { created: 2000, completed: 2500 }, finish: 'stop',
        model: { providerID: 'p', modelID: 'm' }, tokens: { input: 1, output: 1 },
        content: [{ type: 'text', text: 'ok' }],
      }),
      mkRow('m3', 'idle', 3, 3000, { time: { created: 3000 }, outcome: 'succeeded' }),
      mkRow('m4', 'user', 4, 4000, { time: { created: 4000 }, text: 'turn2', files: [], agents: [] }),
    ];
    const { messages, idleOutcome } = normalizeV2Messages(rows);
    expect(idleOutcome).toBeUndefined();
    expect(determineV2SessionStatus(messages, idleOutcome)).toBe('in-progress');
    // 对照：idle 收尾（无后续消息）→ outcome 生效
    const done = normalizeV2Messages(rows.slice(0, 3));
    expect(done.idleOutcome).toBe('succeeded');
    expect(determineV2SessionStatus(done.messages, done.idleOutcome)).toBe('done');
  });

  it('tool 耗时：正常 tool 用 ran→completed；缺 ran 的中断残留不给 state.time', () => {
    // 缺 ran 时若拿 created 顶，dur 会吞掉整轮模型生成时间（真机曾把 read 虚报成 2900s）
    const mk = (id: string, data: unknown): V2MessageRow => ({
      id, session_id: 'ses_t', type: 'assistant', seq: 1, time_created: 1000, time_updated: 9000, data: JSON.stringify(data),
    });
    const { messages } = normalizeV2Messages([
      mk('m1', {
        time: { created: 1000, completed: 9000 }, finish: 'tool-calls',
        model: { providerID: 'p', modelID: 'm' }, tokens: { input: 1, output: 1 },
        content: [
          { type: 'tool', id: 'c1', name: 'shell', state: { status: 'completed', input: { command: 'ls' } }, time: { created: 1100, ran: 1200, completed: 1700 } },
          // 中断残留：无 ran、无 input、status=error
          { type: 'tool', id: 'c2', name: 'read', state: { status: 'error' }, time: { created: 1100, completed: 9000 } },
        ],
      }),
    ]);
    const parts = (messages[0].parts as any[]).filter(p => p.type === 'tool');
    expect(parts[0].state.time).toEqual({ start: 1200, end: 1700 });
    expect(parts[1].state.time).toBeUndefined();
  });

  it('tool 耗时兜底：v2 缺 ran 时用 v1 part 表传入的 callID→time（迁移数据）', () => {
    const mk = (data: unknown): V2MessageRow => ({
      id: 'm1', session_id: 'ses_m', type: 'assistant', seq: 1, time_created: 1000, time_updated: 9000, data: JSON.stringify(data),
    });
    const rows = [mk({
      time: { created: 1000, completed: 9000 }, finish: 'tool-calls',
      model: { providerID: 'p', modelID: 'm' }, tokens: { input: 1, output: 1 },
      content: [
        // 迁移数据：只有 created/completed，无 ran
        { type: 'tool', id: 'call_x', name: 'edit', state: { status: 'completed', input: { filePath: 'a.ts' } }, time: { created: 1100, completed: 1600 } },
      ],
    })];
    const partsOf = (v1Times?: Map<string, { start: number; end?: number }>) =>
      (normalizeV2Messages(rows, v1Times).messages[0].parts as any[]).filter(p => p.type === 'tool')[0];
    // 有 v1 盾牌 → 用 v1 的执行窗口；无盾牌 → 不臆测
    expect(partsOf(new Map([['call_x', { start: 1100, end: 1600 }]])).state.time).toEqual({ start: 1100, end: 1600 });
    expect(partsOf().state.time).toBeUndefined();
  });

  it('新版 opencode（content[] 拆进 session_part 表）：tool 计数 / detail / diff 与旧形态一致', async () => {
    // 2026-12 起 opencode v2.3+ 的 session_message.data.content 恒为 []，内容在 session_part
    await useDb(v2.dbPath);
    const oldList = getSessionList();
    const oldEdit = getSessionDetail(EDIT_SESSION_ID)!;
    await useDb(v2Parts.dbPath);
    const newList = getSessionList();
    const newEdit = getSessionDetail(EDIT_SESSION_ID)!;

    for (const id of SHARED_SESSION_IDS) {
      const x = pick(oldList.list, id) as any;
      const y = pick(newList.list, id) as any;
      for (const f of ['total_tool_calls', 'total_tool_calls_success', 'total_tool_calls_failed']) {
        expect(y[f], `${id}.${f}`).toEqual(x[f]);
      }
    }
    const basic = pick(newList.list, BASIC_SESSION_ID) as any;
    expect(basic.total_tool_calls).toBe(1);
    expect(newEdit.messages.map((m) => m.parts.length)).toEqual(oldEdit.messages.map((m) => m.parts.length));
    expect(newEdit.editDiffs).toEqual(oldEdit.editDiffs);
  });

  it('normalizeV2Messages：行内 content 为空时回退 raw_parts（session_part 回填）', () => {
    const row: V2MessageRow = {
      id: 'm1', session_id: 'ses_p', type: 'assistant', seq: 1, time_created: 1000, time_updated: 9000,
      data: JSON.stringify({
        time: { created: 1000, completed: 9000 }, finish: 'tool-calls',
        model: { providerID: 'p', modelID: 'm' }, tokens: { input: 1, output: 1 }, content: [],
      }),
      raw_parts: [
        { type: 'reasoning', text: 'think', time: { created: 1100, completed: 1300 } },
        { type: 'tool', id: 'c1', name: 'shell', state: { status: 'completed', input: { command: 'ls' } }, time: { created: 1200, ran: 1250, completed: 1700 } },
      ],
    };
    const { messages } = normalizeV2Messages([row]);
    const parts = messages[0].parts as any[];
    expect(parts.map((p) => p.type)).toEqual(['reasoning', 'tool']);
    expect(parts[1].tool).toBe('shell');
    expect(parts[1].state.time).toEqual({ start: 1250, end: 1700 });
  });

  it('synthetic：保留 synthetic 标记，并按 metadata.source 细分 syntheticKind', () => {
    const mk = (id: string, seq: number, data: unknown): V2MessageRow => ({
      id, session_id: 'ses_s', type: 'synthetic', seq, time_created: 1000 + seq, time_updated: 1000 + seq, data: JSON.stringify(data),
    });
    const { messages } = normalizeV2Messages([
      mk('m1', 1, { time: { created: 1001 }, metadata: { source: 'shell', state: 'completed', exit: 0 }, text: '<background-result kind="shell">ok</background-result>' }),
      mk('m2', 2, { time: { created: 1002 }, metadata: { source: 'subagent' }, text: '<background-result kind="subagent">done</background-result>' }),
      mk('m3', 3, { time: { created: 1003 }, text: 'User requested that active blocking work be moved to the background.' }),
      // 真人输入不应带 synthetic 标记
      (() => ({ id: 'm4', session_id: 'ses_s', type: 'user', seq: 4, time_created: 1004, time_updated: 1004, data: JSON.stringify({ time: { created: 1004 }, text: 'hi' }) }))(),
    ]);
    const infos = messages.map((m) => m.info as any);
    expect(infos.map((i) => i.role)).toEqual(['user', 'user', 'user', 'user']);
    expect(infos[0]).toMatchObject({ synthetic: true, syntheticKind: 'shell' });
    expect(infos[1]).toMatchObject({ synthetic: true, syntheticKind: 'subagent' });
    expect(infos[2]).toMatchObject({ synthetic: true, syntheticKind: 'system' });
    expect(infos[3].synthetic).toBeUndefined();
    expect(infos[3].syntheticKind).toBeUndefined();
  });
});
