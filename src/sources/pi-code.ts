/**
 * Pi (badlogic/pi-mono) 本地数据访问
 *
 * 数据落盘: ~/.pi/agent/sessions/<cwd-slug>/<ISO-ts>_<uuid>.jsonl
 * - 首行: {type:"session", version:3, id, timestamp, cwd}
 * - 事件流: session | model_change | thinking_level_change | message | compaction | custom
 * - 未知 type 事件容错跳过（v3 格式仍在快速迭代）
 * 无原生 title；title 用首条 user text 截断（v1 接受 isWeakTitle 不认现状）
 *
 * pi-subagents 子会话（插件 sidecar，非虚拟 id）:
 *   <stem>.jsonl 旁的 <stem>/<runId>/run-N/session.jsonl
 *   parent_id = 最近一层 sidecar 对应的 jsonl header.id
 *   spawn_group_id = 同父下 createdAt 间隔 ≤30s 的并发簇
 *   不扫 cwd-slug/subagent-artifacts/（transcript 格式不同）
 *
 * forks/*.jsonl（pi 原生 fork / mission worker）:
 *   整份拷贝父 transcript 再追加 Task；inherited 事件从 convert 里剥掉，
 *   否则父 usage 会被每个 fork 再计一遍（本机实测 13 fork × ~40M ≈ 540M 虚高）
 */

import fs from 'fs';
import path from 'path';
import { splitLines } from '../lib/jsonl-cache';
import { resolveHomeDir } from '../lib/home-paths';

// ==================== 路径 ====================

/**
 * Pi sessions 根解析
 * - PI_SESSIONS_DIR 直接当 sessions 根使用（basename 即便不是 sessions 也认）
 * - PI_HOME 当 ~/.pi，自动拼 /agent/sessions
 * - 缺省：~/.pi/agent/sessions
 */
export function resolvePiSessionsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const home = resolveHomeDir(env);

  // PI_SESSIONS_DIR 优先：env 直接给 sessions 根，不做 normalize
  if (env.PI_SESSIONS_DIR?.trim()) {
    return path.resolve(env.PI_SESSIONS_DIR.trim());
  }
  // PI_HOME：~/.pi，自动拼 agent/sessions
  if (env.PI_HOME?.trim()) {
    const abs = path.resolve(env.PI_HOME.trim());
    if (path.basename(abs) === 'agent') return path.join(abs, 'sessions');
    return path.join(abs, 'agent', 'sessions');
  }
  return path.join(home, '.pi', 'agent', 'sessions');
}

/** @deprecated 兼容旧引用；运行时请用 getPiSessionsRoot() 以支持 env 注入 */
export const PI_SESSIONS_ROOT = resolvePiSessionsRoot();

export function getPiSessionsRoot(): string {
  return resolvePiSessionsRoot();
}

// ==================== 类型 ====================

/** pi session header (首行 type=session) */
export type PiSessionHeader = {
  type: 'session';
  version: number;
  id: string;
  timestamp: string;
  cwd: string;
};

/** pi message envelope (顶层含 id/parentId/timestamp; message 含 role) */
export type PiMessageEnvelope = {
  type: 'message';
  id: string;
  parentId: string | null;
  timestamp: string;
  message: {
    role: 'user' | 'assistant' | 'toolResult';
    content: Array<
      | { type: 'text'; text: string }
      | { type: 'thinking'; thinking: string; thinkingSignature?: string }
      | {
          type: 'toolCall';
          id: string;
          name: string;
          arguments: Record<string, any>;
        }
    >;
    /** assistant only */
    api?: string;
    provider?: string;
    model?: string;
    stopReason?: string;
    rawStopReason?: string;
    /** provider 报错原文（如 429 rate limit）；stopReason=error 时落盘 */
    errorMessage?: string;
    responseId?: string;
    timestamp?: number;
    usage?: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      reasoning: number;
      totalTokens: number;
      cost: {
        input: number;
        output: number;
        cacheRead: number;
        cacheWrite: number;
        total: number;
      };
    };
    /** toolResult only */
    toolCallId?: string;
    toolName?: string;
    isError?: boolean;
    /** toolResult 工具执行耗时 (ms; pi ≥ 2026-10-08 才有, 更早版本缺省) */
    durationMs?: number;
    /** toolResult timestamp (ms) */
    timestamp2?: number;
  };
};

