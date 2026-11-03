/**
 * 豆包桌面版 (Doubao Desktop) coding agent 本地数据访问
 *
 * 落盘: <Doubao AppSupport>/Default/.doubao/agent_mode/workspace/.sessions/<conversationId>/
 * - board.md / memory/MEMORY.md
 * - agents/<agentId>/system/assignment.md    每个 turn 的需求 (append-only, 带 ISO 时间戳)
 * - agents/<agentId>/system/trajectory.jsonl OpenAI 格式消息流 (role/content/tool_calls/tool_call_id)
 * - agents/<agentId>/socket/{briefing.md,findings.jsonl}
 * 执行快照: <Doubao AppSupport>/coding/snapshot/<uid>/<conversationId>/<executionKey>/<agentId>.json
 *
 * 限制: 豆包不上报 token / 模型 / 逐条消息时间; 时间由 turn 时间戳 + 文件 mtime 推断
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveHomeDir } from '../lib/home-paths';
import { splitLines } from '../lib/jsonl-cache';

// ==================== 路径 ====================

/** 待确认的 Doubao 应用数据根候选 (macOS / Win) */
function defaultAppSupportCandidates(home: string): string[] {
  const list = [
    path.join(home, 'Library', 'Application Support', 'Doubao'),
  ];
  if (process.env.APPDATA) list.push(path.join(process.env.APPDATA, 'Doubao'));
  return list;
}

/** 豆包应用数据根: DOUBAO_APP_SUPPORT → 平台默认 */
export function resolveDoubaoAppSupportDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DOUBAO_APP_SUPPORT?.trim()) return path.resolve(env.DOUBAO_APP_SUPPORT.trim());
  const home = resolveHomeDir(env);
  const cands = defaultAppSupportCandidates(home);
  for (const c of cands) {
    if (fs.existsSync(c)) return c;
  }
  return cands[0];
}

/** coding agent 会话根: DOUBAO_SESSIONS_DIR → <AppSupport>/Default/.doubao/agent_mode/workspace/.sessions */
export function resolveDoubaoDbSessionsRoot(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DOUBAO_SESSIONS_DIR?.trim()) return path.resolve(env.DOUBAO_SESSIONS_DIR.trim());
  return path.join(
    resolveDoubaoAppSupportDir(env),
    'Default', '.doubao', 'agent_mode', 'workspace', '.sessions',
  );
}

/** 执行快照根: DOUBAO_SNAPSHOT_DIR → <AppSupport>/coding/snapshot */
export function resolveDoubaoSnapshotRoot(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DOUBAO_SNAPSHOT_DIR?.trim()) return path.resolve(env.DOUBAO_SNAPSHOT_DIR.trim());
  return path.join(resolveDoubaoAppSupportDir(env), 'coding', 'snapshot');
}

export function getDoubaoDbSessionsRoot(): string {
  return resolveDoubaoDbSessionsRoot();
}

// ==================== 类型 ====================

export interface DoubaoToolCall {
  id: string;
  type?: string;
  function?: { name?: string; arguments?: unknown };
}

export type DoubaoTrajectoryLine =
  | { role: 'user'; content?: string; image_link_list?: unknown[] }
  | { role: 'assistant'; content?: string; tool_calls?: DoubaoToolCall[]; image_link_list?: unknown[] }
  | { role: 'tool'; content?: string; tool_call_id?: string };

/** assignment.md 的一个 turn (用户需求 + 时间戳) */
export interface DoubaoTurn {
  at: number;
  text: string;
}

export interface DoubaoAgentRef {
  agentId: string;
  role: 'main' | 'sub' | 'unknown';
  assignmentPath: string;
  trajectoryPath: string;
  /** 该 agent 的 socket 目录 (briefing.md / findings.jsonl) */
  socketDir: string;
}

export interface DoubaoSessionRef {
  sessionId: string;
  sessionDir: string;
  agents: DoubaoAgentRef[];
  turns: DoubaoTurn[];
  createdAt: number;
  updatedAt: number;
  /** 脏检测指纹: agent 的 assignment/trajectory mtime:size 拼接 */
  dirtyMark: string;
}

