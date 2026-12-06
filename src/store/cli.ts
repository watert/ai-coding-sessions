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

import { readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { ALL_SOURCES, isSourceId, type SourceId } from './schema';
import { syncSessions, reconcileSessions, ensureFresh } from './sync';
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
  parseSessionRefInput,
  resolveSessionRef,
  type ResolveResult,
} from './session-resolve';
import { computeCliStats, modelsUsedMatches } from './session-stats';
import { collectSessionFailures, isFailureSource, type FailureSource } from './failure-stats';
import { scanSessions, prefilterPromptSessionKeys } from './session-scan';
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
import {
  formatSubcommandHelp,
  isCommand,
  parseArgs,
  resolveWindow,
  type CliArgs,
  type CliOutputFormat,
  type Command,
} from './cli-args';
import {
  formatDetailMarkdown,
  formatListMarkdown,
  formatListTable,
  formatScanMarkdown,
  formatScanTable,
  formatStatsMarkdown,
  formatStatsTable,
  formatTitleReviewJsonl,
  formatTitleReviewTable,
  stripNullFields,
} from './cli-format';

function usage(cmd?: Command) {
  console.log(formatSubcommandHelp(cmd));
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

function resolveExportFormat(args: CliArgs, fallback: CliOutputFormat = 'json'): CliOutputFormat {
  if (args.format) return args.format;
  if (args.jsonl) return 'jsonl';
  if (args.out) return inferTraceFormat(args.out, fallback === 'table' ? 'json' : fallback);
  return fallback;
}

/** 校验命令是否支持解析出的输出格式 */
function resolveCommandFormat<T extends CliOutputFormat>(
  args: CliArgs,
  fallback: T,
  allowed: readonly T[],
  cmdName: string,
): T {
  const fmt = resolveExportFormat(args, fallback) as CliOutputFormat;
  if (!(allowed as readonly string[]).includes(fmt)) {
    throw new Error(`${cmdName} does not support --format=${fmt}; expected ${allowed.join('|')}`);
  }
  return fmt as T;
}

/** 写 --out 或 stdout；有 out 时 stdout 回执 {ok,out,bytes,format} */
function emitExport(
  body: string,
  args: CliArgs,
  format: CliOutputFormat,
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
        ...meta,
      },
      args.pretty,
      args.sparse,
    );
    return;
  }
  process.stdout.write(body.endsWith('\n') ? body : `${body}\n`);
}

function printJson(data: unknown, pretty: boolean, sparse = false) {
  const payload = sparse ? stripNullFields(data) : data;
  console.log(pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload));
}

/** --fresh 时在读库前跑一次增量脏检同步（minIntervalMs=0 绕过 90s 节流闸） */
async function maybeEnsureFresh(args: CliArgs): Promise<void> {
  if (!args.fresh) return;
  const res = await ensureFresh({
    minIntervalMs: 0,
    sync: {
      days: args.days ?? 7,
      startDate: args.startDate,
      endDate: args.endDate,
      source: args.source,
      dbPath: args.dbPath,
      metaPath: args.metaPath,
      closeAfter: false,
    },
  });
  if (res.synced) closeAiCodingStats();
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
    active_duration_ms: s.active_duration_ms ?? null,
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

/** 单 session 定位：支持 URL / ?source= / 位置参数 / ≥6位短前缀 / 省略 --source 自动反查 / latest */
async function resolveSingleTarget(
  args: CliArgs,
  cmd: string,
  opts?: { allowDefaultLatest?: boolean; allowLiveFallback?: boolean },
): Promise<
  | {
      ok: true;
      source: SourceId;
      id: string;
      match: string;
      session?: UnifiedSessionInfo;
      candidates: number;
      startDate?: string;
      endDate?: string;
    }
  | { ok: false }
> {
  const rawInput = args.id || args.ref || args.positionals[0];
  if (!rawInput && !opts?.allowDefaultLatest) {
    throw new Error(`${cmd} requires <ref> or --id=<sessionId>`);
  }
  const rawRef = rawInput || 'latest';
  const parsed = parseSessionRefInput(rawRef);
  const effectiveSource: SourceId | 'all' =
    args.source !== 'all' ? args.source : (parsed.sourceHint ?? 'all');

  const { startDate, endDate } = resolveWindow(args);
  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  let candidateCount = 0;
  try {
    // 快路径：显式或 URL 推断出单源 + 非 latest + 无过滤时，先直接查主键避免扫表
    if (
      effectiveSource !== 'all'
      && parsed.ref
      && parsed.ref.toLowerCase() !== 'latest'
      && !args.cwd
      && !args.parentId
      && !args.rootsOnly
    ) {
      const exactCached = getCachedSession(effectiveSource, parsed.ref);
      if (exactCached) {
        return {
          ok: true,
          source: effectiveSource,
          id: exactCached.id,
          match: 'id',
          session: exactCached,
          candidates: 1,
          startDate,
          endDate,
        };
      }
    }

    const { sessions } = queryCached({
      source: effectiveSource,
      startDate,
      endDate,
      parentId: args.parentId,
      rootsOnly: args.rootsOnly,
      cwd: args.cwd,
    });
    candidateCount = sessions.length;

    const resolved = resolveSessionRef(sessions, rawRef, {
      preferRoots: !args.id && !args.parentId,
    });
    if (resolved.ok) {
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
        return { ok: false };
      }
      return {
        ok: true,
        source: resolved.session.source as SourceId,
        id: resolved.session.id,
        match: resolved.match,
        session: resolved.session,
        candidates: candidateCount,
        startDate,
        endDate,
      };
    }

    // 刚生成尚未 sync 进 SQLite 但明确给了单源 + id 时，允许直接回退 live detail 尝试
    const looksLikeId =
      parsed.ref.length >= 6
      && parsed.ref.toLowerCase() !== 'latest'
      && !/\s/.test(parsed.ref)
      && !parsed.ref.includes('/')
      && !parsed.ref.includes('\\');
    if (opts?.allowLiveFallback && effectiveSource !== 'all' && (args.id || parsed.sourceHint) && looksLikeId) {
      return {
        ok: true,
        source: effectiveSource,
        id: parsed.ref,
        match: 'id',
        candidates: candidateCount,
        startDate,
        endDate,
      };
    }

    printResolveFailure(resolved, args.pretty);
    return { ok: false };
  } finally {
    closeStoreDb();
  }
}

