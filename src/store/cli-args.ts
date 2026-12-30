/**
 * CLI 参数解析、日期窗口计算与帮助文案生成
 * - 支持 --flag=val 与 --flag val 空格传参
 * - 布尔 flag 支持 =true|false|1|0
 * - 收集子命令后的位置参数到 positionals
 */

import dayjs from 'dayjs';
import { ALL_SOURCES, isSourceId, type SourceId } from './schema';
import { PROMPTS_TRUNCATE_DEFAULT } from './query';
import type { L1ToolDisplay } from './session-l1';

export const COMMANDS = [
  'list',
  'detail',
  'trace',
  'timeline', // alias -> trace
  'tool-errors',
  'failures',
  'handoff',
  'resume-summary', // alias -> handoff
  'digest',
  'resolve',
  'children',
  'prompts',
  'set-title',
  'title-review',
  'stats',
  'scan',
  'tool-calls',
  'skill-reads',
  'texts',
  'perf',
  'sync',
  'sweep',
  'refs',
  'schema',
  'help',
] as const;

export type Command = (typeof COMMANDS)[number];

export type CliOutputFormat = 'json' | 'jsonl' | 'md' | 'table';

export function isCommand(s: string): s is Command {
  return (COMMANDS as readonly string[]).includes(s);
}

export interface CliArgs {
  cmd: Command;
  days?: number;
  startDate?: string;
  endDate?: string;
  source: SourceId | 'all';
  full: boolean;
  reconcile: boolean;
  refsOnly: boolean;
  promptsSpec?: string;
  id?: string;
  parentId?: string;
  rootsOnly: boolean;
  limit?: number;
  offset?: number;
  live: boolean;
  compact: boolean;
  messages: boolean;
  dbPath?: string;
  metaPath?: string;
  help: boolean;
  pretty: boolean;
  /** detail/trace */
  toolsOnly: boolean;
  noReasoning: boolean;
  maxOutputChars?: number;
  from?: number;
  to?: number;
  /** detail/trace: 仅保留 msg index > N（续读增量，若未传 --from 则等效 from=N+1） */
  afterMsg?: number;
  /** detail: 视图档位 full | l1 */
  view?: 'full' | 'l1';
  /** detail: turn 选择器（-2 / 3 / 2..5 / 1,3,5） */
  turns?: string;
  /** detail/handoff L1 工具展示模式：condensed | verbose */
  toolDisplay?: L1ToolDisplay;
  /** handoff: 内联最近 N 轮 L1 骨架（默认 2，0 关闭） */
  recentTurns?: number;
  /** handoff 截断覆盖 */
  textPreview?: number;
  /** handoff: files_touched 上限 (默认 30) */
  maxFiles?: number;
  /** handoff: work_done 条目上限 (默认 12) */
  maxWorkItems?: number;
  /** handoff: work_done 收录的最近 user turns 数 (默认 3) */
  maxUserTurns?: number;
  /** detail: 按 msg id 单条展开 (逗号分隔, 精确或前缀; 优先于 --from/--to) */
  msgIds?: string[];
  maxSteps?: number;
  /** trace depth */
  includeIo: boolean;
  includeReasoning: boolean;
  tool?: string;
  status?: string;
  jsonl: boolean;
  /** detail: attach children from cache */
  withChildren: boolean;
  /** export path (trace/tool-errors); format inferred from ext or --format */
  out?: string;
  format?: CliOutputFormat;
  /** list/handoff/resolve: project cwd filter */
  cwd?: string;
  /**
   * handoff/resolve: latest | id | path | title substring
   * (--id= still wins when set)
   */
  ref?: string;
  /** list: 仅弱标题且无 custom_title */
  untitledOnly: boolean;
  /** set-title */
  title?: string;
  clearTitle: boolean;
  writeSource: boolean;
  /** title-review: 每条 session 预览 prompt 条数 */
  promptPreviewCount: number;
  /** title-review: 每条 prompt 预览字符上限 */
  promptPreviewChars: number;
  /** title-review: 无 prompt 的 session 也列出 */
  includeEmptyReview: boolean;
  /** prompts: 每条截断预览字符上限 (默认 300, 0 = 全量原文) */
  truncateChars: number;
  /** scan/list: 匹配 pattern */
  grep?: string;
  /** scan: pattern 按 RegExp 匹配 */
  regex: boolean;
  /** tool-calls: live 提取并物化到缓存表 (增量) */
  build: boolean;
  /** tool-calls: 只导出 dur_ms >= N 的行 */
  minDur?: number;
  /** tool-calls: 排序 (dur = dur_ms 降序) */
  sort?: string;
  /** skill-reads: skill 名过滤 (= / 前缀模糊 %) */
  skill?: string;
  /** texts: 导出粒度 part(默认, 一行一 part) | session(一行一 session, 正文拼接) */
  per?: string;
  /** texts: 单 part 字符上限 (0 = 不截断) */
  maxChars?: number;
  /** texts: 收录 user role 的 text part (默认只 assistant) */
  includeUser: boolean;
  /** texts: --per=session 时附带 user prompts */
  withPrompts: boolean;
  /** perf: detail 扫描窗口全部 session (找最慢任务, 默认只采样) */
  all: boolean;
  /** stats: --model= 子串匹配 modelKey (大小写不敏感) */
  model?: string;
  /** stats: --by=model,day 输出 model×day 交叉表 */
  by?: string;
  /** schema: 只看单表 */
  table?: string;
  /** sqlite 生命周期 banner 打到 stderr (默认静默) */
  verbose: boolean;
  /** 强制跳过缓存走实时同步/刷新 */
  fresh: boolean;
  /** 批量模式开关 */
  batch: boolean;
  /** 稀疏输出开关 */
  sparse: boolean;
  /** 子命令后的非 flag 位置参数 */
  positionals: string[];
}

