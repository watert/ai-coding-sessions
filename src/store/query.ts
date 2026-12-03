/**
 * 缓存查询（M3）；API 接缓存在 M4
 */

import type { UnifiedSessionInfo, ListSessionsResult } from '../sources/types';
import type { SourceId, SessionPromptRow, UsageByModelEntry } from './schema';
import { ALL_SOURCES, isSourceId } from './schema';
import { getStoreDb } from './db';
import { loadMeta } from './meta';
import {
  filterActivityOverlap,
  getSessionActivityBounds,
  isTimestamp,
} from '../lib/date-utils';
import { matchesCwd } from './session-resolve';
import { isWeakTitle, overlaySessionFields } from './session-title';
import { modelsUsedMatches } from './session-stats';
import dayjs from 'dayjs';

export interface QueryCachedOptions {
  source?: SourceId | 'all';
  /** YYYY-MM-DD 或毫秒时间戳字符串（与 listSessions 一致） */
  startDate?: string;
  endDate?: string;
  /** 默认排除 orphan */
  includeOrphan?: boolean;
  projectId?: string;
  /** modelKey 子串匹配（大小写不敏感; 依据 payload.models_used 逗号分隔串） */
  models?: string[];
  /** 仅子 session：payload.parent_id 匹配（无 SQL 列，JS 过滤） */
  parentId?: string;
  /** 仅顶层 session（parent_id 空） */
  rootsOnly?: boolean;
  /**
   * 按项目/工作目录过滤（project_worktree / project_name / project_id；
   * directory 仅 exact）。见 matchesCwd
   */
  cwd?: string;
  /** 仅弱标题且无 custom_title（Untitled / New Session / 空） */
  untitledOnly?: boolean;
  limit?: number;
  offset?: number;
}

/** SQL 预筛边界（放宽）；精确重叠在 payload 层用 filterActivityOverlap */
function prefilterStartMs(startDate?: string): number | null {
  if (!startDate) return null;
  if (isTimestamp(startDate)) return Number(startDate);
  return dayjs(startDate).startOf('day').valueOf();
}

function prefilterEndMs(endDate?: string): number | null {
  if (!endDate) return null;
  if (isTimestamp(endDate)) return Number(endDate);
  return dayjs(endDate).endOf('day').valueOf();
}

export function queryCached(options?: QueryCachedOptions): ListSessionsResult {
  const db = getStoreDb();
  const {
    source = 'all',
    startDate,
    endDate,
    includeOrphan = false,
    projectId,
    models,
    parentId,
    rootsOnly = false,
    cwd,
    untitledOnly = false,
    limit,
    offset,
  } = options || {};

  const where: string[] = [];
  const params: any[] = [];

  if (source !== 'all') {
    where.push('source = ?');
    params.push(source);
  }
  if (!includeOrphan) {
    where.push('orphaned_at IS NULL');
  }
  // 预筛：last_active 不早于 start 太多（放宽，精确过滤在下方）
  const startMs = prefilterStartMs(startDate);
  if (startMs != null) {
    where.push('(last_active_at IS NULL OR last_active_at >= ?)');
    params.push(startMs);
  }
  const endMs = prefilterEndMs(endDate);
  if (endMs != null) {
    where.push('(time_created IS NULL OR time_created <= ?)');
    params.push(endMs);
  }
  if (projectId) {
    where.push('project = ?');
    params.push(projectId);
  }

  let sql = `SELECT payload, source, session_id, orphaned_at, custom_title FROM sessions`;
  if (where.length) sql += ` WHERE ${where.join(' AND ')}`;
  sql += ` ORDER BY COALESCE(last_active_at, time_updated, 0) DESC`;
  // 日期精确过滤在 JS；limit 在过滤后再切（避免少结果）
  const rows = db.prepare(sql).all(...params) as Array<{
    payload: string;
    source: string;
    session_id: string;
    orphaned_at: number | null;
    custom_title: string | null;
  }>;

  const modelPatterns = models?.map((m) => m.trim()).filter(Boolean) ?? [];
  const sessions: UnifiedSessionInfo[] = [];
  const bySource: ListSessionsResult['bySource'] = {
    claude: 0,
    opencode: 0,
    kimi: 0,
    grok: 0,
    codex: 0,
    zcode: 0,
    workbuddy: 0,
    cursor: 0,
    pi: 0,
    dsh: 0,
    mmx: 0,
    qoder: 0,
    doubao: 0,
    antigravity: 0,
  };

  const dateRange = { startDate, endDate };

  for (const row of rows) {
    let s: UnifiedSessionInfo;
    try {
      s = JSON.parse(row.payload) as UnifiedSessionInfo;
    } catch {
      continue;
    }
    if (!s.source) s.source = row.source as any;
    if (!s.id) s.id = row.session_id;
    s = overlaySessionFields(s, row.custom_title);

    if (untitledOnly) {
      if (s.title_is_custom || !isWeakTitle(s.source_title)) continue;
    }

    // modelKey 子串匹配（大小写不敏感）: 传 deepseek-flash 即可命中 opencode-go/deepseek-flash
    if (modelPatterns.length && !modelPatterns.some((p) => modelsUsedMatches(s.models_used, p))) continue;

    if (startDate || endDate) {
      const { firstMs, lastMs } = getSessionActivityBounds(s);
      if (!filterActivityOverlap(firstMs, lastMs, dateRange)) continue;
    }

    const pid = s.parent_id ?? null;
    if (parentId != null && parentId !== '') {
      if (pid !== parentId) continue;
    } else if (rootsOnly) {
      if (pid != null && pid !== '') continue;
    }

    if (cwd && !matchesCwd(s, cwd)) continue;

    sessions.push(s);
    const src = s.source as keyof typeof bySource;
    if (src in bySource) bySource[src]++;
  }

  const off = offset || 0;
  const sliced =
    limit != null ? sessions.slice(off, off + limit) : off ? sessions.slice(off) : sessions;

  // bySource 按 slice 前统计更符合 total；保持与 live listSessions 一致用过滤后全集
  const meta = loadMeta();
  return {
    sessions: sliced,
    total: sessions.length,
    bySource,
    lastUpdatedAt: meta.last_sync_at ? new Date(meta.last_sync_at) : undefined,
  };
}