async function cmdList(args: CliArgs) {
  const { startDate, endDate } = resolveWindow(args);
  const format = resolveCommandFormat(args, 'json', ['json', 'jsonl', 'md', 'table'], 'list');
  const isHumanFormat = format === 'table' || format === 'md';
  // 表格/Markdown 人类视图防炸屏：未指定 --limit 且未指定 --all 时默认 50 条
  const limit = args.limit ?? (isHumanFormat && !args.all ? 50 : undefined);
  const offset = args.offset;
  const parentId = args.parentId;
  const cwd = args.cwd;

  if (!args.live) {
    await maybeEnsureFresh(args);
  }

  let sessions: UnifiedSessionInfo[];
  let total: number;
  let bySource: Record<string, number>;
  let lastUpdatedAt: Date | undefined;
  let mode: 'live' | 'cache' = 'cache';

  if (args.live) {
    mode = 'live';
    await initAiCodingStats();
    try {
      const result = await listSessions({
        source: args.source,
        startDate,
        endDate,
      });
      sessions = result.sessions;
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
      if (args.id) {
        const q = args.id.trim().toLowerCase();
        sessions = sessions.filter((s) =>
          q.length >= 6 ? s.id.toLowerCase().startsWith(q) : s.id.toLowerCase() === q,
        );
      }
      if (args.status) {
        const allow = new Set(
          args.status
            .split(',')
            .map((v) => v.trim().toLowerCase())
            .filter(Boolean),
        );
        sessions = sessions.filter((s) => allow.has(String(s.session_status || '').toLowerCase()));
      }
      if (args.grep) {
        const q = args.grep.toLowerCase();
        sessions = sessions.filter((s) =>
          [s.title, s.custom_title, s.source_title, s.project_name, s.directory, s.id]
            .filter(Boolean)
            .some((v) => String(v).toLowerCase().includes(q)),
        );
      }
      if (args.model) sessions = sessions.filter((s) => modelsUsedMatches(s.models_used, args.model!));
      if (args.untitledOnly) {
        sessions = sessions.filter((s) => !s.title_is_custom && isWeakTitle(s.source_title ?? s.title));
      }
      total = sessions.length;
      if (offset) sessions = sessions.slice(offset);
      if (limit != null) sessions = sessions.slice(0, limit);
      bySource = result.bySource;
    } finally {
      closeAiCodingStats();
    }
  } else {
    await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
    try {
      const result = queryCached({
        source: args.source,
        startDate,
        endDate,
        id: args.id,
        status: args.status,
        grep: args.grep,
        parentId,
        rootsOnly: args.rootsOnly,
        cwd,
        untitledOnly: args.untitledOnly,
        models: args.model ? [args.model] : undefined,
        limit,
        offset,
      });
      sessions = result.sessions;
      total = result.total;
      bySource = result.bySource;
      lastUpdatedAt = result.lastUpdatedAt;
    } finally {
      closeStoreDb();
    }
  }

  const truncated = sessions.length < total;
  if (format === 'table') {
    const body = formatListTable(sessions, {
      total,
      returned: sessions.length,
      lastUpdatedAt,
      truncated,
      limit,
    });
    emitExport(body, args, 'table', { total, returned: sessions.length });
    return;
  }
  if (format === 'md') {
    const body = formatListMarkdown(sessions, {
      total,
      returned: sessions.length,
      lastUpdatedAt,
      truncated,
      limit,
    });
    emitExport(body, args, 'md', { total, returned: sessions.length });
    return;
  }
  if (format === 'jsonl') {
    const rows = args.compact ? sessions.map(compactSession) : sessions;
    const body = rows.map((r) => JSON.stringify(args.sparse ? stripNullFields(r) : r)).join('\n');
    emitExport(body ? `${body}\n` : '', args, 'jsonl', { total, returned: sessions.length });
    return;
  }

  const payload = {
    mode,
    total,
    returned: sessions.length,
    truncated,
    parent_id: parentId ?? null,
    roots_only: args.rootsOnly || null,
    cwd: cwd ?? null,
    bySource,
    lastUpdatedAt: lastUpdatedAt ?? null,
    startDate: startDate ?? null,
    endDate: endDate ?? null,
    sessions: args.compact ? sessions.map(compactSession) : sessions,
  };
  if (args.out) {
    const body = args.pretty
      ? JSON.stringify(args.sparse ? stripNullFields(payload) : payload, null, 2)
      : JSON.stringify(args.sparse ? stripNullFields(payload) : payload);
    emitExport(body, args, 'json', { total, returned: sessions.length });
    return;
  }
  printJson(payload, args.pretty, args.sparse);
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
  await maybeEnsureFresh(args);
  const target = await resolveSingleTarget(args, 'resolve', { allowDefaultLatest: true });
  if (!target.ok) return;

  const ref = args.id || args.ref || args.positionals[0] || 'latest';
  printJson(
    {
      ok: true,
      match: target.match,
      reference: ref,
      cwd: args.cwd ?? null,
      source_filter: args.source,
      startDate: target.startDate ?? null,
      endDate: target.endDate ?? null,
      candidates: target.candidates,
      session: args.compact && target.session ? compactSession(target.session) : target.session,
    },
    args.pretty,
    args.sparse,
  );
}

