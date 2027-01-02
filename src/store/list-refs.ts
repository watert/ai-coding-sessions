/**
 * listRefs：轻量枚举 + 便宜脏标记（mtime / index updatedAt / SQL time_updated）
 *
 * 已知偏差（脏标记语义）：
 * - zcode: time_updated 可被 title 同步刷新，活动应以 message 为准
 * - grok: dirty_mark = updates.jsonl mtime:size（勿用 summary last_active 心跳）
 * - workbuddy: 用量在 jsonl，SQLite 时间戳可能滞后
 * - claude: history.jsonl timestamp 为列表时间，非 message 边界
 *
 * 命中脏后仍需 convert + content_fingerprint 再决定是否写库。
 */

import { getSqliteDb } from '../lib/sqlite';
import { listClaudeCodeSessions } from '../sources/claude-code';
import { listKimiSessionRefs } from '../sources/kimi-code';
import { listGrokSessionRefs } from '../sources/grok-code';
import { listCodexSessions } from '../sources/codex-code';
import { listZcodeSessions, initZcodeDb } from '../sources/zcode-code';
import {
  listWorkbuddySessions,
  initWorkbuddyDb,
  resolveWorkbuddySubagentsDir,
} from '../sources/workbuddy-code';
import fs from 'fs';
import path from 'path';
import { listCursorSessions, initCursorDb } from '../sources/cursor-code';
import { listPiCodeSessions, listPiSessionRefs } from '../sources/pi-code';
import { listDshSessionRefs } from '../sources/dsh-code';
import { listMmxSessionRefs } from '../sources/mmx-code';
import { listQoderSessionRefs } from '../sources/qoder-code';
import { listDoubaoSessionRefs } from '../sources/doubao-code';
import { listAntigravitySessions, initAntigravityDb } from '../sources/antigravity-code';
import { initOpencodeDb, getOpencodeSchemaVersion } from '../sources/opencode';
import type { SourceId } from './schema';
import { ALL_SOURCES } from './schema';

export interface SessionRef {
  source: SourceId;
  session_id: string;
  /** 便宜脏标记（字符串化 mtime / updatedAt） */
  dirty_mark: string;
  time_updated?: number;
  title?: string;
  /** 源侧偏差备注，调试用 */
  dirty_semantics?: string;
}

export interface ListRefsOptions {
  source?: SourceId | 'all';
  /** 只返回 time_updated >= since（ms）；缺省不过滤 */
  since?: number;
  /** 脏检测热路径：跳过 refs 阶段的正文预览（pi 省 64KB×N 同步读）；标题等字段可能缺省 */
  light?: boolean;
}

const SEMANTICS: Partial<Record<SourceId, string>> = {
  zcode: 'time_updated may refresh on title sync; activity prefers messages',
  grok: 'updates.jsonl mtime:size (not summary last_active heartbeat)',
  workbuddy: 'sqlite ts + parent jsonl mtime:size + subagents/ fingerprint (Agent children)',
  claude: 'history.jsonl timestamp is list time, not message bounds',
  kimi: 'wire.jsonl mtime:size (+ state.json mtime floor)',
  opencode: 'v1: session.time_updated; v2: max(time_updated, time_idle, msg_time)',
  codex: 'thread updatedAt',
  cursor: 'agent-host-daemon meta+root+wal (ahd:*) or legacy composerHeaders lastUpdatedAt (vscdb:*)',
  pi: 'jsonl mtime:size (cwd-slug/*.jsonl + sidecar <stem>/<runId>/run-N/session.jsonl + forks/*.jsonl)',
  dsh: 'session.vN.jsonl(.zstd) mtime:size (highest generation per session dir)',
  mmx: 'messages.jsonl mtime:size:cwd + user-message-locators.jsonl mtime:size + snapshots/g*.jsonl count:size:mtime (v2/sessions/<Y>/<M>/<D>/<dir>/manifest.json + runtime-state.sqlite)',
  qoder: 'projects/<cwd-slug>/<sid>.jsonl mtime:size + <sid>/subagents/ fingerprint (Agent children)',
  doubao: 'agents/*/system/{assignment.md,trajectory.jsonl} mtime:size (Doubao desktop agent_mode)',
  antigravity: 'conversation_summaries.db + brain/<id>/.system_generated/logs/transcript_full.jsonl mtime:size',
};

export interface ListRefsDetailedResult {
  refs: SessionRef[];
  /** 扫描失败的源（空 refs 不等于源侧为空；orphan 判定必须跳过失败源） */
  errors: Partial<Record<SourceId, string>>;
}

/** 严格版：逐源收集扫描错误，不把异常吞成空数组 */
export async function listRefsDetailed(options?: ListRefsOptions): Promise<ListRefsDetailedResult> {
  const source = options?.source || 'all';
  const since = options?.since;
  const light = !!options?.light;
  const sources: SourceId[] =
    source === 'all' ? [...ALL_SOURCES] : [source];

  // 多源并行：脏检测热路径
  const batches = await Promise.all(
    sources.map(async (s) => {
      try {
        return { source: s, refs: await listRefsForSource(s, light, since) };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return { source: s, refs: [] as SessionRef[], error: msg };
      }
    }),
  );

  const out: SessionRef[] = [];
  const errors: Partial<Record<SourceId, string>> = {};
  for (const batch of batches) {
    if ('error' in batch && batch.error) errors[batch.source] = batch.error;
    for (const r of batch.refs) {
      if (since != null && r.time_updated != null && r.time_updated < since) continue;
      out.push(r);
    }
  }
  return { refs: out, errors };
}

