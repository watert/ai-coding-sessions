/**
 * CLI 人类可读输出格式化模块 (table / markdown / jsonl / sparse)
 * 纯内存转换，不依赖 SQLite 或文件系统
 */

import type { UnifiedSessionInfo } from '../sources/types';
import { resolveToolDurationMs } from '../sources/advisor-details';
import type { CliStatsResult } from './session-stats';
import type { ScanResult } from './session-scan';
import type { TitleReviewEntry } from './query';

// ==================== 宽度与紧凑格式化辅助 ====================

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, 'g');

function isZeroWidthCodePoint(cp: number): boolean {
  return (
    cp < 0x20
    || (cp >= 0x7f && cp < 0xa0)
    || (cp >= 0x0300 && cp <= 0x036f)
    || (cp >= 0x200b && cp <= 0x200f)
    || (cp >= 0x20d0 && cp <= 0x20ff)
    || (cp >= 0xfe00 && cp <= 0xfe0f)
    || (cp >= 0xfe20 && cp <= 0xfe2f)
  );
}

function isFullWidthCodePoint(cp: number): boolean {
  return (
    cp >= 0x1100
    && (cp <= 0x115f
      || cp === 0x2329
      || cp === 0x232a
      || (cp >= 0x2e80 && cp <= 0xa4cf)
      || (cp >= 0xac00 && cp <= 0xd7a3)
      || (cp >= 0xf900 && cp <= 0xfaff)
      || (cp >= 0xfe10 && cp <= 0xfe19)
      || (cp >= 0xfe30 && cp <= 0xfe6f)
      || (cp >= 0xff00 && cp <= 0xff60)
      || (cp >= 0xffe0 && cp <= 0xffe6)
      || (cp >= 0x1f300 && cp <= 0x1faf8)
      || (cp >= 0x20000 && cp <= 0x3fffd))
  );
}

function charDisplayWidth(ch: string): number {
  const cp = ch.codePointAt(0);
  if (cp == null || isZeroWidthCodePoint(cp)) return 0;
  return isFullWidthCodePoint(cp) ? 2 : 1;
}

/** 计算字符串在等宽终端中的显示宽度 (常见 CJK 全角字符按 2 计算) */
export function displayWidth(str: string): number {
  const clean = String(str ?? '').replace(ANSI_ESCAPE_RE, '');
  let w = 0;
  for (const ch of clean) {
    w += charDisplayWidth(ch);
  }
  return w;
}