/** 组装可复制的 CLI 前缀：全局 bin 调用时直接返回 ai-coding-sessions */
function resolveCliPrefix(): string {
  const script = process.argv[1];
  if (!script) return 'bun src/store/cli.ts';
  if (
    script.endsWith('/ai-coding-sessions/src/store/cli.ts')
    || script.endsWith('\\ai-coding-sessions\\src\\store\\cli.ts')
    || script.includes('/.bun/bin/')
  ) {
    return 'ai-coding-sessions';
  }
  const rel = relative(process.cwd(), resolve(script));
  return `bun ${rel && !rel.startsWith('..') ? rel : script}`;
}

async function cmdHandoff(args: CliArgs) {
  await maybeEnsureFresh(args);
  const target = await resolveSingleTarget(args, 'handoff', {
    allowDefaultLatest: true,
    allowLiveFallback: true,
  });
  if (!target.ok) return;
  const { source, id, match: matchKind } = target;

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

    const format = resolveCommandFormat(args, 'json', ['json', 'md'], 'handoff');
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
      const data = args.sparse ? stripNullFields(payload) : payload;
      const body = args.pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
      emitExport(body.endsWith('\n') ? body : `${body}\n`, args, 'json', { source, id });
      return;
    }
    printJson(payload, args.pretty, args.sparse);
  } finally {
    closeAiCodingStats();
  }
}

async function cmdChildren(args: CliArgs) {
  await maybeEnsureFresh(args);
  const raw = args.id || args.ref || args.positionals[0];
  if (!raw) throw new Error('children requires <parentId> or --id=<parentId>');
  const target = await resolveSingleTarget(args, 'children', { allowLiveFallback: true });
  if (!target.ok) return;
  args.parentId = target.id;
  args.source = args.source !== 'all' ? args.source : target.source;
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
  await maybeEnsureFresh(args);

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

    const format = resolveCommandFormat(args, 'json', ['json', 'md'], 'digest');
    if (format === 'md') {
      emitExport(formatDigestMarkdown(result), args, 'md', { digested: result.digested });
      return;
    }
    if (args.out) {
      const data = args.sparse ? stripNullFields(result) : result;
      const body = args.pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
      emitExport(body.endsWith('\n') ? body : `${body}\n`, args, 'json', {
        digested: result.digested,
      });
      return;
    }
    printJson(result, args.pretty, args.sparse);
  } finally {
    closeAiCodingStats();
  }
}

/** 跨 session prompt 检索 (缓存 prompts 表; 非 regex 时 SQL 预筛避免 N+1 全表扫描) */
async function cmdScan(args: CliArgs) {
  if (!args.grep) throw new Error('scan requires --grep=<pattern>');
  if (!args.startDate && !args.endDate && args.days == null) args.days = 7;
  const { startDate, endDate } = resolveWindow(args);
  const format = resolveCommandFormat(args, 'json', ['json', 'md', 'table'], 'scan');
  await maybeEnsureFresh(args);

  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  try {
    const { sessions: windowSessions } = queryCached({
      source: args.source,
      startDate,
      endDate,
      id: args.id,
      rootsOnly: args.rootsOnly || undefined,
      cwd: args.cwd,
    });

    let candidates = windowSessions;
    if (!args.regex) {
      const hitKeys = prefilterPromptSessionKeys({ pattern: args.grep, source: args.source });
      if (hitKeys) {
        candidates = windowSessions.filter((s) => hitKeys.has(`${s.source}:${s.id}`));
      }
    }

    const result = scanSessions(
      candidates,
      { pattern: args.grep, regex: args.regex, maxChars: args.maxOutputChars },
      {
        getPrompts: (s) => {
          if (!isSourceId(String(s.source))) return [];
          return getSessionPrompts(s.source as SourceId, s.id);
        },
      },
    );
    // scanned 口径仍保持窗口 session 总数，与全量扫描语义一致
    const fullResult = { ...result, scanned: windowSessions.length };
    const limit = args.limit ?? 20;
    const slicedMatches = fullResult.matches.slice(0, limit);
    const truncated = fullResult.matched > limit;
    const output = { ...fullResult, matches: slicedMatches, truncated };

    if (format === 'table') {
      emitExport(formatScanTable(output, { truncated, shown: slicedMatches.length }), args, 'table', {
        matched: output.matched,
        scanned: output.scanned,
      });
      return;
    }
    if (format === 'md') {
      emitExport(formatScanMarkdown(output, { truncated, shown: slicedMatches.length }), args, 'md', {
        matched: output.matched,
        scanned: output.scanned,
      });
      return;
    }
    if (args.out) {
      const data = args.sparse ? stripNullFields(output) : output;
      const body = args.pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
      emitExport(body.endsWith('\n') ? body : `${body}\n`, args, 'json', {
        matched: output.matched,
        scanned: output.scanned,
      });
      return;
    }
    printJson(output, args.pretty, args.sparse);
  } finally {
    closeStoreDb();
  }
}