export async function listRefs(options?: ListRefsOptions): Promise<SessionRef[]> {
  const source = options?.source || 'all';
  const { refs, errors } = await listRefsDetailed(options);
  for (const [s, msg] of Object.entries(errors)) {
    console.warn(`[listRefs] ${s} failed:`, msg);
  }
  if (source !== 'all' && Object.keys(errors).length) return [];
  return refs;
}

async function listRefsForSource(source: SourceId, light = false, since?: number): Promise<SessionRef[]> {
  const sem = SEMANTICS[source];
  switch (source) {
    case 'claude': {
      const list = await listClaudeCodeSessions();
      return list.map((s) => ({
        source,
        session_id: s.sessionId,
        dirty_mark: String(s.timestamp || 0),
        time_updated: s.timestamp || 0,
        title: s.display,
        dirty_semantics: sem,
      }));
    }
    case 'kimi': {
      // 轻量：index + wire mtime:size，不读 state 正文
      const list = await listKimiSessionRefs();
      return list.map((s) => ({
        source,
        session_id: s.sessionId,
        dirty_mark: s.dirtyMark,
        time_updated: s.updatedAt || 0,
        dirty_semantics: sem,
      }));
    }
    case 'grok': {
      // 轻量：目录 walk + updates mtime:size，不扫 updates 内容
      const list = await listGrokSessionRefs();
      return list.map((s) => ({
        source,
        session_id: s.sessionId,
        dirty_mark: s.dirtyMark,
        time_updated: s.updatedAt || 0,
        dirty_semantics: sem,
      }));
    }
    case 'codex': {
      const list = await listCodexSessions();
      return list.map((s) => ({
        source,
        session_id: s.sessionId,
        dirty_mark: String(s.updatedAt || 0),
        time_updated: s.updatedAt || 0,
        title: s.title,
        dirty_semantics: sem,
      }));
    }
    case 'zcode': {
      await initZcodeDb();
      const list = await listZcodeSessions();
      return list.map((s) => ({
        source,
        session_id: s.sessionId,
        dirty_mark: String(s.updatedAt || 0),
        time_updated: s.updatedAt || 0,
        title: s.title,
        dirty_semantics: sem,
      }));
    }
    case 'workbuddy': {
      await initWorkbuddyDb();
      const list = await listWorkbuddySessions();
      return list.map((s) => ({
        source,
        session_id: s.sessionId,
        // 旧 mark 仅 updatedAt 时，subagent 展开/用量落盘不会触发 re-sync
        dirty_mark: workbuddyDirtyMark(s),
        time_updated: s.updatedAt || s.lastActivityAt || 0,
        title: s.title,
        dirty_semantics: sem,
      }));
    }
    case 'cursor': {
      await initCursorDb();
      const list = await listCursorSessions();
      return list.map((s) => ({
        source,
        session_id: s.sessionId,
        dirty_mark: s.dirtyMark || `vscdb:${s.updatedAt || 0}`,
        time_updated: s.updatedAt || 0,
        title: s.title,
        dirty_semantics: sem,
      }));
    }
    case 'pi': {
      // light：脏检测只要 dirty_mark，走不 peek 正文的 listPiCodeSessions
      const list = light ? await listPiCodeSessions({ since, light: true }) : await listPiSessionRefs();
      return list.map((s) => ({
        source,
        session_id: s.sessionId,
        dirty_mark: s.dirtyMark,
        time_updated: s.updatedAt || 0,
        title: light ? s.titleHint : s.firstUserText,
        dirty_semantics: sem,
      }));
    }
    case 'dsh': {
      const list = await listDshSessionRefs();
      return list.map((s) => ({
        source,
        session_id: s.sessionId,
        dirty_mark: s.dirtyMark,
        time_updated: s.updatedAt || 0,
        title: s.title,
        dirty_semantics: sem,
      }));
    }
    case 'mmx': {
      const list = await listMmxSessionRefs();
      return list.map((s) => ({
        source,
        session_id: s.sessionId,
        dirty_mark: s.dirtyMark,
        time_updated: s.updatedAt || 0,
        title: s.firstUserText,
        dirty_semantics: sem,
      }));
    }
    case 'qoder': {
      const list = await listQoderSessionRefs();
      return list.map((s) => ({
        source,
        session_id: s.sessionId,
        dirty_mark: s.dirtyMark,
        time_updated: s.updatedAt || 0,
        dirty_semantics: sem,
      }));
    }
    case 'doubao': {
      const list = listDoubaoSessionRefs();
      return list.map((s) => ({
        source,
        session_id: s.sessionId,
        dirty_mark: s.dirtyMark,
        time_updated: s.updatedAt || 0,
        title: s.turns.find((t) => t.text.trim())?.text.slice(0, 80),
        dirty_semantics: sem,
      }));
    }
    case 'antigravity': {
      await initAntigravityDb();
      const list = await listAntigravitySessions();
      return list.map((s) => ({
        source,
        session_id: s.sessionId,
        dirty_mark: s.dirtyMark,
        time_updated: s.updatedAt || 0,
        title: s.title,
        dirty_semantics: sem,
      }));
    }
    case 'opencode': {
      await initOpencodeDb();
      return listOpencodeRefs(since);
    }
    default:
      return [];
  }
}