export function getCachedSession(
  source: SourceId,
  sessionId: string,
): UnifiedSessionInfo | null {
  const db = getStoreDb();
  const row = db
    .prepare(`SELECT payload, custom_title FROM sessions WHERE source = ? AND session_id = ?`)
    .get(source, sessionId) as { payload: string; custom_title: string | null } | undefined;
  if (!row) return null;
  try {
    const s = JSON.parse(row.payload) as UnifiedSessionInfo;
    if (!s.source) s.source = source;
    if (!s.id) s.id = sessionId;
    return overlaySessionFields(s, row.custom_title);
  } catch {
    return null;
  }
}

export function getSessionPrompts(
  source: SourceId,
  sessionId: string,
): SessionPromptRow[] {
  const db = getStoreDb();
  return db
    .prepare(
      `SELECT idx, created_at, text, origin FROM prompts
       WHERE source = ? AND session_id = ?
       ORDER BY idx ASC`,
    )
    .all(source, sessionId) as SessionPromptRow[];
}

/** 批量 prompts 导出条目（单条含全量 prompts，与 cmdPrompts 单条形状对齐） */
export interface SessionPromptsEntry {
  source: SourceId;
  sessionId: string;
  count: number;
  title: string | null;
  parent_id: string | null;
  prompts: SessionPromptRow[];
}

export interface ListSessionPromptsOptions {
  /** 显式 (source, id) 列表，优先于窗口过滤 */
  ids?: Array<{ source: SourceId; id: string }>;
  source?: SourceId | 'all';
  startDate?: string;
  endDate?: string;
  rootsOnly?: boolean;
  cwd?: string;
  limit?: number;
  offset?: number;
  /** 每条 prompt 截断预览字符上限（默认 300, 0 = 全量原文）; 超长时前后各取一半用 `...` join, 并折叠空白 */
  truncateChars?: number;
}

/**
 * prompt 截断预览: 超过 maxChars 时前后各取一半（300 → 150+150）用 `...` join; 同时折叠空白省 context
 */
export function truncatePromptHeadTail(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  const t = String(text).replace(/\s+/g, ' ').trim();
  if (maxChars <= 0 || t.length <= maxChars) return { text: t, truncated: false };
  const head = Math.ceil(maxChars / 2);
  const tail = maxChars - head;
  return { text: `${t.slice(0, head)}...${t.slice(-tail)}`, truncated: true };
}

/** prompts 默认截断上限; 识别会话场景省 context */
export const PROMPTS_TRUNCATE_DEFAULT = 300;

export function truncatePromptRows(rows: SessionPromptRow[], maxChars: number): SessionPromptRow[] {
  return rows.map((r) => {
    const { text, truncated } = truncatePromptHeadTail(r.text, maxChars);
    return truncated ? { ...r, text, truncated: true } : r;
  });
}

/**
 * 批量取 prompts：显式 ids 优先；否则按窗口过滤缓存 sessions。
 * skipped = 查询不到 session 的显式 ids（窗口模式下恒 0）。
 */
export function listSessionPrompts(options: ListSessionPromptsOptions = {}): {
  sessions: SessionPromptsEntry[];
  total: number;
  skipped: number;
} {
  const { ids, source = 'all', startDate, endDate, rootsOnly, cwd, limit, offset } = options;
  const maxChars = options.truncateChars ?? PROMPTS_TRUNCATE_DEFAULT;

  const targets: Array<{ source: SourceId; id: string }> = ids?.length
    ? ids
    : queryCached({ source, startDate, endDate, rootsOnly, cwd }).sessions
        .filter((s) => isSourceId(String(s.source)))
        .map((s) => ({ source: s.source as SourceId, id: s.id }));

  const sessions: SessionPromptsEntry[] = [];
  let skipped = 0;
  for (const t of targets) {
    const cached = getCachedSession(t.source, t.id);
    const rows = getSessionPrompts(t.source, t.id);
    if (!cached && rows.length === 0) {
      skipped += 1;
      continue;
    }
    sessions.push({
      source: t.source,
      sessionId: t.id,
      count: rows.length,
      title: cached?.title ?? null,
      parent_id: cached?.parent_id ?? null,
      prompts: maxChars > 0 ? truncatePromptRows(rows, maxChars) : rows,
    });
  }

  const off = offset || 0;
  const sliced =
    limit != null
      ? sessions.slice(off, off + limit)
      : off
        ? sessions.slice(off)
        : sessions;
  return { sessions: sliced, total: sessions.length, skipped };
}