/** 从 --id 或位置参数解析窗口命令的 id 与 sourceHint */
function resolveIdFilterForWindowCmd(args: CliArgs): { id?: string; source: SourceId | 'all' } {
  if (!args.id) return { id: undefined, source: args.source };
  const parsed = parseSessionRefInput(args.id);
  return {
    id: parsed.ref || args.id,
    source: args.source !== 'all' ? args.source : (parsed.sourceHint ?? 'all'),
  };
}

/** 仅预热本次待扫描 sessions 实际涉及的 source，避免 --id 过滤成单条还触发全源 warm 扫盘 */
async function warmSourcesForSessions(
  sessions: UnifiedSessionInfo[],
  fallbackSource: SourceId | 'all',
): Promise<void> {
  if (sessions.length === 0) return;
  const srcs = new Set<SourceId>();
  for (const s of sessions) {
    if (isSourceId(String(s.source))) srcs.add(s.source as SourceId);
  }
  if (srcs.size === 0) return;
  if (fallbackSource !== 'all') {
    await warmSourceListCache(fallbackSource);
    return;
  }
  if (srcs.size >= ALL_SOURCES.length) {
    await warmSourceListCache('all');
    return;
  }
  await Promise.all([...srcs].map((src) => warmSourceListCache(src)));
}

/**
 * 跨 session tool call 导出 (jsonl 流, 数据出口与检索解耦):
 * 默认 cache-first 读物化表; --build live 提取物化 (增量); --live 仅本次 live 直读。
 * 支持 --build --out=... 一步物化并导出。
 */
async function cmdToolCalls(args: CliArgs) {
  if (!args.startDate && !args.endDate && args.days == null) args.days = 7;
  if (args.sort != null && args.sort !== 'dur') throw new Error(`--sort expects dur, got ${args.sort}`);
  const { startDate, endDate } = resolveWindow(args);
  await maybeEnsureFresh(args);

  const scoped = resolveIdFilterForWindowCmd(args);
  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  const { sessions } = queryCached({
    source: scoped.source,
    startDate,
    endDate,
    id: scoped.id,
    rootsOnly: args.rootsOnly || undefined,
    cwd: args.cwd,
  });

  let buildSummary: Record<string, unknown> | undefined;
  const wantExportAfterBuild = Boolean(args.out || args.format != null || args.jsonl);

  // ---- build: live 提取 → 物化表 (session 级增量, last_active 晚于 built_at 才重提) ----
  if (args.build) {
    await initAiCodingStats();
    await warmSourcesForSessions(sessions, scoped.source);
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
      const coverage = toolCallsCoverage(scoped.source);
      buildSummary = {
        sessions: sessions.length,
        built,
        skipped,
        total_rows: totalRows,
        coverage,
        ...(coverage.rows > coverage.dur_rows
          ? { hint: 'dur_ms 有 NULL 行 (老缓存 schema<9); 用 tool-calls --build --full 重建' }
          : {}),
      };
    } finally {
      closeAiCodingStats();
    }
    if (!wantExportAfterBuild) {
      closeStoreDb();
      printJson({ ok: true, build: buildSummary }, args.pretty, args.sparse);
      return;
    }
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
    const push = (s: UnifiedSessionInfo, row: Record<string, any>): boolean => {
      if (args.minDur != null && (typeof row.dur_ms !== 'number' || row.dur_ms < args.minDur)) return false;
      picked.push({ s, row });
      return !sortDur && picked.length >= limit;
    };
    if (args.live) await initAiCodingStats();
    try {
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
    } finally {
      if (args.live) closeAiCodingStats();
    }
    const finalRows = sortDur
      ? picked.sort((a, b) => (b.row.dur_ms ?? -1) - (a.row.dur_ms ?? -1)).slice(0, limit)
      : picked;
    return finalRows.map(({ s, row }) => emitRow(s, row)).join('\n');
  };

  try {
    if (args.format === 'json') {
      const all = (await collect()).split('\n').filter(Boolean).map((l) => JSON.parse(l));
      printJson(
        {
          ok: true,
          count: all.length,
          truncated: all.length >= (args.limit ?? 5000),
          ...(buildSummary ? { build: buildSummary } : {}),
          records: all,
        },
        args.pretty,
        args.sparse,
      );
      return;
    }
    const body = await collect();
    if (args.out) {
      writeFileSync(args.out, body ? `${body}\n` : '', 'utf8');
      printJson(
        {
          ok: true,
          out: args.out,
          bytes: Buffer.byteLength(body, 'utf8'),
          lines: body ? body.split('\n').length : 0,
          ...(buildSummary ? { build: buildSummary } : {}),
        },
        args.pretty,
        args.sparse,
      );
      return;
    }
    if (body) process.stdout.write(`${body}\n`);
    else console.error('[cli] tool_calls 表为空或窗口无 session; 先 tool-calls --build 物化, 或 --live 直读');
  } finally {
    closeStoreDb();
  }
}