export const VALUE_FLAGS = new Set([
  'days',
  'start',
  'end',
  'source',
  'model',
  'by',
  'table',
  'db',
  'meta',
  'prompts',
  'id',
  'session',
  'session_id',
  'ref',
  'title',
  'cwd',
  'parent',
  'limit',
  'offset',
  'max-output-chars',
  'from',
  'to',
  'after-msg',
  'view',
  'turns',
  'tool-display',
  'recent-turns',
  'text-preview',
  'max-files',
  'max-work-items',
  'max-user-turns',
  'msg',
  'max-steps',
  'tool',
  'skill',
  'per',
  'max-chars',
  'status',
  'min-dur',
  'sort',
  'out',
  'output',
  'format',
  'grep',
  'search',
  'prompt-count',
  'prompt-chars',
  'truncate-chars',
]);

export const BOOL_FLAGS = new Set([
  'help',
  'full',
  'reconcile',
  'refs-only',
  'live',
  'verbose',
  'compact',
  'full-fields',
  'no-compact',
  'no-messages',
  'raw',
  'compact-json',
  'pretty',
  'tools-only',
  'no-reasoning',
  'l1',
  'skeleton',
  'io',
  'include-io',
  'reasoning',
  'include-reasoning',
  'jsonl',
  'with-children',
  'children',
  'roots',
  'roots-only',
  'untitled',
  'untitled-only',
  'weak-only',
  'clear',
  'write-source',
  'include-empty',
  'regex',
  'build',
  'force-rebuild',
  'all',
  'include-user',
  'with-prompts',
  'fresh',
  'batch',
  'sparse',
  'table',
  'json',
  'md',
  'markdown',
]);

function parseSource(s: string): SourceId | 'all' {
  if (s === 'all' || isSourceId(s)) return s;
  throw new Error(`invalid --source=${s}; use all|${ALL_SOURCES.join('|')}`);
}

function parseBoolLiteral(raw: string, flag: string): boolean {
  const v = raw.trim().toLowerCase();
  if (v === 'true' || v === '1') return true;
  if (v === 'false' || v === '0') return false;
  throw new Error(`${flag} expects boolean (true|false|1|0), got ${raw}`);
}

function parseNumberValue(raw: string, flag: string): number {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`${flag} expects a number, got empty string`);
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n)) {
    throw new Error(`${flag} expects a number, got ${raw}`);
  }
  return n;
}

function isSignedNumber(s: string): boolean {
  return /^-\d+(\.\d+)?$/.test(s);
}

function normalizeCommand(raw: string): Command {
  if (raw === 'timeline') return 'trace';
  if (raw === 'resume-summary') return 'handoff';
  return raw as Command;
}

