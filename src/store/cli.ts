#!/usr/bin/env bun
/**
 * AI Coding Sessions CLI（Agent 友好：默认 JSON stdout）
 *
 *   bun src/store/cli.ts list --source=all --days=3
 *   bun src/store/cli.ts list --source=kimi --parent=<sessionId>
 *   bun src/store/cli.ts children --source=kimi --id=<parentId>
 *   bun src/store/cli.ts detail --source=kimi --id=<sessionId>
 *   bun src/store/cli.ts detail --source=kimi --id=<id> --tools-only --max-output-chars=500
 *   bun src/store/cli.ts trace --source=kimi --id=<sessionId>
 *   bun src/store/cli.ts trace --source=kimi --id=<id> --io --tool=Bash
 *   bun src/store/cli.ts trace --source=kimi --id=<id> --format=md --out=trace.md
 *   bun src/store/cli.ts tool-errors --source=kimi --id=<id> --status=hard
 *   bun src/store/cli.ts handoff --source=kimi --id=<id>
 *   bun src/store/cli.ts handoff --source=grok --cwd=. --ref=latest
 *   bun src/store/cli.ts resolve --source=all --cwd=. --ref="partial title"
 *   bun src/store/cli.ts list --cwd=. --days=7 --limit=20
 *   bun src/store/cli.ts prompts --source=kimi --id=<sessionId>
 *   bun src/store/cli.ts prompts --id=a,b,c --source=kimi       # 同 source 批量
 *   bun src/store/cli.ts prompts --source=kimi --days=7 --roots # 窗口批量 (默认 7 天)
 *   bun src/store/cli.ts prompts --source=kimi --days=7 --jsonl # 每行一个 session
 *   bun src/store/cli.ts list --untitled --days=7
 *   bun src/store/cli.ts set-title --source=kimi --id=<id> --title="知乎爬虫评审"
 *   bun src/store/cli.ts stats --source=all --days=7
 *   bun src/store/cli.ts digest --days=1 --roots --format=md --out=digest.md
 *   bun src/store/cli.ts sync --days=7 --source=all --reconcile
 *   bun src/store/cli.ts scan --grep='kimi -p' --days=90 --limit=20
 *   bun src/store/cli.ts tool-calls --build --days=90
 *   bun src/store/cli.ts tool-calls --days=90 --out=tc.jsonl
 *   bun src/store/cli.ts tool-calls --days=30 --sort=dur --min-dur=1000
 *
 * 兼容旧 flag-only 调用（无子命令 = sync）
 *
 * env: AI_CODING_SESSIONS_DB / AI_CODING_SESSIONS_META
 *
 * Trajectory / Agent trace: https://github.com/watert/ai-coding-sessions/issues/1
 * Handoff / cwd / resolve: https://github.com/watert/ai-coding-sessions/issues/4
 */

import { writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { ALL_SOURCES, isSourceId, type SourceId } from './schema';
import { syncSessions, reconcileSessions } from './sync';
import { listRefs } from './list-refs';
import { initStoreDb, closeStoreDb, getStoreDb } from './db';
import {
  initAiCodingStats,
  closeAiCodingStats,
  listSessions,
  getSessionDetail,
  warmSourceListCache,
} from '../sources/index';
import {
  queryCached,
  getCachedSession,
  getSessionPrompts,
  listSessionPrompts,
  listTitleReview,
  truncatePromptRows,
  PROMPTS_TRUNCATE_DEFAULT,
  type ListSessionPromptsOptions,
} from './query';
import {
  buildTraceSteps,
  shapeDetailMessages,
  summarizeTraceTools,
  summarizeTraceTurns,
  collectToolErrors,
  formatTraceMarkdown,
  formatTraceJsonl,
  inferTraceFormat,
  summarizeSessionTimingFromMessages,
  type TraceExportFormat,
} from './session-trace';
import { summarizeAdvisorFromMessages } from '../sources/advisor-details';
import { buildHandoff, buildHandoffNextCommands, formatHandoffMarkdown } from './session-handoff';
import { buildDigest, formatDigestMarkdown } from './session-digest';
import {
  filterSessionsByCwd,
  resolveSessionRef,
  type ResolveResult,
} from './session-resolve';
import { computeCliStats, modelsUsedMatches } from './session-stats';
import { collectSessionFailures } from './failure-stats';
import { scanSessions } from './session-scan';
import {
  extractToolCalls,
  getToolCallsBuiltAt,
  queryToolCallsBySession,
  replaceToolCalls,
  toolCallDay,
  toolCallHeader,
  toolCallsCoverage,
} from './session-tool-calls';
import {
  extractSkillReads,
  getSkillReads,
  getSkillReadsBuiltAt,
  replaceSkillReads,
  type SkillReadEvent,
} from './session-skill-reads';
import {
  extractTextParts,
  flattenTextParts,
  getSessionTexts,
  getTextsBuiltAt,
  replaceTexts,
  shapeTextParts,
  textsCoverage,
  type TextPartEvent,
} from './session-texts';
import { countStats } from './upsert';
import { loadMeta } from './meta';
import { resolveStorePaths } from './paths';
import {
  applyCustomTitles,
  isWeakTitle,
  overlaySessionDetail,
  setSessionTitle,
} from './session-title';
import { initOpencodeDb, updateSessionTitle } from '../sources/opencode';
import type { UnifiedSessionInfo, UnifiedSessionDetail } from '../sources/types';
import { setSqliteQuiet } from '../lib/sqlite';

const COMMANDS = [
  'list',
  'detail',
  'trace',
  'timeline', // alias → trace
  'tool-errors',
  'failures',
  'handoff',
  'resume-summary', // alias → handoff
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
  'refs',
  'schema',
  'help',
] as const;
type Command = (typeof COMMANDS)[number];

function isCommand(s: string): s is Command {
  return (COMMANDS as readonly string[]).includes(s);
}

interface CliArgs {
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
  format?: TraceExportFormat;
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
  /** scan: 匹配 pattern */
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
}

function parseSource(s: string): SourceId | 'all' {
  if (s === 'all' || isSourceId(s)) return s;
  throw new Error(`invalid --source=${s}; use all|${ALL_SOURCES.join('|')}`);
}

function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = {
    cmd: 'sync',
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
  };

  let i = 0;
  if (argv[0] && !argv[0].startsWith('-') && isCommand(argv[0])) {
    if (argv[0] === 'timeline') out.cmd = 'trace';
    else if (argv[0] === 'resume-summary') out.cmd = 'handoff';
    else out.cmd = argv[0];
    i = 1;
  }

  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--full') out.full = true;
    else if (a === '--reconcile') out.reconcile = true;
    else if (a === '--refs-only') {
      out.refsOnly = true;
      if (out.cmd === 'sync') out.cmd = 'refs';
    } else if (a === '--live') out.live = true;
    else if (a === '--verbose' || a === '-v') out.verbose = true;
    else if (a === '--compact') out.compact = true;
    else if (a === '--full-fields' || a === '--no-compact') out.compact = false;
    else if (a === '--no-messages') out.messages = false;
    else if (a === '--raw' || a === '--compact-json') out.pretty = false;
    else if (a === '--tools-only') out.toolsOnly = true;
    else if (a === '--no-reasoning') out.noReasoning = true;
    else if (a === '--io' || a === '--include-io') out.includeIo = true;
    else if (a === '--reasoning' || a === '--include-reasoning') out.includeReasoning = true;
    else if (a === '--jsonl') {
      out.jsonl = true;
      out.format = out.format || 'jsonl';
    } else if (a === '--with-children' || a === '--children') out.withChildren = true;
    else if (a === '--roots' || a === '--roots-only') out.rootsOnly = true;
    else if (a === '--untitled' || a === '--untitled-only') out.untitledOnly = true;
    else if (a === '--clear') out.clearTitle = true;
    else if (a === '--write-source') out.writeSource = true;
    else if (a === '--include-empty') out.includeEmptyReview = true;
    else if (a === '--regex') out.regex = true;
    else if (a === '--build') out.build = true;
    else if (a === '--force-rebuild') out.full = true; // skill-reads --build 强制重提 (绕过 built_at 短路)
    else if (a === '--all') out.all = true;
    else if (a.startsWith('--grep=')) out.grep = a.slice('--grep='.length);
    else if (a.startsWith('--prompt-count=')) {
      out.promptPreviewCount = Number(a.slice('--prompt-count='.length));
    } else if (a.startsWith('--prompt-chars=')) {
      out.promptPreviewChars = Number(a.slice('--prompt-chars='.length));
    } else if (a.startsWith('--truncate-chars=')) {
      out.truncateChars = Number(a.slice('--truncate-chars='.length));
    }
    else if (a.startsWith('--days=')) out.days = Number(a.slice('--days='.length));
    else if (a.startsWith('--start=')) out.startDate = a.slice('--start='.length);
    else if (a.startsWith('--end=')) out.endDate = a.slice('--end='.length);
    else if (a.startsWith('--source=')) out.source = parseSource(a.slice('--source='.length));
    else if (a.startsWith('--model=')) out.model = a.slice('--model='.length);
    else if (a.startsWith('--by=')) out.by = a.slice('--by='.length);
    else if (a.startsWith('--table=')) out.table = a.slice('--table='.length);
    else if (a.startsWith('--db=')) out.dbPath = a.slice('--db='.length);
    else if (a.startsWith('--meta=')) out.metaPath = a.slice('--meta='.length);
    else if (a.startsWith('--prompts=')) {
      out.promptsSpec = a.slice('--prompts='.length);
      if (out.cmd === 'sync') out.cmd = 'prompts';
    } else if (a.startsWith('--id=')) out.id = a.slice('--id='.length);
    else if (a.startsWith('--session=') || a.startsWith('--session_id=')) {
      out.id = a.includes('session_id=')
        ? a.slice('--session_id='.length)
        : a.slice('--session='.length);
    } else if (a.startsWith('--ref=')) out.ref = a.slice('--ref='.length);
    else if (a.startsWith('--title=')) out.title = a.slice('--title='.length);
    else if (a.startsWith('--cwd=')) out.cwd = a.slice('--cwd='.length);
    else if (a.startsWith('--parent=')) out.parentId = a.slice('--parent='.length);
    else if (a.startsWith('--limit=')) out.limit = Number(a.slice('--limit='.length));
    else if (a.startsWith('--offset=')) out.offset = Number(a.slice('--offset='.length));
    else if (a.startsWith('--max-output-chars=')) {
      out.maxOutputChars = Number(a.slice('--max-output-chars='.length));
    } else if (a.startsWith('--from=')) out.from = Number(a.slice('--from='.length));
    else if (a.startsWith('--to=')) out.to = Number(a.slice('--to='.length));
    else if (a.startsWith('--text-preview=')) {
      out.textPreview = Number(a.slice('--text-preview='.length));
    } else if (a.startsWith('--max-files=')) {
      out.maxFiles = Number(a.slice('--max-files='.length));
    } else if (a.startsWith('--max-work-items=')) {
      out.maxWorkItems = Number(a.slice('--max-work-items='.length));
    } else if (a.startsWith('--max-user-turns=')) {
      out.maxUserTurns = Number(a.slice('--max-user-turns='.length));
    } else if (a.startsWith('--msg=')) {
      out.msgIds = a.slice('--msg='.length).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (a.startsWith('--max-steps=')) out.maxSteps = Number(a.slice('--max-steps='.length));
    else if (a.startsWith('--tool=')) out.tool = a.slice('--tool='.length);
    else if (a.startsWith('--skill=')) out.skill = a.slice('--skill='.length);
    else if (a === '--include-user') out.includeUser = true;
    else if (a === '--with-prompts') out.withPrompts = true;
    else if (a.startsWith('--per=')) out.per = a.slice('--per='.length);
    else if (a.startsWith('--max-chars=')) out.maxChars = Number(a.slice('--max-chars='.length));
    else if (a.startsWith('--status=')) out.status = a.slice('--status='.length);
    else if (a.startsWith('--min-dur=')) out.minDur = Number(a.slice('--min-dur='.length));
    else if (a.startsWith('--sort=')) out.sort = a.slice('--sort='.length);
    else if (a.startsWith('--out=') || a.startsWith('--output=')) {
      out.out = a.includes('--output=')
        ? a.slice('--output='.length)
        : a.slice('--out='.length);
    } else if (a.startsWith('--format=')) {
      const f = a.slice('--format='.length).toLowerCase();
      if (f === 'json' || f === 'jsonl' || f === 'md' || f === 'markdown') {
        out.format = f === 'markdown' ? 'md' : f;
      } else {
        throw new Error(`--format expects json|jsonl|md, got ${f}`);
      }
    } else if (a === '--json') {
      out.format = 'json';
    } else if (a === '--md' || a === '--markdown') {
      out.format = 'md';
    } else if (a.startsWith('-')) {
      throw new Error(`unknown flag: ${a}`);
    } else {
      throw new Error(`unexpected arg: ${a}`);
    }
  }

  return out;
}