/** 按终端显示宽度截断字符串，超出部分以 `…` 收尾 */
export function truncateDisplay(str: string, maxWidth: number): string {
  const raw = String(str ?? '');
  if (maxWidth <= 0) return '';
  if (displayWidth(raw) <= maxWidth) return raw;
  if (maxWidth === 1) return '…';

  const target = maxWidth - 1;
  let w = 0;
  let out = '';
  for (const ch of raw) {
    const cw = charDisplayWidth(ch);
    if (w + cw > target) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

/** 按终端显示宽度补齐空格 */
export function padDisplay(str: string, width: number, align: 'left' | 'right' = 'left'): string {
  const raw = String(str ?? '');
  const w = displayWidth(raw);
  if (w >= width) return raw;
  const pad = ' '.repeat(width - w);
  return align === 'right' ? `${pad}${raw}` : `${raw}${pad}`;
}

/** 紧凑数字格式化: 1.2M / 85K / 432 */
export function formatCompactNumber(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '-';
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  const fmtScaled = (val: number, unit: string) => {
    const num = val >= 100 ? Math.round(val).toString() : val.toFixed(1).replace(/\.0$/, '');
    return `${sign}${num}${unit}`;
  };
  if (abs >= 1_000_000_000) return fmtScaled(abs / 1_000_000_000, 'B');
  if (abs >= 1_000_000) return fmtScaled(abs / 1_000_000, 'M');
  if (abs >= 1_000) return fmtScaled(abs / 1_000, 'K');
  return `${sign}${Math.round(abs)}`;
}

/** 时长格式化: 2m15s / 45s / 1.2h / - */
export function formatDurationMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '-';
  if (ms === 0) return '0s';
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const totalSec = Math.round(ms / 1_000);
  if (totalSec < 60) return `${totalSec}s`;
  if (totalSec < 3_600) {
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return s > 0 ? `${m}m${s}s` : `${m}m`;
  }
  const h = (ms / 3_600_000).toFixed(1).replace(/\.0$/, '');
  return `${h}h`;
}

/** 本地时间格式化: MM-DD HH:mm */
export function formatLocalTime(iso: string | number | Date | null | undefined): string {
  if (iso == null || iso === '') return '-';
  const d = iso instanceof Date ? iso : new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  const p = (v: number) => String(v).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 缓存年龄格式化: 45s ago / 2m ago / 3h ago */
export function formatCacheAge(
  lastUpdatedAt: Date | string | number | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (lastUpdatedAt == null || lastUpdatedAt === '') return '-';
  const ms = lastUpdatedAt instanceof Date ? lastUpdatedAt.getTime() : new Date(lastUpdatedAt).getTime();
  if (Number.isNaN(ms)) return '-';
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1_000));
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3_600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3_600)}h ago`;
  return `${Math.floor(diffSec / 86_400)}d ago`;
}

/** 递归剥离对象中的 null / undefined 属性 (保留数组元素及 0 / false / "") */
export function stripNullFields<T>(val: T): T {
  if (val === null || val === undefined) return val;
  if (Array.isArray(val)) {
    return val.map((item) => stripNullFields(item)) as unknown as T;
  }
  if (val instanceof Date || typeof val !== 'object') {
    return val;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (v === null || v === undefined) continue;
    out[k] = stripNullFields(v);
  }
  return out as T;
}

// ==================== 通用文本/表格渲染辅助 ====================

function cleanLine(text: string | null | undefined, fallback = '-'): string {
  const s = String(text ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s || fallback;
}

function escapeMdCell(text: string | null | undefined): string {
  return cleanLine(text, '-').replace(/\|/g, '\\|');
}

function shortId(id: string | null | undefined): string {
  return String(id ?? '').slice(0, 12) || '-';
}

function formatCostPair(usd: number, cny: number, available = true): string {
  if (!available) return 'N/A';
  return `$${usd.toFixed(2)} / ¥${cny.toFixed(2)}`;
}

/** 渲染终端对齐文本表格 */
function renderTextTable(
  headers: string[],
  rows: string[][],
  aligns: Array<'left' | 'right'> = [],
): string {
  const widths = headers.map((h, i) => {
    let maxW = displayWidth(h);
    for (const row of rows) {
      maxW = Math.max(maxW, displayWidth(row[i] ?? ''));
    }
    return maxW;
  });

  const formatRow = (cells: string[], isHeader = false) =>
    cells
      .map((cell, i) => {
        const align = isHeader ? 'left' : (aligns[i] ?? 'left');
        return i === cells.length - 1 && align === 'left'
          ? cell
          : padDisplay(cell, widths[i], align);
      })
      .join('  ');

  const lines: string[] = [
    formatRow(headers, true),
    widths.map((w) => '-'.repeat(w)).join('  '),
  ];
  for (const row of rows) {
    lines.push(formatRow(row));
  }
  return lines.join('\n');
}

/** 渲染标准 GFM Markdown 表格 */
function renderMarkdownTable(
  headers: string[],
  rows: string[][],
  aligns: Array<'left' | 'right'> = [],
): string {
  const sep = headers.map((_, i) => (aligns[i] === 'right' ? '---:' : '---'));
  const line = (cells: string[]) => `| ${cells.map((c) => escapeMdCell(c)).join(' | ')} |`;
  const lines = [
    `| ${headers.join(' | ')} |`,
    `| ${sep.join(' | ')} |`,
    ...rows.map((r) => line(r)),
  ];
  return lines.join('\n');
}

// ==================== 2. List 格式化 ====================

export type ListFormatSession = Partial<UnifiedSessionInfo> & {
  id: string;
  source: string;
};

export interface ListFormatMeta {
  total: number;
  returned: number;
  lastUpdatedAt?: Date | string | null;
  truncated?: boolean;
  limit?: number;
}

const LIST_HEADERS = ['SOURCE', 'ID', 'STATUS', 'ACTIVE', 'TOKENS', 'MSGS', 'LAST_ACTIVE', 'TITLE'];
const LIST_ALIGNS: Array<'left' | 'right'> = ['left', 'left', 'left', 'right', 'right', 'right', 'left', 'left'];

function buildListRows(sessions: ListFormatSession[]): string[][] {
  return sessions.map((s) => [
    s.source || '-',
    shortId(s.id),
    s.session_status || '-',
    s.active_duration_ms != null ? formatDurationMs(s.active_duration_ms) : '-',
    s.total_tokens != null ? formatCompactNumber(s.total_tokens) : '-',
    s.total_messages != null ? formatCompactNumber(s.total_messages) : '-',
    formatLocalTime(s.last_active_at_iso ?? s.last_active_at ?? s.time_updated),
    truncateDisplay(cleanLine(s.title), 48),
  ]);
}

function buildListFooter(meta: ListFormatMeta): string {
  const parts = [`Showing ${meta.returned} of ${meta.total} sessions`];
  if (meta.lastUpdatedAt != null) {
    parts.push(`cache: ${formatCacheAge(meta.lastUpdatedAt)}`);
  }
  if (meta.truncated || meta.returned < meta.total) {
    parts.push('pass --limit=N or --all for more');
  }
  return parts.join(' | ');
}

/** List 终端对齐表格输出 */
export function formatListTable(sessions: ListFormatSession[], meta: ListFormatMeta): string {
  const rows = buildListRows(sessions);
  const body = rows.length
    ? renderTextTable(LIST_HEADERS, rows, LIST_ALIGNS)
    : '(no sessions)';
  return `${body}\n${buildListFooter(meta)}`;
}

/** List 标准 GFM Markdown 表格输出 */
export function formatListMarkdown(sessions: ListFormatSession[], meta: ListFormatMeta): string {
  const rows = buildListRows(sessions);
  const body = rows.length
    ? renderMarkdownTable(LIST_HEADERS, rows, LIST_ALIGNS)
    : '_No sessions._';
  return `${body}\n\n${buildListFooter(meta)}`;
}

// ==================== 3. Stats 格式化 ====================

export type StatsSection = 'source' | 'model' | 'day' | 'fails';

export interface StatsFormatOptions {
  source?: string;
  model?: string;
  cwd?: string;
  sections?: Set<StatsSection>;
}

const MAX_STATS_MODELS = 20;
const MAX_STATS_MODEL_DAY = 30;
const MAX_STATS_DAILY = 14;

function formatStatsWindow(w: CliStatsResult['window']): string {
  if (!w.start && !w.end) return 'all';
  return `${w.start ?? '..'} ~ ${w.end ?? '..'}`;
}

interface StatsSectionData {
  summaryPairs: Array<[string, string]>;
  bySourceRows: string[][];
  byModelRows: string[][];
  byModelTotal: number;
  byModelDayRows: string[][];
  byModelDayTotal: number;
  dailyRows: string[][];
  dailyTotal: number;
  toolFailHeader: string | null;
  toolFailRows: string[][];
}

function prepareStatsSections(stats: CliStatsResult, opts?: StatsFormatOptions): StatsSectionData {
  const { totals, split, quality } = stats;
  const costAvail = totals.cost_available;

  const filters: string[] = [];
  if (opts?.source && opts.source !== 'all') filters.push(`source=${opts.source}`);
  if (opts?.model || stats.model_filter?.pattern) {
    filters.push(`model=${opts?.model ?? stats.model_filter?.pattern}`);
  }
  if (opts?.cwd) filters.push(`cwd=${opts.cwd}`);

  const qualityBits = [
    `incomplete=${quality.incomplete}`,
    `partial=${quality.partial}`,
    `estimated=${quality.estimated}`,
    `missing_calls=${quality.cost_missing_calls_total}`,
  ];
  if (stats.clipped || quality.sessions_clipped > 0) {
    qualityBits.push(`clipped=${quality.sessions_clipped}/${quality.sessions_unclipped}`);
  }

  const summaryPairs: Array<[string, string]> = [
    ['Window', formatStatsWindow(stats.window)],
    ...(filters.length ? [['Scope', filters.join(' · ')] as [string, string]] : []),
    ['Sessions', `${stats.sessions} (root: ${split.root.sessions} / subagent: ${split.subagent.sessions})`],
    [
      'Tokens',
      `${formatCompactNumber(totals.tokens)} (in: ${formatCompactNumber(totals.input)}, out: ${formatCompactNumber(totals.output)}, cache_read: ${formatCompactNumber(totals.cache_read)})`,
    ],
    ['Cost', formatCostPair(totals.usd, totals.cny, costAvail)],
    ['Quality', qualityBits.join(', ')],
  ];

  // By Source (按 tokens 降序，过滤掉 0 session 的源)
  const bySourceRows = Object.entries(stats.bySourceDetail || {})
    .filter(([, d]) => d.sessions > 0)
    .sort((a, b) => b[1].tokens - a[1].tokens)
    .map(([src, d]) => [
      src,
      String(d.sessions),
      String(d.root_sessions),
      String(d.subagent_sessions),
      formatCompactNumber(d.tokens),
      formatCostPair(d.usd, d.cny, costAvail),
    ]);

  // By Model (Top 20)
  const allModels = stats.by_model || [];
  const byModelRows = allModels.slice(0, MAX_STATS_MODELS).map((m) => [
    truncateDisplay(cleanLine(m.modelKey), 40),
    String(m.sessions),
    formatCompactNumber(m.tokens),
    formatCompactNumber(m.input),
    formatCompactNumber(m.output),
    formatCompactNumber(m.cache_read),
    formatCostPair(m.usd, m.cny, costAvail),
  ]);

  // Model x Day (最多 30 行) 或 Daily Trend (按日倒序最多 14 天)
  const allModelDay = stats.by_model_day || [];
  const byModelDayRows = allModelDay.slice(0, MAX_STATS_MODEL_DAY).map((r) => [
    r.day,
    truncateDisplay(cleanLine(r.modelKey), 36),
    String(r.sessions),
    formatCompactNumber(r.tokens),
    formatCostPair(r.usd, r.cny, costAvail),
  ]);

  let dailyRows: string[][] = [];
  let dailyTotal = 0;
  if (stats.tokensByDay) {
    const days = Object.keys(stats.tokensByDay).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    dailyTotal = days.length;
    dailyRows = days.slice(0, MAX_STATS_DAILY).map((day) => {
      const c = stats.costByDay?.[day] ?? { usd: 0, cny: 0 };
      return [
        day,
        formatCompactNumber(stats.tokensByDay[day]),
        formatCostPair(c.usd, c.cny, costAvail),
      ];
    });
  }

  // Tool Fails (如有失败才附简表)
  let toolFailHeader: string | null = null;
  let toolFailRows: string[][] = [];
  const tf = stats.tool_fail;
  if (tf && tf.top_sessions?.length > 0 && tf.tool_calls_failed > 0) {
    const rateStr = tf.fail_rate != null ? `${(tf.fail_rate * 100).toFixed(1)}%` : '-';
    toolFailHeader = `${tf.tool_calls_failed}/${tf.tool_calls} calls failed (${rateStr}, ${tf.sessions_with_fails} sessions)`;
    toolFailRows = tf.top_sessions.map((s) => [
      s.source,
      shortId(s.id),
      `${s.tool_calls_failed}/${s.tool_calls}`,
      s.fail_rate != null ? `${(s.fail_rate * 100).toFixed(1)}%` : '-',
      truncateDisplay(cleanLine(s.title), 44),
    ]);
  }

  return {
    summaryPairs,
    bySourceRows,
    byModelRows,
    byModelTotal: allModels.length,
    byModelDayRows,
    byModelDayTotal: allModelDay.length,
    dailyRows,
    dailyTotal,
    toolFailHeader,
    toolFailRows,
  };
}

function renderStatsOutput(stats: CliStatsResult, opts: StatsFormatOptions | undefined, md: boolean): string {
  const data = prepareStatsSections(stats, opts);
  const renderTbl = md ? renderMarkdownTable : renderTextTable;
  const heading = (title: string) => (md ? `## ${title}` : `[${title}]`);
  const out: string[] = [];

  // 未传或空 Set 时保持全量渲染; 传入非空 sections 时按板块裁剪
  const hasSections = Boolean(opts?.sections && opts.sections.size > 0);
  const want = (s: StatsSection) => !hasSections || opts!.sections!.has(s);

  if (md) {
    out.push('# AI Coding Stats', '');
    for (const [k, v] of data.summaryPairs) out.push(`- **${k}**: ${v}`);
  } else {
    for (const [k, v] of data.summaryPairs) out.push(`${padDisplay(`${k}:`, 10)} ${v}`);
  }

  if (want('source') && data.bySourceRows.length) {
    out.push('', heading('By Source'), '');
    out.push(
      renderTbl(
        ['SOURCE', 'SESSIONS', 'ROOT', 'SUB', 'TOKENS', 'COST'],
        data.bySourceRows,
        ['left', 'right', 'right', 'right', 'right', 'right'],
      ),
    );
  }

  if (want('model') && data.byModelRows.length) {
    out.push('', heading('By Model'), '');
    out.push(
      renderTbl(
        ['MODEL', 'SESSIONS', 'TOKENS', 'INPUT', 'OUTPUT', 'CACHE_READ', 'COST'],
        data.byModelRows,
        ['left', 'right', 'right', 'right', 'right', 'right', 'right'],
      ),
    );
    if (data.byModelTotal > MAX_STATS_MODELS) {
      out.push(`... showing top ${MAX_STATS_MODELS} of ${data.byModelTotal} models`);
    }
  }

  const showModelDay = want('model') && want('day') && data.byModelDayRows.length > 0;
  if (showModelDay) {
    out.push('', heading('Model x Day'), '');
    out.push(
      renderTbl(
        ['DAY', 'MODEL', 'SESSIONS', 'TOKENS', 'COST'],
        data.byModelDayRows,
        ['left', 'left', 'right', 'right', 'right'],
      ),
    );
    if (data.byModelDayTotal > MAX_STATS_MODEL_DAY) {
      out.push(`... showing top ${MAX_STATS_MODEL_DAY} of ${data.byModelDayTotal} rows`);
    }
  } else if (want('day') && (!want('model') || !data.byModelDayRows.length) && data.dailyRows.length) {
    out.push('', heading('Daily Trend'), '');
    out.push(
      renderTbl(
        ['DAY', 'TOKENS', 'COST'],
        data.dailyRows,
        ['left', 'right', 'right'],
      ),
    );
    if (data.dailyTotal > MAX_STATS_DAILY) {
      out.push(`... showing latest ${MAX_STATS_DAILY} of ${data.dailyTotal} days`);
    }
  }

  if (want('fails') && data.toolFailRows.length && data.toolFailHeader) {
    out.push('', heading('Top Tool Fails'), '');
    out.push(md ? `- ${data.toolFailHeader}` : data.toolFailHeader);
    out.push('');
    out.push(
      renderTbl(
        ['SOURCE', 'ID', 'FAILED', 'RATE', 'TITLE'],
        data.toolFailRows,
        ['left', 'left', 'right', 'right', 'left'],
      ),
    );
  }

  return out.join('\n');
}