/** execution 快照里的文件变更 (仅取摘要字段) */
export interface DoubaoSnapshotFile {
  absolutePath: string;
  changeType?: string;
  addedLines?: number;
  deletedLines?: number;
}

export interface DoubaoSnapshot {
  startedAtMs: number;
  endedAtMs: number;
  files: DoubaoSnapshotFile[];
}

// ==================== assignment.md 解析 ====================

const TURN_HEAD_RE = /^##\s*\[([^\]]+)\]\s*(.*)$/;
/** 头部行里的纯标签词 (正文在下一行), 不进需求正文 */
const TURN_HEAD_LABELS = new Set(['需求', '反馈', '补充', '追问', 'requirement', 'request']);

/** 解析 assignment.md → turn 列表 (ISO 时间戳 + 需求正文) */
export function parseAssignmentTurns(markdown: string): DoubaoTurn[] {
  const lines = splitLines(markdown || '');
  const turns: DoubaoTurn[] = [];
  let cur: { at: number; body: string[] } | null = null;
  for (const line of lines) {
    const m = TURN_HEAD_RE.exec(line.trim());
    if (m) {
      if (cur) turns.push({ at: cur.at, text: cur.body.join('\n').trim() });
      const at = Date.parse(m[1]);
      const head = (m[2] || '').trim();
      const inline = TURN_HEAD_LABELS.has(head) ? [] : head ? [head] : [];
      cur = { at: Number.isFinite(at) ? at : 0, body: inline };
      continue;
    }
    if (cur) cur.body.push(line);
  }
  if (cur) turns.push({ at: cur.at, text: cur.body.join('\n').trim() });
  return turns.filter((t) => t.at > 0 || t.text);
}

/** 解析 assignment.md 的 `- Role: main` */
function parseAgentRole(markdown: string): 'main' | 'sub' | 'unknown' {
  const m = /^-\s*Role:\s*(\w+)/m.exec(markdown || '');
  if (!m) return 'unknown';
  const r = m[1].toLowerCase();
  return r === 'main' ? 'main' : 'sub';
}

// ==================== 会话扫描 ====================

