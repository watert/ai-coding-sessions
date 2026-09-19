/**
 * MiniMax Code (mmx) 本地数据访问
 *
 * 数据落盘: ~/.minimax/v2/sessions/<YYYY>/<MM>/<DD>/<HH-mm-ss-SSS>-session_<b64>/messages.jsonl
 * - manifest.json: { schemaVersion, sessionId: 'mvs_…', createdAtMs, updatedAtMs, source, layout, paths }
 * - messages.jsonl: 每行 { message_id, turn_id, message } —— envelope 无 type 字段，靠 message.role 区分
 *   - user:       { role:'user', content:[text], timestamp, canonicalTextRange }
 *   - assistant:  { role:'assistant', content:[thinking|text|toolCall], api, provider, model,
 *                   usage:{input,output,cacheRead,cacheWrite,totalTokens,cost}, stopReason, timestamp, responseId }
 *   - toolResult: { role:'toolResult', toolCallId, toolName, content:[text], details, isError, timestamp }
 *
 * 与 pi 同源（同 Anthropic-style content parts），差异:
 * - envelope 无 parentId / 无 type 字段；turn_id 为同一轮的分组键
 * - user 注入（agent-context / user_profile_missing）与真实输入混在一条 text 里，
 *   真实输入边界由 `canonicalTextRange` 精确给出（[startOffset, endOffset)）
 * - agent-context 里的 `YOUR WORKSPACE DIRECTORY` 是本 session 的 cwd 唯一来源（manifest 不带 cwd）
 * - 无 fork / 无 sidecar 子会话：一个 session 目录 = 一个 session
 *
 * 无原生 title；title 用 canonicalTextRange 剪出的首条真实 user text 截断
 */

import fs from 'fs';
import path from 'path';
import { splitLines } from '../lib/jsonl-cache';
import { resolveHomeDir } from '../lib/home-paths';

// ==================== 路径 ====================

/**
 * mmx sessions 根解析
 * - MMX_SESSIONS_DIR 直接当 sessions 根使用
 * - MINIMAX_DATA_DIR 当 ~/.minimax，自动拼 v2/sessions（dataDir 为 v2 时也认）
 * - 缺省：~/.minimax/v2/sessions
 */
export function resolveMmxSessionsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const home = resolveHomeDir(env);

  if (env.MMX_SESSIONS_DIR?.trim()) {
    return path.resolve(env.MMX_SESSIONS_DIR.trim());
  }
  if (env.MINIMAX_DATA_DIR?.trim()) {
    const abs = path.resolve(env.MINIMAX_DATA_DIR.trim());
    // dataDir 可能给到 ~/.minimax 或 ~/.minimax/v2
    if (path.basename(abs) === 'sessions') return abs;
    if (path.basename(abs) === 'v2') return path.join(abs, 'sessions');
    return path.join(abs, 'v2', 'sessions');
  }
  return path.join(home, '.minimax', 'v2', 'sessions');
}

/** @deprecated 兼容旧引用；运行时请用 getMmxSessionsRoot() 以支持 env 注入 */
export const MMX_SESSIONS_ROOT = resolveMmxSessionsRoot();

export function getMmxSessionsRoot(): string {
  return resolveMmxSessionsRoot();
}

// ==================== 类型 ====================

/** mmx content part（对齐 pi 的 parts 形状） */
export type MmxContentPart =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; thinkingSignature?: string }
  | { type: 'toolCall'; id: string; name: string; arguments?: Record<string, any> };

/** assistant usage（cost 本机恒为 0；pricing 走 models.dev 现算） */
export type MmxUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning?: number;
  totalTokens?: number;
  cost?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    total?: number;
  };
};

/** mmx message 体（三种 role 共用一份结构，字段按 role 可选） */
export type MmxMessage = {
  role: 'user' | 'assistant' | 'toolResult';
  content: MmxContentPart[];
  /** user: 提交时刻；assistant: 请求发起时刻；toolResult: 完成时刻（均为 ms） */
  timestamp?: number;
  /** user 专有：真实输入在 content text 中的字符区间（注入内容不计入） */
  canonicalTextRange?: { startOffset: number; endOffset: number };

  // assistant 专有
  api?: string;
  provider?: string;
  model?: string;
  usage?: MmxUsage;
  stopReason?: string;
  responseId?: string;

  // toolResult 专有
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  details?: unknown;
};

