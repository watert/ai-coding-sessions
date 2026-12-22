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
 * - compaction 后 user 行会移出 messages.jsonl（首行变成 compactionSummary），
 *   正文改由 user-message-locators.jsonl 指向 snapshots/gNNN--ctx_*.jsonl 定位恢复（见下方 locator 段）
 *
 * 与 pi 同源（同 Anthropic-style content parts），差异:
 * - envelope 无 parentId / 无 type 字段；turn_id 为同一轮的分组键
 * - user 注入（agent-context / user_profile_missing）与真实输入混在一条 text 里，
 *   真实输入边界由 `canonicalTextRange` 精确给出（[startOffset, endOffset)）
 * - 无 fork / 无 sidecar 子会话：一个 session 目录 = 一个 session
 *
 * cwd 来源（manifest 不带 cwd）:
 * - 主: `~/.minimax/v2/sqlite/runtime-state.sqlite` 的 local_runtime_sessions.workspace_dir
 *   （260930 起 agent-context 收窄字段，不再注入 YOUR WORKSPACE DIRECTORY）
 * - 兜底: 旧版 agent-context 里的 `YOUR WORKSPACE DIRECTORY`
 *
 * 无原生 title 文件；title 用 canonicalTextRange 剪出的首条真实 user text 截断
 * （sqlite 里另有 runtime 生成的 title，暂未接入）
 */

import fs from 'fs';
import path from 'path';
import { splitLines } from '../lib/jsonl-cache';
import { resolveHomeDir } from '../lib/home-paths';
import { initSqliteDb, getSqliteDb, closeSqliteDb } from '../lib/sqlite';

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

/**
 * mmx 运行时元数据库路径（与 sessions 根同源的 v2 目录）
 * 权威元数据源: local_runtime_sessions.workspace_dir / project_id / title / status
 * MMX_RUNTIME_DB 可显式覆盖；库不存在时调用方降级
 */
export function resolveMmxRuntimeDbPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.MMX_RUNTIME_DB?.trim()) return path.resolve(env.MMX_RUNTIME_DB.trim());
  return path.join(path.dirname(getMmxSessionsRoot()), 'sqlite', 'runtime-state.sqlite');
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