/** WorkBuddy 脏标记：DB 时间 + 主 jsonl + subagents/ 目录指纹 */
function workbuddyDirtyMark(s: {
  sessionId: string;
  updatedAt?: number;
  lastActivityAt?: number;
  jsonlPath?: string;
}): string {
  const ts = s.updatedAt || s.lastActivityAt || 0;
  let jsonlMark = '0';
  if (s.jsonlPath) {
    try {
      const st = fs.statSync(s.jsonlPath);
      jsonlMark = `${Math.floor(st.mtimeMs)}:${st.size}`;
    } catch {
      jsonlMark = 'missing';
    }
  }
  let subMark = '0';
  const subDir = resolveWorkbuddySubagentsDir(s.sessionId, s.jsonlPath);
  if (subDir) {
    try {
      if (fs.existsSync(subDir)) {
        let n = 0;
        let maxM = 0;
        let totalSize = 0;
        for (const name of fs.readdirSync(subDir)) {
          if (!name.endsWith('.jsonl')) continue;
          n += 1;
          try {
            const st = fs.statSync(path.join(subDir, name));
            maxM = Math.max(maxM, st.mtimeMs);
            totalSize += st.size;
          } catch {
            // ignore
          }
        }
        subMark = `${n}:${Math.floor(maxM)}:${totalSize}`;
      }
    } catch {
      subMark = 'err';
    }
  }
  // v2：含 subagent 指纹；旧缓存仅存 updatedAt 字符串，格式变化即全量脏
  return `v2|${ts}|j:${jsonlMark}|s:${subMark}`;
}

function listOpencodeRefs(since?: number): SessionRef[] {
  try {
    const db = getSqliteDb('opencode');
    // v2 起写入迁到 session_v2（session 停写）；脏检测必须跟着走，否则新会话永远检测不到
    if (getOpencodeSchemaVersion() !== 'v2') {
      const sql = since != null
        ? `SELECT id, title, time_updated, time_created FROM session WHERE time_updated >= ? ORDER BY time_updated DESC`
        : `SELECT id, title, time_updated, time_created FROM session ORDER BY time_updated DESC`;
      const rows = (since != null
        ? db.prepare(sql).all(since)
        : db.prepare(sql).all()) as Array<{ id: string; title: string | null; time_updated: number; time_created: number }>;
      return rows.map((r) => ({
        source: 'opencode' as const,
        session_id: r.id,
        dirty_mark: String(r.time_updated || 0),
        time_updated: r.time_updated || 0,
        title: r.title || undefined,
        dirty_semantics: SEMANTICS.opencode,
      }));
    }
    // v2 的 time_updated 不随消息流推进（subagent 全程冻结在 spawn 值），idle(完成/打断) 只写
    // time_idle；脏标记必须取三者最大，否则会话跑完/进行中都检测不到变化，状态永远卡在旧缓存
    const sql = since != null
      ? `SELECT s.id, s.title, s.time_created,
           MAX(s.time_updated, COALESCE(s.time_idle, 0), COALESCE(m.max_msg, 0)) AS activity
         FROM session_v2 s
         LEFT JOIN (
           SELECT session_id, MAX(time_created) AS max_msg FROM session_message WHERE time_created >= ? GROUP BY session_id
         ) m ON m.session_id = s.id
         WHERE s.time_updated >= ? OR COALESCE(s.time_idle, 0) >= ? OR m.max_msg IS NOT NULL
         ORDER BY s.time_updated DESC`
      : `SELECT s.id, s.title, s.time_created,
           MAX(s.time_updated, COALESCE(s.time_idle, 0), COALESCE(m.max_msg, 0)) AS activity
         FROM session_v2 s
         LEFT JOIN (
           SELECT session_id, MAX(time_created) AS max_msg FROM session_message GROUP BY session_id
         ) m ON m.session_id = s.id
         ORDER BY s.time_updated DESC`;
    const rows = (since != null
      ? db.prepare(sql).all(since, since, since)
      : db.prepare(sql).all()) as Array<{ id: string; title: string | null; time_created: number; activity: number }>;
    return rows.map((r) => ({
      source: 'opencode' as const,
      session_id: r.id,
      dirty_mark: String(r.activity || 0),
      time_updated: r.activity || 0,
      title: r.title || undefined,
      dirty_semantics: SEMANTICS.opencode,
    }));
  } catch (e) {
    // 抛给 listRefsDetailed 记录为源扫描失败，避免 orphan 判定把异常当「源为空」
    console.warn('[listRefs] opencode SQL failed:', e);
    throw e;
  }
}