/** Stats 终端对齐表格输出 */
export function formatStatsTable(stats: CliStatsResult, opts?: StatsFormatOptions): string {
  return renderStatsOutput(stats, opts, false);
}

/** Stats 标准 Markdown 输出 */
export function formatStatsMarkdown(stats: CliStatsResult, opts?: StatsFormatOptions): string {
  return renderStatsOutput(stats, opts, true);
}

// ==================== 4. Scan 格式化 ====================

export interface ScanFormatOptions {
  truncated?: boolean;
  shown?: number;
}

export type ScanFormatInput = ScanResult & ScanFormatOptions;

const SCAN_HEADERS = ['SOURCE', 'ID', 'TITLE', 'MATCHES', 'FIRST_HIT_PREVIEW'];
const SCAN_ALIGNS: Array<'left' | 'right'> = ['left', 'left', 'left', 'right', 'left'];

function buildScanRows(result: ScanFormatInput): string[][] {
  return (result.matches || []).map((m) => [
    m.source || '-',
    shortId(m.id),
    truncateDisplay(cleanLine(m.title), 36),
    String(m.match_count),
    truncateDisplay(cleanLine(m.matches?.[0]?.preview), 64),
  ]);
}

function buildScanSummary(result: ScanFormatInput, opts?: ScanFormatOptions): string {
  const shown = opts?.shown ?? result.shown ?? result.matches.length;
  const truncated = opts?.truncated ?? result.truncated ?? (result.matched > shown);
  const mode = result.regex ? ' (regex)' : '';
  const suffix = truncated ? ` | showing ${shown}` : '';
  return `Scan "${result.pattern}"${mode}: ${result.matched} matched / ${result.scanned} scanned${suffix}`;
}

