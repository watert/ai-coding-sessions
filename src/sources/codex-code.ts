/**
 * Codex CLI 本地数据访问服务
 * SQLite: ~/.codex/state_*.sqlite (threads 元数据)
 * JSONL:  ~/.codex/sessions/.../rollout-*.jsonl 与 archived_sessions/
 */

import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { spawnSync } from 'child_process';
import { initSqliteDb, getSqliteDb, closeSqliteDb } from '../lib/sqlite';
import { splitLines } from '../lib/jsonl-cache';
import { resolveDataRoot, resolveHomeDir } from '../lib/home-paths';

/** Codex 根：CODEX_HOME → ~/.codex（存在 sessions/ 优先） */
export function resolveCodexBase(env: NodeJS.ProcessEnv = process.env): string {
  const home = resolveHomeDir(env);
  return resolveDataRoot({
    envValue: env.CODEX_HOME,
    defaults: [path.join(home, '.codex')],
    isOk: (p) => {
      try {
        return (
          fs.existsSync(path.join(p, 'sessions')) ||
          fs.existsSync(path.join(p, 'archived_sessions')) ||
          fs.existsSync(p)
        );
      } catch {
        return false;
      }
    },
  });
}

/** 每次 re-resolve，便于 CODEX_HOME / 测试注入 */
function codexBase(): string {
  return resolveCodexBase();
}
const SQLITE_INSTANCE = 'codex-state';

// ==================== 类型 ====================

export type CodexSessionItem = {
  sessionId: string;
  sessionDir: string;
  rolloutPath: string;
  workDir: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  model?: string;
  modelProvider?: string;
  tokensUsed?: number;
  source?: string;
  parentId?: string;
  archived?: boolean;
  cliVersion?: string;
  preview?: string;
};

export type CodexUsage = {
  input: number;
  output: number;
  cacheRead: number;
  reasoning: number;
  total: number;
};

export type CodexToolCallItem = {
  toolCallId: string;
  name: string;
  args: Record<string, unknown>;
  result?: unknown;
};

export type CodexMessageItem = {
  uuid: string;
  sessionId: string;
  role: 'user' | 'assistant';
  timestamp: number;
  text: string;
  thinking?: string;
  toolCalls: CodexToolCallItem[];
  parts?: any[];
  usage?: CodexUsage;
  model?: string;
  /** turn_context / thread_settings 的 reasoning effort */
  thinkingEffort?: string;
  latencyMs?: number;
  streamDurationMs?: number;
  parentID?: string;
  turnId?: string;
  /** 结束原因：tool-calls=仍在进行中 / error / aborted；缺省由 time 推断 */
  finish?: string;
  /** turn 报错（task_complete.error） */
  error?: any;
};

export type CodexSessionStatus = 'in-progress' | 'done' | 'error' | 'aborted' | 'unknown';

// ==================== SQLite 路径 ====================

function findCodexStateDbPath(): string | null {
  const base = codexBase();
  if (!fs.existsSync(base)) return null;
  let files: string[] = [];
  try {
    files = fs.readdirSync(base).filter((f) => /^state_\d+\.sqlite$/.test(f));
  } catch {
    return null;
  }
  if (files.length === 0) return null;
  files.sort((a, b) => {
    const na = parseInt(a.match(/\d+/)![0], 10);
    const nb = parseInt(b.match(/\d+/)![0], 10);
    return nb - na;
  });
  return path.join(base, files[0]);
}

async function ensureCodexDb(): Promise<boolean> {
  const dbPath = findCodexStateDbPath();
  if (!dbPath) return false;
  try {
    await initSqliteDb(SQLITE_INSTANCE, () => dbPath, true);
    return true;
  } catch (e) {
    console.warn('[codex-code] SQLite 打开失败:', e);
    return false;
  }
}

function stableId(seed: string): string {
  return `codex-${createHash('sha256').update(seed).digest('hex').slice(0, 32)}`;
}

function parseIsoMs(ts?: string | number | null): number {
  if (ts == null) return 0;
  if (typeof ts === 'number') {
    // 秒级时间戳
    return ts < 1e12 ? ts * 1000 : ts;
  }
  const n = Date.parse(ts);
  return Number.isNaN(n) ? 0 : n;
}

// ==================== Session 列表 ====================

type ThreadRow = {
  id: string;
  rollout_path: string;
  created_at: number;
  updated_at: number;
  created_at_ms?: number | null;
  updated_at_ms?: number | null;
  source: string;
  model_provider: string;
  cwd: string;
  title: string;
  tokens_used: number;
  archived: number;
  model?: string | null;
  first_user_message?: string | null;
  preview?: string | null;
  cli_version?: string | null;
};