function usage() {
  console.log(`ai-coding-sessions CLI

Usage:
  bun src/store/cli.ts <command> [options]
  bun src/store/cli.ts [sync options]     # bare flags = sync (legacy)

Commands:
  list         List sessions (cache default; --live; --parent=; --roots; --cwd=; --model=)
  children     List child sessions of --id (cache; alias of list --parent=)
  detail       Session detail live (size flags for Agent context; --msg= 按 msg id 单条展开)
  trace        Trajectory skeleton (default no tool I/O)  [alias: timeline]
  tool-errors  Tool error/soft rows for one session
  failures     跨 source 失败汇总 (API 异常 + Tool fail; --days/--start/--end/--source)
  handoff      Cross-agent resume summary (inert)  [alias: resume-summary]
  digest       Multi-session daily digest (roots → handoff 聚合; 默认 --days=1; --format=md)
  resolve      Resolve --ref= / --id= under filters (cwd/source/window)
  prompts      Cached user prompts (单条 --id / 批量 --id=a,b / 窗口批量 + --jsonl)
  set-title    Cache overlay title (Agent/user; sync-safe)
  title-review Review title candidates: title + prompt count + truncated prompts
  stats        Aggregate counts / tokens; bySource + by_model + tokensByDay/costByDay
               --model= 子串过滤模型; --by=model,day 出模型×日交叉; split=root vs subagent
  scan         跨 session prompt 检索 (缓存 prompts 表, cache-first)
  tool-calls   跨 session tool call 导出 jsonl (--build 物化 / --live 直读)
  skill-reads  skill 读取抽取 (Skill tool + SKILL.md 等 skills/ 文件; --build 物化 / --live 直读)
  texts        会话正文导出 (assistant 可见 text parts; --build 物化 / --per=part|session / --live 直读)
  perf         性能检查: 各 source list(×2)/detail/extract 分阶段采样 + 阈值警告
  sync         Incremental sync → SQLite
  refs         listRefs only
  schema       缓存表结构 + 口径速查 (--table= 单表; Agent 裸查 sqlite 前先看这个)
  help

Agent trajectory (issue #1):
  list --source=kimi --days=3 --limit=20
  children --source=kimi --id=<parent>
  trace --source=kimi --id=<id>                 # skeleton
  trace --source=kimi --id=<id> --io --tool=Bash
  trace --source=kimi --id=<id> --format=md --out=trace.md
  tool-errors --source=kimi --id=<id> --status=hard
  detail --source=kimi --id=<id> --tools-only --max-output-chars=500
  detail --source=kimi --id=<id> --from=0 --to=5 --no-reasoning
  stats --source=all --days=7                   # clipped totals + quality

Cross-agent handoff (issue #4):
  # resume brief (not full transcript) — defaults: user/goal 500, last_assistant 3000
  list --cwd=. --days=7 --roots --limit=20
  resolve --source=grok --cwd=. --ref=latest
  resolve --source=all --ref="partial title"
  handoff --source=kimi --id=<id>
  handoff --source=grok --cwd=. --ref=latest
  handoff --source=claude --ref="fix auth" --format=md --out=handoff.md
  handoff --source=kimi --id=<id> --text-preview=8000   # override both caps; 0 = 不截断
  handoff --source=kimi --id=<id> --text-preview=0 --max-user-turns=20 --max-files=100  # 详细版
  # 输出自带 next_commands 指引; turns[] 带 user_id / i_start..i_end 供选择性展开:
  detail --source=kimi --id=<id> --msg=<msgId>          # 单条展开某条消息 (逗号批量, 支持前缀)
  detail --source=kimi --id=<id> --from=N --to=M --no-reasoning   # 整轮展开某 turn
  # need tool I/O / full messages → detail (not handoff)

Multi-session digest (自动化 memory 聚合; 默认 roots-only + 当天):
  digest                                  # 今日 roots digest (JSON)
  digest --days=7 --source=all --limit=30
  digest --cwd=. --format=md --out=digest.md   # 按 project 分组, 可 append 到 memory
  digest --text-preview=800               # 覆盖 goal/stop/next 截断 cap

Content scan (issue #7 方向 H; prompt 走缓存需先 sync):
  scan --grep='kimi -p' --days=90                      # 7 CLI 入口归因 (prompt 侧)
  scan --grep='parent_id' --regex --limit=10
  # --limit=N 命中 session 数上限 (默认 20); --max-output-chars=N preview 长度 (默认 200)

Tool calls export (数据出口与检索解耦; jsonl 每行自含 session 归因, 落盘后 grep/jq/python 接管):
  tool-calls --build --days=90                         # live 提取物化 (增量, 已 built 且未过期的 session 跳过)
  tool-calls --days=90 --out=tc.jsonl                  # cache-first 导出 jsonl
  tool-calls --days=14 --tool=Bash | grep 'grok -m'    # 管道直查
  tool-calls --days=7 --live --io --max-output-chars=500   # 跳过物化表 live 直读 + 附 output preview
  tool-calls --days=30 --sort=dur | head -20           # 最慢 tool call (dur_ms 降序)
  tool-calls --days=12 --min-dur=30000 --out=slow.jsonl   # 只导 dur_ms>=30000 的行
  # 每行带 dur_ms (tool 耗时; pi=toolResult.durationMs, opencode=part.state.time; 无耗时信息为 null)
  # 默认 cache-first (先 --build); --limit=N 行上限 (默认 5000); --format=json 包装数组

Skill reads (skill 使用轨迹: Skill tool 调用 + read 类工具读 skills/<name>/ 文件; 三阶段: build 物化 / cache 导出 / live 兜底):
  skill-reads --build --days=90                        # 第一步: 物化 (增量, 已 built 且未过期 session 跳过)
  skill-reads --build --days=90 --force-rebuild        # 强制重提全部 (绕过 built_at 短路, 修识别漏接)
  skill-reads --days=90 --out=skills.jsonl             # 第二步: 导出 (cache-first, 读物化表打平 jsonl)
  skill-reads --days=30 --skill=vault-ops              # 按 skill 名过滤
  skill-reads --days=30 --skill='ai-%' --format=json   # 前缀模糊 + JSON 包装
  skill-reads --days=30 --live --out=/tmp/x.jsonl      # 第三步: 跳过物化表 live 直读 (兜底)

Session texts (会话正文语料: assistant 可见 text parts, 排除 reasoning/tool; 三阶段同 skill-reads):
  texts --build --days=90                           # 第一步: 物化 (增量, 已 built 且未过期 session 跳过)
  texts --days=90 --per=part --out=texts.jsonl      # 第二步: 导出 (一行一 part, 自含 session 归因)
  texts --days=90 --per=session --with-prompts --out=corpus.jsonl  # 一行一 session: title/date/正文/可选 prompts
  texts --days=7 --live --per=session               # 第三步: 跳过物化表 live 直读
  texts --days=30 --max-chars=20000 --include-user  # 单 part 截断 + 附带 user 侧文本
  # 口径: 默认只取 assistant 的 text part; reasoning/thinking/tool I/O/snapshot 一律不收

Perf check (变更 sources/store 后的性能回归; 详见 README「Performance check」):
  perf                                                 # 全 source: list×2 + detail/extract 采样
  perf --days=30 --limit=8                             # 30 天窗口, 每 source 采样 8 个
  perf --source=grok                                   # 单 source
  perf --all --days=30                                 # detail 扫全窗口, 输出最慢 session top5
  # list2_ms 应显著低于 list_ms (list 缓存生效); detail_avg_ms>300 / list_ms>1000 → WARN

Custom title (cache overlay; sync-safe):
  list --untitled --days=7 --roots
  title-review --days=7 --roots            # Agent 判断依据: title + prompts
  prompts --source=kimi --id=<id>
  prompts --source=kimi --id=a,b,c         # 同 source 批量 (逗号分隔 id)
  prompts --source=kimi --days=7 --roots --limit=20   # 窗口批量 (默认 7 天; --jsonl 每行一条)
  set-title --source=kimi --id=<id> --title="知乎爬虫评审"
  set-title --source=opencode --id=ses_xxx --title="..." --write-source
  set-title --source=kimi --id=<id> --clear

Options:
  --source=NAME       all|${ALL_SOURCES.join('|')}
  --days=N --start= --end=
  --id=SESSION        detail/trace/tool-errors/prompts/children/handoff (prompts 支持逗号批量)
  --prompts=SRC:ID    prompts legacy: source:sessionId (逗号分隔多 spec)
  --ref=REF           handoff/resolve: latest|id|path|title substring
  --cwd=PATH          list/handoff/resolve: filter by project path
  --parent=SESSION    list children of parent
  --roots             list top-level only (no parent_id)
  --untitled          list: weak source title and no custom_title
  --title=TEXT        set-title
  --clear             set-title: remove custom_title
  --write-source      set-title: also write OpenCode source DB
  --prompt-count=N    title-review: preview prompt count per session (default 3)
  --prompt-chars=N    title-review: preview chars per prompt (default 300)
  --truncate-chars=N  prompts: truncate each prompt (default 300; head/tail halves joined by
                      '...', whitespace collapsed); 0 = full raw text
  --include-empty     title-review: also list sessions with no prompts
  --limit=N --offset=N
  --model=PATTERN     list/stats: modelKey 子串匹配 (大小写不敏感)
                      list → 只留用了该模型的 session; stats → 收窄 session 与模型维度统计
  --by=model,day      stats: 额外输出 by_model_day (模型×日) 交叉表
  --live              list: live convert; skill-reads: 跳过物化表 live 直读
  --full-fields       list/detail info: full objects
  --no-messages       detail: skip messages
  --with-children     detail/trace/handoff: attach children from cache
  --tools-only        detail: tool(+step) parts only
  --no-reasoning      detail: drop reasoning/thinking parts
  --max-output-chars=N  truncate tool I/O & long text
  --from=N --to=N     message index range
  --io                trace/tool-errors: include tool I/O previews
  --grep=PATTERN      scan: 匹配 pattern (默认大小写不敏感 substring)
  --regex             scan: pattern 按 RegExp (忽略大小写)
  --build             tool-calls/skill-reads/texts: live 提取并物化 (增量; 需配合 --days)
  --force-rebuild     * --build: 强制重提 (绕过 built_at 短路, 修识别漏接)
  --per=part|session  texts: 导出粒度 (默认 part 一行一 text part; session 一行一 session 正文拼接)
  --max-chars=N       texts: 单 part 字符上限 (head/tail 各半; 0 = 不截断)
  --include-user      texts: 收录 user role 的 text part (默认只 assistant)
  --with-prompts      texts --per=session: 附带 user prompts (缓存 prompts 表)
  --tool=NAME --status=STATUS  tool-calls/filter tools (error|soft|hard|completed)
  --min-dur=MS        tool-calls: 只导出 dur_ms >= MS 的行 (dur_ms 为 null 的丢弃)
  --sort=dur          tool-calls: 按 dur_ms 降序 (默认原 idx 顺序)
  --skill=NAME        skill-reads: skill 名过滤 (= / 前缀模糊 %)
  --reasoning         trace: include reasoning_preview
  --tool=NAME --status=STATUS  filter tools (error|soft|hard|completed)
  --text-preview=N    handoff: override user+assistant caps (default 500/3000; 0 = 不截断);
                      trace: text_preview length
  --max-files=N       handoff: files_touched 上限 (default 30)
  --max-work-items=N  handoff: work_done 条目上限 (default 12)
  --max-user-turns=N  handoff: work_done 收录最近 user turns 数 (default 3)
  --msg=ID[,ID...]    detail: 按 msg id 单条展开 (精确或前缀; 优先于 --from/--to)
  --max-steps=N
  --jsonl             trace: one JSON object per line; prompts 批量: 每行一个 session
  --format=json|jsonl|md   export format (trace/handoff; default json)
  --out=PATH          write export to file (format from ext if unset)
  --full --reconcile  sync
  --db=PATH --meta=PATH
  --raw               single-line JSON
  --compact           list/detail: 精简字段 (默认已开; 兼容旧 flag)
  --verbose, -v       sqlite 生命周期日志打到 stderr (默认静默, 避免污染 JSON)
  -h, --help

Env: AI_CODING_SESSIONS_DB / AI_CODING_SESSIONS_META / AI_CODING_SESSIONS_QUIET
`);
}

