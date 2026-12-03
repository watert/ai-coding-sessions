/**
 * Antigravity 本地数据访问
 * - 全局索引: ~/.gemini/antigravity/conversation_summaries.db 与 ~/.gemini/antigravity-cli/conversation_summaries.db
 * - 会话转录: <root>/brain/<id>/.system_generated/logs/transcript_full.jsonl (回退 transcript.jsonl)
 */

import fs from 'fs';
import path from 'path';
import { initSqliteDb, getSqliteDb, closeSqliteDb } from '../lib/sqlite';
import { splitLines } from '../lib/jsonl-cache';
import { resolveHomeDir } from '../lib/home-paths';

const SQLITE_INSTANCE_PREFIX = 'antigravity';
const openedInstanceIds = new Set<string>();

function instanceIdForRoot(root: string): string {
  return `${SQLITE_INSTANCE_PREFIX}:${root}`;
}

/** 解析 Antigravity 数据根目录列表（默认同时扫描 desktop 与 CLI） */
export function resolveAntigravityRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const custom = env.ANTIGRAVITY_HOME?.trim() || env.ANTIGRAVITY_DIR?.trim();
  if (custom) {
    return custom
      .split(path.delimiter)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => path.resolve(s));
  }
  const home = resolveHomeDir(env);
  return [
    path.join(home, '.gemini', 'antigravity'),
    path.join(home, '.gemini', 'antigravity-cli'),
  ];
}

export function resolveAntigravityRoot(env: NodeJS.ProcessEnv = process.env): string {
  return resolveAntigravityRoots(env)[0];
}

export function getAntigravityDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveAntigravityRoot(env), 'conversation_summaries.db');
}

export function getAntigravityBrainDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveAntigravityRoot(env), 'brain');
}

export interface AntigravitySessionItem {
  sessionId: string;
  title: string;
  directory: string;
  projectId?: string;
  parentId?: string;
  status?: string;
  agentName?: string;
  createdAt: number;
  updatedAt: number;
  transcriptPath?: string;
  dirtyMark: string;
}

export interface AntigravityTranscriptStep {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  model?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  thinking?: string;
  content?: string;
  error?: string;
  tool_calls?: Array<{
    name?: string;
    args?: Record<string, any> | string;
  }>;
  truncated_fields?: string[];
}

export async function initAntigravityDb(): Promise<boolean> {
  let anyOpened = false;
  for (const root of resolveAntigravityRoots()) {
    const dbPath = path.join(root, 'conversation_summaries.db');
    if (!fs.existsSync(dbPath)) continue;
    const id = instanceIdForRoot(root);
    try {
      await initSqliteDb(id, () => dbPath, true);
      openedInstanceIds.add(id);
      anyOpened = true;
    } catch (e) {
      console.warn(`[antigravity-code] SQLite 打开失败 (${dbPath}):`, e);
    }
  }
  return anyOpened;
}

export function closeAntigravityDb(): void {
  for (const id of openedInstanceIds) {
    closeSqliteDb(id);
  }
  openedInstanceIds.clear();
}

/** 解析 workspace_uris (JSON 数组 / URI 字符串) 为本地目录路径 */
export function parseWorkspaceUris(raw?: string | null): string {
  if (!raw) return '';
  let uri = '';
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed);
      if (Array.isArray(arr) && typeof arr[0] === 'string') uri = arr[0];
    } catch {
      uri = trimmed;
    }
  } else {
    uri = trimmed.split(',')[0]?.trim() || '';
  }
  if (!uri) return '';
  if (uri.startsWith('file://')) {
    try {
      return decodeURIComponent(uri.slice('file://'.length));
    } catch {
      return uri.slice('file://'.length);
    }
  }
  return uri;
}

