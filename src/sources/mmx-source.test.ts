/**
 * mmx source: cwd/project 取值
 * - runtime-state.sqlite 的 project_workspace_dir / workspace_dir 优先
 * - 新版 agent-context 已不含 YOUR WORKSPACE DIRECTORY，缺 sqlite 时才回退注入串
 */
import { describe, expect, test, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  listMmxCodeSessions,
  loadMmxSessionMetaMap,
  loadMmxAssistantTimingMap,
  resolveMmxRuntimeDbPath,
} from './mmx-code';
import { convertMmxMessages, convertMmxSession } from './mmx-source';
import { closeSqliteDb } from '../lib/sqlite';

const SQLITE_INSTANCE = 'mmx-runtime-state';
const ENV_KEYS = ['MMX_SESSIONS_DIR', 'MMX_RUNTIME_DB', 'MINIMAX_DATA_DIR'] as const;
const savedEnv: Record<string, string | undefined> = {};
const tmpRoots: string[] = [];

function setEnv(patch: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

/** Windows 下 sqlite 句柄释放有延迟，删临时目录做有限重试 + 主动 GC */
function rmTmpDir(dir: string): void {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (e: any) {
      const busy = e?.code === 'EBUSY' || e?.code === 'EPERM' || e?.code === 'ENOTEMPTY';
      if (!busy || attempt === 5) throw e;
      Bun.gc?.(true);
      Bun.sleepSync(50 * (attempt + 1));
    }
  }
}