/** rollout 路径存在性：原路径或 .jsonl.zst */
export function resolveExistingRolloutPath(rawPath: string | null | undefined): string | null {
  if (!rawPath) return null;
  if (fs.existsSync(rawPath)) return rawPath;
  if (rawPath.endsWith('.jsonl') && fs.existsSync(`${rawPath}.zst`)) return `${rawPath}.zst`;
  if (rawPath.endsWith('.jsonl.zst')) {
    const plain = rawPath.slice(0, -4); // drop .zst
    if (fs.existsSync(plain)) return plain;
  }
  return null;
}

function rowToSession(row: ThreadRow, parentId?: string): CodexSessionItem {
  const createdAt = row.created_at_ms || parseIsoMs(row.created_at);
  const updatedAt = row.updated_at_ms || parseIsoMs(row.updated_at);
  const title = (row.title || row.preview || row.first_user_message || 'Untitled').trim() || 'Untitled';
  const rolloutPath = resolveExistingRolloutPath(row.rollout_path) || row.rollout_path;
  return {
    sessionId: row.id,
    sessionDir: path.dirname(rolloutPath || row.rollout_path || ''),
    rolloutPath,
    workDir: row.cwd || '',
    title,
    createdAt,
    updatedAt,
    model: row.model || undefined,
    modelProvider: row.model_provider || undefined,
    tokensUsed: row.tokens_used || 0,
    source: row.source || undefined,
    parentId,
    archived: !!row.archived,
    cliVersion: row.cli_version || undefined,
    preview: row.preview || undefined,
  };
}

function loadParentMap(db: any): Map<string, string> {
  const map = new Map<string, string>();
  try {
    const rows = db.prepare('SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges').all() as Array<{
      parent_thread_id: string;
      child_thread_id: string;
    }>;
    for (const r of rows) {
      if (r.child_thread_id && r.parent_thread_id) {
        map.set(r.child_thread_id, r.parent_thread_id);
      }
    }
  } catch {
    // 旧库可能无此表
  }
  return map;
}

/** 无 SQLite 时扫描 rollout jsonl */
function scanRolloutSessions(): CodexSessionItem[] {
  const sessions: CodexSessionItem[] = [];
  const base = codexBase();
  const roots = [
    path.join(base, 'sessions'),
    path.join(base, 'archived_sessions'),
  ];

  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const files: string[] = [];
    const walk = (dir: string) => {
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (
          ent.isFile() &&
          ent.name.startsWith('rollout-') &&
          (ent.name.endsWith('.jsonl') || ent.name.endsWith('.jsonl.zst'))
        ) {
          files.push(full);
        }
      }
    };
    walk(root);

    for (const rolloutPath of files) {
      try {
        const firstLine = splitLines(fs.readFileSync(rolloutPath, 'utf-8')).find((l) => l.trim());
        if (!firstLine) continue;
        const o = JSON.parse(firstLine);
        if (o.type !== 'session_meta') continue;
        const p = o.payload || {};
        const sessionId = p.session_id || p.id;
        if (!sessionId) continue;
        const createdAt = parseIsoMs(p.timestamp || o.timestamp);
        let updatedAt = createdAt;
        try {
          const st = fs.statSync(rolloutPath);
          updatedAt = st.mtimeMs || createdAt;
        } catch {}
        sessions.push({
          sessionId,
          sessionDir: path.dirname(rolloutPath),
          rolloutPath,
          workDir: p.cwd || '',
          title: 'Untitled',
          createdAt,
          updatedAt,
          modelProvider: p.model_provider,
          source: p.source,
          archived: root.includes('archived_sessions'),
          cliVersion: p.cli_version,
        });
      } catch {
        // ignore
      }
    }
  }

  // 同一 session 多窗口/分叉的 rollout 文件合并成一条（保留最早创建、最新更新）
  const byId = new Map<string, CodexSessionItem>();
  for (const s of sessions) {
    const prev = byId.get(s.sessionId);
    if (!prev) {
      byId.set(s.sessionId, s);
      continue;
    }
    const latest = s.updatedAt >= prev.updatedAt ? s : prev;
    byId.set(s.sessionId, {
      ...latest,
      createdAt: Math.min(prev.createdAt, s.createdAt),
      updatedAt: Math.max(prev.updatedAt, s.updatedAt),
      archived: prev.archived && s.archived,
    });
  }
  return [...byId.values()];
}

export async function listCodexSessions(): Promise<CodexSessionItem[]> {
  const ok = await ensureCodexDb();
  if (!ok) {
    return scanRolloutSessions().sort((a, b) => b.updatedAt - a.updatedAt);
  }

  try {
    const db = getSqliteDb(SQLITE_INSTANCE);
    const parentMap = loadParentMap(db);
    const rows = db.prepare(`
      SELECT id, rollout_path, created_at, updated_at, created_at_ms, updated_at_ms,
             source, model_provider, cwd, title, tokens_used, archived, model,
             first_user_message, preview, cli_version
      FROM threads
      ORDER BY COALESCE(updated_at_ms, updated_at * 1000) DESC
    `).all() as ThreadRow[];

    return rows
      .filter((r) => !!resolveExistingRolloutPath(r.rollout_path))
      .map((r) => rowToSession(r, parentMap.get(r.id)));
  } catch (e) {
    console.warn('[codex-code] 读取 threads 失败，回退扫描 jsonl:', e);
    return scanRolloutSessions().sort((a, b) => b.updatedAt - a.updatedAt);
  }
}