/**
 * skill-read 导出 (session 级物化, reads JSON 列):
 * 三阶段: --build 物化 (增量; --force-rebuild 强制重提); --live 跳过物化表直接 export; 默认 cache-first。
 * 支持 --build --out=... 一步物化并导出。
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
  await maybeEnsureFresh(args);

  const scoped = resolveIdFilterForWindowCmd(args);
  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  const { sessions } = queryCached({
    source: scoped.source,
    startDate,
    endDate,
    id: scoped.id,
    rootsOnly: args.rootsOnly || undefined,
    cwd: args.cwd,
  });

  let buildSummary: Record<string, unknown> | undefined;
  const wantExportAfterBuild = Boolean(args.out || args.format != null || args.jsonl);

  // ---- build: live 提取 → 物化 ----
  if (args.build) {
    await initAiCodingStats();
    await warmSourcesForSessions(sessions, scoped.source);
    try {
      const buildResult = await runSkillReadsBuild(sessions, { full: args.full });
      buildSummary = { sessions: sessions.length, ...buildResult, force_rebuild: args.full };
    } finally {
      closeAiCodingStats();
    }
    if (!wantExportAfterBuild) {
      closeStoreDb();
      printJson({ ok: true, build: buildSummary }, args.pretty, args.sparse);
      return;
    }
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
      printJson(
        {
          ok: true,
          count: all.length,
          truncated: all.length >= limit,
          records: all,
          live: !!args.live,
          ...(buildSummary ? { build: buildSummary } : {}),
        },
        args.pretty,
        args.sparse,
      );
      return;
    }
    const body = await collect(limit);
    if (args.out) {
      writeFileSync(args.out, body ? `${body}\n` : '', 'utf8');
      printJson(
        {
          ok: true,
          out: args.out,
          bytes: Buffer.byteLength(body, 'utf8'),
          lines: body ? body.split('\n').length : 0,
          live: !!args.live,
          ...(buildSummary ? { build: buildSummary } : {}),
        },
        args.pretty,
        args.sparse,
      );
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
 * 支持 --build --out=... 一步物化并导出。
 */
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
  await maybeEnsureFresh(args);

  const scoped = resolveIdFilterForWindowCmd(args);
  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  const { sessions } = queryCached({
    source: scoped.source,
    startDate,
    endDate,
    id: scoped.id,
    rootsOnly: args.rootsOnly || undefined,
    cwd: args.cwd,
  });

  let buildSummary: Record<string, unknown> | undefined;
  const wantExportAfterBuild = Boolean(args.out || args.format != null || args.jsonl);

  // ---- build: live 提取 → 物化 ----
  if (args.build) {
    await initAiCodingStats();
    await warmSourcesForSessions(sessions, scoped.source);
    try {
      const buildResult = await runTextsBuild(sessions, {
        full: args.full,
        includeUser: args.includeUser,
        maxCharsPerPart: args.maxChars,
      });
      buildSummary = {
        sessions: sessions.length,
        ...buildResult,
        force_rebuild: args.full,
        coverage: textsCoverage(scoped.source),
      };
    } finally {
      closeAiCodingStats();
    }
    if (!wantExportAfterBuild) {
      closeStoreDb();
      printJson({ ok: true, build: buildSummary }, args.pretty, args.sparse);
      return;
    }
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
        {
          ok: true,
          count: all.length,
          truncated: all.length >= limit,
          per,
          records: all,
          live: !!args.live,
          ...(buildSummary ? { build: buildSummary } : {}),
        },
        args.pretty,
        args.sparse,
      );
      return;
    }
    const body = await collect(limit);
    if (args.out) {
      writeFileSync(args.out, body ? `${body}\n` : '', 'utf8');
      printJson(
        {
          ok: true,
          out: args.out,
          bytes: Buffer.byteLength(body, 'utf8'),
          lines: body ? body.split('\n').length : 0,
          per,
          live: !!args.live,
          ...(buildSummary ? { build: buildSummary } : {}),
        },
        args.pretty,
        args.sparse,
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
  await maybeEnsureFresh(args);
  const target = await resolveSingleTarget(args, 'detail', { allowLiveFallback: true });
  if (!target.ok) return;
  const { source, id } = target;
  const format = resolveCommandFormat(args, 'json', ['json', 'md'], 'detail');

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

    if (format === 'md') {
      const md = formatDetailMarkdown(
        {
          source,
          id,
          info: detail.info,
          messages: args.messages ? messages : [],
          editDiffs: detail.editDiffs,
          timing,
          pricing: detail.pricing ?? null,
          advisor,
          totalMessages: detail.messages?.length ?? 0,
        },
        {
          noReasoning: args.noReasoning,
          toolsOnly: args.toolsOnly,
        },
      );
      emitExport(md, args, 'md', {
        source,
        id,
        message_count: detail.messages?.length ?? 0,
        messages_returned: args.messages ? messages.length : 0,
      });
      return;
    }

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

    if (args.out) {
      const data = args.sparse ? stripNullFields(payload) : payload;
      const body = args.pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
      emitExport(body.endsWith('\n') ? body : `${body}\n`, args, 'json', {
        source,
        id,
        message_count: detail.messages?.length ?? 0,
        messages_returned: args.messages ? messages.length : 0,
      });
      return;
    }
    printJson(payload, args.pretty, args.sparse);
  } finally {
    closeAiCodingStats();
  }
}