function applyValueFlag(out: CliArgs, name: string, val: string): void {
  const flag = `--${name}`;
  switch (name) {
    case 'days':
      out.days = parseNumberValue(val, flag);
      break;
    case 'start':
      out.startDate = val;
      break;
    case 'end':
      out.endDate = val;
      break;
    case 'source':
      out.source = parseSource(val);
      break;
    case 'model':
      out.model = val;
      break;
    case 'by':
      out.by = val;
      break;
    case 'table':
      out.table = val;
      break;
    case 'db':
      out.dbPath = val;
      break;
    case 'meta':
      out.metaPath = val;
      break;
    case 'prompts':
      out.promptsSpec = val;
      if (out.cmd === 'sync') out.cmd = 'prompts';
      break;
    case 'id':
    case 'session':
    case 'session_id':
      out.id = val;
      break;
    case 'ref':
      out.ref = val;
      break;
    case 'title':
      out.title = val;
      break;
    case 'cwd':
      out.cwd = val;
      break;
    case 'parent':
      out.parentId = val;
      break;
    case 'limit':
      out.limit = parseNumberValue(val, flag);
      break;
    case 'offset':
      out.offset = parseNumberValue(val, flag);
      break;
    case 'max-output-chars':
      out.maxOutputChars = parseNumberValue(val, flag);
      break;
    case 'from':
      out.from = parseNumberValue(val, flag);
      break;
    case 'to':
      out.to = parseNumberValue(val, flag);
      break;
    case 'after-msg': {
      const n = parseNumberValue(val, flag);
      if (!Number.isInteger(n) || n < 0) {
        throw new Error(`--after-msg expects integer >= 0, got ${val}`);
      }
      out.afterMsg = n;
      break;
    }
    case 'view': {
      const v = val.trim().toLowerCase();
      if (v !== 'full' && v !== 'l1') {
        throw new Error(`--view expects full|l1, got ${val}`);
      }
      out.view = v;
      break;
    }
    case 'turns':
      out.turns = val;
      break;
    case 'tool-display': {
      const td = val.trim().toLowerCase();
      if (td !== 'condensed' && td !== 'verbose') {
        throw new Error(`--tool-display expects condensed|verbose, got ${val}`);
      }
      out.toolDisplay = td;
      break;
    }
    case 'recent-turns': {
      const n = parseNumberValue(val, flag);
      if (!Number.isInteger(n) || n < 0) {
        throw new Error(`--recent-turns expects integer >= 0, got ${val}`);
      }
      out.recentTurns = n;
      break;
    }
    case 'text-preview':
      out.textPreview = parseNumberValue(val, flag);
      break;
    case 'max-files':
      out.maxFiles = parseNumberValue(val, flag);
      break;
    case 'max-work-items':
      out.maxWorkItems = parseNumberValue(val, flag);
      break;
    case 'max-user-turns':
      out.maxUserTurns = parseNumberValue(val, flag);
      break;
    case 'msg':
      out.msgIds = val
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      break;
    case 'max-steps':
      out.maxSteps = parseNumberValue(val, flag);
      break;
    case 'tool':
      out.tool = val;
      break;
    case 'skill':
      out.skill = val;
      break;
    case 'per':
      out.per = val;
      break;
    case 'max-chars':
      out.maxChars = parseNumberValue(val, flag);
      break;
    case 'status':
      out.status = val;
      break;
    case 'min-dur':
      out.minDur = parseNumberValue(val, flag);
      break;
    case 'sort':
      out.sort = val;
      break;
    case 'out':
    case 'output':
      out.out = val;
      break;
    case 'format': {
      const f = val.trim().toLowerCase();
      if (f === 'json' || f === 'jsonl' || f === 'md' || f === 'markdown' || f === 'table') {
        out.format = f === 'markdown' ? 'md' : f;
      } else {
        throw new Error(`--format expects json|jsonl|md|table, got ${f}`);
      }
      break;
    }
    case 'grep':
    case 'search':
      out.grep = val;
      break;
    case 'prompt-count':
      out.promptPreviewCount = parseNumberValue(val, flag);
      break;
    case 'prompt-chars':
      out.promptPreviewChars = parseNumberValue(val, flag);
      break;
    case 'truncate-chars':
      out.truncateChars = parseNumberValue(val, flag);
      break;
    default:
      throw new Error(`unknown flag: ${flag}`);
  }
}