export async function findCodexSession(sessionId: string): Promise<CodexSessionItem | null> {
  const sessions = await listCodexSessions();
  return sessions.find((s) => s.sessionId === sessionId) || null;
}

// ==================== JSONL 解析 ====================

type RolloutEvent = {
  timestamp?: string;
  type: string;
  payload?: any;
};

/** 读 rollout 文本（支持 .jsonl.zst，需 PATH 上有 zstd） */
export function readRolloutText(rolloutPath: string): string {
  const resolved = resolveExistingRolloutPath(rolloutPath) || rolloutPath;
  if (!resolved || !fs.existsSync(resolved)) return '';
  if (resolved.endsWith('.jsonl.zst') || resolved.endsWith('.zst')) {
    const r = spawnSync('zstd', ['-dc', resolved], {
      encoding: 'utf-8',
      maxBuffer: 256 * 1024 * 1024,
    });
    if (r.error || r.status !== 0) {
      const detail = (r.stderr || r.error?.message || 'zstd failed').toString().slice(0, 200);
      console.warn(`[codex-code] zstd decompress failed for ${resolved}: ${detail}`);
      return '';
    }
    return r.stdout || '';
  }
  return fs.readFileSync(resolved, 'utf-8');
}

function parseRolloutLines(content: string): RolloutEvent[] {
  return splitLines(content)
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l) as RolloutEvent;
      } catch {
        return null;
      }
    })
    .filter(Boolean) as RolloutEvent[];
}

// ==================== 同 session 多 rollout 合并 ====================

/**
 * Codex 同一 thread 会因续写 / 分叉 / 上下文窗口切换生成多个 rollout 文件：
 *   rollout-<ts>-<sessionId>.jsonl
 *   rollout-<ts>-<sessionId>_<windowId>.jsonl
 * state sqlite 的 threads.rollout_path 只指向最新窗口，单读一个文件会漏掉其它窗口的历史与 token。
 */
const ROLLOUT_SESSION_RE =
  /^rollout-.*?-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\.jsonl(?:\.zst)?$/i;

/** 从 rollout 文件名解析归属的 session id */
export function parseCodexRolloutSessionId(filePath: string): string | null {
  const m = ROLLOUT_SESSION_RE.exec(path.basename(filePath));
  return m ? m[1] : null;
}

function collectAllRolloutFiles(): string[] {
  const base = codexBase();
  const roots = [path.join(base, 'sessions'), path.join(base, 'archived_sessions')];
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (
        ent.isFile() &&
        ent.name.startsWith('rollout-') &&
        (ent.name.endsWith('.jsonl') || ent.name.endsWith('.jsonl.zst'))
      ) {
        out.push(full);
      }
    }
  };
  for (const root of roots) {
    if (fs.existsSync(root)) walk(root);
  }
  return out;
}

/**
 * 解析某 session 的全部 rollout 文件路径（按开始时间排序，含主文件）。
 * 文件名里的时间戳前缀保证字典序即时间序。
 */
export function resolveCodexRolloutPaths(sessionId: string, rolloutPath?: string): string[] {
  const set = new Set<string>();
  const primary = rolloutPath ? resolveExistingRolloutPath(rolloutPath) : null;
  if (primary) set.add(primary);
  for (const file of collectAllRolloutFiles()) {
    const resolved = resolveExistingRolloutPath(file);
    if (!resolved) continue;
    if (parseCodexRolloutSessionId(resolved) === sessionId) set.add(resolved);
  }
  return [...set].sort((a, b) => {
    const byName = path.basename(a).localeCompare(path.basename(b));
    return byName !== 0 ? byName : a.localeCompare(b);
  });
}

/** 读单文件 raw 事件并做 compact 兜底（正常保留全部历史） */
export function readRolloutEvents(rolloutPath: string): RolloutEvent[] {
  if (!rolloutPath) return [];
  const content = readRolloutText(rolloutPath);
  if (!content) return [];
  const raw = parseRolloutLines(content);
  return applyCodexCompaction(raw);
}

/** 合并同一 session 的全部 rollout 窗口事件 */
export function readCodexSessionEvents(sessionId: string, rolloutPath?: string): RolloutEvent[] {
  const paths = resolveCodexRolloutPaths(sessionId, rolloutPath);
  if (paths.length === 0) return rolloutPath ? readRolloutEvents(rolloutPath) : [];
  const all: RolloutEvent[] = [];
  for (const p of paths) {
    const content = readRolloutText(p);
    if (!content) continue;
    all.push(...parseRolloutLines(content));
  }
  return applyCodexCompaction(all);
}