/** Agent 常把 stdout+stderr 一起 JSON.parse; CLI 默认关掉 sqlite 开关库 banner */
function applyCliSqliteQuiet(args: CliArgs) {
  if (args.verbose) {
    setSqliteQuiet(false);
    return;
  }
  const v = process.env.AI_CODING_SESSIONS_QUIET;
  if (v === '0' || v === 'false') {
    setSqliteQuiet(false);
    return;
  }
  setSqliteQuiet(true);
}

function resolveExportFormat(args: CliArgs, fallback: TraceExportFormat = 'json'): TraceExportFormat {
  if (args.format) return args.format;
  if (args.jsonl) return 'jsonl';
  if (args.out) return inferTraceFormat(args.out, fallback);
  return fallback;
}

/** 写 --out 或 stdout；有 out 时 stdout 回执 {ok,out,bytes,format} */
function emitExport(
  body: string,
  args: CliArgs,
  format: TraceExportFormat,
  meta?: Record<string, unknown>,
) {
  if (args.out) {
    writeFileSync(args.out, body, 'utf8');
    printJson(
      {
        ok: true,
        out: args.out,
        bytes: Buffer.byteLength(body, 'utf8'),
        format,
        ...(meta || {}),
      },
      args.pretty,
    );
    return;
  }
  process.stdout.write(body.endsWith('\n') ? body : `${body}\n`);
}

function printJson(data: unknown, pretty: boolean) {
  console.log(pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data));
}

function resolveWindow(args: CliArgs): { startDate?: string; endDate?: string } {
  if (args.startDate || args.endDate) {
    return { startDate: args.startDate, endDate: args.endDate };
  }
  if (args.days != null && args.days > 0) {
    const end = new Date();
    const start = new Date(end);
    start.setDate(start.getDate() - (args.days - 1));
    const fmt = (d: Date) => d.toISOString().slice(0, 10);
    return { startDate: fmt(start), endDate: fmt(end) };
  }
  return {};
}

function compactSession(s: UnifiedSessionInfo) {
  return {
    id: s.id,
    source: s.source,
    title: s.title,
    source_title: s.source_title ?? null,
    title_is_custom: s.title_is_custom ?? null,
    project_name: s.project_name ?? s.project_id ?? null,
    directory: s.directory || null,
    parent_id: s.parent_id ?? null,
    spawn_group_id: s.spawn_group_id ?? null,
    session_status: s.session_status ?? null,
    models_used: s.models_used ?? null,
    thinking_effort: s.thinking_effort ?? null,
    total_tokens: s.total_tokens ?? 0,
    total_input: s.total_input ?? 0,
    total_output: s.total_output ?? 0,
    total_cache_read: s.total_cache_read ?? 0,
    total_messages: s.total_messages ?? 0,
    total_user_messages: s.total_user_messages ?? 0,
    total_tool_calls: s.total_tool_calls ?? 0,
    total_tool_calls_success: s.total_tool_calls_success ?? 0,
    total_tool_calls_failed: s.total_tool_calls_failed ?? 0,
    total_tool_rounds: s.total_tool_rounds ?? null,
    total_credits: s.total_credits ?? null,
    max_context_tokens: s.max_context_tokens ?? null,
    avg_tps: s.avg_tps ?? null,
    avg_latency_ms: s.avg_latency_ms ?? null,
    rate_limit_retries: s.rate_limit_retries ?? null,
    rate_limit_wait_ms: s.rate_limit_wait_ms ?? null,
    last_active_at_iso: s.last_active_at_iso ?? null,
    first_active_at_iso: s.first_active_at_iso ?? null,
    usage_source: s.usage_source ?? null,
    usage_is_incomplete: s.usage_is_incomplete ?? null,
    cost_is_partial: s.cost_is_partial ?? null,
    insert_count: s.insert_count ?? null,
    queued_count: s.queued_count ?? null,
    interrupt_count: s.interrupt_count ?? null,
    pricing_usd: s.pricing?.usd ?? null,
    pricing_cny: s.pricing?.cny ?? null,
  };
}

function parsePromptsSpec(spec: string): { source: SourceId; sessionId: string } {
  const [source, ...rest] = spec.split(':');
  const sessionId = rest.join(':');
  if (!isSourceId(source) || !sessionId) {
    throw new Error('--prompts expects source:sessionId');
  }
  return { source, sessionId };
}

function requireOneSource(args: CliArgs, cmd: string): SourceId {
  if (args.source === 'all') {
    throw new Error(`${cmd} requires --source=<one source>, not all`);
  }
  return args.source;
}

function requireId(args: CliArgs, cmd: string): string {
  if (!args.id) throw new Error(`${cmd} requires --id=<sessionId>`);
  return args.id;
}

// 约束与 overlaySessionDetail / getSessionDetail 对齐，避免泛型 T 与返回类型不兼容
async function overlayLiveDetail<T extends UnifiedSessionDetail | null>(
  args: CliArgs,
  detail: T,
): Promise<T> {
  if (!detail) return detail;
  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  try {
    return await overlaySessionDetail(detail);
  } finally {
    closeStoreDb();
  }
}

function loadChildrenFromCache(
  source: SourceId | 'all',
  parentId: string,
  compact: boolean,
): ReturnType<typeof compactSession>[] | UnifiedSessionInfo[] {
  const result = queryCached({ source, parentId });
  return compact ? result.sessions.map(compactSession) : result.sessions;
}

async function cmdList(args: CliArgs) {
  const { startDate, endDate } = resolveWindow(args);
  const limit = args.limit;
  const offset = args.offset;
  const parentId = args.parentId;
  const cwd = args.cwd;

  if (args.live) {
    await initAiCodingStats();
    try {
      const result = await listSessions({
        source: args.source,
        startDate,
        endDate,
      });
      let sessions = result.sessions;
      await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
      try {
        sessions = applyCustomTitles(sessions);
      } finally {
        closeStoreDb();
      }
      if (parentId) {
        sessions = sessions.filter((s) => (s.parent_id ?? null) === parentId);
      } else if (args.rootsOnly) {
        sessions = sessions.filter((s) => s.parent_id == null || s.parent_id === '');
      }
      if (cwd) sessions = filterSessionsByCwd(sessions, cwd);
      if (args.model) sessions = sessions.filter((s) => modelsUsedMatches(s.models_used, args.model!));
      if (args.untitledOnly) {
        sessions = sessions.filter((s) => !s.title_is_custom && isWeakTitle(s.source_title ?? s.title));
      }
      const total = sessions.length;
      if (offset) sessions = sessions.slice(offset);
      if (limit != null) sessions = sessions.slice(0, limit);
      printJson(
        {
          mode: 'live',
          total,
          returned: sessions.length,
          parent_id: parentId ?? null,
          roots_only: args.rootsOnly || null,
          cwd: cwd ?? null,
          bySource: result.bySource,
          startDate: startDate ?? null,
          endDate: endDate ?? null,
          sessions: args.compact ? sessions.map(compactSession) : sessions,
        },
        args.pretty,
      );
    } finally {
      closeAiCodingStats();
    }
    return;
  }

  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  try {
    const result = queryCached({
      source: args.source,
      startDate,
      endDate,
      parentId,
      rootsOnly: args.rootsOnly,
      cwd,
      untitledOnly: args.untitledOnly,
      models: args.model ? [args.model] : undefined,
      limit,
      offset,
    });
    printJson(
      {
        mode: 'cache',
        total: result.total,
        returned: result.sessions.length,
        parent_id: parentId ?? null,
        roots_only: args.rootsOnly || null,
        cwd: cwd ?? null,
        bySource: result.bySource,
        lastUpdatedAt: result.lastUpdatedAt ?? null,
        startDate: startDate ?? null,
        endDate: endDate ?? null,
        sessions: args.compact
          ? result.sessions.map(compactSession)
          : result.sessions,
      },
      args.pretty,
    );
  } finally {
    closeStoreDb();
  }
}

/** 加载候选 sessions（cache；供 resolve/handoff） */
async function loadCandidateSessions(args: CliArgs): Promise<{
  sessions: UnifiedSessionInfo[];
  startDate?: string;
  endDate?: string;
  mode: 'cache';
}> {
  const { startDate, endDate } = resolveWindow(args);
  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  try {
    const result = queryCached({
      source: args.source,
      startDate,
      endDate,
      parentId: args.parentId,
      rootsOnly: args.rootsOnly,
      cwd: args.cwd,
      // resolve 需要全量候选后再 limit；handoff 同理
    });
    return { sessions: result.sessions, startDate, endDate, mode: 'cache' };
  } finally {
    closeStoreDb();
  }
}