export type PiEvent = PiMessageEnvelope | PiCustomEnvelope | { type: string; [k: string]: any };

/** pi compaction entry（context 压缩；usage 为生成 summary 的 LLM 调用） */
export type PiCompactionEnvelope = {
  type: 'compaction';
  id: string;
  parentId: string | null;
  timestamp: string;
  summary: string;
  firstKeptEntryId?: string;
  tokensBefore?: number;
  usage?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning: number;
    totalTokens: number;
    cost?: { total?: number };
  };
  fromHook?: boolean;
};

/** pi 扩展 custom entry（extensions/pi-timing.ts 落盘的时序数据等；不进 LLM context） */
export type PiCustomEnvelope = {
  type: 'custom';
  id: string;
  parentId: string | null;
  timestamp: string;
  customType: string;
  data?: unknown;
};

/** list / listRefs 返回的最少元数据（懒解析 jsonl 内容） */
export type PiSessionItem = {
  sessionId: string;
  /** jsonl 路径 */
  filePath: string;
  /** cwd-slug 目录名（仅展示 / 调试） */
  cwdSlug: string;
  /** 来自 session header 的 cwd */
  cwd: string;
  createdAt: number;
  updatedAt: number;
  /** 第一条 user message 的截断预览（v1 用作 title） */
  firstUserText?: string;
  /** mtime:size 形式的便宜脏标记 */
  dirtyMark: string;
  /** 文件 mtime ms */
  mtimeMs: number;
  /** 文件 size bytes */
  size: number;
  /** pi-subagents sidecar 子会话的父 session id */
  parentId?: string;
  /** delegate 任务的真实标题（来自 runtime root 的 task 元数据 name） */
  titleHint?: string;
  /** pi-background-tasks delegate：run 目录名 `<父sessionId>-<pid>` */
  delegateRunDir?: string;
  /** pi-background-tasks delegate：taskId，用于取 seed.json 里的 directive */
  delegateTaskId?: string;
  /** 父 jsonl 路径（fork 剥 inherited 事件用） */
  parentFilePath?: string;
  /** 同父并发簇（createdAt 间隔 ≤30s） */
  spawnGroupId?: string;
};

/** 单条 jsonl 内的轻量行迭代（容错） */
export type PiRawLine = Record<string, any>;

// ==================== delegate runtime root ====================

/**
 * pi-background-tasks（本地 fork）的 runtime root。
 *
 * 上游把 delegate 产物硬编码在 `<cwd>/.pi/delegate/`，child session 由
 * `pi --session-dir` 落在 `<cwd>/.pi/delegate/<run>/<taskId>/child-session/`，
 * 完全在 `~/.pi/agent/sessions` 之外。本 fork 改为统一落在 runtime root：
 * `PI_BG_RUNTIME_DIR` 或 `~/.pi/bg-tasks`。
 *
 * 解析规则必须与插件侧 `src/core/runtime-root.ts` 一致，否则两边会指向不同目录。
 */
export function resolvePiRuntimeRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PI_BG_RUNTIME_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(resolveHomeDir(env), '.pi', 'bg-tasks');
}

/** delegate run 目录名 `<父 sessionId>-<pid>` → 父 sessionId */
function parentSessionIdFromRunDir(runDir: string): string | undefined {
  const m = /^(.+?)-\d+$/.exec(runDir);
  return m?.[1] || undefined;
}

/** `<root>/tasks/<runDir>/<taskId>.json` 里的 `name`（delegate 任务的真实标题） */
function readDelegateTaskName(runtimeRoot: string, runDir: string, taskId: string): string | undefined {
  try {
    const raw = fs.readFileSync(
      path.join(runtimeRoot, 'tasks', runDir, `${taskId}.json`),
      'utf-8',
    );
    const obj = JSON.parse(raw) as { name?: unknown };
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    return name || undefined;
  } catch {
    return undefined;
  }
}

/** `<root>/delegate/<runDir>/<taskId>/seed.json` 的 directive.text（真正的任务描述） */
export function readDelegateDirective(runtimeRoot: string, runDir: string, taskId: string): string | undefined {
  try {
    const raw = fs.readFileSync(
      path.join(runtimeRoot, 'delegate', runDir, taskId, 'seed.json'),
      'utf-8',
    );
    const obj = JSON.parse(raw) as { directive?: { text?: unknown } };
    const text = obj.directive?.text;
    return typeof text === 'string' && text.trim() ? text.trim() : undefined;
  } catch {
    return undefined;
  }
}