/** messages.jsonl 单行 envelope */
export type MmxMessageEnvelope = {
  message_id: string;
  turn_id: string;
  message: MmxMessage;
};

/** manifest.json */
export type MmxManifest = {
  schemaVersion: number;
  sessionId: string;
  createdAtMs: number;
  updatedAtMs: number;
  source?: string;
  layout?: string;
  paths?: Record<string, string>;
};

/** list / listRefs 返回的最少元数据（懒解析 messages.jsonl 内容） */
export type MmxSessionItem = {
  sessionId: string;
  /** session 目录（含 manifest.json / messages.jsonl） */
  sessionDir: string;
  manifestPath: string;
  messagesPath: string;
  /** 来自 manifest.createdAtMs */
  createdAt: number;
  /** 取 messages.jsonl mtime 与 manifest.updatedAtMs 的较大值 */
  updatedAt: number;
  /** agent-context 里的 YOUR WORKSPACE DIRECTORY（懒解析，可缺） */
  cwd?: string;
  /** mtime:size 形式的便宜脏标记 */
  dirtyMark: string;
  mtimeMs: number;
  size: number;
  /** canonicalTextRange 剪出的首条真实 user text（v1 用作 title） */
  firstUserText?: string;
};

// ==================== 内部 helpers ====================

function numTs(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  if (typeof v === 'string' && v.trim()) {
    const d = Date.parse(v);
    if (Number.isFinite(d) && d > 0) return d;
  }
  return 0;
}

function readJson(filePath: string): any | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

function fileStat(filePath: string): { mtimeMs: number; size: number } {
  try {
    const st = fs.statSync(filePath);
    return { mtimeMs: Math.floor(st.mtimeMs), size: st.size };
  } catch {
    return { mtimeMs: 0, size: 0 };
  }
}

/** 拼接 message 内所有 text part */
export function mmxTextOf(message: MmxMessage | undefined): string {
  if (!message) return '';
  return (message.content || [])
    .map((c) => (c && c.type === 'text' && typeof c.text === 'string' ? c.text : ''))
    .filter(Boolean)
    .join('\n');
}

/**
 * 取 user message 的真实输入：优先 canonicalTextRange 切片，越界/缺失时回退全文。
 * mmx 会把 agent-context / system-reminder 注入和真实输入拼在同一条 text 里，
 * 直接拿全文会把 4KB 注入串当成用户 prompt。
 */
export function mmxUserText(message: MmxMessage | undefined): string {
  const full = mmxTextOf(message);
  const range = message?.canonicalTextRange;
  if (
    range
    && Number.isFinite(range.startOffset)
    && Number.isFinite(range.endOffset)
    && range.startOffset >= 0
    && range.endOffset > range.startOffset
    && range.endOffset <= full.length
  ) {
    const seg = full.slice(range.startOffset, range.endOffset).trim();
    if (seg) return seg;
  }
  return full.trim();
}

/** 从 agent-context 注入里抽 cwd（每个 user message 都带，取首个命中的） */
export function extractWorkspaceDir(text: string): string | undefined {
  const m = text.match(/YOUR WORKSPACE DIRECTORY:\s*(.+)/);
  if (!m) return undefined;
  const dir = m[1].trim();
  return dir && dir !== 'undefined' ? dir : undefined;
}

/** 扫描日期分层目录 <root>/<YYYY>/<MM>/<DD>/<sessionDir>/manifest.json */
function walkSessionDirs(root: string): Array<{ sessionDir: string; manifestPath: string }> {
  if (!fs.existsSync(root)) return [];
  const out: Array<{ sessionDir: string; manifestPath: string }> = [];
  const readDirs = (dir: string): fs.Dirent[] => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
  };
  for (const y of readDirs(root)) {
    if (!y.isDirectory() || !/^\d{4}$/.test(y.name)) continue;
    const yDir = path.join(root, y.name);
    for (const mo of readDirs(yDir)) {
      if (!mo.isDirectory() || !/^\d{2}$/.test(mo.name)) continue;
      const moDir = path.join(yDir, mo.name);
      for (const d of readDirs(moDir)) {
        if (!d.isDirectory() || !/^\d{2}$/.test(d.name)) continue;
        const dDir = path.join(moDir, d.name);
        for (const s of readDirs(dDir)) {
          if (!s.isDirectory() || s.name.startsWith('.')) continue;
          const sessionDir = path.join(dDir, s.name);
          const manifestPath = path.join(sessionDir, 'manifest.json');
          if (fs.existsSync(manifestPath)) out.push({ sessionDir, manifestPath });
        }
      }
    }
  }
  return out;
}