function applyBoolFlag(out: CliArgs, name: string, boolVal: boolean): void {
  switch (name) {
    case 'help':
      out.help = boolVal;
      break;
    case 'full':
    case 'force-rebuild':
      out.full = boolVal;
      break;
    case 'reconcile':
      out.reconcile = boolVal;
      break;
    case 'refs-only':
      out.refsOnly = boolVal;
      if (boolVal && out.cmd === 'sync') out.cmd = 'refs';
      break;
    case 'live':
      out.live = boolVal;
      break;
    case 'verbose':
      out.verbose = boolVal;
      break;
    case 'compact':
      out.compact = boolVal;
      break;
    case 'full-fields':
    case 'no-compact':
      out.compact = !boolVal;
      break;
    case 'no-messages':
      out.messages = !boolVal;
      break;
    case 'raw':
    case 'compact-json':
      out.pretty = !boolVal;
      break;
    case 'pretty':
      out.pretty = boolVal;
      break;
    case 'tools-only':
      out.toolsOnly = boolVal;
      break;
    case 'no-reasoning':
      out.noReasoning = boolVal;
      break;
    case 'l1':
    case 'skeleton':
      out.view = boolVal ? 'l1' : undefined;
      break;
    case 'io':
    case 'include-io':
      out.includeIo = boolVal;
      break;
    case 'reasoning':
    case 'include-reasoning':
      out.includeReasoning = boolVal;
      break;
    case 'jsonl':
      out.jsonl = boolVal;
      if (boolVal) out.format = out.format || 'jsonl';
      else if (out.format === 'jsonl') out.format = undefined;
      break;
    case 'with-children':
    case 'children':
      out.withChildren = boolVal;
      break;
    case 'roots':
    case 'roots-only':
      out.rootsOnly = boolVal;
      break;
    case 'untitled':
    case 'untitled-only':
    case 'weak-only':
      out.untitledOnly = boolVal;
      break;
    case 'clear':
      out.clearTitle = boolVal;
      break;
    case 'write-source':
      out.writeSource = boolVal;
      break;
    case 'include-empty':
      out.includeEmptyReview = boolVal;
      break;
    case 'regex':
      out.regex = boolVal;
      break;
    case 'build':
      out.build = boolVal;
      break;
    case 'all':
      out.all = boolVal;
      break;
    case 'include-user':
      out.includeUser = boolVal;
      break;
    case 'with-prompts':
      out.withPrompts = boolVal;
      break;
    case 'fresh':
      out.fresh = boolVal;
      break;
    case 'batch':
      out.batch = boolVal;
      break;
    case 'sparse':
      out.sparse = boolVal;
      break;
    case 'table':
      if (boolVal) out.format = 'table';
      else if (out.format === 'table') out.format = undefined;
      break;
    case 'json':
      if (boolVal) out.format = 'json';
      else if (out.format === 'json') out.format = undefined;
      break;
    case 'md':
    case 'markdown':
      if (boolVal) out.format = 'md';
      else if (out.format === 'md') out.format = undefined;
      break;
    default:
      throw new Error(`unknown flag: --${name}`);
  }
}