/** compact 之前是否已有真实会话内容（消息 / 推理 / 工具调用） */
function hasConversationContentBefore(records: RolloutEvent[], endIndex: number): boolean {
  for (let i = 0; i < endIndex; i++) {
    const rec = records[i];
    if (rec.type === 'response_item') {
      const t = rec.payload?.type;
      if (t === 'message' || t === 'reasoning' || t === 'function_call' || t === 'custom_tool_call') {
        return true;
      }
    } else if (rec.type === 'event_msg') {
      const t = rec.payload?.type;
      if (t === 'user_message' || t === 'agent_message' || t === 'agent_reasoning') return true;
    }
  }
  return false;
}

/**
 * 纯函数：处理 compacted 事件。
 * - 原始事件里已包含 compact 前的完整历史：必须保留全部 raw（不能截断，否则丢历史 / token / 耗时），
 *   replacement_history 只是压缩后的上下文回放，直接忽略，避免重复计数。
 * - 仅当文件缺失 compact 前事件（只剩 compacted 基线）时，才用 replacement_history 合成兜底。
 */
export function applyCodexCompaction(records: RolloutEvent[]): RolloutEvent[] {
  let startIndex = 0;
  let baseItems: any[] = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (rec.type !== 'compacted') continue;
    const replacement = rec.payload?.replacement_history;
    if (Array.isArray(replacement)) {
      baseItems = replacement;
      startIndex = i + 1;
    }
  }
  if (!baseItems.length && startIndex === 0) return records;
  if (hasConversationContentBefore(records, startIndex - 1)) return records;

  const synthetic: RolloutEvent[] = baseItems.map((item, idx) => ({
    type: 'response_item',
    timestamp: records[startIndex - 1]?.timestamp,
    payload: item,
    // 标记便于调试
    _from_compact_replacement: true,
    _compact_idx: idx,
  })) as RolloutEvent[];

  return [...synthetic, ...records.slice(startIndex)];
}

/**
 * Codex 会把规则与环境上下文注入成 user 角色消息，不是真实用户输入：
 * - "# AGENTS.md instructions for <path>\n\n<INSTRUCTIONS>...</INSTRUCTIONS>"
 * - "<environment_context>...</environment_context>"
 * - "<user_instructions>...</user_instructions>"
 * 若注入块后还拼着真实 prompt，剥掉注入保留尾部；剥完为空则整条丢弃。
 */
const CODEX_INJECTED_USER_BLOCKS: RegExp[] = [
  /^\s*#\s*AGENTS\.md instructions for [^\n]*\n[\s\S]*?<\s*\/\s*INSTRUCTIONS\s*>\s*/,
  /^\s*<\s*INSTRUCTIONS\s*>[\s\S]*?<\s*\/\s*INSTRUCTIONS\s*>\s*/,
  /^\s*<\s*environment_context\s*>[\s\S]*?<\s*\/\s*environment_context\s*>\s*/,
  /^\s*<\s*user_instructions\s*>[\s\S]*?<\s*\/\s*user_instructions\s*>\s*/,
];

export function stripCodexInjectedUserText(text: string): string {
  let out = text || '';
  for (let changed = true; changed; ) {
    changed = false;
    for (const re of CODEX_INJECTED_USER_BLOCKS) {
      const next = out.replace(re, '');
      if (next !== out) {
        out = next;
        changed = true;
      }
    }
  }
  // 截断的 AGENTS.md 注入（没有闭合标签）整条丢弃
  if (/^\s*#\s*AGENTS\.md instructions for\b/.test(out)) return '';
  return out.trim();
}

/** 从 messages 列表丢弃末尾 N 个 user 及其后内容（thread_rolled_back） */
export function dropLastUserTurns<T extends { role: string }>(messages: T[], numTurns: number): T[] {
  if (numTurns <= 0 || !messages.length) return messages;
  const positions: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === 'user') positions.push(i);
  }
  if (!positions.length) return messages;
  const cutIdx = positions[Math.max(0, positions.length - numTurns)];
  return messages.slice(0, cutIdx);
}

function extractTextFromContent(content: unknown): string {
  if (!Array.isArray(content)) return typeof content === 'string' ? content : '';
  return content
    .map((c) => {
      if (!c || typeof c !== 'object') return String(c || '');
      const part = c as any;
      return part.text || part.output_text || part.input_text || '';
    })
    .filter(Boolean)
    .join('\n');
}