async function cmdTrace(args: CliArgs) {
  await maybeEnsureFresh(args);
  const target = await resolveSingleTarget(args, 'trace', { allowLiveFallback: true });
  if (!target.ok) return;
  const { source, id } = target;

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
    const format = resolveCommandFormat(args, 'json', ['json', 'jsonl', 'md'], 'trace') as TraceExportFormat;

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
      const data = args.sparse ? stripNullFields(payload) : payload;
      const body = args.pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
      emitExport(body.endsWith('\n') ? body : `${body}\n`, args, 'json', {
        step_count: steps.length,
        source,
        id,
      });
      return;
    }
    printJson(payload, args.pretty, args.sparse);
  } finally {
    closeAiCodingStats();
  }
}

async function cmdToolErrors(args: CliArgs) {
  await maybeEnsureFresh(args);
  const target = await resolveSingleTarget(args, 'tool-errors', { allowLiveFallback: true });
  if (!target.ok) return;
  const { source, id } = target;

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

    const format = resolveCommandFormat(args, 'json', ['json', 'jsonl', 'md'], 'tool-errors');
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
      const data = args.sparse ? stripNullFields(payload) : payload;
      const body = args.pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
      emitExport(body.endsWith('\n') ? body : `${body}\n`, args, 'json', {
        count: errors.length,
        source,
        id,
      });
      return;
    }
    printJson(payload, args.pretty, args.sparse);
  } finally {
    closeAiCodingStats();
  }
}

/** failures: 跨 source 失败事件汇总（API 异常 + Tool Call Fail） */
async function cmdFailures(args: CliArgs) {
  const source = args.source;
  if (source !== 'all' && !isFailureSource(source)) {
    throw new Error(`failures: unsupported --source=${source}; use all|${ALL_SOURCES.join('|')}`);
  }
  const result = await collectSessionFailures({
    days: args.days ?? 14,
    source: source as 'all' | FailureSource,
    startDate: args.startDate,
    endDate: args.endDate,
    top: 20,
  });

  const fmtTs = (ts: number) => {
    const d = new Date(ts);
    return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };

  const format = resolveCommandFormat(args, 'json', ['json', 'md'], 'failures');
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
  if (args.out) {
    const data = args.sparse ? stripNullFields(result) : result;
    const body = args.pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
    emitExport(body.endsWith('\n') ? body : `${body}\n`, args, 'json', { total: result.total, source });
    return;
  }
  printJson(result, args.pretty, args.sparse);
}

/** 批量 stdin JSONL 改标题: 每行 {"source"?: string, "id": string, "title": string|null} */
async function runSetTitleBatch(args: CliArgs) {
  const raw = readFileSync(0, 'utf8');
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  try {
    const db = getStoreDb();
    let updated = 0;
    let failed = 0;
    const results: Array<Record<string, unknown>> = [];

    for (let idx = 0; idx < lines.length; idx++) {
      let item: { source?: string; id?: string; title?: string | null };
      try {
        item = JSON.parse(lines[idx]);
      } catch (e) {
        failed += 1;
        results.push({ line: idx + 1, ok: false, error: `invalid json: ${e instanceof Error ? e.message : String(e)}` });
        continue;
      }

      const rawId = typeof item.id === 'string' ? item.id.trim() : '';
      if (!rawId) {
        failed += 1;
        results.push({ line: idx + 1, ok: false, error: 'missing id' });
        continue;
      }
      const parsed = parseSessionRefInput(rawId);
      const id = parsed.ref || rawId;

      let source: SourceId | undefined;
      if (item.source && isSourceId(item.source)) {
        source = item.source;
      } else if (parsed.sourceHint) {
        source = parsed.sourceHint;
      } else if (args.source !== 'all') {
        source = args.source;
      } else {
        const hits = db
          .prepare(`SELECT source FROM sessions WHERE session_id = ? AND orphaned_at IS NULL`)
          .all(id) as Array<{ source: string }>;
        if (hits.length === 1 && isSourceId(hits[0].source)) {
          source = hits[0].source;
        }
      }

      if (!source) {
        failed += 1;
        results.push({ line: idx + 1, id, ok: false, error: 'source missing or ambiguous' });
        continue;
      }

      const nextTitle = args.clearTitle ? null : item.title ?? null;
      if (!args.clearTitle && nextTitle == null) {
        failed += 1;
        results.push({ line: idx + 1, source, id, ok: false, error: 'missing title' });
        continue;
      }

      const res = setSessionTitle(source, id, nextTitle);
      if (res.ok) updated += 1;
      else failed += 1;
      results.push({ line: idx + 1, ...res });
    }

    if (failed > 0 && updated === 0 && lines.length > 0) process.exitCode = 1;
    printJson(
      { ok: failed === 0, batch: true, total: lines.length, updated, failed, results },
      args.pretty,
      args.sparse,
    );
  } finally {
    closeStoreDb();
  }
}