function printResolveFailure(result: Extract<ResolveResult, { ok: false }>, pretty: boolean) {
  printJson(
    {
      ok: false,
      error: result.error,
      reference: result.reference,
      message: result.message,
      matches: result.error === 'ambiguous' ? result.matches : undefined,
    },
    pretty,
  );
  process.exitCode = result.error === 'ambiguous' ? 2 : 1;
}

async function cmdResolve(args: CliArgs) {
  const { sessions, startDate, endDate } = await loadCandidateSessions(args);
  const ref = args.id || args.ref || 'latest';
  const result = resolveSessionRef(sessions, ref, { preferRoots: !args.id && !args.parentId });

  if (!result.ok) {
    printResolveFailure(result, args.pretty);
    return;
  }

  printJson(
    {
      ok: true,
      match: result.match,
      reference: ref,
      cwd: args.cwd ?? null,
      source_filter: args.source,
      startDate: startDate ?? null,
      endDate: endDate ?? null,
      candidates: sessions.length,
      session: args.compact ? compactSession(result.session) : result.session,
    },
    args.pretty,
  );
}

/** 组装可复制的 CLI 前缀：argv[1] 相对 cwd 还原调用路径 */
function resolveCliPrefix(): string {
  const script = process.argv[1];
  if (!script) return 'bun src/store/cli.ts';
  const rel = relative(process.cwd(), resolve(script));
  return `bun ${rel && !rel.startsWith('..') ? rel : script}`;
}

async function cmdHandoff(args: CliArgs) {
  // 1) resolve id+source
  let source: SourceId;
  let id: string;
  let matchKind: string | null = null;

  if (args.id && args.source !== 'all') {
    source = args.source;
    id = args.id;
    matchKind = 'id';
  } else {
    const { sessions } = await loadCandidateSessions(args);
    const ref = args.id || args.ref || 'latest';
    const resolved = resolveSessionRef(sessions, ref, {
      preferRoots: !args.id && !args.parentId,
    });
    if (!resolved.ok) {
      printResolveFailure(resolved, args.pretty);
      return;
    }
    if (!isSourceId(String(resolved.session.source))) {
      printJson(
        {
          ok: false,
          error: 'invalid_source',
          message: `resolved session has invalid source: ${resolved.session.source}`,
        },
        args.pretty,
      );
      process.exitCode = 1;
      return;
    }
    source = resolved.session.source as SourceId;
    id = resolved.session.id;
    matchKind = resolved.match;
  }

  await initAiCodingStats();
  try {
    const detail = await overlayLiveDetail(
      args,
      await getSessionDetail({ sessionId: id, source }),
    );
    if (!detail) {
      printJson({ ok: false, error: 'not_found', source, id }, args.pretty);
      process.exitCode = 1;
      return;
    }

    const handoff = buildHandoff(detail, {
      // 未传 --text-preview 时：user/goal 500、assistant 3000（见 buildHandoff）
      ...(args.textPreview != null ? { textPreview: args.textPreview } : {}),
      ...(args.maxFiles != null ? { maxFiles: args.maxFiles } : {}),
      ...(args.maxWorkItems != null ? { maxWorkItems: args.maxWorkItems } : {}),
      ...(args.maxUserTurns != null ? { maxUserTurns: args.maxUserTurns } : {}),
    });
    if (!handoff) {
      printJson({ ok: false, error: 'handoff_failed', source, id }, args.pretty);
      process.exitCode = 1;
      return;
    }

    if (args.withChildren) {
      await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
      try {
        (handoff as any).children = loadChildrenFromCache(source, id, true);
      } finally {
        closeStoreDb();
      }
    }

    const nextCommands = buildHandoffNextCommands(handoff, { cliPrefix: resolveCliPrefix() });

    const format = resolveExportFormat(args, 'json');
    const payload = {
      ok: true,
      match: matchKind,
      ...handoff,
      next_commands: nextCommands,
    };

    if (format === 'md') {
      const md = formatHandoffMarkdown(handoff, nextCommands);
      emitExport(md, args, 'md', { source, id });
      return;
    }

    if (args.out) {
      const body = args.pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
      emitExport(body.endsWith('\n') ? body : `${body}\n`, args, 'json', { source, id });
      return;
    }
    printJson(payload, args.pretty);
  } finally {
    closeAiCodingStats();
  }
}

async function cmdChildren(args: CliArgs) {
  const id = requireId(args, 'children');
  // children = list --parent=id
  args.parentId = id;
  args.id = undefined;
  await cmdList(args);
}

/**
 * 多 session digest：cache roots → 逐个 live detail + buildHandoff → 按 project 分组。
 * 机械聚合、零 LLM；--format=md 可直接 append 到日度 memory 文件。
 */
async function cmdDigest(args: CliArgs) {
  // digest 默认窗口 = 当天（list 默认全量，对 digest 无意义）
  if (!args.startDate && !args.endDate && args.days == null) args.days = 1;
  const { startDate, endDate } = resolveWindow(args);

  let sessions: UnifiedSessionInfo[];
  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  try {
    const result = queryCached({
      source: args.source,
      startDate,
      endDate,
      parentId: args.parentId,
      // digest 默认只 roots（subagent 会刷屏）；--parent= 时取其 children
      rootsOnly: args.parentId ? undefined : true,
      cwd: args.cwd,
      limit: args.limit ?? 20,
    });
    sessions = result.sessions;
  } finally {
    closeStoreDb();
  }

  await initAiCodingStats();
  try {
    const result = await buildDigest(
      sessions,
      async (s) => {
        if (!isSourceId(String(s.source))) return null;
        return getSessionDetail({ sessionId: s.id, source: s.source as SourceId });
      },
      {
        startDate,
        endDate,
        ...(args.textPreview != null ? { textPreview: args.textPreview } : {}),
      },
    );

    const format = resolveExportFormat(args, 'json');
    if (format === 'md') {
      emitExport(formatDigestMarkdown(result), args, 'md', { digested: result.digested });
      return;
    }
    if (args.out) {
      const body = args.pretty ? JSON.stringify(result, null, 2) : JSON.stringify(result);
      emitExport(body.endsWith('\n') ? body : `${body}\n`, args, 'json', {
        digested: result.digested,
      });
      return;
    }
    printJson(result, args.pretty);
  } finally {
    closeAiCodingStats();
  }
}

/** 跨 session prompt 检索 (缓存 prompts 表; tool input 用 tool-calls 导出后自行 grep) */
async function cmdScan(args: CliArgs) {
  if (!args.grep) throw new Error('scan requires --grep=<pattern>');
  // 默认窗口 7 天 (90d 归因需显式 --days=90)
  if (!args.startDate && !args.endDate && args.days == null) args.days = 7;
  const { startDate, endDate } = resolveWindow(args);

  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  try {
    const { sessions } = queryCached({
      source: args.source,
      startDate,
      endDate,
      rootsOnly: args.rootsOnly || undefined,
      cwd: args.cwd,
    });

    const result = scanSessions(
      sessions,
      { pattern: args.grep, regex: args.regex, maxChars: args.maxOutputChars },
      {
        getPrompts: (s) => {
          if (!isSourceId(String(s.source))) return [];
          return getSessionPrompts(s.source as SourceId, s.id);
        },
      },
    );

    // --limit 截命中 session 数 (默认 20)
    const limit = args.limit ?? 20;
    const output = { ...result, matches: result.matches.slice(0, limit), truncated: result.matched > limit };
    printJson(output, args.pretty);
  } finally {
    closeStoreDb();
  }
}

/**
 * 跨 session tool call 导出 (jsonl 流, 数据出口与检索解耦):
 * 默认 cache-first 读物化表; --build live 提取物化 (增量); --live 仅本次 live 直读。
 * 导出行自含 session 归因字段, 落盘后 grep/jq/python 随意。
 */
async function cmdToolCalls(args: CliArgs) {
  if (!args.startDate && !args.endDate && args.days == null) args.days = 7;
  if (args.sort != null && args.sort !== 'dur') throw new Error(`--sort expects dur, got ${args.sort}`);
  const { startDate, endDate } = resolveWindow(args);

  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  const { sessions } = queryCached({
    source: args.source,
    startDate,
    endDate,
    rootsOnly: args.rootsOnly || undefined,
    cwd: args.cwd,
  });

  // ---- build: live 提取 → 物化表 (session 级增量, last_active 晚于 built_at 才重提) ----
  if (args.build) {
    await initAiCodingStats();
    // 批量扫描前 warm list 缓存 (长 TTL), 避免 TTL 过期重扫尖刺混入 detail 计时
    await warmSourceListCache(args.source);
    try {
      let built = 0;
      let skipped = 0;
      let totalRows = 0;
      for (const s of sessions) {
        if (!isSourceId(String(s.source))) continue;
        const source = s.source as SourceId;
        const lastActiveMs = s.last_active_at_iso ? Date.parse(s.last_active_at_iso) : 0;
        const builtAt = getToolCallsBuiltAt(source, s.id);
        // --full 绕过 built_at 短路（老缓存补 dur_ms 列 / 修识别漏接）
        if (!args.full && builtAt != null && lastActiveMs <= builtAt) {
          skipped += 1;
          continue;
        }
        const detail = await getSessionDetail({ sessionId: s.id, source });
        const rows = extractToolCalls(detail?.messages);
        totalRows += replaceToolCalls(source, s.id, rows);
        built += 1;
      }
      const coverage = toolCallsCoverage(args.source);
      printJson(
        {
          ok: true,
          build: {
            sessions: sessions.length,
            built,
            skipped,
            total_rows: totalRows,
            /** 全表覆盖（含历史 build）: 一眼看出是否补齐窗口 / 是否空表 */
            coverage,
            /** 老缓存（schema<9 建成）dur_ms 为 NULL：提示重建 */
            ...(coverage.rows > coverage.dur_rows
              ? { hint: 'dur_ms 有 NULL 行 (老缓存 schema<9); 用 tool-calls --build --full 重建' }
              : {}),
          },
        },
        args.pretty,
      );
    } finally {
      closeAiCodingStats();
      closeStoreDb();
    }
    return;
  }

  // ---- 导出 ----
  const maxOutputChars = args.includeIo ? (args.maxOutputChars ?? 300) : undefined;
  const filters = { tool: args.tool, status: args.status };
  const emitRow = (s: UnifiedSessionInfo, row: Record<string, unknown>) =>
    JSON.stringify({ ...toolCallHeader(s), day: toolCallDay(row.created_at as number | null), ...row });

  const collect = async (): Promise<string> => {
    const picked: Array<{ s: UnifiedSessionInfo; row: Record<string, any> }> = [];
    const limit = args.limit ?? 5000;
    const sortDur = args.sort === 'dur';
    /** 收集一行; 返回 true 表示无排序场景已满 limit（可提前停） */
    const push = (s: UnifiedSessionInfo, row: Record<string, any>): boolean => {
      if (args.minDur != null && (typeof row.dur_ms !== 'number' || row.dur_ms < args.minDur)) return false;
      picked.push({ s, row });
      return !sortDur && picked.length >= limit;
    };
    if (args.live) await initAiCodingStats();
    let done = false;
    for (const s of sessions) {
      if (done) break;
      if (!isSourceId(String(s.source))) continue;
      const source = s.source as SourceId;
      let rows: Record<string, any>[];
      if (args.live) {
        const detail = await getSessionDetail({ sessionId: s.id, source });
        rows = extractToolCalls(detail?.messages, { tool: args.tool, maxOutputChars }) as any;
        if (args.status) rows = rows.filter((r) => String(r.status) === args.status);
      } else {
        rows = queryToolCallsBySession(source, s.id, filters) as any;
      }
      for (const r of rows) {
        if (push(s, r)) {
          done = true;
          break;
        }
      }
    }
    // --sort=dur: 全量收集后按 dur_ms 降序（null 排最后），再截 limit
    const finalRows = sortDur
      ? picked.sort((a, b) => (b.row.dur_ms ?? -1) - (a.row.dur_ms ?? -1)).slice(0, limit)
      : picked;
    return finalRows.map(({ s, row }) => emitRow(s, row)).join('\n');
  };

  try {
    if (args.format === 'json') {
      const all = (await collect()).split('\n').filter(Boolean).map((l) => JSON.parse(l));
      printJson({ ok: true, count: all.length, truncated: all.length >= (args.limit ?? 5000), records: all }, args.pretty);
      return;
    }
    const body = await collect();
    if (args.out) {
      writeFileSync(args.out, body ? `${body}\n` : '', 'utf8');
      printJson({ ok: true, out: args.out, bytes: Buffer.byteLength(body, 'utf8'), lines: body ? body.split('\n').length : 0 }, args.pretty);
      return;
    }
    if (body) process.stdout.write(`${body}\n`);
    else console.error('[cli] tool_calls 表为空或窗口无 session; 先 tool-calls --build 物化, 或 --live 直读');
  } finally {
    if (args.live) closeAiCodingStats();
    closeStoreDb();
  }
}