/** 解析 CLI 参数列表为强类型 CliArgs */
export function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = {
    cmd: argv.length === 0 ? 'help' : 'sync',
    source: 'all',
    full: false,
    reconcile: false,
    refsOnly: false,
    rootsOnly: false,
    live: false,
    compact: true,
    messages: true,
    help: false,
    pretty: true,
    toolsOnly: false,
    noReasoning: false,
    includeIo: false,
    includeReasoning: false,
    jsonl: false,
    withChildren: false,
    untitledOnly: false,
    clearTitle: false,
    writeSource: false,
    promptPreviewCount: 3,
    promptPreviewChars: 300,
    includeEmptyReview: false,
    truncateChars: PROMPTS_TRUNCATE_DEFAULT,
    regex: false,
    build: false,
    all: false,
    includeUser: false,
    withPrompts: false,
    verbose: false,
    fresh: false,
    batch: false,
    sparse: false,
    positionals: [],
  };

  if (argv.length === 0) return out;

  const hasExplicitCmd = !argv[0].startsWith('-');
  let i = 0;

  if (hasExplicitCmd) {
    if (!isCommand(argv[0])) {
      throw new Error(`unknown command: ${argv[0]}; run with --help`);
    }
    out.cmd = normalizeCommand(argv[0]);
    i = 1;
  }

  for (; i < argv.length; i++) {
    const a = argv[i];

    // 短参数
    if (a === '-h') {
      out.help = true;
      continue;
    }
    if (a === '-v') {
      out.verbose = true;
      continue;
    }

    if (!a.startsWith('-')) {
      out.positionals.push(a);
      continue;
    }

    if (!a.startsWith('--') || a === '--') {
      throw new Error(`unknown flag: ${a}`);
    }

    const eqIdx = a.indexOf('=');
    if (eqIdx >= 0) {
      const name = a.slice(2, eqIdx);
      const rawVal = a.slice(eqIdx + 1);

      // --table 同时服务于 schema --table=<name> 与输出格式 --table=true|false
      if (name === 'table') {
        const lower = rawVal.trim().toLowerCase();
        if (out.cmd !== 'schema' && (lower === 'true' || lower === 'false' || lower === '1' || lower === '0')) {
          applyBoolFlag(out, 'table', parseBoolLiteral(rawVal, '--table'));
        } else {
          applyValueFlag(out, 'table', rawVal);
        }
        continue;
      }

      if (VALUE_FLAGS.has(name)) {
        applyValueFlag(out, name, rawVal);
        continue;
      }
      if (BOOL_FLAGS.has(name)) {
        applyBoolFlag(out, name, parseBoolLiteral(rawVal, `--${name}`));
        continue;
      }
      throw new Error(`unknown flag: ${a}`);
    }

    const name = a.slice(2);

    // 无 = 的 --table：schema 下按表名 value flag 消费下一参数，其它命令按表格格式开关
    const treatAsValue =
      name === 'table' ? out.cmd === 'schema' : VALUE_FLAGS.has(name);

    if (treatAsValue) {
      const next = argv[i + 1];
      if (next === undefined || (next.startsWith('-') && !isSignedNumber(next))) {
        throw new Error(`--${name} requires a value`);
      }
      i += 1;
      applyValueFlag(out, name, next);
      continue;
    }

    if (BOOL_FLAGS.has(name)) {
      applyBoolFlag(out, name, true);
      continue;
    }

    throw new Error(`unknown flag: ${a}`);
  }

  // flag-only 调用兼容：--help/-h 落到 help；--refs-only/--prompts 已在循环中切换
  if (!hasExplicitCmd && out.help) {
    out.cmd = 'help';
  }

  return out;
}

/** 解析时间窗口为本地 YYYY-MM-DD（days=0/1 均为当天） */
export function resolveWindow(
  args: Pick<CliArgs, 'startDate' | 'endDate' | 'days'>,
  now: Date = new Date(),
): { startDate?: string; endDate?: string } {
  if (args.startDate || args.endDate) {
    return { startDate: args.startDate, endDate: args.endDate };
  }
  if (args.days != null) {
    const today = dayjs(now).format('YYYY-MM-DD');
    if (args.days <= 1) {
      return { startDate: today, endDate: today };
    }
    const startDate = dayjs(now)
      .subtract(args.days - 1, 'day')
      .format('YYYY-MM-DD');
    return { startDate, endDate: today };
  }
  return {};
}