function extractThinkingFromReasoning(payload: any): string {
  if (!payload) return '';
  if (typeof payload.text === 'string' && payload.text.trim()) return payload.text;
  // 新版 codex (0.174+/App 26.1218): 明文在 content[].reasoning_text, summary 常为空数组
  if (Array.isArray(payload.content)) {
    const text = payload.content
      .map((c: any) => (typeof c === 'string' ? c : c?.text || ''))
      .filter(Boolean)
      .join('\n');
    if (text.trim()) return text;
  }
  const summary = payload.summary;
  if (Array.isArray(summary)) {
    return summary
      .map((s: any) => (typeof s === 'string' ? s : s?.text || ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function isAbortLikeError(err: any): boolean {
  const msg = typeof err === 'string' ? err : String(err?.message ?? err?.data?.message ?? '');
  return /abort|cancel|interrupt/i.test(msg);
}

/** 基于 Codex rollout 原生生命周期事件(task_started / task_complete / turn_aborted)推断会话状态 */
export function inferCodexStatusFromEvents(events: RolloutEvent[]): CodexSessionStatus {
  let status: CodexSessionStatus = 'unknown';
  for (const ev of events) {
    if (ev.type !== 'event_msg') continue;
    const t = ev.payload?.type;
    if (t === 'task_started') {
      status = 'in-progress';
    } else if (t === 'turn_aborted') {
      status = 'aborted';
    } else if (t === 'task_complete') {
      const err = ev.payload?.error;
      status = !err ? 'done' : isAbortLikeError(err) ? 'aborted' : 'error';
    }
  }
  return status;
}

/** 读原始 rollout（可跨同 session 多窗口）推断状态；compact replacement_history 不含生命周期事件 */
export function getCodexRolloutStatus(rolloutPath: string, sessionId?: string): CodexSessionStatus {
  if (!rolloutPath && !sessionId) return 'unknown';
  let events: RolloutEvent[] = [];
  if (sessionId) {
    const paths = resolveCodexRolloutPaths(sessionId, rolloutPath);
    for (const p of paths) {
      const content = readRolloutText(p);
      if (content) events.push(...parseRolloutLines(content));
    }
  }
  if (events.length === 0) {
    if (!rolloutPath) return 'unknown';
    const content = readRolloutText(rolloutPath);
    if (!content) return 'unknown';
    events = parseRolloutLines(content);
  }
  return inferCodexStatusFromEvents(events);
}

function parseUsageFromRawToken(last: any): CodexUsage | undefined {
  if (!last) return undefined;
  const rawInputTokens = last.input_tokens || 0;
  const rawCacheRead = last.cached_input_tokens || 0;
  const rawOutput = last.output_tokens || 0;
  const rawReasoning = last.reasoning_output_tokens || 0;
  // compact 后会写一条 input/output 全 0 的上下文估算 token_count，不是真实调用
  if (rawInputTokens === 0 && rawCacheRead === 0 && rawOutput === 0 && rawReasoning === 0) return undefined;
  // Codex 的 input_tokens 通常已包含 cache；非 cache 输入 = input - cache
  const input = Math.max(0, rawInputTokens - rawCacheRead);
  const total = last.total_tokens || rawInputTokens + rawOutput;
  return { input, output: rawOutput, cacheRead: rawCacheRead, reasoning: rawReasoning, total };
}

function parseUsageFromTokenCount(info: any): CodexUsage | undefined {
  if (!info) return undefined;
  return parseUsageFromRawToken(info.last_token_usage || info.total_token_usage);
}

function parseUsageFromTokenUsageRecord(payload: any): CodexUsage | undefined {
  return parseUsageFromRawToken(payload?.usage);
}

function parseToolArgs(raw: unknown): Record<string, unknown> {
  if (raw == null) return {};
  if (typeof raw === 'object') return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return { raw };
    }
  }
  return { value: raw };
}

// ==================== 消息重建 ====================

export async function listCodexMessages(params: {
  sessionId: string;
  rolloutPath?: string;
}): Promise<CodexMessageItem[]> {
  const { sessionId } = params;
  let rolloutPath = params.rolloutPath;
  if (!rolloutPath) {
    const session = await findCodexSession(sessionId);
    if (!session) throw new Error(`Codex session not found: ${sessionId}`);
    rolloutPath = session.rolloutPath;
  }

  const events = readCodexSessionEvents(sessionId, rolloutPath);
  const messages: CodexMessageItem[] = [];

  let currentModel: string | undefined;
  let currentEffort: string | undefined;
  let currentTurnId: string | undefined;
  let turnStartedAtMs = 0;
  let lastUserUuid: string | undefined;

  // 当前 turn 内累积的 assistant 片段
  let pendingThinking = '';
  let pendingText = '';
  let pendingParts: any[] = [];
  let pendingTools: CodexToolCallItem[] = [];
  const toolById = new Map<string, CodexToolCallItem>();
  let pendingUsage: CodexUsage | undefined;
  let pendingLatencyMs: number | undefined;
  let pendingStreamMs: number | undefined;
  let pendingFinish: string | undefined;
  let pendingError: any;
  /** 当前 turn 处于 task_started 之后、task_complete/turn_aborted 之前 */
  let turnInProgress = false;
  let pendingTs = 0;
  let lineIdx = 0;

  const flushAssistant = () => {
    if (!pendingText && !pendingThinking && pendingTools.length === 0 && pendingParts.length === 0 && !pendingError) {
      return;
    }
    const finish = pendingFinish ?? (turnInProgress ? 'tool-calls' : undefined);
    const uuid = stableId(`${sessionId}:assistant:${lineIdx}:${currentTurnId || pendingTs}`);
    const parts = pendingParts.length
      ? pendingParts
      : [
          ...(pendingThinking
            ? [{ type: 'reasoning', text: pendingThinking, state: 'done' }]
            : []),
          ...(pendingText ? [{ type: 'text', text: pendingText, state: 'done' }] : []),
          ...pendingTools.map((tc) => ({
            type: 'tool',
            tool: tc.name,
            callID: tc.toolCallId,
            state: {
              status: tc.result !== undefined ? 'completed' : 'calling',
              input: tc.args,
              output: tc.result,
              title: tc.name,
            },
          })),
        ];

    messages.push({
      uuid,
      sessionId,
      role: 'assistant',
      timestamp: pendingTs || Date.now(),
      text: pendingText,
      thinking: pendingThinking || undefined,
      toolCalls: pendingTools,
      parts,
      usage: pendingUsage,
      model: currentModel,
      ...(currentEffort ? { thinkingEffort: currentEffort } : {}),
      latencyMs: pendingLatencyMs,
      streamDurationMs: pendingStreamMs,
      parentID: lastUserUuid,
      turnId: currentTurnId,
      ...(finish ? { finish } : {}),
      ...(pendingError ? { error: pendingError } : {}),
    });

    pendingThinking = '';
    pendingText = '';
    pendingParts = [];
    pendingTools = [];
    toolById.clear();
    pendingUsage = undefined;
    pendingLatencyMs = undefined;
    pendingStreamMs = undefined;
    pendingFinish = undefined;
    pendingError = undefined;
    pendingTs = 0;
  };

  for (const ev of events) {
    lineIdx += 1;
    const ts = parseIsoMs(ev.timestamp);
    const pl = ev.payload || {};

    if (ev.type === 'session_meta') {
      // 可从 meta 取默认信息
      continue;
    }

    if (ev.type === 'turn_context') {
      if (pl.model) currentModel = pl.model;
      if (pl.turn_id) currentTurnId = pl.turn_id;
      const effort = pl.collaboration_mode?.settings?.reasoning_effort ?? pl.effort;
      if (typeof effort === 'string' && effort.trim()) currentEffort = effort.trim().toLowerCase();
      continue;
    }

    if (ev.type === 'event_msg') {
      // thread_settings 是 session 默认档；turn_context 会按 turn 覆盖
      const threadEffort = pl.thread_settings?.reasoning_effort
        ?? pl.thread_settings?.collaboration_mode?.settings?.reasoning_effort;
      if (typeof threadEffort === 'string' && threadEffort.trim() && !currentEffort) {
        currentEffort = threadEffort.trim().toLowerCase();
      }
      const subtype = pl.type;

      if (subtype === 'task_started') {
        flushAssistant();
        turnInProgress = true;
        currentTurnId = pl.turn_id || currentTurnId;
        turnStartedAtMs = typeof pl.started_at === 'number'
          ? (pl.started_at < 1e12 ? pl.started_at * 1000 : pl.started_at)
          : ts;
        continue;
      }

      if (subtype === 'user_message') {
        flushAssistant();
        const text = stripCodexInjectedUserText(pl.message || '');
        if (!text) continue;
        const uuid = stableId(`${sessionId}:user:${lineIdx}:${ts}`);
        lastUserUuid = uuid;
        messages.push({
          uuid,
          sessionId,
          role: 'user',
          timestamp: ts || Date.now(),
          text,
          toolCalls: [],
          parts: [{ type: 'text', text, state: 'done' }],
          model: currentModel,
          turnId: currentTurnId,
        });
        continue;
      }

      if (subtype === 'agent_reasoning') {
        const think = (pl.text || '').trim();
        if (!think || pendingThinking.includes(think)) continue;
        // 每个 reasoning 开启一个新的模型 step（先收束上一步），否则整轮工具全挤进一条消息
        if (pendingThinking || pendingText || pendingParts.length || pendingTools.length) flushAssistant();
        pendingThinking = pendingThinking ? `${pendingThinking}\n${think}` : think;
        pendingParts.push({ type: 'reasoning', text: think, state: 'done' });
        pendingTs = ts || pendingTs;
        continue;
      }

      if (subtype === 'agent_message') {
        const text = (pl.message || '').trim();
        if (text) {
          pendingText = pendingText ? `${pendingText}\n${text}` : text;
          pendingParts.push({ type: 'text', text, state: 'done' });
        }
        pendingTs = ts || pendingTs;
        continue;
      }

      if (subtype === 'token_count') {
        const usage = parseUsageFromTokenCount(pl.info);
        if (usage) {
          pendingUsage = usage;
          pendingTs = ts || pendingTs;
          // 一次模型调用结束 = 一个 step 的边界：立即提交本步（reasoning + tools + usage）
          flushAssistant();
        }
        continue;
      }

      if (subtype === 'task_complete') {
        turnInProgress = false;
        const err = pl.error;
        if (err) {
          if (isAbortLikeError(err)) {
            pendingFinish = 'aborted';
          } else {
            pendingError = err;
            pendingFinish = 'error';
          }
        }
        const durationMs = typeof pl.duration_ms === 'number' ? pl.duration_ms : undefined;
        const ttft = typeof pl.time_to_first_token_ms === 'number' ? pl.time_to_first_token_ms : undefined;
        const streamMs = durationMs != null && ttft != null
          ? Math.max(0, durationMs - ttft)
          : durationMs;
        const completedMs = typeof pl.completed_at === 'number'
          ? (pl.completed_at < 1e12 ? pl.completed_at * 1000 : pl.completed_at)
          : (ts || pendingTs);
        if (ttft != null) pendingLatencyMs = ttft;
        if (streamMs != null) pendingStreamMs = streamMs;
        pendingTs = completedMs || pendingTs;
        flushAssistant();
        // step 已在 token_count 处提交，本轮耗时/完成时间/终态回填到最后一条 assistant
        const lastAsst = [...messages].reverse().find(
          (m) => m.role === 'assistant' && (!currentTurnId || m.turnId === currentTurnId),
        );
        if (lastAsst) {
          if (ttft != null) lastAsst.latencyMs = ttft;
          if (streamMs != null) lastAsst.streamDurationMs = streamMs;
          if (completedMs) lastAsst.timestamp = completedMs;
          if (err) {
            if (!lastAsst.error) lastAsst.error = err;
            lastAsst.finish = isAbortLikeError(err) ? 'aborted' : 'error';
          } else if (!lastAsst.finish || lastAsst.finish === 'tool-calls') {
            lastAsst.finish = 'stop';
          }
        }
        continue;
      }

      if (subtype === 'turn_aborted') {
        turnInProgress = false;
        pendingFinish = 'aborted';
        flushAssistant();
        const lastAsst = [...messages].reverse().find(
          (m) => m.role === 'assistant' && (!currentTurnId || m.turnId === currentTurnId),
        );
        if (lastAsst && lastAsst.finish !== 'aborted') lastAsst.finish = 'aborted';
        continue;
      }

      // P1: 用户回滚最近 N 个 user turn
      if (subtype === 'thread_rolled_back') {
        flushAssistant();
        const n = typeof pl.num_turns === 'number' ? pl.num_turns : 0;
        if (n > 0) {
          const kept = dropLastUserTurns(messages, n);
          messages.length = 0;
          messages.push(...kept);
          // 重置 last user 锚点
          const lastUser = [...messages].reverse().find((m) => m.role === 'user');
          lastUserUuid = lastUser?.uuid;
        }
        continue;
      }

      continue;
    }

    if (ev.type === 'response_item') {
      const itemType = pl.type;

      if (itemType === 'reasoning') {
        const think = extractThinkingFromReasoning(pl).trim();
        // event_msg.agent_reasoning 已覆盖时跳过重复
        if (think && !pendingThinking.includes(think)) {
          // 新 reasoning = 新 step：先把上一步（reasoning + tools）提交成一条 assistant 消息
          if (pendingThinking || pendingText || pendingParts.length || pendingTools.length) flushAssistant();
          pendingThinking = pendingThinking ? `${pendingThinking}\n${think}` : think;
          pendingParts.push({ type: 'reasoning', text: think, state: 'done' });
          pendingTs = ts || pendingTs;
        }
        continue;
      }

      if (itemType === 'function_call' || itemType === 'custom_tool_call') {
        const callId = pl.call_id || pl.id || stableId(`${sessionId}:tool:${lineIdx}`);
        const name = pl.name || 'unknown';
        // custom_tool_call 的参数在 input（常见为 apply_patch 的 patch 文本）
        const args = parseToolArgs(
          itemType === 'custom_tool_call' ? (pl.input ?? pl.arguments ?? pl.args) : (pl.arguments ?? pl.args),
        );
        const tc: CodexToolCallItem = { toolCallId: callId, name, args };
        pendingTools.push(tc);
        toolById.set(callId, tc);
        pendingParts.push({
          type: 'tool',
          tool: name,
          callID: callId,
          state: { status: 'calling', input: args, output: undefined, title: name },
        });
        pendingTs = ts || pendingTs;
        continue;
      }

      if (itemType === 'function_call_output' || itemType === 'custom_tool_call_output') {
        const callId = pl.call_id || pl.id;
        const output = pl.output ?? pl.result;
        if (callId && toolById.has(callId)) {
          const tc = toolById.get(callId)!;
          tc.result = output;
          const part = pendingParts.find((p) => p.type === 'tool' && p.callID === callId);
          if (part) {
            part.state.status = 'completed';
            part.state.output = output;
          }
        }
        pendingTs = ts || pendingTs;
        continue;
      }

      // response_item.message：compact replacement 或 event_msg 缺失时的 fallback
      if (itemType === 'message' && pl.role === 'user') {
        flushAssistant();
        const text = stripCodexInjectedUserText(extractTextFromContent(pl.content));
        if (!text) continue;
        const uuid = stableId(`${sessionId}:user:ri:${lineIdx}:${ts}`);
        lastUserUuid = uuid;
        messages.push({
          uuid,
          sessionId,
          role: 'user',
          timestamp: ts || Date.now(),
          text,
          toolCalls: [],
          parts: [{ type: 'text', text, state: 'done' }],
          model: currentModel,
          turnId: currentTurnId,
        });
        continue;
      }

      if (itemType === 'message' && pl.role === 'assistant') {
        const text = extractTextFromContent(pl.content).trim();
        if (text && !pendingText.includes(text)) {
          pendingText = pendingText ? `${pendingText}\n${text}` : text;
          pendingParts.push({ type: 'text', text, state: 'done' });
          pendingTs = ts || pendingTs;
        }
      }
    }
  }

  flushAssistant();
  return messages.sort((a, b) => a.timestamp - b.timestamp);
}

export async function getCodexSessionUsageSummary(sessionIdOrPath: string): Promise<{
  input: number;
  output: number;
  cacheRead: number;
  reasoning: number;
  total: number;
  model?: string;
}> {
  const summary = { input: 0, output: 0, cacheRead: 0, reasoning: 0, total: 0, model: undefined as string | undefined };
  let sessionId: string | undefined;
  let rolloutPath: string | undefined;

  const resolved = resolveExistingRolloutPath(sessionIdOrPath);
  if (resolved) {
    rolloutPath = resolved;
    sessionId = parseCodexRolloutSessionId(resolved) || undefined;
    if (!sessionId) {
      try {
        const content = readRolloutText(resolved);
        const first = parseRolloutLines(content)[0];
        if (first?.type === 'session_meta') {
          sessionId = first.payload?.session_id || first.payload?.id || undefined;
        }
      } catch {
        // ignore
      }
    }
  } else {
    sessionId = sessionIdOrPath;
    const session = await findCodexSession(sessionId);
    if (!session) throw new Error(`Codex session not found: ${sessionIdOrPath}`);
    rolloutPath = session.rolloutPath;
  }

  // 合并同 session 所有窗口；不再用 compact 裁剪历史（否则 pre-compact token 全丢）
  const events = sessionId
    ? readCodexSessionEvents(sessionId, rolloutPath)
    : rolloutPath
      ? readRolloutEvents(rolloutPath)
      : [];

  const add = (u: CodexUsage) => {
    summary.input += u.input;
    summary.output += u.output;
    summary.cacheRead += u.cacheRead;
    summary.reasoning += u.reasoning;
    summary.total += u.total;
  };

  // 新版 codex 每次模型调用都落 token_usage_record（与 threads.tokens_used 一致），优先用它
  const records = events.filter((ev) => ev.type === 'token_usage_record');
  for (const ev of events) {
    if (ev.type === 'turn_context' && ev.payload?.model && !summary.model) {
      summary.model = ev.payload.model;
    }
  }
  if (records.length > 0) {
    for (const ev of records) {
      const u = parseUsageFromTokenUsageRecord(ev.payload);
      if (!u) continue;
      add(u);
      if (!summary.model && typeof ev.payload?.model === 'string') summary.model = ev.payload.model;
    }
    return summary;
  }

  // 旧版只有 event_msg.token_count
  for (const ev of events) {
    if (ev.type === 'event_msg' && ev.payload?.type === 'token_count') {
      const u = parseUsageFromTokenCount(ev.payload.info);
      if (u) add(u);
    }
  }
  return summary;
}

export function closeCodexDb(): void {
  try {
    closeSqliteDb(SQLITE_INSTANCE);
  } catch {
    // ignore
  }
}

// ==================== CLI 测试入口 ====================

if (require.main === module) {
  (async () => {
    const sessions = await listCodexSessions();
    console.log(`共 ${sessions.length} 个 codex sessions`);
    if (sessions.length > 0) {
      const last = sessions[0];
      console.log('最新 session:', {
        id: last.sessionId,
        title: last.title,
        model: last.model,
        tokens: last.tokensUsed,
        cwd: last.workDir,
      });
      const msgs = await listCodexMessages({ sessionId: last.sessionId, rolloutPath: last.rolloutPath });
      console.log(`共 ${msgs.length} 条消息`);
      for (const m of msgs.slice(0, 10)) {
        console.log(
          `[${m.role}] ${(m.text || m.thinking || '').slice(0, 80).replace(/\n/g, ' ')} ` +
            `tokens=${JSON.stringify(m.usage)} tools=${m.toolCalls.length}`,
        );
      }
      const usage = await getCodexSessionUsageSummary(last.sessionId);
      console.log('usage summary:', usage);
    }
  })();
}
