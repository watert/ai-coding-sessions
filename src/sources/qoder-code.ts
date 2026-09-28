/**
 * Qoder CLI 本地数据访问
 *
 * 布局（对齐 claude 的 projects 结构，但无 history.jsonl 等价物 → list 直接扫 projects）:
 * - 主 transcript: ~/.qoder/projects/<cwd-slug>/<sessionId>.jsonl（slug = cwd 的 / 与 \ 换 -）
 * - subagents:    ~/.qoder/projects/<cwd-slug>/<sessionId>/subagents/
 *                   agent-*.jsonl     子 agent transcript（记录全带 isSidechain: true）
 *                   agent-*.meta.json { agentType, toolUseId, description, invocationName }
 *                   task-*.json      { agentId, status, resolvedModel, createdAt, updatedAt }
 * - <sessionId>/ 下另有 state.json（加密，勿读）/ compression-v2 / memory
 *
 * jsonl 记录类型: user / assistant / attachment / active-leaf / runtime-config /
 * workspace-directories / worktree-state / last-prompt（主链重建只认 user/assistant/system）
 * usage token 全为 0，真实计费在 usage.credits（转换层见 qoder-source）
 */

import fs from 'fs';
import path from 'path';
import { readJsonlCached } from '../lib/jsonl-cache';
import { resolveDataRoot, resolveHomeDir } from '../lib/home-paths';

// ==================== 路径 ====================

function normalizeQoderConfigPath(p: string): string {
  const abs = path.resolve(p);
  if (path.basename(abs) === 'projects') return path.dirname(abs);
  return abs;
}

function qoderBaseOk(p: string): boolean {
  try {
    return fs.existsSync(path.join(p, 'projects'));
  } catch {
    return false;
  }
}

/** 解析 Qoder 配置根：env QODER_CONFIG_DIR → ~/.qoder */
export function resolveQoderBase(env: NodeJS.ProcessEnv = process.env): string {
  const home = resolveHomeDir(env);
  const homeQoder = path.join(home, '.qoder');
  return resolveDataRoot({
    envValue: env.QODER_CONFIG_DIR,
    defaults: [homeQoder],
    fallback: homeQoder,
    normalize: normalizeQoderConfigPath,
    isOk: qoderBaseOk,
  });
}

/** 每次调用 re-resolve，便于测试注入 QODER_CONFIG_DIR / HOME */
export function getQoderProjectsDir(): string {
  return path.join(resolveQoderBase(), 'projects');
}

/** project cwd → projects 下目录名（/ 与 \ 均换 -，与 claude 同规则） */
export function encodeQoderProjectDir(project: string): string {
  return project.replace(/[/\\]/g, '-');
}

// ==================== 类型 ====================

/** list / listRefs 返回的最少元数据（stat 级；convert 时才读 jsonl 正文） */
export type QoderSessionItem = {
  sessionId: string;
  /** projects 下的目录名（cwd slug） */
  projectDir: string;
  jsonlPath: string;
  /** <slug>/<sessionId>（存 subagents/state/compression；可能不存在） */
  sessionDir: string;
  /** 文件创建时间（julianday 不可用时的近似；convert 会以记录时间为准） */
  createdAt: number;
  /** jsonl mtime */
  updatedAt: number;
  mtimeMs: number;
  size: number;
  /** jsonl mtime:size + subagents/ 指纹（subagent 写盘要能脏父 session） */
  dirtyMark: string;
};

