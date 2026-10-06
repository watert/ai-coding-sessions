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
import { listMmxCodeSessions, loadMmxSessionMetaMap, resolveMmxRuntimeDbPath } from './mmx-code';
import { convertMmxSession } from './mmx-source';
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

afterEach(() => {
  closeSqliteDb(SQLITE_INSTANCE);
  for (const k of ENV_KEYS) {
    const v = savedEnv[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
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
}): string {
  const dbPath = path.join(root, 'v2', 'sqlite', 'runtime-state.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath, { create: true });
  db.run('create table local_runtime_sessions (session_id text, workspace_dir text, project_workspace_dir text, is_default_workspace integer, project_id integer, title text, status text, archived integer)');
  db.run('insert into local_runtime_sessions values (?,?,?,?,?,?,?,?)', [
    SESSION_ID,
    row.workspaceDir ?? null,
    row.projectWorkspaceDir ?? null,
    row.isDefault ? 1 : 0,
    row.projectId ?? null,
    row.title ?? null,
    'idle',
    0,
  ]);
  db.close();
  return dbPath;
}

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-mmx-meta-'));
  tmpRoots.push(root);
  return root;
}

describe('mmx source cwd/project', () => {
  test('runtime db path 与 sessions 根同源', () => {
    setEnv({ MMX_SESSIONS_DIR: '/tmp/x/v2/sessions', MMX_RUNTIME_DB: undefined });
    expect(resolveMmxRuntimeDbPath()).toBe('/tmp/x/v2/sqlite/runtime-state.sqlite');
    setEnv({ MMX_RUNTIME_DB: '/tmp/custom/state.sqlite' });
    expect(resolveMmxRuntimeDbPath()).toBe('/tmp/custom/state.sqlite');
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
});