/** mmx message 体（三种主力 role + compactionSummary / custom 共用结构） */
export type MmxMessage = {
  role: 'user' | 'assistant' | 'toolResult' | 'compactionSummary' | 'custom';
  content: MmxContentPart[];
  /** user: 提交时刻；assistant: 请求发起时刻；toolResult: 完成时刻（均为 ms） */
  timestamp?: number;
  /** user 专有：真实输入在 content text 中的字符区间（注入内容不计入） */
  canonicalTextRange?: { startOffset: number; endOffset: number };

  // compactionSummary / custom 专有
  summary?: string;
  tokensBefore?: number;
  customType?: string;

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

/** user-message-locators.jsonl 单行：compaction 后 user 正文的定位信息 */
export type MmxUserLocator = {
  schemaVersion?: number;
  /** 与目标产物内的 envelope.message_id 一致 */
  messageId: string;
  /** 产物代号（对应 history-catalog.artifacts[].generation） */
  generation: number;
  /** 产物内的 1-based 行号 */
  lineNumber: number;
  /** 该行起始字节偏移（首选定位方式） */
  byteOffset: number;
  /** 目标产物的 sha256（对应 history-catalog.artifacts[].revision） */
  artifactRevision: string;
};

/** history-catalog.json 的单个产物（snapshot 历史 / active 当前文件） */
export type MmxHistoryArtifact = {
  revision: string;
  generation: number;
  kind: 'snapshot' | 'active' | string;
  fileName: string;
  byteLength?: number;
  messageCount?: number;
};

/** history-catalog.json */
export type MmxHistoryCatalog = {
  schemaVersion?: number;
  sessionId?: string;
  activeGeneration?: number;
  activeRevision?: string;
  artifacts?: MmxHistoryArtifact[];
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
  /** session 工作目录：sqlite workspace_dir 优先，agent-context 兜底（可缺） */
  cwd?: string;
  /** runtime sqlite 的会话标题（自动生成/审核后的展示标题） */
  title?: string;
  /** runtime sqlite 的会话状态（idle / aborted / error / started …），终态判定权威来源 */
  runtimeStatus?: string;
  /** 父会话 id（subagent / background worker，来自 runtime sqlite parent_session_id） */
  parentSessionId?: string;
  /** mtime:size:cwd:locator mtime:size 形式的便宜脏标记（cwd 变化需重算 project） */
  dirtyMark: string;
  mtimeMs: number;
  size: number;
  /** canonicalTextRange 剪出的首条真实 user text（v1 用作 title） */
  firstUserText?: string;
};

/** runtime-state.sqlite 里 local_runtime_sessions 的元数据子集 */
export type MmxSessionMeta = {
  /** 实际工作目录（default workspace 为每 session 的临时 workspace） */
  workspaceDir?: string;
  /** 所属 project 的工作目录（同一 project 的 session 一致） */
  projectWorkspaceDir?: string;
  projectId?: string;
  isDefaultWorkspace?: boolean;
  title?: string;
  status?: string;
  archived?: boolean;
  /** 父会话 id（子会话 / subagent / background worker） */
  parentSessionId?: string;
  /** 子会话代理名（mavis / worker / explore 等） */
  agentName?: string;
  /** 会话类型（conversation / task 等） */
  sessionKind?: string;
  /** assistant timing 行数:最大行 id，用于缓存脏检测 */
  timingMark?: string;
};

/** assistant 消息时序（local_runtime_message_rows.data_json.usage，单位 ms） */
export type MmxAssistantTiming = {
  /** 首个有效输出 → message_end */
  decodeDurationMs: number;
  /** 请求发起 → message_end；缺省为 0 */
  requestDurationMs: number;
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

// ==================== runtime-state.sqlite ====================

const SQLITE_INSTANCE = 'mmx-runtime-state';

/**
 * 读 sessionId → 元数据映射（workspace_dir / project / title）
 * 库不存在或表缺失时返回空 map，不影响 manifest 扫描路径
 */
export async function loadMmxSessionMetaMap(): Promise<Map<string, MmxSessionMeta>> {
  const out = new Map<string, MmxSessionMeta>();
  const dbPath = resolveMmxRuntimeDbPath();
  if (!fs.existsSync(dbPath)) return out;
  try {
    await initSqliteDb(SQLITE_INSTANCE, () => dbPath, true);
    const rows = getSqliteDb(SQLITE_INSTANCE)
      .prepare(
        'select session_id, workspace_dir, project_workspace_dir, is_default_workspace, project_id, title, status, archived from local_runtime_sessions',
      )
      .all() as Array<Record<string, any>>;
    for (const r of rows) {
      const id = r?.session_id ? String(r.session_id) : '';
      if (!id) continue;
      out.set(id, {
        workspaceDir: r.workspace_dir || undefined,
        projectWorkspaceDir: r.project_workspace_dir || undefined,
        projectId: r.project_id == null ? undefined : String(r.project_id),
        isDefaultWorkspace: Boolean(r.is_default_workspace),
        title: r.title || undefined,
        status: r.status || undefined,
        archived: Boolean(r.archived),
      });
    }
    // 子会话绑定：parent_session_id / agent_name / session_kind（老库缺列时跳过）
    try {
      const childRows = getSqliteDb(SQLITE_INSTANCE)
        .prepare(
          `select session_id, parent_session_id, agent_name, session_kind
           from local_runtime_sessions
           where parent_session_id is not null and parent_session_id != ''`,
        )
        .all() as Array<Record<string, any>>;
      for (const r of childRows) {
        const id = r?.session_id ? String(r.session_id) : '';
        const parentSessionId = r?.parent_session_id ? String(r.parent_session_id) : '';
        if (!id || !parentSessionId) continue;
        const cur = out.get(id) || {};
        cur.parentSessionId = parentSessionId;
        cur.agentName = r.agent_name ? String(r.agent_name) : undefined;
        cur.sessionKind = r.session_kind ? String(r.session_kind) : undefined;
        out.set(id, cur);
      }
    } catch {
      /* 老库缺 parent_session_id / agent_name 等列 */
    }
    // 同库读 assistant timing 的脏标记（表缺失时跳过，不影响 meta）
    try {
      const markRows = getSqliteDb(SQLITE_INSTANCE)
        .prepare(
          `select session_id, count(*) as cnt, coalesce(max(id), 0) as max_id
           from local_runtime_message_rows
           where role = 'assistant'
             and json_extract(data_json, '$.usage.decode_duration_ms') is not null
           group by session_id`,
        )
        .all() as Array<Record<string, any>>;
      for (const r of markRows) {
        const id = r?.session_id ? String(r.session_id) : '';
        if (!id) continue;
        const cur = out.get(id) || {};
        cur.timingMark = `${Number(r.cnt) || 0}:${Number(r.max_id) || 0}`;
        out.set(id, cur);
      }
    } catch {
      /* 老库无 local_runtime_message_rows 表 */
    }
  } catch (e) {
    console.warn('[mmx-code] runtime-state.sqlite 读取失败:', e);
  } finally {
    closeSqliteDb(SQLITE_INSTANCE);
  }
  return out;
}

/**
 * 读 assistant 消息时序（runtime-state.sqlite → local_runtime_message_rows.usage）
 * 返回 sessionId → messageId → timing；messageId 优先 canonical_message_id（对齐 messages.jsonl），
 * 同时兜底登记 msg_id。缺库/缺表/未落盘 timing 时返回空 map。
 */
export async function loadMmxAssistantTimingMap(
  sessionIds?: string[],
): Promise<Map<string, Map<string, MmxAssistantTiming>>> {
  const out = new Map<string, Map<string, MmxAssistantTiming>>();
  if (sessionIds && sessionIds.length === 0) return out;
  const dbPath = resolveMmxRuntimeDbPath();
  if (!fs.existsSync(dbPath)) return out;
  try {
    await initSqliteDb(SQLITE_INSTANCE, () => dbPath, true);
    const db = getSqliteDb(SQLITE_INSTANCE);
    const hasTable = db
      .prepare("select 1 as ok from sqlite_master where type = 'table' and name = 'local_runtime_message_rows'")
      .get();
    if (!hasTable) return out;
    const filter = sessionIds?.length
      ? `and session_id in (${sessionIds.map(() => '?').join(',')})`
      : '';
    const rows = db
      .prepare(
        `select session_id,
                json_extract(data_json, '$.canonical_message_id') as canonical_id,
                json_extract(data_json, '$.msg_id') as msg_id,
                json_extract(data_json, '$.usage.decode_duration_ms') as decode_ms,
                json_extract(data_json, '$.usage.request_duration_ms') as request_ms
         from local_runtime_message_rows
         where role = 'assistant'
           and json_extract(data_json, '$.usage.decode_duration_ms') is not null
           ${filter}`,
      )
      .all(...(sessionIds || [])) as Array<Record<string, any>>;
    for (const r of rows) {
      const sid = r?.session_id ? String(r.session_id) : '';
      if (!sid) continue;
      const decodeMs = Number(r.decode_ms);
      if (!Number.isFinite(decodeMs) || decodeMs <= 0) continue;
      const requestMs = Number(r.request_ms);
      const timing: MmxAssistantTiming = {
        decodeDurationMs: decodeMs,
        requestDurationMs: Number.isFinite(requestMs) && requestMs > 0 ? requestMs : 0,
      };
      let perSession = out.get(sid);
      if (!perSession) {
        perSession = new Map();
        out.set(sid, perSession);
      }
      for (const id of [r.canonical_id, r.msg_id]) {
        const key = id ? String(id) : '';
        if (key) perSession.set(key, timing);
      }
    }
  } catch (e) {
    console.warn('[mmx-code] runtime-state.sqlite timing 读取失败:', e);
  } finally {
    closeSqliteDb(SQLITE_INSTANCE);
  }
  return out;
}

/** 拼接 message 内所有 text part */
export function mmxTextOf(message: MmxMessage | undefined): string {
  if (!message) return '';
  // 少数 mmx envelope 把 content 落成纯字符串（而非 text part 数组），直接 .map 会炸
  const content: any = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((c) => (c && c.type === 'text' && typeof c.text === 'string' ? c.text : ''))
    .filter(Boolean)
    .join('\n');
}

/**
 * 判断是否 mmx 系统注入的伪 user 消息（如 <background-task-finished> / <system-reminder>）：
 * - 合法 canonicalTextRange 为空区间（start===end）或切片空白时，属于系统注入而非用户提问
 * - 缺失/越界 range 时，剥离已知系统注入标签后为空白也视为系统注入
 */
export function isMmxSystemUserMessage(message: MmxMessage | undefined): boolean {
  if (!message || message.role !== 'user') return false;
  const full = mmxTextOf(message);
  const range = message.canonicalTextRange;
  if (
    range
    && Number.isFinite(range.startOffset)
    && Number.isFinite(range.endOffset)
    && range.startOffset >= 0
    && range.endOffset >= range.startOffset
    && range.endOffset <= full.length
  ) {
    if (range.endOffset === range.startOffset) return true;
    return full.slice(range.startOffset, range.endOffset).trim() === '';
  }
  const stripped = full
    .replace(/<background-task-finished>[\s\S]*?<\/background-task-finished>/g, '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .trim();
  return stripped === '';
}

/**
 * 取 user message 的真实输入：优先 canonicalTextRange 切片，越界/缺失时回退全文。
 * mmx 会把 agent-context / system-reminder 注入和真实输入拼在同一条 text 里，
 * 直接拿全文会把 4KB 注入串当成用户 prompt；系统注入伪 user 直接返回空串。
 */
export function mmxUserText(message: MmxMessage | undefined): string {
  if (isMmxSystemUserMessage(message)) return '';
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

// ==================== compaction 后的 user locator ====================

/**
 * mmx 长会话 compaction 后，messages.jsonl 只剩 summary + assistant/toolResult，
 * user 正文被移入 user-message-locators.jsonl，指向历史快照产物：
 *   ~/.minimax/v2/sessions/<日期>/<session>/snapshots/g<12位generation>--ctx_<uuid>.jsonl
 * 对位规则:
 * - locator.artifactRevision (sha256) → history-catalog.artifacts[].revision
 * - artifacts[].fileName 相对 snapshots/（kind=snapshot）或 session 目录（kind=active）
 * - locator.byteOffset = 该行起始字节；lineNumber 作兜底
 * - 命中行 envelope.message_id 必须等于 locator.messageId，否则视为错位丢弃
 */

export function readMmxUserLocators(sessionDir: string): MmxUserLocator[] {
  const file = path.join(sessionDir, 'user-message-locators.jsonl');
  const raw = (() => {
    try {
      return fs.readFileSync(file, 'utf-8');
    } catch {
      return '';
    }
  })();
  const out: MmxUserLocator[] = [];
  for (const line of splitLines(raw)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const o = JSON.parse(t);
      if (!o || !o.messageId || !o.artifactRevision) continue;
      out.push({
        schemaVersion: o.schemaVersion,
        messageId: String(o.messageId),
        generation: Number(o.generation) || 0,
        lineNumber: Number(o.lineNumber) || 0,
        byteOffset: Number(o.byteOffset) || 0,
        artifactRevision: String(o.artifactRevision),
      });
    } catch {
      /* skip malformed */
    }
  }
  return out;
}

export function readMmxHistoryCatalog(sessionDir: string): MmxHistoryCatalog | null {
  const o = readJson(path.join(sessionDir, 'history-catalog.json'));
  return o && typeof o === 'object' ? (o as MmxHistoryCatalog) : null;
}

/** 按 revision / generation 解析 locator 指向的产物文件（不存在返回 null） */
function resolveLocatorArtifact(
  sessionDir: string,
  catalog: MmxHistoryCatalog | null,
  locator: MmxUserLocator,
): string | null {
  const art = catalog?.artifacts?.find((a) => a?.revision === locator.artifactRevision);
  if (art?.fileName) {
    const p = art.kind === 'snapshot'
      ? path.join(sessionDir, 'snapshots', art.fileName)
      : path.join(sessionDir, art.fileName);
    if (fs.existsSync(p)) return p;
  }
  // 兜底: history-catalog 缺项时按 generation 前缀在 snapshots/ 里找
  const prefix = `g${String(locator.generation).padStart(12, '0')}--`;
  try {
    for (const name of fs.readdirSync(path.join(sessionDir, 'snapshots'))) {
      if (name.startsWith(prefix) && name.endsWith('.jsonl')) {
        const p = path.join(sessionDir, 'snapshots', name);
        if (fs.existsSync(p)) return p;
      }
    }
  } catch {
    /* snapshots 目录可能不存在（老布局） */
  }
  return null;
}

/** 从 byteOffset 读一行（跨 64KB 分块，按 0x0a 切；JSON 内换行已转义） */
function readJsonlLineAtOffset(filePath: string, byteOffset: number): any | null {
  if (!Number.isFinite(byteOffset) || byteOffset < 0) return null;
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(65536);
    const chunks: Buffer[] = [];
    let pos = byteOffset;
    // 单行上限 4MB，防坏 offset 把整文件读进内存
    while (pos - byteOffset < 4 * 1024 * 1024) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      const view = buf.subarray(0, n);
      const nl = view.indexOf(0x0a);
      if (nl >= 0) {
        chunks.push(Buffer.from(view.subarray(0, nl)));
        break;
      }
      chunks.push(Buffer.from(view));
      pos += n;
    }
    if (!chunks.length) return null;
    const text = Buffer.concat(chunks).toString('utf-8').trim();
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** 从 1-based 行号流式读一行（byteOffset 失效时的兜底） */
function readJsonlLineAtNumber(filePath: string, lineNumber: number): any | null {
  if (!Number.isFinite(lineNumber) || lineNumber < 1) return null;
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(1024 * 1024);
    let lineNo = 1;
    let carry: Buffer[] = [];
    let pos = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      const view = buf.subarray(0, n);
      let start = 0;
      let nl = view.indexOf(0x0a, start);
      while (nl >= 0) {
        const seg = view.subarray(start, nl);
        if (lineNo === lineNumber) {
          const text = Buffer.concat([...carry, Buffer.from(seg)]).toString('utf-8').trim();
          return text ? JSON.parse(text) : null;
        }
        carry = [];
        lineNo++;
        start = nl + 1;
        nl = view.indexOf(0x0a, start);
      }
      // 行跨块：保留残片
      if (start < view.length) carry.push(Buffer.from(view.subarray(start)));
      pos += n;
    }
    if (lineNo === lineNumber && carry.length) {
      const text = Buffer.concat(carry).toString('utf-8').trim();
      return text ? JSON.parse(text) : null;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** 读 locator 指向的 user envelope；message_id 不匹配时视为错位 */
function readEnvelopeForLocator(
  sessionDir: string,
  catalog: MmxHistoryCatalog | null,
  locator: MmxUserLocator,
): MmxMessageEnvelope | null {
  const filePath = resolveLocatorArtifact(sessionDir, catalog, locator);
  if (!filePath) return null;
  const pick = (obj: any): MmxMessageEnvelope | null => {
    if (!obj || obj.message_id !== locator.messageId) return null;
    if (!obj.message || obj.message.role !== 'user') return null;
    return obj as MmxMessageEnvelope;
  };
  const byOffset = pick(readJsonlLineAtOffset(filePath, locator.byteOffset));
  if (byOffset) return byOffset;
  // byteOffset 失效（产物被重写/偏移错位）→ 行号兜底
  return pick(readJsonlLineAtNumber(filePath, locator.lineNumber));
}

/** 读取全部 locator 指向的 user envelope（去重，按 timestamp 升序） */
export function readMmxLocatedUserEnvelopes(sessionDir: string): MmxMessageEnvelope[] {
  const locators = readMmxUserLocators(sessionDir);
  if (!locators.length) return [];
  const catalog = readMmxHistoryCatalog(sessionDir);
  const seen = new Set<string>();
  const out: Array<{ env: MmxMessageEnvelope; ts: number }> = [];
  for (const loc of locators) {
    if (seen.has(loc.messageId)) continue;
    const env = readEnvelopeForLocator(sessionDir, catalog, loc);
    if (!env) continue;
    seen.add(loc.messageId);
    out.push({ env, ts: numTs(env.message?.timestamp) });
  }
  out.sort((a, b) => a.ts - b.ts);
  return out.map((x) => x.env);
}

/**
 * 合并 messages.jsonl 与 locator 恢复的 user 消息。
 * - 已有 message_id 的跳过（老布局 user 仍在 messages.jsonl，行为不变）
 * - 按 timestamp 稳定插入；同刻 user 优先于 assistant
 */
export function mergeMmxEnvelopes(
  base: MmxMessageEnvelope[],
  extra: MmxMessageEnvelope[],
): MmxMessageEnvelope[] {
  const baseIds = new Set(base.map((e) => String(e.message_id || '')));
  const fresh = extra.filter((e) => e?.message_id && !baseIds.has(String(e.message_id)));
  if (!fresh.length) return base;
  // 缺 timestamp 的条目沿用前一条时间，保持原相对顺序
  let lastTs = 0;
  const items = [
    ...base.map((env, i) => ({ env, i, ts: numTs(env.message?.timestamp) })),
    ...fresh.map((env, i) => ({ env, i: base.length + i, ts: numTs(env.message?.timestamp) })),
  ].map((it) => {
    if (it.ts > 0) lastTs = it.ts;
    return { ...it, key: it.ts > 0 ? it.ts : lastTs };
  });
  items.sort((a, b) => {
    if (a.key !== b.key) return a.key - b.key;
    const au = a.env.message?.role === 'user' ? 0 : 1;
    const bu = b.env.message?.role === 'user' ? 0 : 1;
    if (au !== bu) return au - bu;
    return a.i - b.i;
  });
  return items.map((it) => it.env);
}

/** 按 generation 升序列出 snapshots/g<N>--*.jsonl 历史快照文件 */
export function listMmxSnapshotFiles(sessionDir: string): string[] {
  const snapDir = path.join(sessionDir, 'snapshots');
  try {
    const entries: Array<{ gen: number; name: string; full: string }> = [];
    for (const name of fs.readdirSync(snapDir)) {
      const m = name.match(/^g(\d+)--.+\.jsonl$/);
      if (!m) continue;
      const full = path.join(snapDir, name);
      try {
        if (fs.statSync(full).isFile()) entries.push({ gen: Number(m[1]), name, full });
      } catch {
        /* ignore stat error */
      }
    }
    entries.sort((a, b) => (a.gen !== b.gen ? a.gen - b.gen : a.name.localeCompare(b.name)));
    return entries.map((e) => e.full);
  } catch {
    return [];
  }
}

/**
 * 读全部历史快照 + 当前 active messages.jsonl，并保留 locator 兜底。
 *
 * 背景:
 * - mmx compaction 时旧 messages.jsonl 会整体归档到 snapshots/g<N>--ctx_<uuid>.jsonl，
 *   active messages.jsonl 从 compactionSummary 重新起段（包含后续 assistant / toolResult / tokens）
 * - 早期版本写 user-message-locators.jsonl + history-catalog.json，新版已不再落这两个文件
 * - 因此优先按代际顺序拼装 snapshots/g*.jsonl + messages.jsonl（按 message_id 去重），
 *   再用 locator 补齐可能落在非标准文件名里的历史 user
 */
export function readMmxMessagesWithLocators(
  messagesPath: string,
  sessionDir: string,
): MmxMessageEnvelope[] {
  const files = [...listMmxSnapshotFiles(sessionDir), messagesPath];
  const seenIds = new Set<string>();
  const combined: MmxMessageEnvelope[] = [];
  for (const file of files) {
    for (const env of readMmxMessages(file)) {
      const id = env?.message_id ? String(env.message_id) : '';
      if (id) {
        if (seenIds.has(id)) continue;
        seenIds.add(id);
      }
      combined.push(env);
    }
  }
  const extra = readMmxLocatedUserEnvelopes(sessionDir);
  if (!extra.length) return combined;
  return mergeMmxEnvelopes(combined, extra);
}

/** 仅读前 64KB 找首条真实 user text + cwd（单文件） */
function peekFirstUserFromFile(
  filePath: string,
  acc: { firstUserText?: string; cwd?: string },
): void {
  try {
    const fd = fs.openSync(filePath, 'r');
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
        if (!acc.cwd) acc.cwd = extractWorkspaceDir(mmxTextOf(msg));
        if (!acc.firstUserText) {
          const text = mmxUserText(msg);
          if (text) acc.firstUserText = text;
        }
        if (acc.cwd && acc.firstUserText) break;
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* ignore */
  }
}

/** 仅读前 64KB 找首条真实 user text + cwd（listRefs 预览；优先首代 snapshot） */
function peekUserInfo(messagesPath: string, sessionDir: string): { firstUserText?: string; cwd?: string } {
  const out: { firstUserText?: string; cwd?: string } = {};
  const snapshots = listMmxSnapshotFiles(sessionDir);
  if (snapshots.length > 0) {
    peekFirstUserFromFile(snapshots[0], out);
  }
  if (!out.firstUserText || !out.cwd) {
    peekFirstUserFromFile(messagesPath, out);
  }
  // 兜底：前 64KB 未找到时从 locator 指回的 snapshot 取首条
  if (!out.firstUserText) {
    for (const env of readMmxLocatedUserEnvelopes(sessionDir)) {
      const msg = env.message;
      if (!out.cwd) out.cwd = extractWorkspaceDir(mmxTextOf(msg));
      const text = mmxUserText(msg);
      if (text) {
        out.firstUserText = text;
        break;
      }
    }
  }
  return out;
}

async function loadMmxSessionItems(opts?: { peekUser?: boolean }): Promise<MmxSessionItem[]> {
  const metaMap = await loadMmxSessionMetaMap();
  const out: MmxSessionItem[] = [];
  for (const { sessionDir, manifestPath } of walkSessionDirs(getMmxSessionsRoot())) {
    const manifest = readJson(manifestPath) as MmxManifest | null;
    if (!manifest?.sessionId) continue;
    const messagesPath = manifest.paths?.messages && fs.existsSync(manifest.paths.messages)
      ? manifest.paths.messages
      : path.join(sessionDir, 'messages.jsonl');
    const stat = fileStat(messagesPath);
    // locator 与 snapshots 标记纳入脏检测：compaction 后历史消息迁入 snapshots/g*.jsonl，
    // 需确保旧缓存能自动触发重算
    const locStat = fileStat(path.join(sessionDir, 'user-message-locators.jsonl'));
    const snapFiles = listMmxSnapshotFiles(sessionDir);
    let totalSnapSize = 0;
    let maxSnapMtime = 0;
    for (const sf of snapFiles) {
      const s = fileStat(sf);
      totalSnapSize += s.size;
      if (s.mtimeMs > maxSnapMtime) maxSnapMtime = s.mtimeMs;
    }
    const snapMark = `${snapFiles.length}:${totalSnapSize}:${maxSnapMtime}`;
    const createdAt = numTs(manifest.createdAtMs) || stat.mtimeMs;
    const updatedAt = Math.max(stat.mtimeMs || 0, numTs(manifest.updatedAtMs) || 0) || createdAt;
    const peek = opts?.peekUser ? peekUserInfo(messagesPath, sessionDir) : undefined;
    const meta = metaMap.get(String(manifest.sessionId));
    // sqlite 的 project workspace 才是 session 展示用的 project（default 项目时为临时 workspace）
    const cwd = meta?.projectWorkspaceDir || meta?.workspaceDir || peek?.cwd;
    const timingMark = meta?.timingMark || '';
    const parentSessionId = meta?.parentSessionId;
    const title = meta?.title;
    const runtimeStatus = meta?.status;
    out.push({
      sessionId: String(manifest.sessionId),
      sessionDir,
      manifestPath,
      messagesPath,
      createdAt,
      updatedAt,
      cwd,
      title,
      runtimeStatus,
      parentSessionId,
      dirtyMark: `${stat.mtimeMs}:${stat.size}:${cwd || ''}:${locStat.mtimeMs}:${locStat.size}:${snapMark}:${timingMark}:${parentSessionId || ''}:${title || ''}:${runtimeStatus || ''}`,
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