type DelegateFileHit = PiFileHit & { runDir: string; taskId: string; parentSessionId?: string };

/**
 * 扫 `<runtimeRoot>/delegate/<父sessionId>-<pid>/<taskId>/child-session/*.jsonl`。
 *
 * child session 的 header.cwd 就是父会话的 cwd（pi 写 header 时用传入的 cwd），
 * 所以项目归属直接复用主扫描得到的 cwd→slug 映射，不需要自己推导 slug。
 */
function walkDelegateFiles(runtimeRoot: string): DelegateFileHit[] {
  const base = path.join(runtimeRoot, 'delegate');
  if (!fs.existsSync(base)) return [];
  const out: DelegateFileHit[] = [];
  let runDirs: fs.Dirent[];
  try {
    runDirs = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const run of runDirs) {
    if (!run.isDirectory() || run.name.startsWith('.')) continue;
    const runDir = path.join(base, run.name);
    let tasks: fs.Dirent[];
    try {
      tasks = fs.readdirSync(runDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const task of tasks) {
      if (!task.isDirectory() || task.name.startsWith('.')) continue;
      const childDir = path.join(runDir, task.name, 'child-session');
      let files: fs.Dirent[];
      try {
        files = fs.readdirSync(childDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
        out.push({
          filePath: path.join(childDir, f.name),
          // cwdSlug 稍后按 header.cwd 回填
          cwdSlug: '',
          runDir: run.name,
          taskId: task.name,
          parentSessionId: parentSessionIdFromRunDir(run.name),
        });
      }
    }
  }
  return out;
}

// ==================== 内部 helpers ====================

function numTs(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  if (typeof v === 'string' && v.trim()) {
    const d = Date.parse(v);
    if (Number.isFinite(d) && d > 0) return d;
  }
  return 0;
}

/**
 * 仅读首行解析 session header（轻量，list 路径）。
 * 只读前 8KB：header 恒为首行且 < 300B，而 pi 单文件动辄 20~30MB，
 * 全量 readFileSync 会让 refs 阶段串行读几 GB、卡死 event loop（实测 pi refs 2.7~3.4s）。
 */
function readHeader(filePath: string): PiSessionHeader | null {
  const HEADER_BYTES = 8192;
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = sharedHeaderBuf;
      const bytes = fs.readSync(fd, buf, 0, HEADER_BYTES, 0);
      const chunk = buf.subarray(0, bytes).toString('utf-8');
      // 仅取首条非空行
      for (const line of splitLines(chunk)) {
        const t = line.trim();
        if (!t) continue;
        let obj: any;
        try {
          obj = JSON.parse(t);
        } catch {
          return null;
        }
        if (obj && obj.type === 'session') return obj as PiSessionHeader;
        // 兜底：首行不是 session 也算无 header
        return null;
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* ignore */
  }
  return null;
}

/** 复用读 header 的缓冲，避免每次 Buffer.alloc(8KB) */
const sharedHeaderBuf = Buffer.alloc(8192);

/** sessionId → jsonl 路径（listRefs 扫描时顺带维护；供按 id 快速确认存活，免整目录 walk） */
const piPathById = new Map<string, string>();

export function getPiSessionPath(sessionId: string): string | undefined {
  return piPathById.get(sessionId);
}

/**
 * header 解析缓存：key = filePath，按 mtime+size 失效。
 * 热路径（sweep 每 2min / 脏检每 90s）绝大多数文件未变，省掉 2300+ 次 open+read+close。
 */
const headerCache = new Map<string, { mtimeMs: number; size: number; header: PiSessionHeader | null }>();
const HEADER_CACHE_MAX = 20_000;

function readHeaderCached(
  filePath: string,
  stat: { mtimeMs: number; size: number },
): PiSessionHeader | null {
  const hit = headerCache.get(filePath);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.header;
  const header = readHeader(filePath);
  headerCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, header });
  if (headerCache.size > HEADER_CACHE_MAX) {
    const oldest = headerCache.keys().next();
    if (!oldest.done) headerCache.delete(oldest.value);
  }
  return header;
}