afterEach(() => {
  closeSqliteDb(SQLITE_INSTANCE);
  for (const k of ENV_KEYS) {
    const v = savedEnv[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
  for (const dir of tmpRoots.splice(0)) rmTmpDir(dir);
});

const SESSION_ID = 'mvs_aaaabbbbccccddddeeeeffff00001111';

/** 写一个最小 mmx session 目录；injectedWorkspace 控制旧版 agent-context 注入串 */
function writeSession(root: string, injectedWorkspace?: string): void {
  const sessionsRoot = path.join(root, 'v2', 'sessions');
  const dirName = `12-00-00-000-session_${Buffer.from(SESSION_ID).toString('base64').replace(/=+$/, '')}`;
  const sessDir = path.join(sessionsRoot, '2026', '10', '01', dirName);
  fs.mkdirSync(sessDir, { recursive: true });
  const messagesPath = path.join(sessDir, 'messages.jsonl');
  fs.writeFileSync(path.join(sessDir, 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    sessionId: SESSION_ID,
    createdAtMs: 1000,
    updatedAtMs: 2000,
    paths: { messages: messagesPath },
  }));
  // 新版 (260930+) agent-context 收窄字段，无 workspace 注入
  const injected = [
    '<system-reminder>',
    '<agent-context>',
    '  agent: Mavis',
    `  YOUR SESSION ID: ${SESSION_ID}`,
    ...(injectedWorkspace ? [`  YOUR WORKSPACE DIRECTORY: ${injectedWorkspace}`] : []),
    '</agent-context>',
    '</system-reminder>',
    '',
  ].join('\n');
  const prompt = 'hello mmx';
  const lines = [
    {
      message_id: 'u1',
      turn_id: 't1',
      message: {
        role: 'user',
        content: [{ type: 'text', text: injected + prompt }],
        timestamp: 1000,
        canonicalTextRange: { startOffset: injected.length, endOffset: injected.length + prompt.length },
      },
    },
    {
      message_id: 'a1',
      turn_id: 't1',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'ok' }],
        api: 'anthropic-messages',
        provider: 'minimax',
        model: 'MiniMax-M3',
        usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12 },
        stopReason: 'stop',
        timestamp: 2000,
      },
    },
  ];
  fs.writeFileSync(messagesPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

/** 写最小 runtime-state.sqlite（只建被测列） */
function writeRuntimeDb(root: string, row: {
  workspaceDir?: string;
  projectWorkspaceDir?: string;
  isDefault?: boolean;
  projectId?: number;
  title?: string;
  parentSessionId?: string;
  agentName?: string;
  sessionKind?: string;
  status?: string;
}): string {
  const dbPath = path.join(root, 'v2', 'sqlite', 'runtime-state.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath, { create: true });
  db.run('create table local_runtime_sessions (session_id text, workspace_dir text, project_workspace_dir text, is_default_workspace integer, project_id integer, title text, status text, archived integer, parent_session_id text, agent_name text, session_kind text)');
  db.run('insert into local_runtime_sessions values (?,?,?,?,?,?,?,?,?,?,?)', [
    SESSION_ID,
    row.workspaceDir ?? null,
    row.projectWorkspaceDir ?? null,
    row.isDefault ? 1 : 0,
    row.projectId ?? null,
    row.title ?? null,
    row.status ?? 'idle',
    0,
    row.parentSessionId ?? null,
    row.agentName ?? null,
    row.sessionKind ?? null,
  ]);
  db.close();
  return dbPath;
}

/** 追加 assistant timing 行（模拟 runtime 落盘的 decode/request duration） */
function appendTimingRows(root: string, rows: Array<{
  sessionId: string;
  canonicalId?: string | null;
  msgId: string;
  decodeMs: number;
  requestMs?: number;
}>): void {
  const dbPath = path.join(root, 'v2', 'sqlite', 'runtime-state.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath, { create: true });
  db.run('create table if not exists local_runtime_message_rows (id integer primary key autoincrement, session_id text, role text, data_json text)');
  for (const r of rows) {
    db.run('insert into local_runtime_message_rows (session_id, role, data_json) values (?,?,?)', [
      r.sessionId,
      'assistant',
      JSON.stringify({
        canonical_message_id: r.canonicalId ?? null,
        msg_id: r.msgId,
        usage: {
          decode_duration_ms: r.decodeMs,
          request_duration_ms: r.requestMs,
          output_tokens: 2,
        },
      }),
    ]);
  }
  db.close();
}

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-mmx-meta-'));
  tmpRoots.push(root);
  return root;
}

describe('mmx source cwd/project', () => {
  test('runtime db path 与 sessions 根同源', () => {
    setEnv({ MMX_SESSIONS_DIR: '/tmp/x/v2/sessions', MMX_RUNTIME_DB: undefined });
    expect(resolveMmxRuntimeDbPath()).toBe(
      path.join(path.dirname(path.resolve('/tmp/x/v2/sessions')), 'sqlite', 'runtime-state.sqlite'),
    );
    setEnv({ MMX_RUNTIME_DB: '/tmp/custom/state.sqlite' });
    expect(resolveMmxRuntimeDbPath()).toBe(path.resolve('/tmp/custom/state.sqlite'));
  });

  test('sqlite project_workspace_dir 作为 project（新版无 agent-context 注入）', async () => {
    const root = makeRoot();
    writeSession(root);
    writeRuntimeDb(root, {
      workspaceDir: '/Users/x/docs',
      projectWorkspaceDir: '/Users/x/docs',
      projectId: 1,
      title: '对比两个视频插件',
    });
    setEnv({ MMX_SESSIONS_DIR: path.join(root, 'v2', 'sessions'), MMX_RUNTIME_DB: undefined });
    const meta = await loadMmxSessionMetaMap();
    expect(meta.get(SESSION_ID)?.projectId).toBe('1');
    expect(meta.get(SESSION_ID)?.title).toBe('对比两个视频插件');

    const list = await listMmxCodeSessions();
    expect(list[0].cwd).toBe('/Users/x/docs');
    const info = await convertMmxSession(list[0]);
    expect(info.project_id).toBe('/Users/x/docs');
    expect(info.project_name).toBe('docs');
    expect(info.directory).toBe('/Users/x/docs');
  });

  test('project_workspace_dir 优先于 workspace_dir（default 项目为临时 workspace）', async () => {
    const root = makeRoot();
    writeSession(root);
    writeRuntimeDb(root, {
      workspaceDir: '/Users/x/.minimax/sessions/mvs_aaaabbbbccccddddeeeeffff00001111/workspace',
      projectWorkspaceDir: '/Users/x/.minimax/sessions/mvs_aaaabbbbccccddddeeeeffff00001111/workspace',
      isDefault: true,
      projectId: 7,
    });
    setEnv({ MMX_SESSIONS_DIR: path.join(root, 'v2', 'sessions'), MMX_RUNTIME_DB: undefined });
    const list = await listMmxCodeSessions();
    expect(list[0].cwd).toBe('/Users/x/.minimax/sessions/mvs_aaaabbbbccccddddeeeeffff00001111/workspace');
    const info = await convertMmxSession(list[0]);
    expect(info.project_name).toBe('workspace');
  });

  test('缺 sqlite 时回退 agent-context 注入串（老 session）', async () => {
    const root = makeRoot();
    writeSession(root, '/Users/x/legacy-proj');
    setEnv({ MMX_SESSIONS_DIR: path.join(root, 'v2', 'sessions'), MMX_RUNTIME_DB: undefined });
    const list = await listMmxCodeSessions();
    // list 不预读 messages，cwd 由 convert 阶段从注入串提取
    expect(list[0].cwd).toBeUndefined();
    const info = await convertMmxSession(list[0]);
    expect(info.project_name).toBe('legacy-proj');
  });

  test('两条来源都缺时 project 回退 session 目录（保持旧行为）', async () => {
    const root = makeRoot();
    writeSession(root);
    setEnv({ MMX_SESSIONS_DIR: path.join(root, 'v2', 'sessions'), MMX_RUNTIME_DB: undefined });
    const list = await listMmxCodeSessions();
    expect(list[0].cwd).toBeUndefined();
    const info = await convertMmxSession(list[0]);
    expect(info.project_id).toBe(list[0].sessionDir);
  });

  test('dirtyMark 含 cwd（project 变化可触发缓存重算）', async () => {
    const root = makeRoot();
    writeSession(root);
    setEnv({ MMX_SESSIONS_DIR: path.join(root, 'v2', 'sessions'), MMX_RUNTIME_DB: undefined });
    const before = (await listMmxCodeSessions())[0].dirtyMark;
    expect(before).not.toContain('/Users/x/docs');
    writeRuntimeDb(root, { workspaceDir: '/Users/x/docs', projectWorkspaceDir: '/Users/x/docs' });
    const after = (await listMmxCodeSessions())[0].dirtyMark;
    expect(after).toContain('/Users/x/docs');
    expect(after).not.toBe(before);
  });

  test('runtime sqlite title 优先于首条 user text，缺省回退原逻辑', async () => {
    const root = makeRoot();
    writeSession(root);
    writeRuntimeDb(root, { title: '回填 X 稿 frontmatter 01-08' });
    setEnv({ MMX_SESSIONS_DIR: path.join(root, 'v2', 'sessions'), MMX_RUNTIME_DB: undefined });
    const list = await listMmxCodeSessions();
    expect(list[0].title).toBe('回填 X 稿 frontmatter 01-08');
    expect(list[0].dirtyMark).toContain('回填 X 稿 frontmatter 01-08');
    const info = await convertMmxSession(list[0]);
    expect(info.title).toBe('回填 X 稿 frontmatter 01-08');
    expect(info.source_title).toBe('回填 X 稿 frontmatter 01-08');
  });

  test('runtime sqlite parent_session_id → parent_id 绑定父会话（subagent 聚合）', async () => {
    const root = makeRoot();
    writeSession(root);
    writeRuntimeDb(root, {
      workspaceDir: '/Users/x/docs',
      parentSessionId: 'mvs_parent_0001',
      agentName: 'worker',
      sessionKind: 'task',
    });
    setEnv({ MMX_SESSIONS_DIR: path.join(root, 'v2', 'sessions'), MMX_RUNTIME_DB: undefined });
    const meta = await loadMmxSessionMetaMap();
    expect(meta.get(SESSION_ID)?.parentSessionId).toBe('mvs_parent_0001');
    expect(meta.get(SESSION_ID)?.agentName).toBe('worker');
    expect(meta.get(SESSION_ID)?.sessionKind).toBe('task');
    const list = await listMmxCodeSessions();
    expect(list[0].parentSessionId).toBe('mvs_parent_0001');
    expect(list[0].dirtyMark).toContain('mvs_parent_0001');
    const info = await convertMmxSession(list[0]);
    expect(info.parent_id).toBe('mvs_parent_0001');
  });

  test('runtime sqlite timing → avg_tps / avg_latency_ms / avg_prefill_tps', async () => {
    const root = makeRoot();
    writeSession(root);
    writeRuntimeDb(root, {});
    setEnv({ MMX_SESSIONS_DIR: path.join(root, 'v2', 'sessions'), MMX_RUNTIME_DB: undefined });
    const before = (await listMmxCodeSessions())[0].dirtyMark;
    appendTimingRows(root, [
      { sessionId: SESSION_ID, canonicalId: 'a1', msgId: 'uuid-a1', decodeMs: 1000, requestMs: 1500 },
    ]);
    const after = (await listMmxCodeSessions())[0].dirtyMark;
    expect(after).not.toBe(before);
    expect(after).toContain('1:1');

    const timing = await loadMmxAssistantTimingMap([SESSION_ID]);
    expect(timing.get(SESSION_ID)?.get('a1')).toEqual({ decodeDurationMs: 1000, requestDurationMs: 1500 });
    // msg_id 兜底登记
    expect(timing.get(SESSION_ID)?.get('uuid-a1')).toBeDefined();

    const list = await listMmxCodeSessions();
    const info = await convertMmxSession(list[0]);
    // output=2 / decode=1s → tps=2；ttft=1500-1000=500ms；input=10+0 / 0.5s → prefill=20
    expect(info.avg_tps).toBe(2);
    expect(info.avg_latency_ms).toBe(500);
    expect(info.avg_prefill_tps).toBe(20);
    expect(info.assistant_tps_list).toEqual([2]);
    expect(info.latency_list).toEqual([500]);
    expect(info.prefill_tps_list).toEqual([20]);
  });

  test('无 timing 字段时不造 latency/tps（宁缺勿造）', async () => {
    const root = makeRoot();
    writeSession(root);
    writeRuntimeDb(root, { workspaceDir: '/Users/x/docs' });
    setEnv({ MMX_SESSIONS_DIR: path.join(root, 'v2', 'sessions'), MMX_RUNTIME_DB: undefined });
    const list = await listMmxCodeSessions();
    const info = await convertMmxSession(list[0]);
    expect(info.avg_tps).toBeUndefined();
    expect(info.avg_latency_ms).toBeUndefined();
    expect(info.avg_prefill_tps).toBeUndefined();
  });

  test('advisor toolResult.details 透传且不污染主模型 token 与其它工具', async () => {
    const envelopes = [
      {
        message_id: 'u1',
        turn_id: 't1',
        message: { role: 'user' as const, content: [{ type: 'text' as const, text: 'check' }], timestamp: 1000 },
      },
      {
        message_id: 'a1',
        turn_id: 't1',
        message: {
          role: 'assistant' as const,
          provider: 'minimax',
          model: 'MiniMax-M4',
          usage: { input: 100, output: 50, cacheRead: 200, cacheWrite: 0, totalTokens: 350 },
          stopReason: 'toolUse',
          timestamp: 2000,
          content: [
            { type: 'toolCall' as const, id: 'tc-read', name: 'read', arguments: { path: 'a.ts' } },
            { type: 'toolCall' as const, id: 'tc-adv', name: 'advisor', arguments: {} },
          ],
        },
      },
      {
        message_id: 'r1',
        turn_id: 't1',
        message: {
          role: 'toolResult' as const,
          toolCallId: 'tc-read',
          toolName: 'read',
          details: { textFile: { path: 'a.ts', content: 'huge file content' } },
          isError: false,
          timestamp: 2100,
          content: [{ type: 'text' as const, text: 'file ok' }],
        },
      },
      {
        message_id: 'r2',
        turn_id: 't1',
        message: {
          role: 'toolResult' as const,
          toolCallId: 'tc-adv',
          toolName: 'advisor',
          details: {
            providerId: 'minimax',
            modelId: 'MiniMax-M4',
            durationMs: 27991,
            inputTokens: 30905,
            outputTokens: 2472,
            outcome: 'advice',
          },
          isError: false,
          timestamp: 57753,
          content: [{ type: 'text' as const, text: 'advice body' }],
        },
      },
    ];

    const { messages } = convertMmxMessages(SESSION_ID, envelopes);
    const asstParts = messages[1].parts as any[];
    expect(asstParts[0].state.metadata).toBeUndefined();
    expect(asstParts[1].state.metadata?.advisor).toEqual({
      providerId: 'minimax',
      modelId: 'MiniMax-M4',
      durationMs: 27991,
      inputTokens: 30905,
      outputTokens: 2472,
      outcome: 'advice',
    });

    const info = await convertMmxSession(
      {
        sessionId: SESSION_ID,
        sessionDir: '/tmp/fake',
        manifestPath: '/tmp/fake/manifest.json',
        messagesPath: '/tmp/fake/messages.jsonl',
        createdAt: 1000,
        updatedAt: 57753,
        dirtyMark: '0',
        mtimeMs: 57753,
        size: 100,
      },
      messages,
    );
    // 主模型 token 口径保持不变，不受 advisor 自报 30905/2472 污染
    expect(info.total_input).toBe(100);
    expect(info.total_output).toBe(50);
    expect(info.total_cache_read).toBe(200);
    expect(info.total_tokens).toBe(350);
  });

  test('runtime sqlite status 终态优先于末条 assistant stopReason（send_to_user 收尾场景）', async () => {
    // 复刻 mvs_803c0aae…: assistant stopReason=toolUse + toolResult(send_to_user) 收尾
    const tailToolUse = [
      {
        message_id: 'u1',
        turn_id: 't1',
        message: { role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }], timestamp: 1000 },
      },
      {
        message_id: 'a1',
        turn_id: 't1',
        message: {
          role: 'assistant' as const,
          provider: 'minimax',
          model: 'MiniMax-M4',
          usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12 },
          stopReason: 'toolUse',
          timestamp: 2000,
          content: [{ type: 'toolCall' as const, id: 'tc1', name: 'send_to_user', arguments: { content: 'ok' } }],
        },
      },
      {
        message_id: 'r1',
        turn_id: 't1',
        message: {
          role: 'toolResult' as const,
          toolCallId: 'tc1',
          toolName: 'send_to_user',
          isError: false,
          timestamp: 2100,
          content: [{ type: 'text' as const, text: '{"delivered":true}' }],
        },
      },
    ];
    const { messages } = convertMmxMessages(SESSION_ID, tailToolUse);
    const baseItem = {
      sessionId: SESSION_ID,
      sessionDir: '/tmp/fake',
      manifestPath: '/tmp/fake/manifest.json',
      messagesPath: '/tmp/fake/messages.jsonl',
      createdAt: 1000,
      updatedAt: 2100,
      dirtyMark: '0',
      mtimeMs: 2100,
      size: 100,
    };
    // 无 runtimeStatus（旧缓存/缺 sqlite）仍按 stopReason → in-progress
    expect((await convertMmxSession(baseItem, messages)).session_status).toBe('in-progress');
    // runtime 终态：idle→done / aborted→aborted / error→error
    expect((await convertMmxSession({ ...baseItem, runtimeStatus: 'idle' }, messages)).session_status).toBe('done');
    expect((await convertMmxSession({ ...baseItem, runtimeStatus: 'aborted' }, messages)).session_status).toBe('aborted');
    expect((await convertMmxSession({ ...baseItem, runtimeStatus: 'error' }, messages)).session_status).toBe('error');
    // 非终态（运行中）回退 stopReason
    expect((await convertMmxSession({ ...baseItem, runtimeStatus: 'started' }, messages)).session_status).toBe('in-progress');
  });

  test('sqlite status 进入 runtimeStatus 与 dirtyMark', async () => {
    const root = makeRoot();
    writeSession(root);
    writeRuntimeDb(root, { status: 'aborted' });
    setEnv({ MMX_SESSIONS_DIR: path.join(root, 'v2', 'sessions'), MMX_RUNTIME_DB: undefined });
    const list = await listMmxCodeSessions();
    expect(list[0].runtimeStatus).toBe('aborted');
    expect(list[0].dirtyMark).toContain('aborted');
  });
});