/**
 * skill-read 导出 (session 级物化, reads JSON 列):
 * 三阶段: --build 物化 (增量; --force-rebuild 强制重提); --live 跳过物化表直接 export; 默认 cache-first。
 * 口径: Skill tool 调用 + read 类工具命中 skills/<name>/ (含 SKILL.md 主文件)。
 */

/**
 * --build 阶段核心循环 (单独 export 便于单元测试):
 * 边界语义 — `detail === null` (getSessionDetail transient 失败 / 找不到) → **skip 本次 replace**, 让下次增量重试;
 * `detail` 有值但 `extractSkillReads` 返回 `[]` (extractor 真没找到 skill) → **仍走 replace** (清旧 reads + 刷 built_at, 与 ①A 语义一致)。
 */
export async function runSkillReadsBuild(
  sessions: UnifiedSessionInfo[],
  opts: { full?: boolean } = {},
): Promise<{ built: number; skipped: number; total_events: number }> {
  let built = 0;
  let skipped = 0;
  let totalRows = 0;
  for (const s of sessions) {
    if (!isSourceId(String(s.source))) continue;
    const source = s.source as SourceId;
    const lastActiveMs = s.last_active_at_iso ? Date.parse(s.last_active_at_iso) : 0;
    const builtAt = getSkillReadsBuiltAt(source, s.id);
    if (!opts.full && builtAt != null && lastActiveMs <= builtAt) {
      skipped += 1;
      continue;
    }
    const detail = await getSessionDetail({ sessionId: s.id, source });
    if (detail == null) {
      // getSessionDetail transient 失败: 不调 replace, 让下次增量重试 (issue #14 ①)
      skipped += 1;
      continue;
    }
    totalRows += replaceSkillReads(source, s.id, extractSkillReads(detail.messages));
    built += 1;
  }
  return { built, skipped, total_events: totalRows };
}

async function cmdSkillReads(args: CliArgs) {
  if (!args.startDate && !args.endDate && args.days == null) args.days = 7;
  const { startDate, endDate } = resolveWindow(args);

  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  const { sessions } = queryCached({
    source: args.source,
    startDate,
    endDate,
    rootsOnly: args.rootsOnly || undefined,
    cwd: args.cwd,
  });

  // ---- build: live 提取 → 物化 (session 级增量, last_active 晚于 built_at 才重提; --force-rebuild / --full 强制重提) ----
  if (args.build) {
    await initAiCodingStats();
    // 批量扫描前 warm list 缓存 (长 TTL), 避免 TTL 过期重扫尖刺混入 detail 计时
    await warmSourceListCache(args.source);
    try {
      const buildResult = await runSkillReadsBuild(sessions, { full: args.full });
      printJson({ ok: true, build: { sessions: sessions.length, ...buildResult, force_rebuild: args.full } }, args.pretty);
    } finally {
      closeAiCodingStats();
      closeStoreDb();
    }
    return;
  }

  // ---- 导出 (默认 cache-first; --live 跳过物化表) ----
  const emitRow = (s: UnifiedSessionInfo, e: SkillReadEvent) =>
    JSON.stringify({
      source: s.source,
      session_id: s.id,
      session_title: s.title ?? null,
      directory: s.directory || null,
      ...e,
    });
  // skill 名过滤: = 全等 / 含 % 视为前缀模糊 substring
  const matchesSkill = (skill: string): boolean => {
    if (!args.skill) return true;
    const name = skill.toLowerCase();
    const f = args.skill.toLowerCase();
    return f.includes('%') ? name.includes(f.replace(/%/g, '')) : name === f;
  };

  const collect = async (limit: number): Promise<string> => {
    const lines: string[] = [];
    let count = 0;
    const live = !!args.live;
    if (live) await initAiCodingStats();
    try {
      for (const s of sessions) {
        if (!isSourceId(String(s.source))) continue;
        const source = s.source as SourceId;
        let events: SkillReadEvent[];
        if (live) {
          // --live: detail 直读 + extractSkillReads, 跳过物化表 (issue #14 ②)
          const detail = await getSessionDetail({ sessionId: s.id, source });
          events = extractSkillReads(detail?.messages);
        } else {
          const rec = getSkillReads(source, s.id);
          if (!rec) continue;
          events = rec.reads;
        }
        for (const e of events) {
          if (!matchesSkill(e.skill)) continue;
          lines.push(emitRow(s, e));
          count += 1;
          if (count >= limit) return lines.join('\n');
        }
      }
    } finally {
      if (live) closeAiCodingStats();
    }
    return lines.join('\n');
  };

  try {
    const limit = args.limit ?? 5000;
    if (args.format === 'json') {
      const body = await collect(limit);
      const all = body.split('\n').filter(Boolean).map((l) => JSON.parse(l));
      printJson({ ok: true, count: all.length, truncated: all.length >= limit, records: all, live: !!args.live }, args.pretty);
      return;
    }
    const body = await collect(limit);
    if (args.out) {
      writeFileSync(args.out, body ? `${body}\n` : '', 'utf8');
      printJson({ ok: true, out: args.out, bytes: Buffer.byteLength(body, 'utf8'), lines: body ? body.split('\n').length : 0, live: !!args.live }, args.pretty);
      return;
    }
    if (body) process.stdout.write(`${body}\n`);
    else console.error(`[cli] skill_reads ${args.live ? '--live 直读' : '表为空或窗口无命中'}; 先 skill-reads --build 物化, 或加 --live 兜底`);
  } finally {
    closeStoreDb();
  }
}

/**
 * texts: 会话正文导出（session 级物化, texts JSON 列）
 * 口径: 会话正文 = assistant 可见 text part（默认; --include-user 附 user 侧）,
 *       reasoning/thinking/tool I/O/snapshot 一律不收 —— tool 量级是 text 的十倍以上, 是纯噪音。
 * 三阶段: --build 物化（增量; --force-rebuild 强制重提）→ cache-first 导出 → --live 直读。
 * 边界: detail === null（transient / 找不到）→ skip 本次 replace, 下次增量重试;
 *       detail 有值但 messages 空（源侧确实无可读消息）→ 仍 replace 并记 empty, 避免每轮重拉。
 */

/** --build 阶段核心循环（单独 export 便于单元测试） */
export async function runTextsBuild(
  sessions: UnifiedSessionInfo[],
  opts: { full?: boolean; includeUser?: boolean; maxCharsPerPart?: number } = {},
): Promise<{ built: number; skipped: number; empty: number; total_parts: number; chars: number }> {
  let built = 0;
  let skipped = 0;
  let empty = 0;
  let totalParts = 0;
  let chars = 0;
  for (const s of sessions) {
    if (!isSourceId(String(s.source))) continue;
    const source = s.source as SourceId;
    const lastActiveMs = s.last_active_at_iso ? Date.parse(s.last_active_at_iso) : 0;
    const builtAt = getTextsBuiltAt(source, s.id);
    if (!opts.full && builtAt != null && lastActiveMs <= builtAt) {
      skipped += 1;
      continue;
    }
    const detail = await getSessionDetail({ sessionId: s.id, source });
    if (detail == null) {
      // transient 失败 / 找不到: 不调 replace, 让下次增量重试 (与 skill-reads 同语义)
      skipped += 1;
      continue;
    }
    const messages = Array.isArray(detail.messages) ? detail.messages : [];
    const events = extractTextParts(messages, {
      includeUser: opts.includeUser,
      maxCharsPerPart: opts.maxCharsPerPart,
    });
    if (events.length === 0) empty += 1;
    totalParts += replaceTexts(source, s.id, events);
    for (const e of events) chars += e.text.length;
    built += 1;
  }
  return { built, skipped, empty, total_parts: totalParts, chars };
}

