/**
 * 各 source 最小 fixture 生成器（临时目录 + 字符串/建表，无二进制入库）
 */
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { mkFixtureDir, writeJson, writeJsonl } from './tmp';
import { encodeClaudeProjectDir } from '../claude-code';
import { encodeQoderProjectDir } from '../qoder-code';

const T0 = Date.UTC(2026, 6, 15, 12, 0, 0);

// ---------- Claude ----------
export function createClaudeFixture(dir?: string) {
  const root = dir || mkFixtureDir('acs-claude-');
  const project = '/tmp/acs-claude-proj';
  const sessionId = 'claude-sess-fixture-001';
  const projDir = path.join(root, 'projects', encodeClaudeProjectDir(project));
  const historyPath = path.join(root, 'history.jsonl');
  const sessPath = path.join(projDir, `${sessionId}.jsonl`);

  writeJsonl(historyPath, [
    {
      display: 'Claude fixture prompt',
      pastedContents: {},
      timestamp: T0,
      project,
      sessionId,
    },
  ]);

  writeJsonl(sessPath, [
    {
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      isSidechain: false,
      timestamp: new Date(T0).toISOString(),
      cwd: project,
      sessionId,
      message: { role: 'user', content: 'hello claude fixture' },
    },
    {
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      isSidechain: false,
      timestamp: new Date(T0 + 1000).toISOString(),
      cwd: project,
      sessionId,
      message: {
        id: 'msg_a1',
        role: 'assistant',
        model: 'claude-fixture',
        content: [{ type: 'text', text: 'hi' }],
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    },
  ]);

  return { root, project, sessionId, historyPath, sessPath };
}

// ---------- Codex (scan rollout, 无 state sqlite) ----------
export function createCodexFixture(dir?: string) {
  const root = dir || mkFixtureDir('acs-codex-');
  const sessionId = 'codex-sess-fixture-001';
  const rolloutDir = path.join(root, 'sessions', '2026', '07', '15');
  const rolloutPath = path.join(rolloutDir, `rollout-${sessionId}.jsonl`);
  const cwd = '/tmp/acs-codex-proj';

  writeJsonl(rolloutPath, [
    {
      timestamp: new Date(T0).toISOString(),
      type: 'session_meta',
      payload: {
        id: sessionId,
        session_id: sessionId,
        cwd,
        model_provider: 'openai',
        cli_version: '0.0-test',
        source: 'cli',
      },
    },
    {
      timestamp: new Date(T0 + 100).toISOString(),
      type: 'event_msg',
      payload: { type: 'user_message', message: 'hello codex fixture' },
    },
    {
      timestamp: new Date(T0 + 500).toISOString(),
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'hi from codex' }],
      },
    },
    {
      timestamp: new Date(T0 + 600).toISOString(),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 20,
            output_tokens: 8,
            cached_input_tokens: 0,
          },
        },
      },
    },
  ]);

  return { root, sessionId, rolloutPath, cwd };
}

// ---------- Kimi ----------
export function createKimiFixture(dir?: string) {
  const root = dir || mkFixtureDir('acs-kimi-');
  const sessionId = 'kimi-sess-fixture-001';
  const workDir = '/tmp/acs-kimi-proj';
  const sessionDir = path.join(root, 'sessions', 'wd_fixture', `session_${sessionId}`);
  const wirePath = path.join(sessionDir, 'agents', 'main', 'wire.jsonl');
  const statePath = path.join(sessionDir, 'state.json');
  const indexPath = path.join(root, 'session_index.jsonl');

  writeJson(statePath, {
    title: 'Kimi fixture',
    lastPrompt: 'hello kimi',
    createdAt: new Date(T0).toISOString(),
    updatedAt: new Date(T0 + 2000).toISOString(),
  });
  writeJsonl(indexPath, [{ sessionId, sessionDir, workDir }]);
  // 最小 wire：metadata + user 可见事件（convert 可空跑）
  writeJsonl(wirePath, [
    { type: 'metadata', protocol_version: '1.4', created_at: T0 },
    {
      type: 'config.update',
      cwd: workDir,
      modelAlias: 'fixture-model',
      time: T0,
    },
  ]);

  return { root, sessionId, sessionDir, workDir, indexPath };
}

// ---------- Grok ----------
export function createGrokFixture(dir?: string) {
  const root = dir || mkFixtureDir('acs-grok-');
  // resolveGrokSessionsRoot：basename===sessions 时原样用；否则拼 /sessions
  const sessionsRoot = path.join(root, 'sessions');
  const sessionId = '019fc000-0000-7000-8000-000000000001';
  const cwd = '/tmp/acs-grok-proj';
  const projEnc = encodeURIComponent(cwd);
  const sessDir = path.join(sessionsRoot, projEnc, sessionId);

  writeJson(path.join(sessDir, 'summary.json'), {
    info: { id: sessionId, cwd },
    session_summary: 'Grok fixture session',
    generated_title: 'Grok fixture',
    created_at: new Date(T0).toISOString(),
    updated_at: new Date(T0 + 3000).toISOString(),
    last_active_at: new Date(T0 + 3000).toISOString(),
    num_messages: 2,
    num_chat_messages: 2,
    current_model_id: 'grok-fixture',
  });
  writeJsonl(path.join(sessDir, 'updates.jsonl'), [
    {
      type: 'user_message',
      timestamp: new Date(T0).toISOString(),
      message: { text: 'hello grok' },
    },
  ]);

  return { root, sessionsRoot, sessionId, sessDir, cwd };
}