/** Scan 终端对齐表格输出 */
export function formatScanTable(result: ScanFormatInput, opts?: ScanFormatOptions): string {
  const rows = buildScanRows(result);
  const body = rows.length
    ? renderTextTable(SCAN_HEADERS, rows, SCAN_ALIGNS)
    : '(no matches)';
  return `${buildScanSummary(result, opts)}\n${body}`;
}

/** Scan 标准 GFM Markdown 输出 */
export function formatScanMarkdown(result: ScanFormatInput, opts?: ScanFormatOptions): string {
  const rows = buildScanRows(result);
  const body = rows.length
    ? renderMarkdownTable(SCAN_HEADERS, rows, SCAN_ALIGNS)
    : '_No matches._';
  return `${buildScanSummary(result, opts)}\n\n${body}`;
}

// ==================== 5. Title Review 格式化 ====================

export type TitleReviewInput =
  | TitleReviewEntry[]
  | { sessions: TitleReviewEntry[]; total?: number; returned?: number };

const TITLE_REVIEW_HEADERS = ['SOURCE', 'ID', 'WEAK', 'PROMPTS', 'TITLE', 'PREVIEW'];
const TITLE_REVIEW_ALIGNS: Array<'left' | 'right'> = ['left', 'left', 'left', 'right', 'left', 'left'];