async function cmdTexts(args: CliArgs) {
  if (!args.startDate && !args.endDate && args.days == null) args.days = 7;
  const { startDate, endDate } = resolveWindow(args);

  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  const { sessions } = queryCached({
    source: args.source,
    startDate,
    endDate,
    rootsOnly: args.rootsOnly || undefined,
    cwd: args.cwd,
  });

  // ---- build: live 提取 → 物化 (session 级增量, last_active 晚于 built_at 才重提) ----
  if (args.build) {
    await initAiCodingStats();
    // 批量扫描前 warm list 缓存 (长 TTL), 避免 TTL 过期重扫尖刺混入 detail 计时
    await warmSourceListCache(args.source);
    try {
      const buildResult = await runTextsBuild(sessions, {
        full: args.full,
        includeUser: args.includeUser,
        maxCharsPerPart: args.maxChars,
      });
      printJson(
        {
          ok: true,
          build: {
            sessions: sessions.length,
            ...buildResult,
            force_rebuild: args.full,
            coverage: textsCoverage(args.source),
          },
        },
        args.pretty,
      );
    } finally {
      closeAiCodingStats();
      closeStoreDb();
    }
    return;
  }

  // ---- 导出 (默认 cache-first; --live 跳过物化表) ----
  const perSession = args.per === 'session';
  const shape = (events: TextPartEvent[]) => shapeTextParts(events, args.maxChars);
  const emitPartRow = (s: UnifiedSessionInfo, e: TextPartEvent) =>
    JSON.stringify({
      source: s.source,
      session_id: s.id,
      session_title: s.title ?? null,
      directory: s.directory || null,
      day: toolCallDay(e.created_at),
      ...e,
    });

  const collect = async (limit: number): Promise<string> => {
    const lines: string[] = [];
    let count = 0;
    const live = !!args.live;
    if (live) await initAiCodingStats();
    try {
      for (const s of sessions) {
        if (!isSourceId(String(s.source))) continue;
        const source = s.source as SourceId;
        let events: TextPartEvent[];
        if (live) {
          const detail = await getSessionDetail({ sessionId: s.id, source });
          events = extractTextParts(detail?.messages, {
            includeUser: args.includeUser,
            maxCharsPerPart: args.maxChars,
          });
        } else {
          const rec = getSessionTexts(source, s.id);
          if (!rec) continue;
          events = rec.texts;
        }
        events = shape(events);

        if (perSession) {
          const text = flattenTextParts(events);
          if (!text.trim()) continue;
          lines.push(
            JSON.stringify({
              source: s.source,
              session_id: s.id,
              session_title: s.title ?? null,
              directory: s.directory || null,
              date: s.last_active_at_iso ? s.last_active_at_iso.slice(0, 10) : null,
              last_active_at: s.last_active_at_iso ?? null,
              part_count: events.length,
              chars: text.length,
              ...(args.withPrompts ? { prompts: getSessionPrompts(source, s.id) } : {}),
              text,
            }),
          );
          count += 1;
          if (count >= limit) return lines.join('\n');
          continue;
        }

        for (const e of events) {
          lines.push(emitPartRow(s, e));
          count += 1;
          if (count >= limit) return lines.join('\n');
        }
      }
    } finally {
      if (live) closeAiCodingStats();
    }
    return lines.join('\n');
  };

  try {
    const limit = args.limit ?? 5000;
    const per = perSession ? 'session' : 'part';
    if (args.format === 'json') {
      const body = await collect(limit);
      const all = body.split('\n').filter(Boolean).map((l) => JSON.parse(l));
      printJson(
        { ok: true, count: all.length, truncated: all.length >= limit, per, records: all, live: !!args.live },
        args.pretty,
      );
      return;
    }
    const body = await collect(limit);
    if (args.out) {
      writeFileSync(args.out, body ? `${body}\n` : '', 'utf8');
      printJson(
        { ok: true, out: args.out, bytes: Buffer.byteLength(body, 'utf8'), lines: body ? body.split('\n').length : 0, per, live: !!args.live },
        args.pretty,
      );
      return;
    }
    if (body) process.stdout.write(`${body}\n`);
    else console.error(`[cli] session_texts ${args.live ? '--live 直读' : '表为空或窗口无命中'}; 先 texts --build 物化, 或加 --live 兜底`);
  } finally {
    closeStoreDb();
  }
}

/**
 * perf: 性能检查（sources list / detail / skill-read extract 分阶段采样）。
 * 设计动机: list 无缓存时 detail 逐 session 调用会 O(N²) 放大 (list 每次全量扫描)。
 * - list_ms / list2_ms: live list 两次, list2 命中进程内缓存应显著更低
 * - detail_avg/max: cache 窗口最近 N 个 session 的 live detail 采样
 * 阈值: list_ms > 1000 或 detail_avg > 300 → WARN (见 README「Performance check」)
 */
async function cmdPerf(args: CliArgs) {
  const days = args.days ?? 14;
  const t0 = Date.now();

  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  await initAiCodingStats();
  try {
    const results: Array<Record<string, unknown>> = [];
    for (const source of ALL_SOURCES) {
      if (args.source !== 'all' && args.source !== source) continue;

      // live list ×2: 第二次应命中进程内缓存 (TTL 内)
      let t = Date.now();
      let liveCount = 0;
      let listError: string | null = null;
      try {
        liveCount = (await listSessions({ source })).sessions.length;
      } catch (e) {
        listError = e instanceof Error ? e.message : String(e);
      }
      const listMs = Date.now() - t;

      t = Date.now();
      if (!listError) {
        try {
          await listSessions({ source });
        } catch { /* 二次失败同 listError 处理, 忽略 */ }
      }
      const list2Ms = Date.now() - t;

      // 批量 detail 扫描前 warm list 缓存 (长 TTL), 避免过期重扫尖刺污染采样
      await warmSourceListCache(args.source);

      // detail 采样: cache 窗口最近 N 个 (cache-first 拿 id, 不依赖 live list); --all 扫全窗口找最慢
      const { startDate } = resolveWindow({ days } as CliArgs);
      const { sessions } = queryCached({ source, startDate });
      const cap = args.all ? sessions.length : Math.min(args.limit ?? 5, 20);
      const detailTimes: number[] = [];
      const extractTimes: number[] = [];
      const detailRows: Array<{ session_id: string; ms: number; msgs: number }> = [];
      for (let i = 0; i < Math.min(cap, sessions.length); i++) {
        const s = sessions[i];
        let dt = Date.now();
        let detail: UnifiedSessionDetail | null = null;
        try {
          detail = await getSessionDetail({ sessionId: s.id, source });
        } catch { /* 计时照收 */ }
        const detailMs = Date.now() - dt;
        detailTimes.push(detailMs);

        dt = Date.now();
        extractSkillReads(detail?.messages);
        extractTimes.push(Date.now() - dt);
        detailRows.push({ session_id: s.id, ms: detailMs, msgs: detail?.messages?.length ?? 0 });
      }
      const slowest = [...detailRows].sort((a, b) => b.ms - a.ms).slice(0, 5);

      const avg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
      const max = (xs: number[]) => (xs.length ? Math.max(...xs) : null);
      const detailAvg = avg(detailTimes);
      const warnings: string[] = [];
      if (listMs > 1000) warnings.push(`list_ms=${listMs} > 1000: live list(含全量 convert)过重, 检查扫描与 convert 是否有缓存/增量路径`);
      if (list2Ms >= listMs * 0.8 && listMs > 300) warnings.push(`list2_ms=${list2Ms} 未显著低于 list_ms: 进程内 list 缓存疑似未生效 (或单次 list 已超 TTL)`);
      if (detailAvg != null && detailAvg > 300) warnings.push(`detail_avg_ms=${detailAvg} > 300: detail 内部存在重复 list 或重计算`);

      results.push({
        source,
        live_count: liveCount,
        list_ms: listMs,
        list2_ms: list2Ms,
        detail_samples: detailTimes.length,
        detail_avg_ms: detailAvg,
        detail_max_ms: max(detailTimes),
        extract_avg_ms: avg(extractTimes),
        // 最高消耗 detail 任务 (降序前 5; --all 时覆盖全窗口)
        slowest,
        ...(listError ? { error: listError } : {}),
        ...(warnings.length ? { warnings } : {}),
      });
    }
    printJson({ ok: true, days, samples: args.all ? 'all' : Math.min(args.limit ?? 5, 20), results, total_ms: Date.now() - t0 }, args.pretty);
  } finally {
    closeAiCodingStats();
    closeStoreDb();
  }
}

async function cmdDetail(args: CliArgs) {
  const id = requireId(args, 'detail');
  const source = requireOneSource(args, 'detail');

  await initAiCodingStats();
  try {
    const detail = await overlayLiveDetail(
      args,
      await getSessionDetail({ sessionId: id, source }),
    );
    if (!detail) {
      printJson({ ok: false, error: 'not_found', source, id }, args.pretty);
      process.exitCode = 1;
      return;
    }

    let messages = detail.messages || [];
    if (args.messages) {
      messages = shapeDetailMessages(messages, {
        toolsOnly: args.toolsOnly,
        noReasoning: args.noReasoning,
        maxOutputChars: args.maxOutputChars,
        from: args.from,
        to: args.to,
        msgIds: args.msgIds,
        tool: args.tool,
        status: args.status,
      });
    }

    // 稳定 prefill/lag：优先 info 上已有聚合，否则从 messages 重算
    const timingFromMsgs = summarizeSessionTimingFromMessages(detail.messages);
    const info = detail.info as UnifiedSessionInfo;
    const timing = {
      avg_latency_ms: info.avg_latency_ms ?? timingFromMsgs.avg_latency_ms ?? null,
      avg_prefill_tps: info.avg_prefill_tps ?? timingFromMsgs.avg_prefill_tps ?? null,
      avg_tps: info.avg_tps ?? timingFromMsgs.avg_tps ?? null,
      source: info.avg_latency_ms != null || info.avg_tps != null || info.avg_prefill_tps != null
        ? 'info'
        : timingFromMsgs.avg_latency_ms != null || timingFromMsgs.avg_tps != null
          ? 'messages'
          : null,
    };
    const advisor = summarizeAdvisorFromMessages(detail.messages);

    const payload: Record<string, unknown> = {
      ok: true,
      source,
      id,
      thinking_effort: (detail.info as UnifiedSessionInfo)?.thinking_effort ?? null,
      info: args.compact ? compactSession(detail.info) : detail.info,
      editDiffs: detail.editDiffs,
      pricing: detail.pricing ?? null,
      timing,
      ...(advisor ? { advisor } : {}),
      message_count: detail.messages?.length ?? 0,
      messages_returned: args.messages ? messages.length : 0,
      shape: {
        tools_only: args.toolsOnly || null,
        no_reasoning: args.noReasoning || null,
        max_output_chars: args.maxOutputChars ?? null,
        from: args.from ?? null,
        to: args.to ?? null,
        tool: args.tool ?? null,
        status: args.status ?? null,
      },
    };

    if (args.messages) {
      payload.messages = messages;
      if (!args.toolsOnly) payload.trends = detail.trends ?? null;
    }

    if (args.withChildren) {
      await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
      try {
        payload.children = loadChildrenFromCache(source, id, args.compact);
      } finally {
        closeStoreDb();
      }
    }

    printJson(payload, args.pretty);
  } finally {
    closeAiCodingStats();
  }
}

async function cmdTrace(args: CliArgs) {
  const id = requireId(args, 'trace');
  const source = requireOneSource(args, 'trace');

  await initAiCodingStats();
  try {
    const detail = await overlayLiveDetail(
      args,
      await getSessionDetail({ sessionId: id, source }),
    );
    if (!detail) {
      printJson({ ok: false, error: 'not_found', source, id }, args.pretty);
      process.exitCode = 1;
      return;
    }

    const steps = buildTraceSteps(detail.messages, {
      includeTools: true,
      includeIo: args.includeIo,
      includeReasoning: args.includeReasoning,
      textPreview: args.textPreview,
      maxOutputChars: args.maxOutputChars ?? 400,
      tool: args.tool,
      status: args.status,
      from: args.from,
      to: args.to,
      maxSteps: args.maxSteps ?? args.limit,
    });

    const turns = summarizeTraceTurns(steps);
    const tool_summary = summarizeTraceTools(steps);
    const advisor = summarizeAdvisorFromMessages(detail.messages);
    const timing = summarizeSessionTimingFromMessages(detail.messages);
    const format = resolveExportFormat(args, 'json');

    const payload: Record<string, unknown> = {
      ok: true,
      mode: 'trace',
      source,
      id,
      title: detail.info?.title ?? null,
      parent_id: detail.info?.parent_id ?? null,
      spawn_group_id: detail.info?.spawn_group_id ?? null,
      session_status: detail.info?.session_status ?? null,
      thinking_effort: detail.info?.thinking_effort ?? null,
      message_count: detail.messages?.length ?? 0,
      step_count: steps.length,
      tool_summary,
      ...(advisor ? { advisor } : {}),
      turns,
      timing,
      editDiffs: detail.editDiffs,
      options: {
        io: args.includeIo,
        reasoning: args.includeReasoning,
        tool: args.tool ?? null,
        status: args.status ?? null,
        max_output_chars: args.maxOutputChars ?? 400,
        text_preview: args.textPreview ?? 120,
        format,
      },
      steps,
    };

    if (args.withChildren) {
      await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
      try {
        payload.children = loadChildrenFromCache(source, id, true);
      } finally {
        closeStoreDb();
      }
    }

    if (format === 'jsonl') {
      emitExport(formatTraceJsonl(steps), args, 'jsonl', {
        step_count: steps.length,
        source,
        id,
      });
      return;
    }

    if (format === 'md') {
      const md = formatTraceMarkdown(steps, {
        source,
        id,
        title: detail.info?.title ?? null,
        parent_id: detail.info?.parent_id ?? null,
        step_count: steps.length,
        message_count: detail.messages?.length ?? 0,
        tool_summary,
        turns,
        timing,
        options: payload.options as Record<string, unknown>,
      });
      emitExport(md, args, 'md', { step_count: steps.length, source, id });
      return;
    }

    // json
    if (args.out) {
      const body = args.pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
      emitExport(body.endsWith('\n') ? body : `${body}\n`, args, 'json', {
        step_count: steps.length,
        source,
        id,
      });
      return;
    }
    printJson(payload, args.pretty);
  } finally {
    closeAiCodingStats();
  }
}