const SUBCOMMAND_HELP: Record<Exclude<Command, 'timeline' | 'resume-summary' | 'help'>, string> = {
  list: `Usage: ai-coding-sessions list [options]

List cached sessions (or live with --live).

Options:
  --source=NAME       all|${ALL_SOURCES.join('|')}
  --days=N --start= --end=
  --id=PREFIX_OR_ID   Filter by exact id or >=6 char id prefix
  --status=S1,S2      Filter by session status (comma-separated)
  --grep=TEXT         Case-insensitive match across title/project/cwd/id (alias: --search)
  --model=PATTERN     Match models_used substring
  --cwd=PATH          Filter by project/working directory
  --parent=ID         List child sessions of parent
  --roots             Top-level sessions only (no parent_id)
  --untitled          Weak source title and no custom_title (alias: --weak-only)
  --limit=N --offset=N
  --live              Read live from sources instead of SQLite cache
  --fresh             Refresh/bypass stale cache
  --full-fields       Return uncompacted session objects
  --table | --json | --jsonl

Examples:
  list --days=3 --roots --limit=20
  list --cwd=. --grep="auth" --table`,

  children: `Usage: ai-coding-sessions children --id=<parentId> [options]

List child sessions of a parent session (alias of list --parent=).

Options:
  --id=SESSION        Parent session id (or pass as positional <id>)
  --source=NAME       all|${ALL_SOURCES.join('|')}
  --limit=N --offset=N
  --table | --json`,

  detail: `Usage: ai-coding-sessions detail [<ref>] [options]

Inspect full live messages/parts or L1 round skeleton of a session (supports URL, id, prefix, or --id/--ref).

Options:
  --id=SESSION        Session id
  --ref=REF           latest | id | path | URL | title substring
  --source=NAME       all|${ALL_SOURCES.join('|')}
  --cwd=PATH          Narrow ref lookup by cwd
  --view=full|l1      l1 = full user/assistant text + condensed tools (alias: --l1 / --skeleton)
  --turns=SPEC        Select turns (-2, 3, 2..5, 1,3,5)
  --tool-display=MODE condensed (default verb-count) | verbose (tool inputs + error previews)
  --tools-only        Include tool(+step) parts only
  --no-reasoning      Drop reasoning/thinking parts
  --no-messages       Skip messages array (metadata only)
  --with-children     Attach child sessions from cache
  --msg=ID[,ID...]    Expand specific message id(s) (exact or prefix)
  --from=N --to=N     Message index range
  --after-msg=N       Only messages with index > N (incremental resume; ignored if --from set)
  --max-output-chars=N  Truncate tool I/O & long text (0 = unlimited in md)

Examples:
  detail ses_xxx --turns=-1 --format=md
  detail ses_xxx --after-msg=14 --format=md
  detail ses_xxx --view=l1 --turns=-2 --format=md
  detail ses_xxx --view=l1 --tool-display=verbose --turns=0..3
  detail ses_xxx --tools-only --max-output-chars=500
  detail --source=kimi --id=<id> --from=0 --to=5 --no-reasoning`,

  trace: `Usage: ai-coding-sessions trace [<ref>] [options]   [alias: timeline]

Export compact execution trajectory skeleton for a session.

Options:
  --id=SESSION | --ref=REF
  --source=NAME
  --turns=SPEC        Select turns (-1, 3, 2..5, 1,3,5)
  --after-msg=N       Only steps with message index > N
  --io                Include tool input/output previews
  --reasoning         Include reasoning_preview
  --tool=NAME         Filter steps by tool name
  --status=STATUS     Filter tool steps (error|soft|hard|completed)
  --max-steps=N       Limit step count
  --max-output-chars=N
  --text-preview=N
  --with-children     Attach children from cache
  --format=json|jsonl|md|table  (or --jsonl / --md / --table)
  --out=PATH          Write export to file

Examples:
  trace ses_xxx --turns=-1 --io --format=md`,

  'tool-errors': `Usage: ai-coding-sessions tool-errors [<ref>] [options]

List tool error / soft-fail rows for one session.

Options:
  --id=SESSION | --ref=REF
  --source=NAME
  --status=hard|soft|error
  --tool=NAME
  --io                Include tool input/output previews
  --max-output-chars=N
  --format=json|jsonl|md|table
  --out=PATH`,

  failures: `Usage: ai-coding-sessions failures [options]

Aggregate API errors and tool failures across sources in a time window.

Options:
  --source=NAME       all|${ALL_SOURCES.join('|')}
  --days=N --start= --end=
  --cwd=PATH
  --limit=N
  --table | --json`,

  handoff: `Usage: ai-coding-sessions handoff [<ref>] [options]   [alias: resume-summary]

Generate inert cross-agent resume summary with L0 turns index + recent L1 skeleton.

Options:
  --id=SESSION | --ref=REF  (default: latest under filters)
  --source=NAME
  --cwd=PATH
  --with-children
  --recent-turns=N    Inline recent N turns as L1 skeleton (default 2; 0 = L0 only)
  --tool-display=MODE condensed (default) | verbose for recent L1 rounds
  --text-preview=N    Override user/assistant caps (0 = untruncated)
  --max-files=N       Max files_touched (default 30)
  --max-work-items=N  Max work_done items (default 12)
  --max-user-turns=N  Recent user turns in work_done (default 3)
  --format=json|md    (or --md)
  --out=PATH`,

  digest: `Usage: ai-coding-sessions digest [options]

Aggregate multi-session daily digest (defaults: --days=1, --roots).

Options:
  --days=N --start= --end=
  --source=NAME
  --cwd=PATH
  --limit=N
  --text-preview=N
  --format=json|md
  --out=PATH`,

  resolve: `Usage: ai-coding-sessions resolve [<ref>] [options]

Resolve a session reference (latest | id | prefix | URL | path | title) under filters.

Options:
  --ref=REF | --id=SESSION
  --source=NAME
  --cwd=PATH
  --days=N --start= --end=
  --roots`,

  prompts: `Usage: ai-coding-sessions prompts [<ref>] [options]

Read cached user prompts (single id, comma batch, or time window).

Options:
  --id=ID[,ID...]     Single or comma-separated session ids
  --prompts=SRC:ID    Legacy source:id spec (comma-separated)
  --source=NAME
  --days=N --start= --end=
  --roots --cwd=PATH
  --limit=N --offset=N
  --truncate-chars=N  Head/tail truncation per prompt (default ${PROMPTS_TRUNCATE_DEFAULT}; 0 = full)
  --jsonl             One JSON object per line`,

  'set-title': `Usage: ai-coding-sessions set-title [<ref>] [<title>] [options]

Set or clear cache overlay title (sync-safe).

Options:
  --id=SESSION | --ref=REF
  --source=NAME
  --title=TEXT        New custom title
  --clear             Remove custom_title
  --write-source      Also update OpenCode source DB`,

  'title-review': `Usage: ai-coding-sessions title-review [options]

List title candidates with prompt count and truncated prompt previews.

Options:
  --source=NAME
  --days=N --start= --end=
  --roots --cwd=PATH
  --weak-only         Only sessions with weak source_title
  --prompt-count=N    Prompts preview count per session (default 3)
  --prompt-chars=N    Preview chars per prompt (default 300)
  --include-empty     Include sessions without prompts
  --limit=N --offset=N`,

  stats: `Usage: ai-coding-sessions stats [options]

Aggregate session counts, tokens, costs, models, and tool-fail snapshots.

Options:
  --source=NAME       all|${ALL_SOURCES.join('|')}
  --days=N --start= --end=
  --cwd=PATH
  --model=PATTERN     Filter sessions/tokens by modelKey substring
  --by=SPEC           Comma-separated sections: source,model,day,fails (model,day adds Model x Day)
  --table | --json`,

  scan: `Usage: ai-coding-sessions scan [options]

Search cached user prompts across sessions.

Options:
  --grep=PATTERN      Search pattern (alias: --search)
  --regex             Treat pattern as case-insensitive RegExp
  --source=NAME
  --days=N --start= --end=
  --cwd=PATH
  --limit=N --max-output-chars=N`,

  'tool-calls': `Usage: ai-coding-sessions tool-calls [options]

Materialize (--build) or export cross-session tool calls.

Options:
  --build             Extract and materialize tool_calls table
  --force-rebuild     Rebuild even if built_at exists
  --live              Read directly from sources without cache
  --source=NAME
  --days=N --start= --end=
  --tool=NAME --status=STATUS
  --min-dur=MS        Filter calls with dur_ms >= MS
  --sort=dur          Sort by duration descending
  --io --max-output-chars=N
  --limit=N
  --format=json|jsonl --out=PATH`,

  'skill-reads': `Usage: ai-coding-sessions skill-reads [options]

Materialize (--build) or export skill read events across sessions.

Options:
  --build --force-rebuild --live
  --source=NAME
  --days=N --start= --end=
  --skill=NAME        Exact or prefix% skill name filter
  --limit=N
  --format=json|jsonl --out=PATH`,

  texts: `Usage: ai-coding-sessions texts [options]

Materialize (--build) or export session assistant text corpus.

Options:
  --build --force-rebuild --live
  --source=NAME
  --days=N --start= --end=
  --per=part|session  Granularity (default: part)
  --max-chars=N       Per-part truncation (0 = unlimited)
  --include-user      Include user text parts
  --with-prompts      Include user prompts when --per=session
  --limit=N
  --format=json|jsonl --out=PATH`,

  perf: `Usage: ai-coding-sessions perf [options]

Benchmark list/detail/extract latencies per source.

Options:
  --source=NAME
  --days=N --limit=N
  --all               Scan all sessions in window for detail timing`,

  sweep: `Usage: ai-coding-sessions sweep [options]

Lightweight orphan reconciliation: list all live refs and mark cached sessions
that no longer exist at the source as orphaned (no convert; virtual subagent
sessions are kept while their parent is alive).

Options:
  --source=NAME       all|${ALL_SOURCES.join('|')}
  --json | --pretty`,

  sync: `Usage: ai-coding-sessions sync [options]

Incremental sync from sources into SQLite cache.

Options:
  --source=NAME       all|${ALL_SOURCES.join('|')}
  --days=N --start= --end=
  --full              Ignore dirty marks and re-sync
  --reconcile         Mark missing sessions as orphaned`,

  refs: `Usage: ai-coding-sessions refs [options]

List lightweight session references from sources.

Options:
  --source=NAME
  --days=N --start= --end=`,

  schema: `Usage: ai-coding-sessions schema [--table=NAME]

Print SQLite cache tables, columns, indexes, and query conventions.

Options:
  --table=NAME        Inspect a single table (e.g. sessions, prompts, tool_calls)`,
};