/** 子 agent（subagents/agent-*.jsonl + meta/task json） */
export type QoderSubagentMeta = {
  virtualSessionId: string;
  parentSessionId: string;
  /** agent-*.jsonl 文件名 stem，如 agent-aExplore-3c6002f25ae218c8 */
  agentId: string;
  toolUseId?: string;
  /** 并发分组：父 session 中该 Agent tool_use 所在 assistant message.id（同 message 多 Agent = 一轮） */
  spawnGroupId?: string;
  subagentType?: string;
  description?: string;
  invocationName?: string;
  status?: string;
  resolvedModel?: string;
  jsonlPath: string;
  createdAt: number;
  updatedAt: number;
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

function fileStat(filePath: string): {
  mtimeMs: number;
  size: number;
  birthtimeMs: number;
  ctimeMs: number;
} {
  try {
    const st = fs.statSync(filePath);
    return {
      mtimeMs: Math.floor(st.mtimeMs),
      size: st.size,
      birthtimeMs: Math.floor(st.birthtimeMs || 0),
      ctimeMs: Math.floor(st.ctimeMs || 0),
    };
  } catch {
    return { mtimeMs: 0, size: 0, birthtimeMs: 0, ctimeMs: 0 };
  }
}

function safeReadJson(filePath: string): any | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** <slug>/<sessionId>/subagents 目录 */
export function resolveQoderSubagentsDir(item: { sessionId: string; jsonlPath: string }): string {
  return path.join(path.dirname(item.jsonlPath), item.sessionId, 'subagents');
}

/**
 * subagents/ 目录指纹 n:maxM:totalSize（含 jsonl/meta/task 全部文件）。
 * 父 session 的 dirtyMark 必须包含它：children 追加写盘时父 jsonl 不变，
 * 否则增量 sync 永远检测不到子 session 更新（对齐 workbuddy 的处理）。
 */
export function qoderSubagentsFingerprint(sessionDir: string): string {
  const dir = path.join(sessionDir, 'subagents');
  if (!fs.existsSync(dir)) return '0';
  try {
    let n = 0;
    let maxM = 0;
    let totalSize = 0;
    for (const name of fs.readdirSync(dir)) {
      try {
        const st = fs.statSync(path.join(dir, name));
        if (!st.isFile()) continue;
        n += 1;
        maxM = Math.max(maxM, st.mtimeMs);
        totalSize += st.size;
      } catch {
        /* ignore unreadable entry */
      }
    }
    return `${n}:${Math.floor(maxM)}:${totalSize}`;
  } catch {
    return 'err';
  }
}

/** 扫描 projects/<slug>/*.jsonl（stat 级，不读正文） */
function collectQoderSessionItems(): QoderSessionItem[] {
  const projectsDir = getQoderProjectsDir();
  if (!fs.existsSync(projectsDir)) return [];

  const out: QoderSessionItem[] = [];
  for (const slug of safeReaddir(projectsDir)) {
    if (slug.startsWith('.')) continue;
    const slugDir = path.join(projectsDir, slug);
    try {
      if (!fs.statSync(slugDir).isDirectory()) continue;
    } catch {
      continue;
    }
    for (const name of safeReaddir(slugDir)) {
      if (!name.endsWith('.jsonl')) continue;
      const sessionId = name.slice(0, -'.jsonl'.length);
      if (!sessionId) continue;
      const jsonlPath = path.join(slugDir, name);
      const stat = fileStat(jsonlPath);
      const sessionDir = path.join(slugDir, sessionId);
      const subMark = qoderSubagentsFingerprint(sessionDir);
      const created = Math.min(
        stat.birthtimeMs || stat.ctimeMs || stat.mtimeMs,
        stat.mtimeMs || Number.MAX_SAFE_INTEGER,
      );
      out.push({
        sessionId,
        projectDir: slug,
        jsonlPath,
        sessionDir,
        createdAt: created,
        updatedAt: stat.mtimeMs,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        dirtyMark: `v1|j:${stat.mtimeMs}:${stat.size}|s:${subMark}`,
      });
    }
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out;
}

// ==================== 列表 ====================

/** 列出全部 qoder session（stat 级） */
export async function listQoderCodeSessions(): Promise<QoderSessionItem[]> {
  return collectQoderSessionItems();
}

/** listRefs 专用轻量扫描（与 list 同实现：读取都发生在 convert 阶段） */
export async function listQoderSessionRefs(): Promise<QoderSessionItem[]> {
  return collectQoderSessionItems();
}

/** 按 id 取 item（增量 sync 脏 session；虚拟 id 会归一到根 id） */
export async function getQoderSessionItemsByIds(ids: string[]): Promise<QoderSessionItem[]> {
  if (ids.length === 0) return [];
  const wantRoots = new Set(ids.map((id) => parseQoderVirtualSessionId(id).rootSessionId));
  return collectQoderSessionItems().filter((s) => wantRoots.has(s.sessionId));
}

/** 按 sessionId（或虚拟 id 的根）取 item */
export async function getQoderSession(sessionId: string): Promise<QoderSessionItem | null> {
  const root = parseQoderVirtualSessionId(sessionId).rootSessionId;
  const list = await listQoderCodeSessions();
  return list.find((s) => s.sessionId === root) || null;
}

// ==================== JSONL ====================

/** 读 jsonl 为 records（mtime+size LRU 缓存；文件不存在返回 []） */
export function readQoderJsonl(jsonlPath: string): any[] {
  const rows = readJsonlCached(jsonlPath);
  if (!rows) return [];
  return rows.filter((r) => r && typeof r === 'object');
}

// ==================== Subagent ====================

/** 虚拟 session id：`<rootSessionId>__<agentId>`（agentId 含 agent- 前缀） */
const QODER_SUBAGENT_ID_SEP = '__';

export function parseQoderVirtualSessionId(
  sessionId: string,
): { rootSessionId: string; agentId?: string } {
  const idx = sessionId.indexOf(QODER_SUBAGENT_ID_SEP);
  if (idx === -1) return { rootSessionId: sessionId };
  return {
    rootSessionId: sessionId.slice(0, idx),
    agentId: sessionId.slice(idx + QODER_SUBAGENT_ID_SEP.length),
  };
}

export function buildQoderSubagentSessionId(rootSessionId: string, agentId: string): string {
  return `${rootSessionId}${QODER_SUBAGENT_ID_SEP}${agentId}`;
}

export function findQoderSubagentJsonlPath(
  item: { sessionId: string; jsonlPath: string },
  agentId: string,
): string | undefined {
  const candidate = path.join(resolveQoderSubagentsDir(item), `${agentId}.jsonl`);
  return fs.existsSync(candidate) ? candidate : undefined;
}

/** task-*.json 索引：agentId（不含 agent- 前缀）→ task json */
function readQoderTaskIndex(subagentsDir: string): Map<string, any> {
  const map = new Map<string, any>();
  for (const name of safeReaddir(subagentsDir)) {
    if (!name.startsWith('task-') || !name.endsWith('.json')) continue;
    const t = safeReadJson(path.join(subagentsDir, name));
    if (t && typeof t.agentId === 'string' && t.agentId) map.set(t.agentId, t);
  }
  return map;
}

/** tool_use id → 所在 assistant message.id（spawn 分组用；读父 jsonl，LRU 缓存命中） */
function readQoderToolMessageIndex(item: { jsonlPath: string }): Map<string, string> {
  const map = new Map<string, string>();
  for (const r of readQoderJsonl(item.jsonlPath)) {
    if (r.type !== 'assistant') continue;
    const mid = r.message?.id;
    const content = r.message?.content;
    if (typeof mid !== 'string' || !Array.isArray(content)) continue;
    for (const b of content) {
      if (b?.type === 'tool_use' && typeof b.id === 'string' && b.id) map.set(b.id, mid);
    }
  }
  return map;
}

/** 列出 session 的 subagent（磁盘 agent-*.jsonl 为准，meta/task json 补元数据） */
export function listQoderSubagents(item: { sessionId: string; jsonlPath: string }): QoderSubagentMeta[] {
  const dir = resolveQoderSubagentsDir(item);
  if (!fs.existsSync(dir)) return [];
  const tasks = readQoderTaskIndex(dir);
  const toolMsgIndex = readQoderToolMessageIndex(item);
  const out: QoderSubagentMeta[] = [];

  for (const name of safeReaddir(dir)) {
    if (!name.startsWith('agent-') || !name.endsWith('.jsonl')) continue;
    const agentId = name.slice(0, -'.jsonl'.length);
    const jsonlPath = path.join(dir, name);
    const meta = safeReadJson(path.join(dir, `${agentId}.meta.json`)) || {};
    // task.agentId 是不含 agent- 前缀的短 id（aExplore-…）
    const task = tasks.get(agentId.slice('agent-'.length));
    const stat = fileStat(jsonlPath);
    const toolUseId = typeof meta.toolUseId === 'string' && meta.toolUseId
      ? meta.toolUseId
      : (typeof task?.parentToolUseId === 'string' ? task.parentToolUseId : undefined);
    out.push({
      virtualSessionId: buildQoderSubagentSessionId(item.sessionId, agentId),
      parentSessionId: item.sessionId,
      agentId,
      toolUseId,
      spawnGroupId: toolUseId ? toolMsgIndex.get(toolUseId) : undefined,
      subagentType: (typeof meta.agentType === 'string' && meta.agentType) || task?.agentType,
      description: (typeof meta.description === 'string' && meta.description) || task?.description,
      invocationName: (typeof meta.invocationName === 'string' && meta.invocationName)
        || task?.invocationName,
      status: typeof task?.status === 'string' ? task.status : undefined,
      resolvedModel: typeof task?.resolvedModel === 'string' ? task.resolvedModel : undefined,
      jsonlPath,
      createdAt: numTs(task?.createdAt) || stat.birthtimeMs || stat.mtimeMs,
      updatedAt: numTs(task?.updatedAt) || stat.mtimeMs,
    });
  }

  out.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  return out;
}