async function cmdToolErrors(args: CliArgs) {
  const id = requireId(args, 'tool-errors');
  const source = requireOneSource(args, 'tool-errors');

  await initAiCodingStats();
  try {
    const detail = await overlayLiveDetail(
      args,
      await getSessionDetail({ sessionId: id, source }),
    );
    if (!detail) {
      printJson({ ok: false, error: 'not_found', source, id }, args.pretty);
      process.exitCode = 1;
      return;
    }

    const errors = collectToolErrors(detail.messages, {
      tool: args.tool,
      status: args.status,
      includeIo: args.includeIo,
      maxOutputChars: args.maxOutputChars ?? 400,
      from: args.from,
      to: args.to,
    });

    const hard = errors.filter((e) => !e.soft).length;
    const soft = errors.filter((e) => e.soft).length;
    const by_tool: Record<string, number> = {};
    for (const e of errors) by_tool[e.name] = (by_tool[e.name] || 0) + 1;

    const payload = {
      ok: true,
      mode: 'tool-errors',
      source,
      id,
      title: detail.info?.title ?? null,
      count: errors.length,
      hard,
      soft,
      by_tool,
      options: {
        tool: args.tool ?? null,
        status: args.status ?? null,
        io: args.includeIo,
      },
      errors,
    };

    const format = resolveExportFormat(args, 'json');
    if (format === 'jsonl') {
      const body = errors.map((e) => JSON.stringify(e)).join('\n') + (errors.length ? '\n' : '');
      emitExport(body, args, 'jsonl', { count: errors.length, source, id });
      return;
    }
    if (format === 'md') {
      const lines = [
        `# Tool errors: ${detail.info?.title || id}`,
        '',
        `- source: \`${source}\` · id: \`${id}\``,
        `- count: ${errors.length} (hard=${hard} soft=${soft})`,
        '',
        '| i | turn | tool | status | soft | preview |',
        '|---|------|------|--------|------|---------|',
        ...errors.map((e) => {
          const prev = (e.error_preview || e.output_preview || '—').replace(/\|/g, '\\|').slice(0, 80);
          return `| ${e.i} | ${e.turn} | ${e.name} | ${e.status} | ${e.soft ? e.soft_kind || 'soft' : '—'} | ${prev} |`;
        }),
        '',
      ];
      emitExport(lines.join('\n'), args, 'md', { count: errors.length, source, id });
      return;
    }

    if (args.out) {
      const body = args.pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
      emitExport(body.endsWith('\n') ? body : `${body}\n`, args, 'json', {
        count: errors.length,
        source,
        id,
      });
      return;
    }
    printJson(payload, args.pretty);
  } finally {
    closeAiCodingStats();
  }
}

/** failures: 跨 source 失败事件汇总（API 异常 + Tool Call Fail） */
async function cmdFailures(args: CliArgs) {
  const source = (args.source ?? 'all') as 'all' | 'grok' | 'opencode' | 'kimi';
  const result = await collectSessionFailures({
    days: args.days ?? 14,
    source,
    startDate: args.startDate,
    endDate: args.endDate,
    top: 20,
  });

  const fmtTs = (ts: number) => {
    const d = new Date(ts);
    return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };

  const format = resolveExportFormat(args, 'json');
  if (format === 'md') {
    const lines = [
      `# Session Failures (${result.range.start} ~ ${result.range.end}, ${result.range.days}d)`,
      '',
      `- total: ${result.total} (api=${result.apiCount} tool=${result.toolCount} soft=${result.softCount}) · sessions: ${result.sessions}`,
      '',
      '## By Source',
      ...(result.bySource.length ? result.bySource.map((r) => `- ${r.key}: ${r.count} (${r.pct.toFixed(1)}%)`) : ['- (empty)']),
      '',
      '## By Tool',
      ...(result.byTool.length ? result.byTool.map((r) => `- ${r.key}: ${r.count} (${r.pct.toFixed(1)}%)`) : ['- (empty)']),
      '',
      '## By Source × Model × Tool',
      ...(result.bySourceModelTool.length
        ? [
            '| source | model | tool | count | % | top error |',
            '|---|---|---|---:|---:|---|',
            ...result.bySourceModelTool.map((r) => {
              const err = (r.topError || '').replace(/\|/g, '\\|').slice(0, 72);
              return `| ${r.source} | ${r.model.replace(/\|/g, '\\|')} | ${r.tool} | ${r.count} | ${r.pct.toFixed(1)}% | ${err} (${r.topErrorCount}) |`;
            }),
          ]
        : ['- (empty)']),
      '',
      ...(result.bash && result.bash.total > 0
        ? [
            '## Bash Failures',
            ...(result.bash.byExitCode.length
              ? ['### Bash · Exit Code', ...result.bash.byExitCode.map((r) => `- ${r.key}: ${r.count} (${r.pct.toFixed(1)}%)`), '']
              : []),
            ...(result.bash.byCmdFamily.length
              ? ['### Bash · Cmd Family', ...result.bash.byCmdFamily.map((r) => `- ${r.key}: ${r.count} (${r.pct.toFixed(1)}%)`), '']
              : []),
            ...(result.bash.byCategory.length
              ? ['### Bash · Category', ...result.bash.byCategory.map((r) => `- ${r.key}: ${r.count} (${r.pct.toFixed(1)}%)`), '']
              : []),
            ...(result.bash.byModel.length
              ? ['### Bash · Model', ...result.bash.byModel.map((r) => `- ${r.key}: ${r.count} (${r.pct.toFixed(1)}%)`), '']
              : []),
            ...(result.bash.byCommand.length
              ? ['### Bash · Command', ...result.bash.byCommand.map((r) => `- ${r.key.replace(/\|/g, '\\|')}: ${r.count} (${r.pct.toFixed(1)}%)`), '']
              : []),
            ...(result.bash.samples.length
              ? [
                  '### Bash Samples',
                  ...result.bash.samples.map((s) => {
                    // cmdFamily/command 为 null 时（无 raw command）不展示占位
                    const cat = s.category ?? '?';
                    const fam = s.cmdFamily ?? '(no-cmd)';
                    const cmd = s.command ?? '(no-cmd)';
                    return `- [${s.time}] ${s.source} | ${s.model} | exit=${s.exitCode} | ${cat} | \`${fam}\`\n  $ ${cmd}\n  > ${s.error}`;
                  }),
                ]
              : []),
            '',
          ]
        : []),
      '## API Failures',
      ...(result.apiFailures.length
        ? result.apiFailures.slice(0, 15).map((e) =>
          `- [${fmtTs(e.ts)}] ${e.source} ${e.model ?? '?'} stop=${e.stopReason ?? '?'}${e.statusCode ? ` http=${e.statusCode}` : ''} \`${e.error}\``)
        : ['- (none)']),
      '',
      '## Samples',
      ...(result.samples.length
        ? result.samples.slice(0, 10).map((e) =>
          `- [${fmtTs(e.ts)}] ${e.source} ${e.kind === 'tool' ? `tool \`${e.toolName}\`` : 'API'} ${e.sessionId.slice(0, 8)} \`${e.error}\``)
        : ['- (none)']),
      '',
    ];
    emitExport(lines.join('\n'), args, 'md', { total: result.total, source });
    return;
  }
  printJson(result, args.pretty);
}

async function cmdSetTitle(args: CliArgs) {
  const source = requireOneSource(args, 'set-title');
  const id = requireId(args, 'set-title');
  if (args.clearTitle && args.title) {
    throw new Error('set-title: use either --title= or --clear, not both');
  }
  if (!args.clearTitle && args.title == null) {
    throw new Error('set-title requires --title=... or --clear');
  }

  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  try {
    const result = setSessionTitle(source, id, args.clearTitle ? null : args.title ?? null);
    const body: Record<string, unknown> = { ...result };

    if (args.writeSource) {
      if (args.clearTitle) {
        body.write_source = { ok: false, skipped: true, reason: 'clear does not write source' };
      } else if (source !== 'opencode') {
        body.write_source = {
          ok: false,
          skipped: true,
          reason: `write-source only supports opencode (got ${source})`,
        };
      } else if (!result.ok || !result.custom_title) {
        body.write_source = { ok: false, skipped: true, reason: 'cache write failed' };
      } else {
        await initOpencodeDb();
        const ok = updateSessionTitle(id, result.custom_title);
        body.write_source = { ok, source: 'opencode', id };
        if (!ok) process.exitCode = 1;
      }
    }

    if (!result.ok) process.exitCode = 1;
    printJson(body, args.pretty);
  } finally {
    closeStoreDb();
  }
}

/**
 * prompts 批量判定：
 *  - --prompts=src:id1,src:id2       多 spec（逗号分隔）
 *  - --id=a,b(同 source)             多 id
 *  - 以上均未给                  → 窗口批量（--days/--roots/--limit, 默认 7 天）
 *  单条（无逗号）返回 null，走原 cmdPrompts 单条逻辑
 */
function buildPromptsBatch(args: CliArgs): ListSessionPromptsOptions | null {
  if (args.promptsSpec) {
    if (!args.promptsSpec.includes(',')) return null;
    return {
      ids: args.promptsSpec.split(',').map((spec) => {
        const { source, sessionId } = parsePromptsSpec(spec.trim());
        return { source, id: sessionId };
      }),
    };
  }
  if (args.id) {
    if (!args.id.includes(',')) return null;
    const source = requireOneSource(args, 'prompts');
    return {
      ids: args.id.split(',').map((id) => ({ source, id: id.trim() })),
    };
  }
  // 窗口批量：无显式 id → 与 scan/tool-calls 一致默认 7 天
  if (!args.startDate && !args.endDate && args.days == null) args.days = 7;
  const { startDate, endDate } = resolveWindow(args);
  return {
    source: args.source,
    startDate,
    endDate,
    rootsOnly: args.rootsOnly || undefined,
    cwd: args.cwd,
    limit: args.limit,
    offset: args.offset,
  };
}