/** 生成全局精简帮助文案 */
export function formatGlobalUsage(): string {
  return `ai-coding-sessions CLI

Usage:
  ai-coding-sessions <command> [options]
  ai-coding-sessions [sync options]     # bare flags = sync (legacy)

Commands:
  list          List sessions (cache default; --live; --grep=; --id=; --status=; --table)
  detail        Session detail live (--view=l1; --turns=; --msg=; --tools-only; --from/--to)
  trace         Trajectory skeleton (default no tool I/O)  [alias: timeline]
  tool-errors   Tool error/soft rows for one session
  failures      Cross-source API + tool failure summary
  handoff       Cross-agent resume summary  [alias: resume-summary]
  digest        Multi-session daily digest (default --days=1 --roots)
  resolve       Resolve <ref> / --ref= / --id= under filters
  prompts       Cached user prompts (single/batch/window)
  set-title     Cache overlay title (sync-safe)
  title-review  Review title candidates (--weak-only; --cwd=)
  stats         Aggregate counts/tokens/cost (--model=; --by=model,day)
  scan          Cross-session prompt search (--grep=; --regex)
  tool-calls    Export/materialize tool calls (--build/--live/--sort=dur)
  skill-reads   Export/materialize skill reads (--build/--skill=)
  texts         Export/materialize assistant texts (--build/--per=part|session)
  perf          Benchmark list/detail/extract latency
  sync          Incremental sync -> SQLite (--full; --reconcile)
  sweep         Mark source-deleted sessions as orphaned (lightweight, no convert)
  refs          List lightweight session refs
  schema        Inspect SQLite schema & query rules (--table=)
  help [cmd]    Show global or command-specific help

Common Options:
  --source=NAME       all|${ALL_SOURCES.join('|')}
  --days=N --start=YYYY-MM-DD --end=YYYY-MM-DD   (--days=0/1 = today)
  --cwd=PATH --roots --limit=N --offset=N
  --format=json|jsonl|md|table   (shorthands: --json --jsonl --md --table)
  --out=PATH --raw --pretty=false --fresh --verbose/-v --help/-h
  --db=PATH --meta=PATH

Run 'ai-coding-sessions help <command>' or '<command> --help' for details.
Env: AI_CODING_SESSIONS_DB / AI_CODING_SESSIONS_META / AI_CODING_SESSIONS_QUIET`;
}

/** 生成单命令帮助文案（未传或 help 时返回全局概览） */
export function formatSubcommandHelp(cmd?: Command): string {
  if (!cmd || cmd === 'help') return formatGlobalUsage();
  const normalized = normalizeCommand(cmd);
  if (normalized === 'help') return formatGlobalUsage();
  return SUBCOMMAND_HELP[normalized] ?? formatGlobalUsage();
}