/** Title Review 终端对齐表格输出 */
export function formatTitleReviewTable(result: TitleReviewInput): string {
  const entries = Array.isArray(result) ? result : (result.sessions || []);
  const total = Array.isArray(result) ? entries.length : (result.total ?? entries.length);
  const rows = entries.map((e) => [
    e.source || '-',
    shortId(e.id),
    e.is_weak ? 'YES' : '-',
    String(e.prompt_count),
    truncateDisplay(cleanLine(e.title ?? e.source_title), 36),
    truncateDisplay(cleanLine(e.prompts_preview?.[0]), 60),
  ]);
  const body = rows.length
    ? renderTextTable(TITLE_REVIEW_HEADERS, rows, TITLE_REVIEW_ALIGNS)
    : '(no title review candidates)';
  return `${body}\nShowing ${entries.length} of ${total} candidates`;
}

/** Title Review JSONL 输出 (每行一条 JSON 序列化 TitleReviewEntry) */
export function formatTitleReviewJsonl(entries: TitleReviewEntry[]): string {
  if (!entries.length) return '';
  return `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`;
}

// ==================== 6. Detail Markdown 格式化 ====================

export interface DetailFormatInput {
  source: string;
  id: string;
  info: UnifiedSessionInfo;
  messages: any[];
  editDiffs?: any;
  timing?: any;
  pricing?: any;
  advisor?: any;
  totalMessages?: number;
}