/** 标题审查候选：当前标题 + prompt count + truncated prompts（供 Agent 判断是否需重写） */
export interface TitleReviewEntry {
  source: SourceId;
  id: string;
  /** 当前展示标题（custom || source） */
  title: string | null;
  source_title: string | null;
  /** 源标题是否为机械弱标题（Untitled / New Session / 空） */
  is_weak: boolean;
  prompt_count: number;
  /** 截断后的 user prompt 预览（前 N 条） */
  prompts_preview: string[];
  last_active_at_iso: string | null;
  project_name: string | null;
}

export interface TitleReviewOptions {
  source?: SourceId | 'all';
  startDate?: string;
  endDate?: string;
  rootsOnly?: boolean;
  /** 每条 session 预览的 prompt 条数（默认 3） */
  promptPreviewCount?: number;
  /** 每条 prompt 预览字符上限（默认 300） */
  promptPreviewChars?: number;
  /** 无 prompt 的 session 也列出（默认跳过，无法判断） */
  includeEmpty?: boolean;
  limit?: number;
  offset?: number;
}

function truncatePromptText(text: string, maxChars: number): string {
  const t = String(text).replace(/\s+/g, ' ').trim();
  if (!t) return '';
  return t.length > maxChars ? `${t.slice(0, maxChars)}…` : t;
}

/** 排除已有 custom_title；is_weak 仅标记源标题，非弱标题同样列为候选供 Agent 人工判断 */
export function listTitleReview(options: TitleReviewOptions = {}): {
  sessions: TitleReviewEntry[];
  total: number;
} {
  const { promptPreviewCount = 3, promptPreviewChars = 300, includeEmpty = false } = options;
  const listed = queryCached({
    source: options.source,
    startDate: options.startDate,
    endDate: options.endDate,
    rootsOnly: options.rootsOnly,
  });

  const sessions: TitleReviewEntry[] = [];
  for (const s of listed.sessions) {
    if (s.title_is_custom) continue;
    const rows = getSessionPrompts(s.source, s.id);
    if (!includeEmpty && rows.length === 0) continue;
    sessions.push({
      source: s.source,
      id: s.id,
      title: s.title ?? null,
      source_title: s.source_title ?? null,
      is_weak: isWeakTitle(s.source_title),
      prompt_count: rows.length,
      prompts_preview: rows
        .slice(0, promptPreviewCount)
        .map((p) => truncatePromptText(p.text, promptPreviewChars))
        .filter(Boolean),
      last_active_at_iso: s.last_active_at_iso ?? null,
      project_name: s.project_name ?? null,
    });
  }

  const off = options.offset || 0;
  const sliced =
    options.limit != null
      ? sessions.slice(off, off + options.limit)
      : off
        ? sessions.slice(off)
        : sessions;
  return { sessions: sliced, total: sessions.length };
}

export function queryUsageByDay(opts?: {
  source?: SourceId | 'all';
  startDay?: string;
  endDay?: string;
}): Array<{
  source: SourceId;
  session_id: string;
  day: string;
  input_tokens: number;
  output_tokens: number;
  cache_read: number;
  cache_write: number;
  tokens: number;
  usage_by_model: UsageByModelEntry[];
}> {
  const db = getStoreDb();
  const where: string[] = [];
  const params: any[] = [];
  if (opts?.source && opts.source !== 'all') {
    where.push('source = ?');
    params.push(opts.source);
  }
  if (opts?.startDay) {
    where.push('day >= ?');
    params.push(opts.startDay);
  }
  if (opts?.endDay) {
    where.push('day <= ?');
    params.push(opts.endDay);
  }
  let sql = `SELECT source, session_id, day, input_tokens, output_tokens,
    cache_read, cache_write, tokens, usage_by_model FROM usage_by_day`;
  if (where.length) sql += ` WHERE ${where.join(' AND ')}`;
  sql += ` ORDER BY day ASC`;

  const rows = db.prepare(sql).all(...params) as any[];
  return rows.map((r) => ({
    source: r.source,
    session_id: r.session_id,
    day: r.day,
    input_tokens: r.input_tokens || 0,
    output_tokens: r.output_tokens || 0,
    cache_read: r.cache_read || 0,
    cache_write: r.cache_write || 0,
    tokens: r.tokens || 0,
    usage_by_model: safeJsonArray(r.usage_by_model),
  }));
}

function safeJsonArray(s: string | null): UsageByModelEntry[] {
  if (!s) return [];
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export function emptyBySource(): ListSessionsResult['bySource'] {
  const o = {} as ListSessionsResult['bySource'];
  for (const s of ALL_SOURCES) o[s] = 0;
  return o;
}