async function cmdSetTitle(args: CliArgs) {
  if (args.batch) {
    await runSetTitleBatch(args);
    return;
  }

  const refFromPositional = !args.id && !args.ref;
  const resolvedTitle = args.title ?? (refFromPositional ? args.positionals[1] : args.positionals[0]);
  if (args.clearTitle && resolvedTitle != null) {
    throw new Error('set-title: use either --title= or --clear, not both');
  }
  if (!args.clearTitle && resolvedTitle == null) {
    throw new Error('set-title requires --title=... (or second positional <title>) or --clear');
  }

  const target = await resolveSingleTarget(args, 'set-title');
  if (!target.ok) return;
  const { source, id } = target;

  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  try {
    const result = setSessionTitle(source, id, args.clearTitle ? null : resolvedTitle ?? null);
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
    printJson(body, args.pretty, args.sparse);
  } finally {
    closeStoreDb();
  }
}

/**
 * prompts 批量判定：
 *  - --prompts=src:id1,src:id2       多 spec（逗号分隔）
 *  - --id=a,b(同 source)             多 id
 *  - 以上及 --ref / positionals 均未给 → 窗口批量（--days/--roots/--limit, 默认 7 天）
 *  单条返回 null，走单条 resolveSingleTarget 逻辑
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
    if (args.source === 'all') {
      throw new Error('prompts batch --id=a,b requires --source=<one source>, not all');
    }
    const source = args.source;
    return {
      ids: args.id.split(',').map((id) => ({ source, id: id.trim() })),
    };
  }
  if (args.ref || args.positionals.length > 0) {
    return null;
  }
  // 窗口批量：无显式单条目标 → 与 scan/tool-calls 一致默认 7 天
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
  await maybeEnsureFresh(args);
  const batch = buildPromptsBatch(args);

  if (batch) {
    await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
    try {
      batch.truncateChars = args.truncateChars;
      const { sessions, total, skipped } = listSessionPrompts(batch);
      if (args.jsonl) {
        const body = sessions.map((s) => JSON.stringify(args.sparse ? stripNullFields(s) : s)).join('\n');
        emitExport(body ? `${body}\n` : '', args, 'jsonl', { count: sessions.length, total, skipped });
        return;
      }
      const payload = { count: sessions.length, total, skipped, sessions };
      if (args.out) {
        const data = args.sparse ? stripNullFields(payload) : payload;
        const body = args.pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
        emitExport(body.endsWith('\n') ? body : `${body}\n`, args, 'json', { count: sessions.length, total, skipped });
        return;
      }
      printJson(payload, args.pretty, args.sparse);
      return;
    } finally {
      closeStoreDb();
    }
  }

  // 单条模式
  let source: SourceId;
  let sessionId: string;
  if (args.promptsSpec) {
    ({ source, sessionId } = parsePromptsSpec(args.promptsSpec));
  } else {
    const target = await resolveSingleTarget(args, 'prompts');
    if (!target.ok) return;
    source = target.source;
    sessionId = target.id;
  }

  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  try {
    const rows = getSessionPrompts(source, sessionId);
    const cached = getCachedSession(source, sessionId);
    const payload = {
      source,
      sessionId,
      count: rows.length,
      title: cached?.title ?? null,
      parent_id: cached?.parent_id ?? null,
      prompts: args.truncateChars > 0 ? truncatePromptRows(rows, args.truncateChars) : rows,
    };
    if (args.out) {
      const data = args.sparse ? stripNullFields(payload) : payload;
      const body = args.pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
      emitExport(body.endsWith('\n') ? body : `${body}\n`, args, 'json', { source, sessionId, count: rows.length });
      return;
    }
    printJson(payload, args.pretty, args.sparse);
  } finally {
    closeStoreDb();
  }
}

/** 标题审查候选：当前标题 + prompt count + truncated prompts（Agent 判断是否需重写标题） */
async function cmdTitleReview(args: CliArgs) {
  const { startDate, endDate } = resolveWindow(args);
  const format = resolveCommandFormat(args, 'json', ['json', 'jsonl', 'table'], 'title-review');
  await maybeEnsureFresh(args);

  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  try {
    const result = listTitleReview({
      source: args.source,
      startDate,
      endDate,
      rootsOnly: args.rootsOnly,
      cwd: args.cwd,
      weakOnly: args.untitledOnly,
      promptPreviewCount: args.promptPreviewCount,
      promptPreviewChars: args.promptPreviewChars,
      includeEmpty: args.includeEmptyReview,
      limit: args.limit,
      offset: args.offset,
    });

    if (format === 'table') {
      emitExport(
        formatTitleReviewTable({ total: result.total, returned: result.sessions.length, sessions: result.sessions }),
        args,
        'table',
        { total: result.total, returned: result.sessions.length },
      );
      return;
    }
    if (format === 'jsonl') {
      emitExport(formatTitleReviewJsonl(result.sessions), args, 'jsonl', {
        total: result.total,
        returned: result.sessions.length,
      });
      return;
    }

    const payload = {
      mode: 'cache',
      total: result.total,
      returned: result.sessions.length,
      weak_only: args.untitledOnly || false,
      cwd: args.cwd ?? null,
      startDate: startDate ?? null,
      endDate: endDate ?? null,
      sessions: result.sessions,
      note: 'Agent 依据 title + prompt_count + prompts_preview 判断是否需重写;需改则 set-title <id> "<new_title>" (或 set-title --batch)',
    };
    if (args.out) {
      const data = args.sparse ? stripNullFields(payload) : payload;
      const body = args.pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
      emitExport(body.endsWith('\n') ? body : `${body}\n`, args, 'json', {
        total: result.total,
        returned: result.sessions.length,
      });
      return;
    }
    printJson(payload, args.pretty, args.sparse);
  } finally {
    closeStoreDb();
  }
}

