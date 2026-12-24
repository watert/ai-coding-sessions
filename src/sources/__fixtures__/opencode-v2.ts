/**
 * OpenCode v1 ↔ v2 对拍 fixture
 *
 * 同一份逻辑会话数据（SHARED_SESSIONS）分别落成两套表：
 * - v1: session / message / part（part 的 data.time 只给 text/reasoning，与真机口径一致）
 * - v2: session_v2（session 超集 + tokens/cost 预聚合列）+ session_message（message+part 合一，data.content[]）
 * 目的：断言两条读取路径的 list/detail/stats 关键字段一致（tokens / 工具计数 / 状态 / diff / timing）。
 *
 * 已知不可对拍项（见 opencode-v2.test.ts 注释）：v2 的 compaction 是单行、text content 无时间戳。
 */
import { Database } from 'bun:sqlite';
import path from 'node:path';
import { mkFixtureDir } from './tmp';

export const FIX_PROJECT = { id: 'proj_ocfix', name: 'oc-fixture', worktree: '/tmp/acs-ocfixture' };
export const FIX_DIR = '/tmp/acs-ocfixture';

const H = 3600_000;
const D = 86_400_000;
const NOW = Number(process.env.OC_FIXTURE_NOW) || Date.now();

/** 各 session 时间锚点（相对 now，保证落在 stats 的 60 天窗口内） */
export const T = {
  basic: NOW - 50 * H,
  multi: NOW - 40 * H,
  edit: NOW - 30 * H,
  spawn: NOW - 20 * H,
  comp: NOW - 12 * H,
  abort: NOW - 6 * H,
  days: NOW - 62 * H,
};

// ==================== 逻辑 spec ====================

type LPart =
  | { kind: 'text'; text: string }
  | { kind: 'reasoning'; text: string; start: number; end: number }
  | {
    kind: 'tool';
    tool: string;
    callID: string;
    /** v1 状态词（completed / failed / error）；v2 侧映射 completed / error */
    status?: string;
    input?: Record<string, unknown>;
    output?: string;
    error?: string;
    /** v1 结构化 diff；v2 侧改由 diff 文本解析，两者数值必须一致 */
    filediff?: { path: string; additions: number; deletions: number };
    diff?: string;
    /** v2 新 schema（2026-09-22 起）：metadata.files[].patch，无 metadata.diff */
    filesPatch?: Array<{ file: string; patch: string }>;
    start?: number;
    end?: number;
    /** task 工具：spawn 出的 child session id（v1 在 state.output 文本里） */
    metadataSessionId?: string;
  }
  | { kind: 'compaction'; auto: boolean; tailStartId?: string };

type LMessage = {
  role: 'user' | 'assistant' | 'synthetic';
  created: number;
  completed?: number;
  /** user / synthetic 文本 */
  text?: string;
  parts?: LPart[];
  /** assistant 元数据 */
  model?: { providerID: string; modelID: string };
  finish?: string;
  cost?: number;
  tokens?: { input: number; output: number; reasoning?: number; cacheRead?: number; cacheWrite?: number };
  error?: { name: string; message: string };
  /** assistant: context compact 摘要（v1 是 agent=compaction 消息，v2 是 compaction 行） */
  compactionSummary?: { summary: string; reason: 'manual' | 'auto' };
};

export type LSession = {
  id: string;
  title: string;
  parentId?: string;
  created: number;
  updated: number;
  /** v2 独有的轮次结束信号 */
  idleOutcome?: 'succeeded' | 'failed' | 'interrupted';
  /** v2 time_idle（缺省 = updated）；真机 idle 不动 time_updated，subagent 会话甚至全程冻结 */
  idleAt?: number;
  messages: LMessage[];
};

const MODEL = { providerID: 'opencode', modelID: 'fixture-model' };

/** 统一 diff 文本：+3 / -1，用来验证 parseUnifiedDiff 与 v1 filediff 同值 */
export const EDIT_DIFF = [
  'Index: /tmp/acs-ocfixture/src/edit.ts',
  '===================================================================',
  '--- /tmp/acs-ocfixture/src/edit.ts',
  '+++ /tmp/acs-ocfixture/src/edit.ts',
  '@@ -1,4 +1,6 @@',
  '-export const old = 1;',
  '+export const fresh = 1;',
  '+export const added = 2;',
  '+export const added2 = 3;',
  ' // keep',
].join('\n');