function parseIsoMs(raw?: string | null): number {
  if (!raw) return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

function findTranscriptPath(brainDir: string, sessionId: string): string | undefined {
  const logsDir = path.join(brainDir, sessionId, '.system_generated', 'logs');
  const fullPath = path.join(logsDir, 'transcript_full.jsonl');
  if (fs.existsSync(fullPath)) return fullPath;
  const compactPath = path.join(logsDir, 'transcript.jsonl');
  if (fs.existsSync(compactPath)) return compactPath;
  return undefined;
}

function statMark(filePath?: string): { mark: string; mtimeMs: number } {
  if (!filePath) return { mark: '0:0', mtimeMs: 0 };
  try {
    const st = fs.statSync(filePath);
    return { mark: `${Math.floor(st.mtimeMs)}:${st.size}`, mtimeMs: st.mtimeMs };
  } catch {
    return { mark: '0:0', mtimeMs: 0 };
  }
}

function getOptionalDb(root: string) {
  try {
    return getSqliteDb(instanceIdForRoot(root));
  } catch {
    return null;
  }
}

/** 合并同 conversation_id 在不同 root (desktop / cli) 下的 summary 记录 */
function mergeSummaryRow(prev: any, next: any): any {
  if (!prev) return next;
  const prevMs = parseIsoMs(prev.last_modified_time);
  const nextMs = parseIsoMs(next.last_modified_time);
  const newer = nextMs >= prevMs ? next : prev;
  const older = nextMs >= prevMs ? prev : next;
  return {
    ...older,
    ...newer,
    title: newer.title || older.title || '',
    preview: newer.preview || older.preview || '',
    workspace_uris: newer.workspace_uris || older.workspace_uris || '',
    project_id: newer.project_id || older.project_id || '',
    agent_name: newer.agent_name || older.agent_name || '',
    parent_conversation_id: newer.parent_conversation_id || older.parent_conversation_id || '',
    status: newer.status || older.status || '',
    last_modified_time: nextMs >= prevMs ? next.last_modified_time : prev.last_modified_time,
    last_user_input_time: newer.last_user_input_time || older.last_user_input_time || '',
  };
}

function querySummariesFromDbs(roots: string[]): Map<string, any> {
  const map = new Map<string, any>();
  for (const root of roots) {
    const db = getOptionalDb(root);
    if (!db) continue;
    try {
      const rows = db
        .query(
          `SELECT conversation_id, title, preview, step_count, last_modified_time,
                  workspace_uris, status, project_id, agent_name,
                  parent_conversation_id, last_user_input_time
           FROM conversation_summaries`
        )
        .all() as any[];
      for (const r of rows) {
        if (!r?.conversation_id) continue;
        const id = String(r.conversation_id);
        map.set(id, mergeSummaryRow(map.get(id), r));
      }
    } catch (e) {
      console.warn(`[antigravity-code] 查询 conversation_summaries 失败 (${root}):`, e);
    }
  }
  return map;
}

function findBestTranscriptPath(brainDirs: string[], sessionId: string): string | undefined {
  let bestPath: string | undefined;
  let bestMtime = -1;
  for (const brainDir of brainDirs) {
    const p = findTranscriptPath(brainDir, sessionId);
    if (!p) continue;
    const { mtimeMs } = statMark(p);
    if (!bestPath || mtimeMs > bestMtime) {
      bestPath = p;
      bestMtime = mtimeMs;
    }
  }
  return bestPath;
}

/** 列出所有 Antigravity 会话（合并 desktop + cli 的 DB 元数据与 brain 目录） */
export async function listAntigravitySessions(): Promise<AntigravitySessionItem[]> {
  const roots = resolveAntigravityRoots();
  // 确保在测试切换 env 或新增 root 时能按当前路径读取
  for (const root of roots) {
    const dbPath = path.join(root, 'conversation_summaries.db');
    if (!getOptionalDb(root) && fs.existsSync(dbPath)) {
      const id = instanceIdForRoot(root);
      try {
        await initSqliteDb(id, () => dbPath, true);
        openedInstanceIds.add(id);
      } catch (e) {
        console.warn(`[antigravity-code] SQLite 打开失败 (${dbPath}):`, e);
      }
    }
  }

  const dbRows = querySummariesFromDbs(roots);
  const seenIds = new Set<string>(dbRows.keys());
  const brainDirs = roots.map((r) => path.join(r, 'brain'));

  for (const brainDir of brainDirs) {
    if (!fs.existsSync(brainDir)) continue;
    try {
      for (const entry of fs.readdirSync(brainDir, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) {
          seenIds.add(entry.name);
        }
      }
    } catch {
      // 忽略目录读取失败
    }
  }

  const items: AntigravitySessionItem[] = [];
  for (const id of seenIds) {
    const row = dbRows.get(id);
    const transcriptPath = findBestTranscriptPath(brainDirs, id);
    if (!row && !transcriptPath) continue;

    const { mark, mtimeMs } = statMark(transcriptPath);
    const dbUpdated = parseIsoMs(row?.last_modified_time);
    const updatedAt = Math.max(dbUpdated, mtimeMs) || Date.now();
    const createdAt = parseIsoMs(row?.last_user_input_time) || updatedAt;

    items.push({
      sessionId: id,
      title: row?.title || row?.preview || id,
      directory: parseWorkspaceUris(row?.workspace_uris),
      projectId: row?.project_id || undefined,
      parentId: row?.parent_conversation_id || undefined,
      status: row?.status || undefined,
      agentName: row?.agent_name || undefined,
      createdAt,
      updatedAt,
      transcriptPath,
      dirtyMark: `${mark}:${dbUpdated}`,
    });
  }

  return items.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getAntigravitySessionItemsByIds(
  ids: string[]
): Promise<AntigravitySessionItem[]> {
  if (ids.length === 0) return [];
  const wanted = new Set(ids);
  const all = await listAntigravitySessions();
  return all.filter((s) => wanted.has(s.sessionId));
}

export function readAntigravityTranscript(transcriptPath?: string): AntigravityTranscriptStep[] {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return [];
  try {
    const raw = fs.readFileSync(transcriptPath, 'utf-8');
    const steps: AntigravityTranscriptStep[] = [];
    for (const line of splitLines(raw)) {
      if (!line.trim()) continue;
      try {
        steps.push(JSON.parse(line));
      } catch {
        // 容错跳过损坏行
      }
    }
    return steps;
  } catch {
    return [];
  }
}