/** 读整个 messages.jsonl 为 envelope 列表（容错：坏行跳过） */
export function readMmxMessages(messagesPath: string): MmxMessageEnvelope[] {
  try {
    const raw = fs.readFileSync(messagesPath, 'utf-8');
    const out: MmxMessageEnvelope[] = [];
    for (const line of splitLines(raw)) {
      const t = line.trim();
      if (!t) continue;
      try {
        const obj = JSON.parse(t);
        if (obj && obj.message && obj.message.role) out.push(obj as MmxMessageEnvelope);
      } catch {
        /* skip malformed line */
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** 仅读前 64KB 找首条真实 user text + cwd（listRefs 预览） */
function peekUserInfo(messagesPath: string): { firstUserText?: string; cwd?: string } {
  const out: { firstUserText?: string; cwd?: string } = {};
  try {
    const fd = fs.openSync(messagesPath, 'r');
    try {
      const buf = Buffer.alloc(65536);
      const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
      const chunk = buf.subarray(0, bytes).toString('utf-8');
      for (const line of splitLines(chunk)) {
        const t = line.trim();
        if (!t) continue;
        let obj: any;
        try {
          obj = JSON.parse(t);
        } catch {
          continue;
        }
        // 末尾行可能被 64KB 截断成坏 JSON —— 只认完整解析成功的
        const msg = obj?.message;
        if (msg?.role !== 'user') continue;
        if (!out.cwd) out.cwd = extractWorkspaceDir(mmxTextOf(msg));
        if (!out.firstUserText) {
          const text = mmxUserText(msg);
          if (text) out.firstUserText = text;
        }
        if (out.cwd && out.firstUserText) break;
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* ignore */
  }
  return out;
}

function loadMmxSessionItems(opts?: { peekUser?: boolean }): MmxSessionItem[] {
  const out: MmxSessionItem[] = [];
  for (const { sessionDir, manifestPath } of walkSessionDirs(getMmxSessionsRoot())) {
    const manifest = readJson(manifestPath) as MmxManifest | null;
    if (!manifest?.sessionId) continue;
    const messagesPath = manifest.paths?.messages && fs.existsSync(manifest.paths.messages)
      ? manifest.paths.messages
      : path.join(sessionDir, 'messages.jsonl');
    const stat = fileStat(messagesPath);
    const createdAt = numTs(manifest.createdAtMs) || stat.mtimeMs;
    const updatedAt = Math.max(stat.mtimeMs || 0, numTs(manifest.updatedAtMs) || 0) || createdAt;
    const peek = opts?.peekUser ? peekUserInfo(messagesPath) : undefined;
    out.push({
      sessionId: String(manifest.sessionId),
      sessionDir,
      manifestPath,
      messagesPath,
      createdAt,
      updatedAt,
      cwd: peek?.cwd,
      dirtyMark: `${stat.mtimeMs}:${stat.size}`,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      firstUserText: peek?.firstUserText,
    });
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out;
}

// ==================== 列表 ====================

/** 列出全部 mmx session（读 manifest + stat；不读 messages 全文） */
export async function listMmxCodeSessions(): Promise<MmxSessionItem[]> {
  return loadMmxSessionItems();
}

/**
 * listRefs 用的轻量扫描：mtime:size 脏标记 + 首条真实 user text + cwd 预览
 * 仅前 64KB，不解析完整 messages.jsonl
 */
export async function listMmxSessionRefs(): Promise<MmxSessionItem[]> {
  return loadMmxSessionItems({ peekUser: true });
}

/** 按 sessionId 精确取 item（list 走一遍；detail / 增量 sync 回退用） */
export async function getMmxSession(sessionId: string): Promise<MmxSessionItem | null> {
  const list = await listMmxCodeSessions();
  return list.find((s) => s.sessionId === sessionId) || null;
}

/** 按 ids 精确取 item（增量 sync 脏 session 专用，避免读遍整个源） */
export async function getMmxSessionItemsByIds(ids: string[]): Promise<MmxSessionItem[]> {
  if (ids.length === 0) return [];
  const want = new Set(ids);
  return (await listMmxCodeSessions()).filter((s) => want.has(s.sessionId));
}