/** 多步 agent loop 时序基准（TTFT = reasoning.start − created；decode = reasoning.end − reasoning.start） */
const M = T.multi;
const STEPS = [
  { created: M + 10, completed: M + 2100, start: M + 510, end: M + 1610, input: 1000, output: 20, reasoning: 80 },
  { created: M + 2200, completed: M + 3400, start: M + 2500, end: M + 3200, input: 200, output: 10, reasoning: 40 },
  { created: M + 3500, completed: M + 5600, start: M + 4000, end: M + 5400, input: 300, output: 50, reasoning: 150 },
] as const;

/** 多步样本期望值（v1/v2 必须同值） */
export const MULTI_EXPECT = {
  ttftList: [500, 300, 500],
  tpsList: STEPS.map((s) => (s.output + s.reasoning) / ((s.end - s.start) / 1000)),
  avgTps: 101.73,
  avgLatencyMs: 433,
};

export const B = T.basic;

/** 两版本共享的会话（v1/v2 fixture 都写入） */
export const SHARED_SESSIONS: LSession[] = [
  {
    // 基础样本：1 user + 1 assistant（text + bash tool）
    id: 'ses_ocfix_basic',
    title: 'Fixture Basic Session',
    created: B,
    updated: B + 5000,
    messages: [
      { role: 'user', created: B, text: 'hello fixture' },
      {
        role: 'assistant', created: B + 1000, completed: B + 5000, model: MODEL, finish: 'stop', cost: 0,
        tokens: { input: 100, output: 50, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        parts: [
          { kind: 'text', text: 'hi from fixture' },
          { kind: 'tool', tool: 'bash', callID: 'call_basic_1', status: 'completed', input: { command: 'echo hi' }, output: 'hi\n' },
        ],
      },
    ],
  },
  {
    // 多步 agent loop：TTFT / decode / TPS 口径基准
    id: 'ses_ocfix_multi',
    title: 'Fixture Multi-step Session',
    created: M,
    updated: M + 5700,
    messages: [
      { role: 'user', created: M, text: 'run three steps' },
      ...STEPS.map((s) => ({
        role: 'assistant' as const, created: s.created, completed: s.completed, model: MODEL, finish: 'tool-calls', cost: 0,
        tokens: { input: s.input, output: s.output, reasoning: s.reasoning, cacheRead: 0, cacheWrite: 0 },
        parts: [
          { kind: 'reasoning' as const, text: 'think', start: s.start, end: s.end },
          { kind: 'tool' as const, tool: 'bash', callID: `call_multi_${s.created}`, status: 'completed', input: {}, output: 'ok', start: s.end, end: s.completed },
        ],
      })),
    ],
  },
  {
    // edit / write diff + bash 信号 + 硬失败 + soft 失败工具
    id: 'ses_ocfix_edit',
    title: 'Fixture Edit Session',
    created: T.edit,
    updated: T.edit + 9000,
    messages: [
      { role: 'user', created: T.edit, text: 'edit the file' },
      {
        role: 'assistant', created: T.edit + 1000, completed: T.edit + 9000, model: MODEL, finish: 'stop', cost: 0,
        tokens: { input: 2000, output: 200, reasoning: 50, cacheRead: 1000, cacheWrite: 0 },
        parts: [
          { kind: 'reasoning', text: 'plan edits', start: T.edit + 1200, end: T.edit + 2000 },
          {
            kind: 'tool', tool: 'edit', callID: 'call_edit_1', status: 'completed',
            input: { filePath: '/tmp/acs-ocfixture/src/edit.ts' },
            output: 'Edit applied successfully.',
            filediff: { path: '/tmp/acs-ocfixture/src/edit.ts', additions: 3, deletions: 1 },
            diff: EDIT_DIFF,
            start: T.edit + 2100, end: T.edit + 2500,
          },
          {
            kind: 'tool', tool: 'write', callID: 'call_write_1', status: 'completed',
            input: { filePath: '/tmp/acs-ocfixture/docs/note.md', content: 'l1\nl2\nl3\n' },
            output: 'Wrote file successfully.',
            start: T.edit + 2600, end: T.edit + 3000,
          },
          {
            kind: 'tool', tool: 'bash', callID: 'call_bash_git', status: 'completed',
            input: { command: 'git status --short' }, output: ' M src/edit.ts', start: T.edit + 3100, end: T.edit + 3300,
          },
          {
            kind: 'tool', tool: 'bash', callID: 'call_bash_fail', status: 'error',
            input: { command: 'bunx tsc --noEmit' },
            error: 'TS2304: Cannot find name `x`.', output: '', start: T.edit + 3400, end: T.edit + 3600,
          },
          {
            kind: 'tool', tool: 'bash', callID: 'call_bash_soft', status: 'error',
            input: { command: 'rg foo' },
            error: 'Tool execution aborted', output: '', start: T.edit + 3700, end: T.edit + 3800,
          },
        ],
      },
    ],
  },
  {
    // 父会话：task tool 带 metadata.sessionId → 子会话 spawn_group_id
    id: 'ses_ocfix_spawn_parent',
    title: 'Fixture Spawn Parent',
    created: T.spawn,
    updated: T.spawn + 4000,
    messages: [
      { role: 'user', created: T.spawn, text: 'spawn a subagent' },
      {
        role: 'assistant', created: T.spawn + 1000, completed: T.spawn + 4000, model: MODEL, finish: 'stop', cost: 0,
        tokens: { input: 500, output: 30, reasoning: 10, cacheRead: 0, cacheWrite: 0 },
        parts: [{
          kind: 'tool', tool: 'task', callID: 'call_task_1', status: 'completed',
          input: { description: 'sub task', prompt: 'do it' },
          output: 'done',
          start: T.spawn + 1500, end: T.spawn + 3000,
          metadataSessionId: 'ses_ocfix_spawn_child',
        }],
      },
    ],
  },
  {
    id: 'ses_ocfix_spawn_child',
    title: 'Fixture Spawn Child',
    parentId: 'ses_ocfix_spawn_parent',
    created: T.spawn + 1500,
    updated: T.spawn + 3200,
    messages: [
      { role: 'user', created: T.spawn + 1500, text: 'do it' },
      {
        role: 'assistant', created: T.spawn + 1700, completed: T.spawn + 3200, model: MODEL, finish: 'stop', cost: 0,
        tokens: { input: 120, output: 20, reasoning: 5, cacheRead: 0, cacheWrite: 0 },
        parts: [{ kind: 'text', text: 'sub agent done' }],
      },
    ],
  },
  {
    // compaction：v1 = user 触发 + assistant 摘要；v2 = 单行 compaction
    id: 'ses_ocfix_comp',
    title: 'Fixture Compaction Session',
    created: T.comp,
    updated: T.comp + 6000,
    messages: [
      { role: 'user', created: T.comp, text: 'compact please' },
      {
        role: 'assistant', created: T.comp + 500, completed: T.comp + 2000, model: MODEL, finish: 'stop', cost: 0,
        tokens: { input: 300, output: 40, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        parts: [{ kind: 'text', text: 'ok' }],
      },
      { role: 'user', created: T.comp + 3000, parts: [{ kind: 'compaction', auto: false, tailStartId: 'msg_ocfix_comp_0' }] },
      {
        role: 'assistant', created: T.comp + 3100, completed: T.comp + 6000, model: MODEL, finish: 'stop', cost: 0,
        tokens: { input: 400, output: 60, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        compactionSummary: { summary: '## Objective\n- fixture compaction summary', reason: 'manual' },
      },
    ],
  },
  {
    // 中断（v1: aborted error；v2: aborted error + idle outcome=interrupted）
    id: 'ses_ocfix_abort',
    title: 'Fixture Abort Session',
    created: T.abort,
    updated: T.abort + 2000,
    idleOutcome: 'interrupted',
    messages: [
      { role: 'user', created: T.abort, text: 'do something long' },
      {
        role: 'assistant', created: T.abort + 800, completed: T.abort + 2000, model: MODEL, finish: 'stop', cost: 0,
        tokens: { input: 800, output: 10, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        error: { name: 'MessageAbortedError', message: 'Aborted' },
        parts: [{ kind: 'text', text: '' }],
      },
    ],
  },
  {
    // 跨天：user_messages_by_day / usage_by_day / span_days
    id: 'ses_ocfix_days',
    title: 'Fixture Multi-day Session',
    created: T.days,
    updated: T.days + 2 * D,
    messages: [
      { role: 'user', created: T.days, text: 'day one prompt' },
      {
        role: 'assistant', created: T.days + 1000, completed: T.days + 3000, model: MODEL, finish: 'stop', cost: 0,
        tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        parts: [{ kind: 'text', text: 'day one answer' }],
      },
      { role: 'user', created: T.days + D, text: 'day two prompt\n\n<system-reminder>injected block</system-reminder>' },
      {
        role: 'assistant', created: T.days + D + 1000, completed: T.days + D + 3000, model: MODEL, finish: 'stop', cost: 0,
        tokens: { input: 150, output: 20, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        parts: [{ kind: 'text', text: 'day two answer' }],
      },
      { role: 'user', created: T.days + 2 * D, text: 'day three prompt' },
    ],
  },
];

/** v2 独有：验证 idle outcome 覆盖（v1 无对应行） */
export const V2_ONLY_SESSIONS: LSession[] = [
  {
    id: 'ses_ocfix_v2_idle',
    title: 'Fixture V2 Idle Session',
    created: T.comp + H,
    updated: T.comp + H + 1000,
    idleOutcome: 'succeeded',
    messages: [
      { role: 'user', created: T.comp + H, text: 'no reply yet' },
    ],
  },
  {
    // 真机回归：subagent 会话 time_updated 冻结在 spawn 值，跑完只写 time_idle
    id: 'ses_ocfix_v2_idle_late',
    title: 'Fixture V2 Idle Late Session',
    created: T.comp + 2 * H,
    updated: T.comp + 2 * H + 1000,
    idleOutcome: 'succeeded',
    idleAt: T.comp + 2 * H + 30 * 60_000,
    messages: [
      { role: 'user', created: T.comp + 2 * H, text: 'subagent task' },
      {
        role: 'assistant', created: T.comp + 2 * H + 500, completed: T.comp + 2 * H + 1000, model: MODEL, finish: 'stop', cost: 0,
        tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        parts: [{ kind: 'text', text: 'done' }],
      },
    ],
  },
  {
    // 2026-09-22 起 opencode 只写 metadata.files[].patch（不再有 metadata.diff）：
    // 守护「edit 全是 +0/-0」回归
    id: 'ses_ocfix_v2_files',
    title: 'Fixture V2 Files Metadata Session',
    created: T.comp + 3 * H,
    updated: T.comp + 3 * H + 2000,
    messages: [
      { role: 'user', created: T.comp + 3 * H, text: 'rename models' },
      {
        role: 'assistant', created: T.comp + 3 * H + 500, completed: T.comp + 3 * H + 2000, model: MODEL, finish: 'stop', cost: 0,
        tokens: { input: 200, output: 20, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        parts: [
          {
            kind: 'tool', tool: 'edit', callID: 'call_files_1', status: 'completed',
            input: { path: '/tmp/acs-ocfixture/src/files1.ts' },
            output: 'Edit applied successfully.',
            filesPatch: [{ file: '/tmp/acs-ocfixture/src/files1.ts', patch: EDIT_DIFF }],
            start: T.comp + 3 * H + 600, end: T.comp + 3 * H + 900,
          },
          {
            kind: 'tool', tool: 'edit', callID: 'call_files_2', status: 'completed',
            input: { path: '/tmp/acs-ocfixture/src/files2.ts' },
            output: 'Edit applied successfully.',
            filesPatch: [{
              file: '/tmp/acs-ocfixture/src/files2.ts',
              patch: [
                'Index: /tmp/acs-ocfixture/src/files2.ts',
                '--- /tmp/acs-ocfixture/src/files2.ts',
                '+++ /tmp/acs-ocfixture/src/files2.ts',
                '@@ -1,2 +1,2 @@',
                '-const name = "old";',
                '+const name = "new";',
              ].join('\n'),
            }],
            start: T.comp + 3 * H + 1000, end: T.comp + 3 * H + 1300,
          },
          {
            kind: 'tool', tool: 'write', callID: 'call_files_write', status: 'completed',
            input: { filePath: '/tmp/acs-ocfixture/docs/files-note.md', content: 'a\nb\n' },
            output: 'Wrote file successfully.',
            start: T.comp + 3 * H + 1400, end: T.comp + 3 * H + 1600,
          },
        ],
      },
    ],
  },
];

// ==================== 建库：v1 三表 ====================

const rid = (i: number, j: number) => `msg_ocfix_${i}_${j}`;

function createProjectV1(db: Database) {
  db.prepare(
    `INSERT INTO project (id, worktree, vcs, name, time_created, time_updated, sandboxes)
     VALUES (?, ?, 'git', ?, ?, ?, '[]')`,
  ).run(FIX_PROJECT.id, FIX_PROJECT.worktree, FIX_PROJECT.name, NOW - 90 * D, NOW);
}

function v1MessageData(session: LSession, msg: LMessage) {
  if (msg.role === 'assistant') {
    return {
      role: 'assistant',
      time: { created: msg.created, ...(msg.completed ? { completed: msg.completed } : {}) },
      agent: msg.compactionSummary ? 'compaction' : 'build',
      ...(msg.compactionSummary ? { mode: 'compaction', summary: true } : {}),
      model: msg.model,
      modelID: msg.model?.modelID,
      providerID: msg.model?.providerID,
      finish: msg.finish,
      cost: msg.cost ?? 0,
      tokens: msg.tokens
        ? {
          total: msg.tokens.input + msg.tokens.output + (msg.tokens.reasoning || 0)
            + (msg.tokens.cacheRead || 0) + (msg.tokens.cacheWrite || 0),
          input: msg.tokens.input,
          output: msg.tokens.output,
          reasoning: msg.tokens.reasoning || 0,
          cache: { read: msg.tokens.cacheRead || 0, write: msg.tokens.cacheWrite || 0 },
        }
        : undefined,
      ...(msg.error ? { error: { name: msg.error.name, data: { message: msg.error.message } } } : {}),
    };
  }
  return {
    role: msg.role,
    time: { created: msg.created, ...(msg.completed ? { completed: msg.completed } : {}) },
    agent: 'build',
    model: MODEL,
  };
}

/**
 * fixture 专用建库：一次性临时库关闭同步落盘，并把全部 DDL/INSERT 收进单个事务。
 * Windows 上每条自动提交 INSERT 都要创建/删除 -journal 并 fsync，4 个库 ~600 条
 * 可拖到 10s+，撞上 bun test 的 beforeAll hook 超时。
 */
function openFixtureDb(dbPath: string): Database {
  const db = new Database(dbPath, { create: true });
  db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = OFF; BEGIN;');
  return db;
}

function closeFixtureDb(db: Database): void {
  db.exec('COMMIT');
  db.close();
}

function createV1Db(root: string): string {
  const dbPath = path.join(root, 'opencode.db');
  const db = openFixtureDb(dbPath);
  db.exec(`
    CREATE TABLE project (
      id TEXT PRIMARY KEY, worktree TEXT, vcs TEXT, name TEXT, icon_url TEXT, icon_color TEXT,
      time_created INTEGER, time_updated INTEGER, time_initialized INTEGER, sandboxes TEXT, commands TEXT, icon_url_override TEXT
    );
    CREATE TABLE session (
      id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, slug TEXT, directory TEXT, title TEXT, version TEXT,
      share_url TEXT, summary_additions INTEGER, summary_deletions INTEGER, summary_files INTEGER, summary_diffs TEXT,
      revert TEXT, permission TEXT, time_created INTEGER, time_updated INTEGER, time_compacting INTEGER,
      time_archived INTEGER, workspace_id TEXT
    );
    CREATE TABLE message (
      id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT
    );
    CREATE TABLE part (
      id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT
    );
  `);
  createProjectV1(db);

  const insertSession = db.prepare(
    `INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated,
      summary_additions, summary_deletions, summary_files)
     VALUES (?, ?, ?, ?, ?, ?, '1.0.0-test', ?, ?, 0, 0, 0)`,
  );
  const insertMessage = db.prepare(
    'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)',
  );
  const insertPart = db.prepare(
    'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)',
  );

  SHARED_SESSIONS.forEach((session, i) => {
    insertSession.run(session.id, FIX_PROJECT.id, session.parentId ?? null, `${session.id}-slug`, FIX_DIR,
      session.title, session.created, session.updated);
    session.messages.forEach((msg, j) => {
      const mid = rid(i, j);
      insertMessage.run(mid, session.id, msg.created, msg.completed ?? msg.created, JSON.stringify(v1MessageData(session, msg)));
      const parts = msg.role === 'assistant' && msg.compactionSummary
        ? [{ kind: 'text' as const, text: msg.compactionSummary.summary }]
        : (msg.parts || (msg.text !== undefined ? [{ kind: 'text' as const, text: msg.text }] : []));
      parts.forEach((part, k) => {
        let data: Record<string, unknown>;
        let pStart = msg.created;
        let pEnd = msg.completed ?? msg.created;
        if (part.kind === 'text') {
          data = { type: 'text', text: part.text };
        } else if (part.kind === 'reasoning') {
          data = { type: 'reasoning', text: part.text, time: { start: part.start, end: part.end } };
          pStart = part.start;
          pEnd = part.end;
        } else if (part.kind === 'compaction') {
          data = { type: 'compaction', auto: part.auto, tail_start_id: part.tailStartId };
        } else {
          const metadata: Record<string, unknown> = {
            ...(part.filediff ? { filediff: part.filediff } : {}),
            ...(part.metadataSessionId ? { sessionId: part.metadataSessionId } : {}),
          };
          data = {
            type: 'tool', tool: part.tool, callID: part.callID,
            state: {
              status: part.status || 'completed',
              input: part.input || {},
              ...(part.output !== undefined ? { output: part.output } : {}),
              ...(part.error ? { error: part.error } : {}),
              ...(Object.keys(metadata).length ? { metadata } : {}),
            },
          };
          pStart = part.start ?? msg.created;
          pEnd = part.end ?? (msg.completed ?? msg.created);
        }
        insertPart.run(`prt_ocfix_${i}_${j}_${k}`, mid, session.id, pStart, pEnd, JSON.stringify(data));
      });
    });
  });

  closeFixtureDb(db);
  return dbPath;
}

// ==================== 建库：v2 两表 ====================

function v2AssistantData(msg: LMessage, sessionId: string) {
  const content = (msg.parts || []).map((p) => {
    if (p.kind === 'text') return { type: 'text', text: p.text };
    if (p.kind === 'reasoning') return { type: 'reasoning', text: p.text, time: { created: p.start, completed: p.end } };
    if (p.kind === 'tool') {
      const st: Record<string, unknown> = {
        status: p.status === 'error' || p.status === 'failed' ? 'error' : 'completed',
        input: p.input || {},
        content: [{ type: 'text', text: p.output || '' }],
      };
      if (p.error) st.error = { type: 'tool.error', message: p.error };
      if (p.diff) st.metadata = { diagnostics: {}, diff: p.diff };
      if (p.filesPatch) st.metadata = { files: p.filesPatch, truncated: false };
      return {
        type: 'tool', name: p.tool, id: p.callID, state: st,
        time: { created: p.start ?? msg.created, completed: p.end ?? (msg.completed ?? msg.created) },
      };
    }
    // compaction trigger 在 v2 里不是 assistant content
    return { type: 'text', text: '' };
  });
  if (msg.parts?.some((p) => p.kind === 'tool' && p.tool === 'task')) {
    // task 工具的 child session id 在 state.metadata（v1 走 output 文本里的 <task id=…>）
    const task = msg.parts.find((p) => p.kind === 'tool' && p.tool === 'task') as Extract<LPart, { kind: 'tool' }>;
    const idx = content.findIndex((c: any) => c.type === 'tool' && c.name === 'task');
    (content[idx] as any).state.metadata = {
      parentSessionId: sessionId,
      sessionId: task.metadataSessionId,
      truncated: false,
    };
  }
  return {
    agent: msg.compactionSummary ? 'compaction' : 'build',
    model: { providerID: msg.model?.providerID, id: msg.model?.modelID, variant: 'default' },
    content,
    ...(msg.finish ? { finish: msg.finish } : {}),
    cost: msg.cost ?? 0,
    ...(msg.tokens
      ? {
        tokens: {
          input: msg.tokens.input,
          output: msg.tokens.output,
          reasoning: msg.tokens.reasoning || 0,
          cache: { read: msg.tokens.cacheRead || 0, write: msg.tokens.cacheWrite || 0 },
        },
      }
      : {}),
    time: { created: msg.created, completed: msg.completed ?? msg.created },
    ...(msg.error ? { error: { type: msg.error.name === 'MessageAbortedError' ? 'aborted' : 'provider.error', message: msg.error.message } } : {}),
  };
}

function createV2Db(root: string, sessions: LSession[], splitParts = false): string {
  const dbPath = path.join(root, 'opencode.db');
  const db = openFixtureDb(dbPath);
  db.exec(`
    CREATE TABLE project (
      id TEXT PRIMARY KEY, worktree TEXT, vcs TEXT, name TEXT, time_created INTEGER, time_updated INTEGER, sandboxes TEXT
    );
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, project_id TEXT, workspace_id TEXT, parent_id TEXT, fork_session_id TEXT, fork_boundary INTEGER,
      slug TEXT, directory TEXT, path TEXT, title TEXT, version TEXT, share_url TEXT,
      summary_additions INTEGER, summary_deletions INTEGER, summary_files INTEGER, summary_diffs TEXT,
      metadata TEXT, cost REAL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER,
      tokens_cache_read INTEGER, tokens_cache_write INTEGER, revert TEXT, permission TEXT, agent TEXT, model TEXT,
      time_created INTEGER, time_updated INTEGER, time_compacting INTEGER, time_archived INTEGER, time_suspended INTEGER,
      resume_attempts INTEGER, time_idle INTEGER, time_viewed INTEGER, idle_outcome TEXT
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL
    );
    CREATE INDEX sm_session_type_seq ON session_message (session_id, type, seq);
    ${splitParts ? `CREATE TABLE session_part (
      message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL,
      call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (message_id, ordinal)
    );` : ''}
  `);
  createProjectV1Like(db);

  const insertSession = db.prepare(
    `INSERT INTO session_v2 (id, project_id, workspace_id, parent_id, slug, directory, path, title, version,
      summary_additions, summary_deletions, summary_files, cost, tokens_input, tokens_output, tokens_reasoning,
      tokens_cache_read, tokens_cache_write, time_created, time_updated, time_compacting, time_idle, idle_outcome)
     VALUES (?, ?, 'wrk_fixture', ?, ?, ?, ?, ?, '2.0.12-test', 0, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
  );
  const insertMsg = db.prepare(
    'INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const insertPart = splitParts
    ? db.prepare(
      'INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    : null;

  sessions.forEach((session, i) => {
    // v2 预聚合列：与逐消息求和同源（真实库存在 <5% 历史偏差，见测试报告注释）
    const agg = session.messages.reduce((acc, m) => ({
      cost: acc.cost + (m.cost || 0),
      input: acc.input + (m.tokens?.input || 0),
      output: acc.output + (m.tokens?.output || 0),
      reasoning: acc.reasoning + (m.tokens?.reasoning || 0),
      cacheRead: acc.cacheRead + (m.tokens?.cacheRead || 0),
      cacheWrite: acc.cacheWrite + (m.tokens?.cacheWrite || 0),
    }), { cost: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
    insertSession.run(
      session.id, FIX_PROJECT.id, session.parentId ?? null, `${session.id}-slug`, FIX_DIR, FIX_DIR,
      session.title, agg.cost, agg.input, agg.output, agg.reasoning, agg.cacheRead, agg.cacheWrite,
      session.created, session.updated,
      session.idleOutcome ? (session.idleAt ?? session.updated) : null, session.idleOutcome ?? null,
    );

    let seq = 0;
    for (let j = 0; j < session.messages.length; j++) {
      const msg = session.messages[j];
      const mid = rid(i, j);
      // compaction：v1 的 user 触发 + assistant 摘要 → v2 单行 compaction
      if (msg.role === 'user' && msg.parts?.some((p) => p.kind === 'compaction')) {
        const trigger = msg.parts.find((p) => p.kind === 'compaction') as Extract<LPart, { kind: 'compaction' }>;
        const summary = session.messages[j + 1];
        insertMsg.run(mid, session.id, 'compaction', seq++, msg.created, summary?.completed ?? msg.created,
          JSON.stringify({
            status: 'completed',
            reason: trigger.auto ? 'auto' : 'manual',
            summary: summary?.compactionSummary?.summary || '',
            recent: '',
            time: { created: msg.created },
          }));
        j++; // 摘要行已并入 compaction
        continue;
      }
      if (msg.role === 'user' || msg.role === 'synthetic') {
        insertMsg.run(mid, session.id, msg.role, seq++, msg.created, msg.completed ?? msg.created,
          JSON.stringify({ time: { created: msg.created }, text: msg.text || '', files: [], agents: [] }));
        continue;
      }
      if (msg.compactionSummary) continue; // 已并入 compaction 行
      const asstData = v2AssistantData(msg, session.id) as { content?: any[] };
      if (insertPart) {
        // 新版 opencode 形态：行内 content 留空，part 拆进 session_part
        const content = asstData.content || [];
        asstData.content = [];
        content.forEach((c, k) => {
          insertPart.run(
            mid, session.id, k, String(c.type || 'text'), c.id != null ? String(c.id) : null,
            Number(c.time?.created) || msg.created,
            Number(c.time?.completed) || msg.completed || msg.created,
            JSON.stringify(c),
          );
        });
      }
      insertMsg.run(mid, session.id, 'assistant', seq++, msg.created, msg.completed ?? msg.created,
        JSON.stringify(asstData));
    }
    if (session.idleOutcome) {
      const idleAt = session.idleAt ?? session.updated;
      insertMsg.run(`msg_idle_${i}`, session.id, 'idle', seq++, idleAt, idleAt,
        JSON.stringify({ time: { created: idleAt }, outcome: session.idleOutcome }));
    }
  });

  closeFixtureDb(db);
  return dbPath;
}

function createProjectV1Like(db: Database) {
  db.prepare(
    'INSERT INTO project (id, worktree, vcs, name, time_created, time_updated, sandboxes) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(FIX_PROJECT.id, FIX_PROJECT.worktree, 'git', FIX_PROJECT.name, NOW - 90 * D, NOW, '[]');
}

export type OcFixture = { dir: string; dbPath: string };

/** v1 三表 fixture（对拍基准） */
export function createOpencodeV1LogicalFixture(dir?: string): OcFixture {
  const root = dir || mkFixtureDir('acs-ocfix-v1-');
  return { dir: root, dbPath: createV1Db(root) };
}

/** v2 两表 fixture（含 v2 独有会话） */
export function createOpencodeV2Fixture(dir?: string): OcFixture {
  const root = dir || mkFixtureDir('acs-ocfix-v2-');
  return { dir: root, dbPath: createV2Db(root, [...SHARED_SESSIONS, ...V2_ONLY_SESSIONS]) };
}

/** v2 仅共享会话（与 v1 严格同数据，用于逐字段对拍） */
export function createOpencodeV2SharedFixture(dir?: string): OcFixture {
  const root = dir || mkFixtureDir('acs-ocfix-v2s-');
  return { dir: root, dbPath: createV2Db(root, SHARED_SESSIONS) };
}

/** v2.3+ 新存储形态（content[] 拆进 session_part 表，行内 content 为空） */
export function createOpencodeV2PartsFixture(dir?: string): OcFixture {
  const root = dir || mkFixtureDir('acs-ocfix-v2p-');
  return { dir: root, dbPath: createV2Db(root, SHARED_SESSIONS, true) };
}

export const SHARED_SESSION_IDS = SHARED_SESSIONS.map((s) => s.id);
export const SPAWN_PARENT_ID = 'ses_ocfix_spawn_parent';
export const SPAWN_CHILD_ID = 'ses_ocfix_spawn_child';
export const COMPACT_SESSION_ID = 'ses_ocfix_comp';
export const MULTI_SESSION_ID = 'ses_ocfix_multi';
export const BASIC_SESSION_ID = 'ses_ocfix_basic';
export const EDIT_SESSION_ID = 'ses_ocfix_edit';
export const ABORT_SESSION_ID = 'ses_ocfix_abort';
export const V2_IDLE_SESSION_ID = 'ses_ocfix_v2_idle';
export const V2_FILES_SESSION_ID = 'ses_ocfix_v2_files';