async function cmdStats(args: CliArgs) {
  const { startDate, endDate } = resolveWindow(args);
  const paths = resolveStorePaths({ dbPath: args.dbPath, metaPath: args.metaPath });
  const format = resolveCommandFormat(args, 'json', ['json', 'md', 'table'], 'stats');
  await maybeEnsureFresh(args);

  await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
  try {
    const result = queryCached({
      source: args.source,
      startDate,
      endDate,
      parentId: args.parentId,
      rootsOnly: args.rootsOnly,
      cwd: args.cwd,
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

    if (format === 'table') {
      emitExport(
        formatStatsTable(stats, { source: args.source, model: args.model, cwd: args.cwd }),
        args,
        'table',
        { sessions: stats.sessions },
      );
      return;
    }
    if (format === 'md') {
      emitExport(
        formatStatsMarkdown(stats, { source: args.source, model: args.model, cwd: args.cwd }),
        args,
        'md',
        { sessions: stats.sessions },
      );
      return;
    }

    const meta = loadMeta(paths.metaPath);
    const payload = {
      mode: 'cache',
      source: args.source,
      cwd: args.cwd ?? null,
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
        db_stats: meta.stats ?? null,
      },
      note:
        'split=root vs subagent; bySource/by_model/by_model_day=模型维度; tokensByDay/costByDay 默认全模型, 传 --model= 时收窄为命中模型; 窗口裁剪见 clipped/quality',
    };
    if (args.out) {
      const data = args.sparse ? stripNullFields(payload) : payload;
      const body = args.pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
      emitExport(body.endsWith('\n') ? body : `${body}\n`, args, 'json', { sessions: stats.sessions });
      return;
    }
    printJson(payload, args.pretty, args.sparse);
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
  if (args.verbose) {
    console.error(
      `[cli] sync source=${args.source} start=${args.startDate || '-'} end=${args.endDate || '-'} days=${args.days ?? 7} full=${args.full}`,
    );
  }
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
    if (args.verbose) console.error('[cli] reconcile…');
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

  printJson(body, args.pretty, args.sparse);

  if (args.verbose) {
    const db = getStoreDb();
    const where: string[] = ['orphaned_at IS NULL'];
    const params: string[] = [];
    if (args.source !== 'all') {
      where.push('source = ?');
      params.push(args.source);
    }
    const sample = db
      .prepare(
        `SELECT source, COALESCE(custom_title, title) AS title FROM sessions
         WHERE ${where.join(' AND ')}
         ORDER BY COALESCE(last_active_at, time_updated, 0) DESC LIMIT 3`,
      )
      .all(...params) as Array<{ source: string; title: string | null }>;
    console.error(
      `[cli] cache sample first_titles=${sample
        .map((s) => `${s.source}:${(s.title || '').slice(0, 24)}`)
        .join(' | ')}`,
    );
    console.error(`[cli] meta last_sync_at=${loadMeta(result.paths.metaPath).last_sync_at}`);
    console.error('[cli] stats', result.stats);
  }

  closeAiCodingStats();
  closeStoreDb();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  applyCliSqliteQuiet(args);
  if (args.help || args.cmd === 'help') {
    const targetCmd = args.cmd === 'help'
      ? (args.positionals[0] && isCommand(args.positionals[0]) ? args.positionals[0] : undefined)
      : args.cmd;
    usage(targetCmd);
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

if (import.meta.main) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