/** 文件 stat → dirty mark 与 mtime */
function fileStat(filePath: string): { mtimeMs: number; size: number } {
  try {
    const st = fs.statSync(filePath);
    return { mtimeMs: Math.floor(st.mtimeMs), size: st.size };
  } catch {
    return { mtimeMs: 0, size: 0 };
  }
}

type PiFileHit = { filePath: string; cwdSlug: string; parentFilePath?: string };

/** 同父并发簇：间隔超过此时长视为新一轮 spawn */
const SPAWN_GROUP_GAP_MS = 30_000;

/**
 * 子 jsonl 的父文件：沿目录上走，命中 `<dir>.jsonl`（pi-subagents sidecar 约定）。
 * 例: STEM/run/run-0/session.jsonl → STEM.jsonl
 *     STEM/run/run-0/session/nested/run-0/session.jsonl → STEM/run/run-0/session.jsonl
 */
function inferParentJsonl(childFile: string, projectDir: string): string | undefined {
  const project = path.resolve(projectDir);
  const self = path.resolve(childFile);
  let dir = path.dirname(self);
  while (dir === project || dir.startsWith(project + path.sep)) {
    const candidate = `${dir}.jsonl`;
    if (candidate !== self && fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/** `<stem>/forks/<ISO>_<id>.jsonl`：pi 把父会话拷进 worker 的工作副本 */
export function isPiForkSessionPath(filePath: string): boolean {
  return /(^|[\\/])forks[\\/]/.test(filePath);
}

/** 收集 jsonl 里带 id 的事件（fork 对账用；坏行跳过） */
export function collectPiEventIds(filePath: string): Set<string> {
  const ids = new Set<string>();
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    for (const line of splitLines(raw)) {
      const t = line.trim();
      if (!t) continue;
      try {
        const obj = JSON.parse(t);
        if (obj && typeof obj.id === 'string') ids.add(obj.id);
      } catch {
        /* skip */
      }
    }
  } catch {
    /* ignore missing parent */
  }
  return ids;
}

/** 丢掉与父 jsonl 同 id 的事件（fork 拷贝的父 transcript） */
export function dropInheritedPiEvents(events: PiEvent[], parentFilePath?: string | null): PiEvent[] {
  if (!parentFilePath) return events;
  const ids = collectPiEventIds(parentFilePath);
  if (!ids.size) return events;
  return events.filter((ev) => {
    const id = (ev as { id?: unknown })?.id;
    return typeof id !== 'string' || !ids.has(id);
  });
}

/** 读 jsonl；fork 则剥 inherited，避免父 usage 重复计入 */
export function readPiEventsForConvert(session: {
  filePath: string;
  parentFilePath?: string;
}): PiEvent[] {
  const events = readPiSessionEvents(session.filePath);
  if (!isPiForkSessionPath(session.filePath) || !session.parentFilePath) return events;
  return dropInheritedPiEvents(events, session.parentFilePath);
}

function walkNestedJsonl(dir: string, projectDir: string, cwdSlug: string, out: PiFileHit[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'subagent-artifacts') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      walkNestedJsonl(full, projectDir, cwdSlug, out);
    } else if (e.isFile() && e.name.endsWith('.jsonl')) {
      out.push({
        filePath: full,
        cwdSlug,
        parentFilePath: inferParentJsonl(full, projectDir),
      });
    }
  }
}