export interface DetailFormatOptions {
  noReasoning?: boolean;
  toolsOnly?: boolean;
  maxOutputChars?: number;
}

/** 用不与正文冲突的反引号围栏包裹代码块 */
function fencedCodeBlock(body: string, lang = ''): string {
  const matches = body.match(/`+/g);
  const maxRun = matches ? Math.max(...matches.map((m) => m.length)) : 0;
  const fence = '`'.repeat(Math.max(3, maxRun + 1));
  return `${fence}${lang}\n${body}\n${fence}`;
}

function serializeCompactBlock(val: unknown, maxChars = 1200): string {
  let raw: string;
  if (typeof val === 'string') {
    raw = val;
  } else {
    try {
      raw = JSON.stringify(val, null, 2) ?? String(val);
    } catch {
      raw = String(val);
    }
  }
  const trimmed = raw.trimEnd();
  // maxChars === 0 时不截断
  if (maxChars <= 0 || trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n… (truncated)`;
}

function tryParseJsonString(val: unknown): { ok: true; value: unknown } | { ok: false } {
  if (typeof val !== 'string') return { ok: false };
  const trimmed = val.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

function asPlainObject(val: unknown): Record<string, any> | null {
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    return val as Record<string, any>;
  }
  const parsed = tryParseJsonString(val);
  if (parsed.ok && parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) {
    return parsed.value as Record<string, any>;
  }
  return null;
}

function isSingleLineJsonString(val: unknown): val is string {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed || trimmed.includes('\n') || trimmed.includes('\r')) return false;
  return trimmed.startsWith('{') || trimmed.startsWith('[');
}

/** 精简 web_search 输出，去掉 ws_ id 与 {type:'url'} 包装 */
function formatWebSearchOutput(output: unknown, fallbackStatus: string): unknown {
  const obj = asPlainObject(output);
  if (!obj || !obj.action || typeof obj.action !== 'object') return undefined;
  const action = obj.action as Record<string, any>;

  if (action.type === 'search') {
    const rawSources = Array.isArray(action.sources)
      ? action.sources
      : (Array.isArray(obj.sources) ? obj.sources : []);
    const urls = rawSources
      .map((s: any) => (typeof s === 'string' ? s : s?.url))
      .filter((u: any): u is string => typeof u === 'string' && u.length > 0);
    const query = action.query ?? action.queries ?? obj.query;
    return query !== undefined ? { query, sources: urls } : { sources: urls };
  }

  if (action.type === 'open_page') {
    const url = action.url ?? obj.url ?? '';
    const st = obj.status ?? action.status ?? fallbackStatus ?? '?';
    return `open_page: ${url} [${st}]`;
  }

  return undefined;
}

/** 判断 x_keyword_search 原始 input 是否仅含 variant/backend 元字段 */
function isMetaOnlySearchInput(input: unknown): boolean {
  const obj = asPlainObject(input);
  if (!obj) return false;
  const entries = Object.entries(obj);
  if (entries.length === 0) return false;
  const hasMeta = entries.some(([k]) => k === 'variant' || k === 'backend');
  if (!hasMeta) return false;
  return entries.every(
    ([k, v]) => k === 'variant' || k === 'backend' || v === undefined || v === null || v === '',
  );
}

/** 解包 x_keyword_search output 中嵌套转义的 input JSON 字符串 */
function formatXKeywordSearchOutput(output: unknown): unknown {
  const obj = asPlainObject(output);
  if (!obj) return undefined;

  let unwrapped: Record<string, any> | null = null;
  if (typeof obj.input === 'string') {
    unwrapped = asPlainObject(obj.input);
  } else if (obj.input && typeof obj.input === 'object' && !Array.isArray(obj.input)) {
    const inp = obj.input as Record<string, any>;
    if ('query' in inp || 'limit' in inp || 'mode' in inp) {
      unwrapped = inp;
    }
  }
  if (!unwrapped) return undefined;

  const extracted: Record<string, unknown> = {};
  if (unwrapped.query !== undefined) extracted.query = unwrapped.query;
  if (unwrapped.limit !== undefined) extracted.limit = unwrapped.limit;
  if (unwrapped.mode !== undefined) extracted.mode = unwrapped.mode;
  const cleanInput = Object.keys(extracted).length > 0 ? extracted : unwrapped;
  return { ...obj, input: cleanInput };
}

function formatToolOutputForDisplay(name: string, output: unknown, status: string): unknown {
  if (name === 'web_search') {
    const formatted = formatWebSearchOutput(output, status);
    if (formatted !== undefined) return formatted;
  } else if (name === 'x_keyword_search') {
    const formatted = formatXKeywordSearchOutput(output);
    if (formatted !== undefined) return formatted;
  }

  if (isSingleLineJsonString(output)) {
    const parsed = tryParseJsonString(output);
    if (parsed.ok) return parsed.value;
  }
  return output;
}

function isToolPart(p: any): boolean {
  if (!p || typeof p !== 'object') return false;
  return (
    p.type === 'tool'
    || p.type === 'tool_use'
    || p.type === 'tool_call'
    || Boolean(p.tool)
  );
}

function extractMsgHeaderSummary(info: any): string {
  const bits: string[] = [];
  const t = info.time?.created ?? info.time?.start ?? info.created_at;
  if (t != null) {
    const ts = formatLocalTime(t);
    if (ts !== '-') bits.push(ts);
  }
  const model = info.model?.modelID
    ? (info.model.providerID ? `${info.model.providerID}/${info.model.modelID}` : info.model.modelID)
    : (info.modelID || null);
  if (model) bits.push(String(model));

  const tok = info.tokens;
  if (tok && typeof tok === 'object') {
    const input = tok.input ?? 0;
    const output = tok.output ?? 0;
    const cacheRead = tok.cacheRead ?? tok.cache?.read ?? 0;
    const total = tok.total ?? (input + output + cacheRead);
    if (total > 0 || input > 0 || output > 0) {
      if (tok.prorated === true) {
        bits.push(`tok≈${formatCompactNumber(total)} (in:${formatCompactNumber(input)} out:${formatCompactNumber(output)}, turn avg)`);
      } else {
        bits.push(`tok=${formatCompactNumber(total)} (in:${formatCompactNumber(input)} out:${formatCompactNumber(output)})`);
      }
    }
  }

  const decodeTps = typeof info.tps === 'number'
    ? info.tps
    : (info.tps?.decode ?? info.meta?.tps?.decode ?? null);
  if (typeof decodeTps === 'number' && Number.isFinite(decodeTps) && decodeTps > 0) {
    bits.push(`tps=${decodeTps.toFixed(1)}`);
  }

  return bits.length ? ` (${bits.join(' · ')})` : '';
}

function renderToolPartMarkdown(p: any, maxChars?: number): string[] {
  const name = p.tool || p.name || p.toolName || p.call?.name || '?';
  const status = p.state?.status ?? p.status ?? (typeof p.state === 'string' ? p.state : '?');
  const durMs =
    resolveToolDurationMs(p)
    ?? (typeof p.dur_ms === 'number' ? p.dur_ms : null)
    ?? (typeof p.duration_ms === 'number' ? p.duration_ms : null)
    ?? (typeof p.time?.start === 'number' && typeof p.time?.end === 'number' && p.time.end >= p.time.start
      ? p.time.end - p.time.start
      : null);

  const durStr = durMs != null ? ` (${formatDurationMs(durMs)})` : '';
  const lines: string[] = [`- **Tool**: \`${name}\` [${status}]${durStr}`];

  const input = p.state?.input ?? p.input ?? p.args;
  const output = p.state?.output ?? p.output ?? p.result;
  const error = p.state?.error ?? p.error;

  const omitInput = name === 'x_keyword_search' && isMetaOnlySearchInput(input);
  if (input != null && input !== '' && !omitInput) {
    const lang = typeof input === 'string' ? '' : 'json';
    lines.push('  Input:', fencedCodeBlock(serializeCompactBlock(input, maxChars), lang));
  }
  if (error != null && error !== '') {
    lines.push('  Error:', fencedCodeBlock(serializeCompactBlock(error, maxChars)));
  }
  if (output != null && output !== '') {
    const displayOutput = formatToolOutputForDisplay(name, output, status);
    const lang = typeof displayOutput === 'string' ? '' : 'json';
    lines.push('  Output:', fencedCodeBlock(serializeCompactBlock(displayOutput, maxChars), lang));
  }
  return lines;
}

/** Session Detail 完整 Markdown 渲染 */
export function formatDetailMarkdown(
  detail: DetailFormatInput,
  opts: DetailFormatOptions = {},
): string {
  const info = detail.info || ({} as UnifiedSessionInfo);
  const title = cleanLine(info.title, '') || detail.id;
  const lines: string[] = [`# ${title}`, ''];

  // 元信息清单
  lines.push(`- **source**: \`${detail.source}\` · **id**: \`${detail.id}\``);
  lines.push(`- **status**: ${info.session_status ?? '-'}`);
  if (info.directory) lines.push(`- **directory**: \`${info.directory}\``);
  if (info.models_used) lines.push(`- **models**: ${info.models_used}`);

  const activeStr = formatDurationMs(info.active_duration_ms);
  const tokStr = info.total_tokens != null
    ? `${formatCompactNumber(info.total_tokens)} (in:${formatCompactNumber(info.total_input ?? 0)} / out:${formatCompactNumber(info.total_output ?? 0)} / cache_read:${formatCompactNumber(info.total_cache_read ?? 0)})`
    : '-';
  const pricing = detail.pricing ?? info.pricing;
  const costStr = pricing && ((pricing.usd ?? 0) > 0 || (pricing.cny ?? 0) > 0)
    ? formatCostPair(pricing.usd ?? 0, pricing.cny ?? 0, true)
    : 'N/A';
  lines.push(`- **active**: ${activeStr} · **tokens**: ${tokStr} · **cost**: ${costStr}`);

  const timing = detail.timing ?? {
    avg_latency_ms: info.avg_latency_ms,
    avg_tps: info.avg_tps,
    avg_prefill_tps: info.avg_prefill_tps,
  };
  if (timing) {
    const tBits: string[] = [];
    if (timing.avg_latency_ms != null) tBits.push(`avg_latency=${formatDurationMs(timing.avg_latency_ms)}`);
    if (timing.avg_tps != null) tBits.push(`avg_tps=${Number(timing.avg_tps).toFixed(1)}`);
    if (timing.avg_prefill_tps != null) tBits.push(`avg_prefill_tps=${Number(timing.avg_prefill_tps).toFixed(1)}`);
    if (tBits.length) lines.push(`- **timing**: ${tBits.join(' · ')}`);
  }

  const ed = detail.editDiffs ?? info.editDiffs;
  if (ed && (ed.filesChanged > 0 || ed.additions > 0 || ed.deletions > 0)) {
    lines.push(`- **editDiffs**: ${ed.filesChanged ?? 0} files (+${ed.additions ?? 0} / -${ed.deletions ?? 0})`);
  }

  if (detail.advisor && detail.advisor.calls > 0) {
    const advModels = Array.isArray(detail.advisor.models) ? detail.advisor.models.join(', ') : '';
    const advDur = detail.advisor.duration_ms != null ? ` · ${formatDurationMs(detail.advisor.duration_ms)}` : '';
    lines.push(`- **advisor**: ${detail.advisor.calls} calls${advModels ? ` (${advModels})` : ''}${advDur}`);
  }

  const msgList = Array.isArray(detail.messages) ? detail.messages : [];
  if (detail.totalMessages != null) {
    lines.push(`- **messages**: ${msgList.length} / ${detail.totalMessages}`);
  } else {
    lines.push(`- **messages**: ${msgList.length}`);
  }

  // 逐条消息渲染
  for (let idx = 0; idx < msgList.length; idx++) {
    const m = msgList[idx];
    const mInfo = m?.info || m || {};
    const role = String(mInfo.role || '?');
    const summary = extractMsgHeaderSummary(mInfo);
    const parts: any[] = Array.isArray(m?.parts) ? m.parts : [];

    const bodyLines: string[] = [];
    if (parts.length === 0 && !opts.toolsOnly) {
      const fallbackText = typeof m?.content === 'string' ? m.content : typeof m?.text === 'string' ? m.text : '';
      if (fallbackText.trim()) bodyLines.push(fallbackText.trimEnd());
    }

    for (const p of parts) {
      if (!p || typeof p !== 'object') continue;
      const pType = p.type || '';
      if (isToolPart(p)) {
        bodyLines.push(...renderToolPartMarkdown(p, opts.maxOutputChars));
        continue;
      }
      if (pType === 'reasoning' || pType === 'thinking') {
        if (!opts.noReasoning && !opts.toolsOnly) {
          const text = String(p.text ?? '').trim();
          if (text) {
            const quoted = text.split('\n').map((l) => `> ${l}`).join('\n');
            bodyLines.push(`> **Thinking**:\n${quoted}`);
          }
        }
        continue;
      }
      if (pType === 'text' && !opts.toolsOnly) {
        const text = String(p.text ?? '').trimEnd();
        if (text) bodyLines.push(text);
      }
    }

    lines.push('', `## [${idx}] ${role}${summary}`);
    if (bodyLines.length) {
      lines.push('', ...bodyLines);
    }
  }

  lines.push('');
  return lines.join('\n');
}