// ---------- ZCode ----------
export function createZcodeFixture(dir?: string) {
  const root = dir || mkFixtureDir('acs-zcode-');
  const dbPath = path.join(root, 'cli', 'db', 'db.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath, { create: true });
  const sessionId = 'zcode-sess-fixture-001';

  db.exec(`
    CREATE TABLE session (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      workspace_id TEXT,
      parent_id TEXT,
      slug TEXT,
      directory TEXT,
      path TEXT,
      title TEXT,
      version TEXT,
      share_url TEXT,
      summary_additions INTEGER,
      summary_deletions INTEGER,
      summary_files INTEGER,
      summary_diffs TEXT,
      revert TEXT,
      permission TEXT,
      time_created INTEGER,
      time_updated INTEGER,
      time_compacting INTEGER,
      time_archived INTEGER,
      task_type TEXT,
      title_source TEXT,
      title_message_id TEXT,
      time_title_updated INTEGER,
      trace_id TEXT
    );
    CREATE TABLE message (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      time_created INTEGER,
      time_updated INTEGER,
      data TEXT,
      sequence INTEGER
    );
    CREATE TABLE part (
      id TEXT PRIMARY KEY,
      message_id TEXT,
      session_id TEXT,
      time_created INTEGER,
      time_updated INTEGER,
      data TEXT,
      sequence INTEGER
    );
    CREATE TABLE model_usage (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      assistant_message_id TEXT,
      parent_user_message_id TEXT,
      query_source TEXT,
      provider_id TEXT,
      model_id TEXT,
      status TEXT,
      started_at INTEGER,
      first_token_at INTEGER,
      completed_at INTEGER,
      duration_ms INTEGER,
      time_to_first_token_ms INTEGER,
      finish_reason TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      reasoning_tokens INTEGER,
      cache_creation_input_tokens INTEGER,
      cache_read_input_tokens INTEGER,
      computed_total_tokens INTEGER
    );
  `);

  db.prepare(
    `INSERT INTO session (
      id, project_id, slug, directory, title, version, time_created, time_updated
    ) VALUES (?, 'proj1', 'slug1', '/tmp/zcode-proj', 'ZCode fixture', '0.1', ?, ?)`,
  ).run(sessionId, T0, T0 + 1000);

  db.prepare(
    `INSERT INTO message (id, session_id, time_created, time_updated, data, sequence)
     VALUES (?, ?, ?, ?, ?, 0)`,
  ).run(
    'zm_user',
    sessionId,
    T0,
    T0,
    JSON.stringify({
      role: 'user',
      time: { created: T0 },
      agent: 'zcode-agent',
      model: { providerID: 'zcode', modelID: 'fixture' },
    }),
  );
  db.prepare(
    `INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
     VALUES ('zp1', 'zm_user', ?, ?, ?, ?)`,
  ).run(sessionId, T0, T0, JSON.stringify({ type: 'text', text: 'hello zcode' }));

  db.close();
  return { root, dbPath, sessionId };
}

// ---------- WorkBuddy ----------
export function createWorkbuddyFixture(dir?: string) {
  const root = dir || mkFixtureDir('acs-workbuddy-');
  const dbPath = path.join(root, 'workbuddy.db');
  const sessionId = 'wb-sess-fixture-001';
  const jsonlPath = path.join(root, 'projects', 'hash1', `${sessionId}.jsonl`);

  const db = new Database(dbPath, { create: true });
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      cwd TEXT,
      user_id TEXT,
      title TEXT,
      custom_title TEXT,
      status TEXT,
      created_at INTEGER,
      updated_at INTEGER,
      deleted_at INTEGER,
      is_playground INTEGER,
      source_mode TEXT,
      is_background_automation INTEGER,
      mode TEXT,
      model TEXT,
      expert_id TEXT,
      expert_locale TEXT,
      expert_runtime_identity TEXT,
      expert_marketplace TEXT,
      permission_mode TEXT,
      last_activity_at INTEGER,
      use_sandbox_cli INTEGER,
      project_id TEXT
    );
    CREATE TABLE session_usage (
      session_id TEXT PRIMARY KEY,
      used INTEGER,
      size INTEGER,
      credit_json TEXT
    );
    CREATE TABLE workspaces (
      path TEXT
    );
  `);
  db.prepare(
    `INSERT INTO sessions (
      id, cwd, title, status, created_at, updated_at, last_activity_at, model, deleted_at
    ) VALUES (?, '/tmp/wb-proj', 'WorkBuddy fixture', 'idle', ?, ?, ?, 'fixture-model', NULL)`,
  ).run(sessionId, T0, T0 + 1000, T0 + 1000);
  db.prepare(
    `INSERT INTO session_usage (session_id, used, size, credit_json) VALUES (?, 100, 200000, '{}')`,
  ).run(sessionId);
  db.close();

  writeJsonl(jsonlPath, [
    {
      type: 'user',
      timestamp: T0,
      content: 'hello workbuddy',
    },
  ]);

  return { root, dbPath, sessionId, jsonlPath };
}

// ---------- Cursor (composerHeaders only → list) ----------
export function createCursorFixture(dir?: string) {
  const root = dir || mkFixtureDir('acs-cursor-');
  const appData = path.join(root, 'AppData');
  const cursorHome = path.join(root, 'cursor-home');
  const dbPath = path.join(appData, 'User', 'globalStorage', 'state.vscdb');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.mkdirSync(path.join(cursorHome, 'projects'), { recursive: true });

  const sessionId = 'cursor-composer-fixture-001';
  const db = new Database(dbPath, { create: true });
  db.exec(`
    CREATE TABLE composerHeaders (
      composerId TEXT PRIMARY KEY,
      workspaceId TEXT,
      createdAt INTEGER,
      lastUpdatedAt INTEGER,
      isArchived INTEGER,
      isSubagent INTEGER,
      recency INTEGER,
      value TEXT
    );
    CREATE TABLE cursorDiskKV (
      key TEXT PRIMARY KEY,
      value TEXT
    );
  `);

  const header = {
    name: 'Cursor fixture',
    subtitle: 'hello cursor',
    createdAt: T0,
    lastUpdatedAt: T0 + 2000,
    workspaceIdentifier: { fsPath: '/tmp/cursor-proj' },
  };
  db.prepare(
    `INSERT INTO composerHeaders (
      composerId, workspaceId, createdAt, lastUpdatedAt, isArchived, isSubagent, recency, value
    ) VALUES (?, 'ws1', ?, ?, 0, 0, ?, ?)`,
  ).run(sessionId, T0, T0 + 2000, T0 + 2000, JSON.stringify(header));

  // 最小 bubble：user + assistant text
  const bubbles = [
    {
      bubbleId: 'b_u1',
      type: 1,
      text: '<user_query>\nhello cursor fixture\n</user_query>',
      createdAt: new Date(T0).toISOString(),
    },
    {
      bubbleId: 'b_a1',
      type: 2,
      text: 'hi from cursor fixture',
      createdAt: new Date(T0 + 1000).toISOString(),
      modelInfo: { modelName: 'default' },
    },
  ];
  const headers = bubbles.map((b) => ({
    bubbleId: b.bubbleId,
    type: b.type,
    createdAt: b.createdAt,
  }));
  db.prepare(`INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)`).run(
    `composerData:${sessionId}`,
    JSON.stringify({
      composerId: sessionId,
      fullConversationHeadersOnly: headers,
      promptTokenBreakdown: { totalUsedTokens: 1234, maxTokens: 128000, categories: [] },
      contextUsagePercent: 1,
    }),
  );
  for (const b of bubbles) {
    db.prepare(`INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)`).run(
      `bubbleId:${sessionId}:${b.bubbleId}`,
      JSON.stringify(b),
    );
  }
  db.close();

  return { root, appData, cursorHome, dbPath, sessionId };
}

// ---------- Pi (file-based jsonl: <cwd-slug>/<ISO-ts>_<uuid>.jsonl) ----------
export function createPiFixture(dir?: string) {
  const root = dir || mkFixtureDir('acs-pi-');
  // PI_SESSIONS_DIR 直接指向 sessions 根，basename 命中即原样用
  const sessionsRoot = path.join(root, 'agent', 'sessions');
  const cwd = '/tmp/acs-pi-proj';
  const cwdSlug = '--tmp-acs-pi-proj--';
  const sessionId = 'pi-sess-fixture-001';
  const sessDir = path.join(sessionsRoot, cwdSlug);
  const jsonlPath = path.join(sessDir, '2026-09-03T02-02-57-168Z_pi-fixture-uuid.jsonl');

  fs.mkdirSync(sessDir, { recursive: true });

  const rows = [
    {
      type: 'session',
      version: 3,
      id: sessionId,
      timestamp: new Date(T0).toISOString(),
      cwd,
    },
    {
      type: 'model_change',
      id: 'pi-mc-1',
      parentId: null,
      timestamp: new Date(T0 + 50).toISOString(),
      provider: 'opencode-go',
      modelId: 'kimi-k2.6',
    },
    {
      type: 'message',
      id: 'pi-user-1',
      parentId: 'pi-mc-1',
      timestamp: new Date(T0 + 100).toISOString(),
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'hello pi fixture' }],
      },
    },
    {
      type: 'message',
      id: 'pi-asst-1',
      parentId: 'pi-user-1',
      timestamp: new Date(T0 + 1000).toISOString(),
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'simple greeting → reply hi' },
          { type: 'text', text: 'hi from pi fixture' },
          {
            type: 'toolCall',
            id: 'call_pi_001',
            name: 'read',
            arguments: { path: '/tmp/acs-pi-proj/README.md' },
          },
        ],
        api: 'openai-completions',
        provider: 'opencode-go',
        model: 'kimi-k2.6',
        usage: {
          input: 100,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          reasoning: 0,
          totalTokens: 110,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.00042 },
        },
        stopReason: 'toolUse',
        rawStopReason: 'tool_calls',
        responseId: 'pi-fixture-resp-1',
      },
    },
    {
      type: 'message',
      id: 'pi-toolres-1',
      parentId: 'pi-asst-1',
      timestamp: new Date(T0 + 1500).toISOString(),
      message: {
        role: 'toolResult',
        toolCallId: 'call_pi_001',
        toolName: 'read',
        content: [{ type: 'text', text: '# pi fixture README\n' }],
        isError: false,
        timestamp: T0 + 1500,
      },
    },
    {
      type: 'message',
      id: 'pi-asst-2',
      parentId: 'pi-toolres-1',
      timestamp: new Date(T0 + 2000).toISOString(),
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'all done' }],
        api: 'openai-completions',
        provider: 'opencode-go',
        model: 'kimi-k2.6',
        usage: {
          input: 80,
          output: 12,
          cacheRead: 120,
          cacheWrite: 0,
          reasoning: 0,
          totalTokens: 212,
          cost: {
            input: 0.0000112,
            output: 0.0000034,
            cacheRead: 0.000000336,
            cacheWrite: 0,
            total: 0.000014936,
          },
        },
        stopReason: 'stop',
        rawStopReason: 'stop',
        responseId: 'pi-fixture-resp-2',
      },
    },
    // 未知 type：容错跳过（v1 接受）
    { type: 'future_event', data: { foo: 'bar' } },
  ];

  writeJsonl(jsonlPath, rows);

  return { root, sessionsRoot, cwdSlug, sessDir, jsonlPath, cwd, sessionId };
}

// ---------- DSH (uncompressed session.v3.jsonl under cwd-slug/session-<id>/) ----------
export function createDshFixture(dir?: string) {
  const root = dir || mkFixtureDir('acs-dsh-');
  const sessionsRoot = path.join(root, 'sessions');
  const cwd = '/tmp/acs-dsh-proj';
  const sessionId = 'session-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const sessDir = path.join(sessionsRoot, '--tmp-acs-dsh-proj--', sessionId);
  const jsonlPath = path.join(sessDir, 'session.v3.jsonl');
  const t0 = T0;
  const t1 = T0 + 80;
  const t2 = T0 + 400;
  const t3 = T0 + 520;
  const t4 = T0 + 800;

  writeJsonl(jsonlPath, [
    {
      type: 'session',
      version: 3,
      id: sessionId,
      createdAt: t0,
      cwd,
      isSeeded: false,
      delegationDepth: 0,
      agentPreset: 'standard',
    },
    { type: 'model/selection', seq: 0, time: t0, data: { provider: 'minimax-cn', model: 'MiniMax-M3' } },
    { type: 'agent/inbox/spliced', seq: 1, time: t0 + 10, data: {
      target: 'next-turn', start: 0,
      inserted: [{ content: [{ type: 'text', text: 'hello dsh fixture' }], source: { kind: 'user' }, role: 'user', id: 'u-1' }],
    } },
    { type: 'turn/start', seq: 2, time: t0 + 11, data: { turn: 1 } },
    { type: 'step/start', seq: 3, time: t0 + 20, data: { turn: 1, step: 1 } },
    { type: 'user/message', seq: 4, time: t0 + 21, data: {
      content: [{ type: 'text', text: 'hello dsh fixture' }],
      source: { kind: 'user' }, role: 'user', id: 'u-1',
    } },
    { type: 'user/message', seq: 5, time: t0 + 22, data: {
      content: [{ type: 'text', text: '<system-reminder>skip me</system-reminder>' }],
      source: { kind: 'plugin', plugin: 'dsh-system-prompt' }, role: 'user', id: 'u-sys',
    } },
    { type: 'session/title', seq: 6, time: t0 + 30, data: { title: 'DSH fixture title', messageSeqs: [4] } },
    {
      type: 'assistant/message', seq: 7, time: t2, data: {
        turn: 1, step: 1,
        message: {
          role: 'assistant',
          id: 'a-1',
          content: [
            { type: 'reasoning', text: 'greet then list dir' },
            { type: 'text', text: 'hi from dsh' },
            { type: 'tool-call', id: 'call_dsh_001', name: 'bash', arguments: '{"command":"ls /tmp/acs-dsh-proj"}' },
          ],
          source: { kind: 'model', provider: 'minimax-cn', model: 'MiniMax-M3', replayState: { response: { stopReason: 'toolUse' } } },
        },
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 140, cacheReadTokens: 20 },
        stream: [
          { type: 'chunk', time: t1, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
          { type: 'text-chunks', time0: t1, dt: [40, 40], texts: ['hi ', 'from dsh'] },
        ],
      },
    },
    { type: 'tool/call', seq: 8, time: t2 + 2, data: { turn: 1, step: 1, callId: 'call_dsh_001', name: 'bash', arguments: '{"command":"ls /tmp/acs-dsh-proj"}' } },
    { type: 'tool/result', seq: 9, time: t3, data: {
      turn: 1, step: 1,
      message: {
        source: { kind: 'tool', callId: 'call_dsh_001' },
        content: [{ type: 'tool-result', toolCallId: 'call_dsh_001', content: [{ type: 'text', text: 'README.md' }], isError: false }],
        role: 'tool', id: 'tr-1',
      },
    } },
    { type: 'step/end', seq: 10, time: t3 + 1, data: { turn: 1, step: 1 } },
    { type: 'step/start', seq: 11, time: t3 + 10, data: { turn: 1, step: 2 } },
    {
      type: 'assistant/message', seq: 12, time: t4, data: {
        turn: 1, step: 2,
        message: {
          role: 'assistant', id: 'a-2',
          content: [{ type: 'text', text: 'listed the dir' }],
          source: { kind: 'model', provider: 'minimax-cn', model: 'MiniMax-M3', replayState: { response: { stopReason: 'stop' } } },
        },
        usage: { inputTokens: 40, outputTokens: 8, totalTokens: 168, cacheReadTokens: 120 },
        stream: [
          { type: 'chunk', time: t4 - 100, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
          { type: 'text-chunks', time0: t4 - 100, dt: [50], texts: ['listed the dir'] },
        ],
      },
    },
    { type: 'step/end', seq: 13, time: t4 + 1, data: { turn: 1, step: 2 } },
    { type: 'turn/end', seq: 14, time: t4 + 2, data: { turn: 1, reason: { kind: 'completed' } } },
  ]);

  return { root, sessionsRoot, sessDir, jsonlPath, cwd, sessionId };
}

// ---------- MiniMax Code (mmx) ----------
/**
 * v2/sessions/<YYYY>/<MM>/<DD>/<HH-mm-ss-SSS>-session_<b64>/ 最小 fixture。
 * 覆盖：canonicalTextRange 剪注入、agent-context 取 cwd、toolCall→toolResult 配对、toolUse→stop 状态流转。
 */
export function createMmxFixture(dir?: string) {
  const root = dir || mkFixtureDir('acs-mmx-');
  const sessionsRoot = path.join(root, 'v2', 'sessions');
  const cwd = '/tmp/acs-mmx-proj';
  const sessionId = 'mvs_11112222333344445555666677778888';
  const t0 = T0;
  const t1 = T0 + 20;
  const t2 = T0 + 60;
  const t3 = T0 + 100;

  const dirName = `12-00-00-000-session_${Buffer.from(sessionId).toString('base64').replace(/=+$/, '')}`;
  const sessDir = path.join(sessionsRoot, '2026', '07', '15', dirName);
  const messagesPath = path.join(sessDir, 'messages.jsonl');
  const manifestPath = path.join(sessDir, 'manifest.json');

  const injected = [
    '<system-reminder>',
    '<agent-context>',
    '  agent: Mavis',
    `  YOUR WORKSPACE DIRECTORY: ${cwd}`,
    '</agent-context>',
    '</system-reminder>',
    '',
  ].join('\n');
  const realPrompt = 'hello mmx fixture';

  writeJson(manifestPath, {
    schemaVersion: 1,
    sessionId,
    createdAtMs: t0,
    updatedAtMs: t3,
    source: 'local-runtime',
    layout: 'v2-final-dated-session',
    paths: { messages: messagesPath },
  });

  writeJsonl(messagesPath, [
    {
      message_id: 'msg-user-1',
      turn_id: 'turn-1',
      message: {
        role: 'user',
        content: [{ type: 'text', text: injected + realPrompt }],
        timestamp: t0,
        canonicalTextRange: {
          startOffset: injected.length,
          endOffset: injected.length + realPrompt.length,
        },
      },
    },
    {
      message_id: 'msg-asst-1',
      turn_id: 'turn-1',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'greet then list dir' },
          { type: 'text', text: 'hi from mmx' },
          { type: 'toolCall', id: 'call_mmx_001', name: 'bash', arguments: { command: 'ls /tmp/acs-mmx-proj' } },
        ],
        api: 'anthropic-messages',
        provider: 'minimax',
        model: 'MiniMax-M3',
        usage: {
          input: 100,
          output: 20,
          cacheRead: 20,
          cacheWrite: 0,
          totalTokens: 140,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'toolUse',
        timestamp: t1,
        responseId: 'resp-1',
      },
    },
    {
      message_id: 'msg-tool-1',
      turn_id: 'turn-1',
      message: {
        role: 'toolResult',
        toolCallId: 'call_mmx_001',
        toolName: 'bash',
        content: [{ type: 'text', text: 'README.md' }],
        details: { status: 'completed' },
        isError: false,
        timestamp: t2,
      },
    },
    {
      message_id: 'msg-asst-2',
      turn_id: 'turn-1',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'listed the dir' }],
        api: 'anthropic-messages',
        provider: 'minimax',
        model: 'MiniMax-M3',
        usage: {
          input: 40,
          output: 8,
          cacheRead: 120,
          cacheWrite: 0,
          totalTokens: 168,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop',
        timestamp: t3,
        responseId: 'resp-2',
      },
    },
  ]);

  return { root, sessionsRoot, sessDir, messagesPath, manifestPath, cwd, sessionId };
}

// ---------- Qoder (claude 式 projects jsonl + subagents；token 全 0，计费走 credits) ----------
export const QODER_CWD = '/tmp/acs-qoder-proj';

export function createQoderFixture(dir?: string) {
  const root = dir || mkFixtureDir('acs-qoder-');
  const projectDir = path.join(root, 'projects', encodeQoderProjectDir(QODER_CWD));
  const sessionId = 'qoder-sess-fixture-001';
  const jsonlPath = path.join(projectDir, `${sessionId}.jsonl`);
  const ts = (ms: number) => new Date(ms).toISOString();
  const t0 = T0;
  const t1 = T0 + 1000;
  const t2 = T0 + 2000;
  const t3 = T0 + 3000;
  const t4 = T0 + 4000;
  const t5 = T0 + 5000;

  const usage = (credits: number) => ({
    input_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    output_tokens: 0,
    credits,
    original_credits: credits,
    billable: true,
    request_id: 'req-fixture',
    context_usage_ratio: 0.2,
  });

  const base = (type: string, uuid: string, parentUuid: string | null, tsMs: number) => ({
    type,
    uuid,
    parentUuid,
    timestamp: ts(tsMs),
    cwd: QODER_CWD,
    sessionId,
    userType: 'external',
    entrypoint: 'cli',
    isSidechain: false,
    version: '1.1.64',
    gitBranch: 'main',
  });

  writeJsonl(jsonlPath, [
    { type: 'workspace-directories', sessionId, directories: [QODER_CWD] },
    { type: 'runtime-config', sessionId, model: 'dfmodel', contextWindow: 200000, timestamp: t0 },
    {
      ...base('user', 'q-u1', null, t0),
      promptId: 'q-prompt-1',
      origin: { kind: 'human' },
      humanInput: { text: 'hello qoder fixture', mode: 'prompt' },
      requestSetId: 'q-req-1',
      message: { role: 'user', content: [{ type: 'text', text: 'hello qoder fixture' }] },
    },
    // 一条 assistant message 被拆成多条 record（同 message.id；usage 只挂在其中一条）
    {
      ...base('assistant', 'q-a1', 'q-u1', t1),
      message: {
        id: 'QMSG1',
        role: 'assistant',
        model: 'dfmodel',
        stop_reason: null,
        stop_sequence: null,
        content: [{ type: 'thinking', thinking: 'read then answer', signature: '' }],
      },
    },
    {
      ...base('assistant', 'q-a2', 'q-a1', t1 + 50),
      message: {
        id: 'QMSG1',
        role: 'assistant',
        model: 'dfmodel',
        stop_reason: 'tool_use',
        stop_sequence: null,
        content: [{
          type: 'tool_use',
          id: 'call_q1',
          name: 'Read',
          input: { file_path: '/tmp/acs-qoder-proj/README.md' },
        }],
        usage: usage(0.5),
      },
    },
    {
      ...base('user', 'q-tr1', 'q-a2', t2),
      promptId: 'q-prompt-1',
      toolUseResult: { type: 'text', file: { filePath: '/tmp/acs-qoder-proj/README.md' } },
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'call_q1',
          content: 'fixture file content',
        }],
      },
    },
    {
      ...base('assistant', 'q-a3', 'q-tr1', t3),
      message: {
        id: 'QMSG2',
        role: 'assistant',
        model: 'dfmodel',
        stop_reason: null,
        stop_sequence: null,
        content: [{ type: 'thinking', thinking: 'done' }],
      },
    },
    {
      ...base('assistant', 'q-a4', 'q-a3', t3 + 50),
      message: {
        id: 'QMSG2',
        role: 'assistant',
        model: 'dfmodel',
        stop_reason: 'end_turn',
        stop_sequence: null,
        content: [{ type: 'text', text: 'hi from qoder' }],
        usage: usage(0.25),
      },
    },
    { type: 'last-prompt', sessionId, lastPrompt: { text: 'hello qoder fixture' } },
  ]);

  // subagent：整文件 isSidechain=true，且首条 prompt 无 promptId（真实数据形态）
  const agentId = 'agent-aExplore-0000000000000000';
  const subagentsDir = path.join(projectDir, sessionId, 'subagents');
  const subJsonlPath = path.join(subagentsDir, `${agentId}.jsonl`);
  writeJson(path.join(subagentsDir, `${agentId}.meta.json`), {
    agentType: 'Explore',
    toolUseId: 'call_q1',
    description: 'count files',
    invocationName: 'Explore',
    color: 'cyan',
  });
  writeJson(path.join(subagentsDir, 'task-fixture0000000000.json'), {
    taskId: 'fixture0000000000',
    sessionId,
    agentId: 'aExplore-0000000000000000',
    agentType: 'Explore',
    resolvedModel: 'efficient',
    description: 'count files',
    invocationName: 'Explore',
    parentToolUseId: 'call_q1',
    status: 'completed',
    createdAt: t4,
    updatedAt: t5,
  });
  writeJsonl(subJsonlPath, [
    {
      type: 'user',
      uuid: 's-u1',
      parentUuid: null,
      timestamp: ts(t4),
      cwd: QODER_CWD,
      sessionId,
      isSidechain: true,
      version: '1.1.64',
      humanInput: { text: 'count files in /tmp/acs-qoder-proj', mode: 'prompt' },
      message: { role: 'user', content: 'count files in /tmp/acs-qoder-proj' },
    },
    {
      type: 'assistant',
      uuid: 's-a1',
      parentUuid: 's-u1',
      timestamp: ts(t5),
      cwd: QODER_CWD,
      sessionId,
      isSidechain: true,
      version: '1.1.64',
      message: {
        id: 'SMSG1',
        role: 'assistant',
        model: 'efficient',
        stop_reason: 'end_turn',
        stop_sequence: null,
        content: [{ type: 'text', text: 'there are 3 files' }],
        usage: usage(0.1),
      },
    },
  ]);

  return {
    root,
    projectDir,
    jsonlPath,
    sessionId,
    cwd: QODER_CWD,
    subagentsDir,
    subJsonlPath,
    agentId,
    virtualSessionId: `${sessionId}__${agentId}`,
  };
}

/**
 * Qoder 分支转录：核心是几条真实数据的坑
 * - active-leaf.leafUuid 才是主链（按时间戳猜叶子会选到被丢弃的分支）
 * - attachment 插在父链中间（父链不穿透就断在这里）
 * - queued_command attachment 承载「上一轮仍在跑时发的消息」
 * - 一条 assistant message 多个 tool_use 时，各 tool_result 是同挂在它下面的兄弟记录
 */
export function createQoderBranchFixture(dir?: string) {
  const root = dir || mkFixtureDir('acs-qoder-branch-');
  const projectDir = path.join(root, 'projects', encodeQoderProjectDir(QODER_CWD));
  const sessionId = 'qoder-sess-branch-002';
  const jsonlPath = path.join(projectDir, `${sessionId}.jsonl`);
  const ts = (ms: number) => new Date(ms).toISOString();
  const t = (n: number) => T0 + n * 1000;

  const usage = (credits: number, ratio: number) => ({
    input_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    output_tokens: 0,
    credits,
    original_credits: credits,
    billable: true,
    request_id: `req-${credits}`,
    context_usage_ratio: ratio,
  });

  const rec = (type: string, uuid: string, parentUuid: string | null, tsMs: number) => ({
    type,
    uuid,
    parentUuid,
    timestamp: ts(tsMs),
    cwd: QODER_CWD,
    sessionId,
    userType: 'external',
    entrypoint: 'cli',
    isSidechain: false,
    version: '1.1.64',
    gitBranch: 'main',
  });

  const userRec = (
    uuid: string,
    parent: string | null,
    tsMs: number,
    text: string,
    promptId: string,
  ) => ({
    ...rec('user', uuid, parent, tsMs),
    promptId,
    humanInput: { text, mode: 'prompt' },
    requestSetId: `reqset-${uuid}`,
    message: { role: 'user', content: [{ type: 'text', text }] },
  });

  const toolResultRec = (
    uuid: string,
    parent: string,
    tsMs: number,
    toolUseId: string,
    output: string,
  ) => ({
    ...rec('user', uuid, parent, tsMs),
    promptId: 'q-prompt-1',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: output }] },
  });

  const assistantRec = (
    uuid: string,
    parent: string,
    tsMs: number,
    messageId: string,
    content: any[],
    credits?: number,
    ratio?: number,
  ) => ({
    ...rec('assistant', uuid, parent, tsMs),
    message: {
      id: messageId,
      role: 'assistant',
      model: 'dfmodel',
      stop_reason: credits != null ? 'end_turn' : 'tool_use',
      stop_sequence: null,
      content,
      ...(credits != null ? { usage: usage(credits, ratio!) } : {}),
    },
  });

  writeJsonl(jsonlPath, [
    { type: 'workspace-directories', sessionId, directories: [QODER_CWD] },
    { type: 'runtime-config', sessionId, model: 'dfmodel', contextWindow: 200000, timestamp: t(0) },
    userRec('b-u1', null, t(0), 'q1 first prompt', 'q-prompt-1'),
    // 一条 assistant message 拆成多条 record（同 message.id）
    assistantRec('b-a1', 'b-u1', t(1), 'QMSG_B1', [{ type: 'thinking', thinking: 'read it', signature: '' }]),
    assistantRec(
      'b-a2', 'b-a1', t(2), 'QMSG_B1',
      [{ type: 'tool_use', id: 'call_b1', name: 'Read', input: { file_path: '/tmp/acs-qoder-proj/README.md' } }],
      0.5, 0.15,
    ),
    // attachment 插在父链中间：父链不穿透它就断在这里
    {
      ...rec('attachment', 'b-att1', 'b-a2', t(3)),
      attachment: { type: 'critical_system_reminder', content: 'MCP lazy-loading is active' },
    },
    toolResultRec('b-tr1', 'b-att1', t(4), 'call_b1', 'fixture read output'),
    // 同一条 assistant message 里两个并行 tool_use：只有后一个的 result 在父链上
    assistantRec('b-a3', 'b-tr1', t(5), 'QMSG_B2', [{ type: 'tool_use', id: 'call_b2', name: 'Bash', input: { command: 'ls' } }]),
    assistantRec(
      'b-a4', 'b-a3', t(6), 'QMSG_B2',
      [{ type: 'tool_use', id: 'call_b3', name: 'Grep', input: { pattern: 'x' } }],
      0.25, 0.2,
    ),
    toolResultRec('b-tr2', 'b-a4', t(7), 'call_b3', 'sibling grep output'), // 兄弟分支，需补回
    toolResultRec('b-tr3', 'b-a4', t(8), 'call_b2', 'bash output'),
    // 被丢弃的分支（挂同一父，非 tool_result → 不该被补回，也不该进主链）
    userRec('b-dup1', 'b-a2', t(9), 'decoy abandoned prompt', 'q-prompt-decoy'),
    assistantRec('b-ad1', 'b-dup1', t(10), 'QMSG_D', [{ type: 'text', text: 'decoy reply' }], 0.9, 0.3),
    // queued_command：上一轮仍在跑时发的消息，正文在 attachment.prompt
    {
      ...rec('attachment', 'b-q1', 'b-tr3', t(11)),
      attachment: {
        type: 'queued_command',
        prompt: [{ type: 'text', text: 'q2 queued prompt' }],
        source_uuid: 'no-record-with-this-uuid',
        commandMode: 'prompt',
        origin: { kind: 'bridge', sessionId },
      },
    },
    assistantRec('b-a5', 'b-q1', t(12), 'QMSG_B3', [{ type: 'text', text: 'answer to queued' }], 0.25, 0.25),
    // 先指向被丢弃分支，最后一条才指向真实叶子
    { type: 'active-leaf', sessionId, explicit: false, leafUuid: 'b-ad1', timestamp: t(13) },
    { type: 'active-leaf', sessionId, explicit: false, leafUuid: 'b-a5', timestamp: t(14) },
    { type: 'last-prompt', sessionId, lastPrompt: { text: 'q2 queued prompt' } },
  ]);

  return { root, projectDir, jsonlPath, sessionId, cwd: QODER_CWD };
}

// ---------- Doubao (Desktop coding agent) ----------
export function createDoubaoFixture(dir?: string) {
  const root = dir || mkFixtureDir('acs-doubao-');
  const sessionId = 'doubao-conv-fixture-001';
  const sys = path.join(root, sessionId, 'agents', 'm_fixture', 'system');
  const ts = (ms: number) => new Date(ms).toISOString();
  const t0 = T0;
  const t1 = T0 + 60_000;

  fs.mkdirSync(sys, { recursive: true });
  fs.writeFileSync(path.join(root, sessionId, 'board.md'), '# board', 'utf-8');
  fs.writeFileSync(
    path.join(sys, 'assignment.md'),
    ['# Assignment', '- Agent ID: m_fixture', '- Role: main', '',
      `## [${ts(t0)}] 需求`, '帮我看看图片搜索', '', `## [${ts(t1)}] 需求`, '继续'].join('\n'),
    'utf-8',
  );
  writeJsonl(path.join(sys, 'trajectory.jsonl'), [
    { role: 'user', content: '帮我看看图片搜索' },
    { role: 'assistant', content: '我先查目录', tool_calls: [
      { id: 'call_1', type: 'function', function: { name: 'Bash', arguments: { command: 'ls ~/docs' } } },
    ] },
    { role: 'tool', content: "Command 'ls ~/docs' exited with code 0. stdout: novels", tool_call_id: 'call_1' },
    { role: 'assistant', content: '目录里有 novels' },
    { role: 'user', content: '继续' },
    { role: 'assistant', content: '好的' },
  ]);
  return { root, sessionId, sys, t0, t1 };
}

export { createOpencodeFixtureDb } from './opencode';