/** 扫 cwd-slug/*.jsonl + 其 sidecar 目录内嵌套 jsonl（pi-subagents 子会话） */
function walkSessionFiles(root: string): PiFileHit[] {
  if (!fs.existsSync(root)) return [];
  const out: PiFileHit[] = [];
  let projDirs: fs.Dirent[];
  try {
    projDirs = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const pd of projDirs) {
    if (!pd.isDirectory() || pd.name.startsWith('.')) continue;
    const projDir = path.join(root, pd.name);
    let files: fs.Dirent[];
    try {
      files = fs.readdirSync(projDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const jsonlNames = new Set<string>();
    for (const f of files) {
      if (f.isFile() && f.name.endsWith('.jsonl')) jsonlNames.add(f.name);
    }
    for (const f of files) {
      if (f.isFile() && f.name.endsWith('.jsonl')) {
        out.push({ filePath: path.join(projDir, f.name), cwdSlug: pd.name });
      } else if (f.isDirectory() && jsonlNames.has(`${f.name}.jsonl`)) {
        // 只进「某个顶层 jsonl 的 sidecar」，跳过 subagent-artifacts 等
        walkNestedJsonl(path.join(projDir, f.name), projDir, pd.name, out);
      }
    }
  }
  return out;
}

/** 仅读前 64KB 找首条 user text（listRefs 预览） */
function peekFirstUserText(filePath: string): string | undefined {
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
        if (obj?.type === 'message' && obj.message?.role === 'user') {
          const c = obj.message.content?.[0];
          if (c?.type === 'text' && typeof c.text === 'string') return c.text.slice(0, 80);
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

/** 同父 children 按 createdAt 分簇 → spawnGroupId */
function assignSpawnGroups(items: PiSessionItem[]): void {
  const byParent = new Map<string, PiSessionItem[]>();
  for (const it of items) {
    if (!it.parentId) continue;
    const arr = byParent.get(it.parentId);
    if (arr) arr.push(it);
    else byParent.set(it.parentId, [it]);
  }
  for (const [pid, kids] of byParent) {
    kids.sort((a, b) => a.createdAt - b.createdAt);
    let groupStart = Number.NEGATIVE_INFINITY;
    let groupId = '';
    for (const k of kids) {
      if (k.createdAt - groupStart > SPAWN_GROUP_GAP_MS) {
        groupStart = k.createdAt;
        groupId = `${pid}:${groupStart}`;
      }
      k.spawnGroupId = groupId;
    }
  }
}

function loadPiSessionItems(opts?: { peekUser?: boolean; since?: number; light?: boolean }): PiSessionItem[] {
  const files = walkSessionFiles(getPiSessionsRoot());
  const idByFile = new Map<string, string>();
  const pending: Array<{ file: PiFileHit; header: PiSessionHeader; stat: { mtimeMs: number; size: number } }> = [];
  for (const file of files) {
    const stat = fileStat(file.filePath);
    if (opts?.light && opts?.since != null && stat.mtimeMs > 0 && stat.mtimeMs < opts.since) {
      continue;
    }
    const header = readHeaderCached(file.filePath, stat);
    if (!header?.id) continue;
    idByFile.set(path.resolve(file.filePath), header.id);
    piPathById.set(header.id, file.filePath);
    pending.push({ file, header, stat });
  }
  const out: PiSessionItem[] = [];
  /** header.cwd → cwd-slug：delegate child 与父会话共享 cwd，靠它归组 */
  const slugByCwd = new Map<string, string>();
  for (const { file, header, stat } of pending) {
    const parentFile = file.parentFilePath ? path.resolve(file.parentFilePath) : undefined;
    const parentId = parentFile ? idByFile.get(parentFile) : undefined;
    const cwd = header.cwd || '';
    if (cwd && !slugByCwd.has(cwd)) slugByCwd.set(cwd, file.cwdSlug);
    out.push({
      sessionId: header.id,
      filePath: file.filePath,
      cwdSlug: file.cwdSlug,
      cwd,
      createdAt: numTs(header.timestamp),
      updatedAt: stat.mtimeMs || numTs(header.timestamp),
      dirtyMark: `${stat.mtimeMs}:${stat.size}`,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      parentFilePath: parentFile,
      parentId,
      firstUserText: opts?.peekUser ? peekFirstUserText(file.filePath) : undefined,
    });
  }

  // pi-background-tasks delegate child session（runtime root 之外的另一条数据线）
  const runtimeRoot = resolvePiRuntimeRoot();
  for (const hit of walkDelegateFiles(runtimeRoot)) {
    const stat = fileStat(hit.filePath);
    if (opts?.light && opts?.since != null && stat.mtimeMs > 0 && stat.mtimeMs < opts.since) {
      continue;
    }
    const header = readHeaderCached(hit.filePath, stat);
    if (!header?.id) continue;
    piPathById.set(header.id, hit.filePath);
    const cwd = header.cwd || '';
    // 标题用任务元数据里的 name；首条 user text 是 81KB 的 TASK SEED，取之无意义
    const titleHint = opts?.light ? undefined : readDelegateTaskName(runtimeRoot, hit.runDir, hit.taskId);
    out.push({
      sessionId: header.id,
      filePath: hit.filePath,
      cwdSlug: slugByCwd.get(cwd) || cwd || 'pi-bg-delegate',
      cwd,
      createdAt: numTs(header.timestamp),
      updatedAt: stat.mtimeMs || numTs(header.timestamp),
      dirtyMark: `${stat.mtimeMs}:${stat.size}`,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      parentId: hit.parentSessionId,
      delegateRunDir: hit.runDir,
      delegateTaskId: hit.taskId,
      titleHint,
    });
  }

  if (!opts?.light) assignSpawnGroups(out);
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out;
}

// ==================== 列表 ====================

/**
 * 列出全部 pi session（解析首行 + stat；不读全文）
 * 含 pi-subagents sidecar 子会话（parentId 已填）
 */
export async function listPiCodeSessions(opts?: { since?: number; light?: boolean }): Promise<PiSessionItem[]> {
  return loadPiSessionItems(opts);
}

/**
 * listRefs 用的扫描：mtime:size 脏标记 + first_user_text 预览（CLI/测试契约）。
 * 脏检测热路径不要走这里 —— peekUser 对每个文件多读 64KB（149 个 ≈ 9.5MB 同步 I/O）；
 * 用 listPiCodeSessions() 或 listRefs({ light: true }) 跳过预览。
 */
export async function listPiSessionRefs(): Promise<PiSessionItem[]> {
  return loadPiSessionItems({ peekUser: true });
}

/** 按 sessionId 精确取 item（list 走一遍；detail 找不到时回退用） */
export async function getPiSession(sessionId: string): Promise<PiSessionItem | null> {
  const list = await listPiCodeSessions();
  return list.find((s) => s.sessionId === sessionId) || null;
}

/** 读取整个 jsonl 并解析为原始 events（容错：单行失败跳过） */
export function readPiSessionEvents(filePath: string): PiEvent[] {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const out: PiEvent[] = [];
    for (const line of splitLines(raw)) {
      const t = line.trim();
      if (!t) continue;
      try {
        out.push(JSON.parse(t) as PiEvent);
      } catch {
        /* skip malformed line */
      }
    }
    return out;
  } catch {
    return [];
  }
}

// ==================== 增强解析（pi-source 用） ====================

export type PiSessionParsed = {
  header?: PiSessionHeader;
  events: PiEvent[];
  /** 最后一条 assistant 的 stopReason（用于 status 映射） */
  lastStopReason?: string;
  /** assistant usage.cost.total 聚合（real reported） */
  reportedCostUsd: number;
  /** 末条 model_change 的 provider/modelId */
  provider?: string;
  modelId?: string;
  /** 首条 user text 截断（v1 title） */
  firstUserText?: string;
};

/**
 * 解析整个 pi session：header + events + 末条 assistant stopReason + reportedCostUsd。
 * 未知 type 事件容错跳过（switch default no-op）。
 */
export function parsePiSession(filePath: string): PiSessionParsed {
  const out: PiSessionParsed = { events: [], reportedCostUsd: 0 };
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    let lastModel: { provider?: string; modelId?: string } | null = null;
    for (const line of splitLines(raw)) {
      const t = line.trim();
      if (!t) continue;
      let ev: any;
      try {
        ev = JSON.parse(t);
      } catch {
        continue;
      }
      if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string') continue;
      out.events.push(ev as PiEvent);
      switch (ev.type) {
        case 'session':
          out.header = {
            type: 'session',
            version: Number(ev.version) || 1,
            id: ev.id || '',
            timestamp: ev.timestamp || '',
            cwd: ev.cwd || '',
          };
          break;
        case 'model_change':
          lastModel = { provider: ev.provider, modelId: ev.modelId };
          break;
        case 'message':
          if (ev.message?.role === 'assistant') {
            out.lastStopReason = ev.message.stopReason || out.lastStopReason;
            const costTotal = ev.message.usage?.cost?.total;
            if (typeof costTotal === 'number' && Number.isFinite(costTotal)) {
              out.reportedCostUsd += costTotal;
            }
          } else if (ev.message?.role === 'user' && !out.firstUserText) {
            const c = ev.message.content?.[0];
            if (c?.type === 'text' && typeof c.text === 'string') {
              out.firstUserText = c.text.slice(0, 80);
            }
          }
          break;
        default:
          // 未知事件容错跳过（switch default no-op）
          break;
      }
    }
    if (lastModel) {
      out.provider = lastModel.provider;
      out.modelId = lastModel.modelId;
    }
  } catch {
    /* ignore */
  }
  return out;
}