async function cmdPrompts(args: CliArgs) {
  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  try {
    const batch = buildPromptsBatch(args);
    if (batch) {
      batch.truncateChars = args.truncateChars;
      const { sessions, total, skipped } = listSessionPrompts(batch);
      if (args.jsonl) {
        // 流式：每行一个 session 条目，管道 grep/jq 接管
        for (const s of sessions) console.log(JSON.stringify(s));
        return;
      }
      printJson({ count: sessions.length, total, skipped, sessions }, args.pretty);
      return;
    }

    // 单条模式
    let source: SourceId;
    let sessionId: string;
    if (args.promptsSpec) {
      ({ source, sessionId } = parsePromptsSpec(args.promptsSpec));
    } else {
      sessionId = requireId(args, 'prompts');
      source = requireOneSource(args, 'prompts');
    }
    const rows = getSessionPrompts(source, sessionId);
    const cached = getCachedSession(source, sessionId);
    printJson(
      {
        source,
        sessionId,
        count: rows.length,
        title: cached?.title ?? null,
        parent_id: cached?.parent_id ?? null,
        prompts: args.truncateChars > 0 ? truncatePromptRows(rows, args.truncateChars) : rows,
      },
      args.pretty,
    );
  } finally {
    closeStoreDb();
  }
}

/** 标题审查候选：当前标题 + prompt count + truncated prompts（Agent 判断是否需重写标题） */
async function cmdTitleReview(args: CliArgs) {
  const { startDate, endDate } = resolveWindow(args);
  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  try {
    const result = listTitleReview({
      source: args.source,
      startDate,
      endDate,
      rootsOnly: args.rootsOnly,
      promptPreviewCount: args.promptPreviewCount,
      promptPreviewChars: args.promptPreviewChars,
      includeEmpty: args.includeEmptyReview,
      limit: args.limit,
      offset: args.offset,
    });
    printJson(
      {
        mode: 'cache',
        total: result.total,
        returned: result.sessions.length,
        startDate: startDate ?? null,
        endDate: endDate ?? null,
        sessions: result.sessions,
        note: 'Agent 依据 title + prompt_count + prompts_preview 判断是否需重写;需改则 set-title --source=<s> --id=<id> --title=...',
      },
      args.pretty,
    );
  } finally {
    closeStoreDb();
  }
}

async function cmdStats(args: CliArgs) {
  const { startDate, endDate } = resolveWindow(args);
  const paths = resolveStorePaths({ dbPath: args.dbPath, metaPath: args.metaPath });

  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  try {
    // list overlap 过滤 session；token 再按 usage_by_day 窗口裁剪（issue #2）
    const result = queryCached({
      source: args.source,
      startDate,
      endDate,
      parentId: args.parentId,
      rootsOnly: args.rootsOnly,
    });

    const byDims = new Set(
      (args.by || '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );
    const badDim = [...byDims].find((d) => d !== 'model' && d !== 'day');
    if (badDim) throw new Error(`--by expects model,day; got "${badDim}"`);

    const stats = computeCliStats(result.sessions, {
      startDate,
      endDate,
      topFail: args.limit ?? 10,
      modelFilter: args.model,
      includeModelDay: byDims.has('model') && byDims.has('day'),
    });
    const meta = loadMeta(paths.metaPath);
    const dbStats = countStats();

    printJson(
      {
        mode: 'cache',
        source: args.source,
        startDate: startDate ?? null,
        endDate: endDate ?? null,
        sessions: stats.sessions,
        clipped: stats.clipped,
        window: stats.window,
        split: stats.split,
        quality: stats.quality,
        bySource: stats.bySource,
        bySourceDetail: stats.bySourceDetail,
        by_model: stats.by_model,
        by_model_day: stats.by_model_day,
        model_filter: stats.model_filter,
        totals: stats.totals,
        tokensByDay: stats.tokensByDay,
        costByDay: stats.costByDay,
        tool_fail: stats.tool_fail,
        store: {
          paths,
          meta_last_sync_at: meta.last_sync_at ?? null,
          db_stats: dbStats,
        },
        note:
          'split=root vs subagent; bySource/by_model/by_model_day=模型维度; tokensByDay/costByDay 默认全模型, 传 --model= 时收窄为命中模型; 窗口裁剪见 clipped/quality',
      },
      args.pretty,
    );
  } finally {
    closeStoreDb();
  }
}

/** 缓存表口径（Agent 裸查 sqlite 的第一站; 与 references/cli.md「直查 sqlite」同源） */
const TABLE_SEMANTICS: Record<string, string> = {
  sessions:
    '一行一 session; payload 是 UnifiedSessionInfo JSON(parent_id/spawn_group_id/total_* 在里头); models 为逗号拼接的 modelKey; thinking_effort 为逗号拼接的 effort 序列; custom_title 是本地 overlay(sync 不覆盖)',
  usage_by_day:
    '一行一 (session, day); day 为 YYYY-MM-DD(按消息时间归天, 与 list --days 的 last_active_at 口径不同); usage_by_model 是 JSON 数组, 查库需 json_each 展开',
  tool_calls:
    '一行一 tool call(tool-calls --build 物化); msg_idx = 统一 messages 数组下标, 同一 msg_idx 多条 = 一个 assistant message 内的并行调用; created_at 为 ms epoch; dur_ms 为 tool 耗时(优先 details.durationMs, 无耗时信息为 NULL); details 为 JSON(advisor 等结构化明细, 无则为 NULL)',
  prompts: '缓存 user prompts; origin = insert/queued/interrupt(普通轮次为 NULL)',
  skill_reads: '一行一 skill 命中(Skill tool 调用 + read 类工具命中 skills/<name>/); reads 为 JSON 列',
  session_texts:
    '一行一 session 的可见正文(texts --build 物化); texts 为 JSON 列 [{idx,role,text,msg_idx,turn,created_at}], 只含 text part(无 reasoning/tool), chars 为入库字符和, built_at 为物化时间(增量判据)',
};

/** 缓存表结构 + 口径速查; 只读 sqlite_master / PRAGMA, 不碰业务数据 */
async function cmdSchema(args: CliArgs) {
  const known = Object.keys(TABLE_SEMANTICS);
  if (args.table && !known.includes(args.table)) {
    throw new Error(`--table expects ${known.join('|')}; got "${args.table}"`);
  }
  const paths = resolveStorePaths({ dbPath: args.dbPath, metaPath: args.metaPath });
  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  try {
    const db = getStoreDb();
    const tables = (args.table ? [args.table] : known).map((name) => {
      const ddl = db
        .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`)
        .get(name) as { sql: string | null } | undefined;
      const columns = (
        db.prepare(`PRAGMA table_info(${name})`).all() as Array<{
          name: string;
          type: string;
          notnull: number;
          pk: number;
        }>
      ).map((c) => ({ name: c.name, type: c.type, not_null: !!c.notnull, pk: !!c.pk }));
      const rows = ddl ? (db.prepare(`SELECT COUNT(*) AS c FROM ${name}`).get() as { c: number }).c : 0;
      return {
        table: name,
        exists: !!ddl,
        rows,
        columns,
        semantics: TABLE_SEMANTICS[name] ?? null,
        ddl: ddl?.sql ?? null,
      };
    });
    const ver = db.prepare(`SELECT value FROM schema_meta WHERE key = 'schema_version'`).get() as
      | { value: string }
      | undefined;
    printJson(
      {
        ok: true,
        db: paths.dbPath,
        schema_version: ver ? Number(ver.value) : null,
        tables,
        note: '只读表结构; 常用查询片段见 skill references/cli.md「直查 sqlite」',
      },
      args.pretty,
    );
  } finally {
    closeStoreDb();
  }
}

async function cmdRefs(args: CliArgs) {
  await initAiCodingStats();
  try {
    const since = args.full
      ? undefined
      : args.startDate
        ? Date.parse(args.startDate)
        : Date.now() - (args.days ?? 7) * 86400000;
    const refs = await listRefs({
      source: args.source,
      since: Number.isFinite(since) ? since : undefined,
    });
    const limit = args.limit ?? 50;
    printJson(
      {
        count: refs.length,
        returned: Math.min(limit, refs.length),
        truncated: refs.length > limit,
        refs: refs.slice(0, limit),
      },
      args.pretty,
    );
  } finally {
    closeAiCodingStats();
  }
}

async function cmdSync(args: CliArgs) {
  console.error(
    `[cli] sync source=${args.source} start=${args.startDate || '-'} end=${args.endDate || '-'} days=${args.days ?? 7} full=${args.full}`,
  );
  const result = await syncSessions({
    days: args.days,
    startDate: args.startDate,
    endDate: args.endDate,
    source: args.source,
    full: args.full,
    dbPath: args.dbPath,
    metaPath: args.metaPath,
    closeAfter: false,
  });

  const body: Record<string, unknown> = {
    ok: result.ok,
    paths: result.paths,
    duration_ms: result.duration_ms,
    totals: result.totals,
    stats: result.stats,
    bySource: result.bySource,
  };

  if (args.reconcile) {
    console.error('[cli] reconcile…');
    const rec = await reconcileSessions({
      days: args.days,
      startDate: args.startDate,
      endDate: args.endDate,
      source: args.source,
      full: args.full,
      dbPath: args.dbPath,
      metaPath: args.metaPath,
      closeAfter: false,
    });
    body.reconcile = rec;
    if (!rec.ok) process.exitCode = 2;
  }

  printJson(body, args.pretty);

  const cached = queryCached({ source: args.source, limit: 3 });
  console.error(
    `[cli] cache sample total_query=${cached.total} first_titles=${cached.sessions
      .slice(0, 3)
      .map((s) => `${s.source}:${(s.title || '').slice(0, 24)}`)
      .join(' | ')}`,
  );
  console.error(`[cli] meta last_sync_at=${loadMeta(result.paths.metaPath).last_sync_at}`);
  console.error(`[cli] stats`, countStats());

  closeAiCodingStats();
  closeStoreDb();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  applyCliSqliteQuiet(args);
  if (args.help || args.cmd === 'help') {
    usage();
    return;
  }

  switch (args.cmd) {
    case 'list':
      await cmdList(args);
      break;
    case 'children':
      await cmdChildren(args);
      break;
    case 'detail':
      await cmdDetail(args);
      break;
    case 'trace':
    case 'timeline':
      await cmdTrace(args);
      break;
    case 'tool-errors':
      await cmdToolErrors(args);
      break;
    case 'failures':
      await cmdFailures(args);
      break;
    case 'handoff':
    case 'resume-summary':
      await cmdHandoff(args);
      break;
    case 'digest':
      await cmdDigest(args);
      break;
    case 'resolve':
      await cmdResolve(args);
      break;
    case 'prompts':
      await cmdPrompts(args);
      break;
    case 'set-title':
      await cmdSetTitle(args);
      break;
    case 'title-review':
      await cmdTitleReview(args);
      break;
    case 'stats':
      await cmdStats(args);
      break;
    case 'scan':
      await cmdScan(args);
      break;
    case 'tool-calls':
      await cmdToolCalls(args);
      break;
    case 'skill-reads':
      await cmdSkillReads(args);
      break;
    case 'texts':
      await cmdTexts(args);
      break;
    case 'perf':
      await cmdPerf(args);
      break;
    case 'refs':
      await cmdRefs(args);
      break;
    case 'schema':
      await cmdSchema(args);
      break;
    case 'sync':
      await cmdSync(args);
      break;
    default:
      usage();
      process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