function statMtime(p: string): number {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

/** mtime:size 指纹 (读不到返回空串) */
function statMark(p: string): string {
  try {
    const st = fs.statSync(p);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '';
  }
}

/** 读单个 session 目录 (agents + turns + 时间范围) */
export function readDoubaoSessionRef(sessionDir: string): DoubaoSessionRef | null {
  const sessionId = path.basename(sessionDir);
  const agentsRoot = path.join(sessionDir, 'agents');
  if (!fs.existsSync(agentsRoot)) return null;

  const agents: DoubaoAgentRef[] = [];
  let maxMtime = statMtime(path.join(sessionDir, 'board.md'));
  const marks: string[] = [];
  let allTurns: DoubaoTurn[] = [];

  for (const agentId of fs.readdirSync(agentsRoot)) {
    const sysDir = path.join(agentsRoot, agentId, 'system');
    const assignmentPath = path.join(sysDir, 'assignment.md');
    const trajectoryPath = path.join(sysDir, 'trajectory.jsonl');
    if (!fs.existsSync(sysDir)) continue;
    marks.push(`${agentId}=${statMark(assignmentPath)}|${statMark(trajectoryPath)}`);
    let role: 'main' | 'sub' | 'unknown' = 'unknown';
    if (fs.existsSync(assignmentPath)) {
      const md = safeRead(assignmentPath);
      role = parseAgentRole(md);
      const turns = parseAssignmentTurns(md);
      if (role === 'main' || role === 'unknown') allTurns = allTurns.concat(turns);
      maxMtime = Math.max(maxMtime, statMtime(assignmentPath));
    }
    if (fs.existsSync(trajectoryPath)) maxMtime = Math.max(maxMtime, statMtime(trajectoryPath));
    agents.push({
      agentId,
      role,
      assignmentPath,
      trajectoryPath,
      socketDir: path.join(agentsRoot, agentId, 'socket'),
    });
  }
  if (agents.length === 0) return null;

  allTurns.sort((a, b) => a.at - b.at);
  const turnTimes = allTurns.map((t) => t.at).filter((t) => t > 0);
  const createdAt = turnTimes.length ? Math.min(...turnTimes) : maxMtime;
  const updatedAt = Math.max(maxMtime, turnTimes.length ? Math.max(...turnTimes) : 0);

  return {
    sessionId,
    sessionDir,
    agents: agents.sort((a, b) => (a.role === 'main' ? -1 : b.role === 'main' ? 1 : 0)),
    turns: allTurns,
    createdAt,
    updatedAt,
    dirtyMark: marks.join(';') || String(updatedAt),
  };
}

function safeRead(p: string): string {
  try {
    return fs.readFileSync(p, 'utf-8');
  } catch {
    return '';
  }
}

/** 列出所有本地 coding session (目录存在但 readDoubaoSessionRef 为空的跳过) */
export function listDoubaoSessionRefs(env: NodeJS.ProcessEnv = process.env): DoubaoSessionRef[] {
  const root = resolveDoubaoDbSessionsRoot(env);
  let entries: string[];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return [];
  }
  const refs: DoubaoSessionRef[] = [];
  for (const name of entries) {
    if (name.startsWith('.')) continue;
    const ref = readDoubaoSessionRef(path.join(root, name));
    if (ref) refs.push(ref);
  }
  return refs.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function getDoubaoSessionRef(sessionId: string, env: NodeJS.ProcessEnv = process.env): DoubaoSessionRef | null {
  const dir = path.join(resolveDoubaoDbSessionsRoot(env), sessionId);
  return readDoubaoSessionRef(dir);
}

/** 读 trajectory.jsonl (容错: 坏行跳过) */
export function readDoubaoTrajectory(trajectoryPath: string): DoubaoTrajectoryLine[] {
  const raw = safeRead(trajectoryPath);
  if (!raw.trim()) return [];
  const out: DoubaoTrajectoryLine[] = [];
  for (const line of splitLines(raw)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const j = JSON.parse(t);
      if (j && typeof j.role === 'string') out.push(j as DoubaoTrajectoryLine);
    } catch {
      /* 坏行跳过 */
    }
  }
  return out;
}

/** 读该 session 的 execution 快照 (按 conversationId 目录聚合, 可能为空) */
export function readDoubaoSnapshots(sessionId: string, env: NodeJS.ProcessEnv = process.env): DoubaoSnapshot[] {
  const root = resolveDoubaoSnapshotRoot(env);
  let userDirs: string[];
  try {
    userDirs = fs.readdirSync(root);
  } catch {
    return [];
  }
  const out: DoubaoSnapshot[] = [];
  for (const uid of userDirs) {
    const convDir = path.join(root, uid, sessionId);
    if (!fs.existsSync(convDir)) continue;
    for (const execKey of fs.readdirSync(convDir)) {
      const execDir = path.join(convDir, execKey);
      let agentFiles: string[];
      try {
        agentFiles = fs.readdirSync(execDir).filter((f) => f.endsWith('.json'));
      } catch {
        continue;
      }
      for (const f of agentFiles) {
        try {
          const j = JSON.parse(safeRead(path.join(execDir, f)));
          const startedAtMs = Number(j?.execution?.startedAtMs) || 0;
          const endedAtMs = Number(j?.execution?.endedAtMs) || startedAtMs;
          const files: DoubaoSnapshotFile[] = Array.isArray(j?.files)
            ? j.files.map((x: any) => ({
                absolutePath: String(x?.absolutePath || ''),
                changeType: x?.changeType,
                addedLines: Number(x?.addedLines) || 0,
                deletedLines: Number(x?.deletedLines) || 0,
              }))
            : [];
          out.push({ startedAtMs, endedAtMs, files });
        } catch {
          /* 坏快照跳过 */
        }
      }
    }
  }
  return out.sort((a, b) => a.startedAtMs - b.startedAtMs);
}
