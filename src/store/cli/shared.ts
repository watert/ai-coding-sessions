/**
 * CLI 公共辅助：格式解析、导出、fresh 脏检、session 精简与目标解析
 */
import { writeFileSync } from 'node:fs';
import { ALL_SOURCES, isSourceId, type SourceId } from '../schema';
import { ensureFresh } from '../sync';
import { initStoreDb, closeStoreDb } from '../db';
import { closeAiCodingStats, warmSourceListCache } from '../../sources/index';
import { queryCached, getCachedSession } from '../query';
import { inferTraceFormat } from '../session-trace';
import {
  parseSessionRefInput,
  resolveSessionRef,
  type ResolveResult,
} from '../session-resolve';
import { overlaySessionDetail } from '../session-title';
import type { UnifiedSessionInfo, UnifiedSessionDetail } from '../../sources/types';
import { resolveWindow, type CliArgs, type CliOutputFormat } from '../cli-args';
import { stripNullFields } from '../cli-format';

export function resolveExportFormat(args: CliArgs, fallback: CliOutputFormat = 'json'): CliOutputFormat {
  if (args.format) return args.format;
  if (args.jsonl) return 'jsonl';
  if (args.out) return inferTraceFormat(args.out, fallback === 'table' ? 'json' : fallback);
  return fallback;
}

/** 校验命令是否支持解析出的输出格式 */
export function resolveCommandFormat<T extends CliOutputFormat>(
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
export function emitExport(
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

export function printJson(data: unknown, pretty: boolean, sparse = false) {
  const payload = sparse ? stripNullFields(data) : data;
  console.log(pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload));
}

/** --fresh 时在读库前跑一次增量脏检同步（minIntervalMs=0 绕过 90s 节流闸） */
export async function maybeEnsureFresh(args: CliArgs): Promise<void> {
  if (!args.fresh) return;
  const res = await ensureFresh({
    minIntervalMs: 0,
    orphanSweepForce: true,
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

export function compactSession(s: UnifiedSessionInfo) {
  return {
    id: s.id,
    source: s.source,
    title: s.title,
    source_title: s.source_title ?? null,
    title_is_custom: s.title_is_custom ?? null,
    project_name: s.project_name ?? s.project_id ?? null,
    directory: s.directory || null,
    parent_id: s.parent_id ?? null,
    session_kind: s.session_kind ?? null,
    session_kind_rule: s.session_kind_rule ?? null,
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

// 约束与 overlaySessionDetail / getSessionDetail 对齐，避免泛型 T 与返回类型不兼容
export async function overlayLiveDetail<T extends UnifiedSessionDetail | null>(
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

export function loadChildrenFromCache(
  source: SourceId | 'all',
  parentId: string,
  compact: boolean,
): ReturnType<typeof compactSession>[] | UnifiedSessionInfo[] {
  const result = queryCached({ source, parentId });
  return compact ? result.sessions.map(compactSession) : result.sessions;
}

export function printResolveFailure(result: Extract<ResolveResult, { ok: false }>, pretty: boolean) {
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

/** 单 session 定位：支持 URL / ?source= / 位置参数 / ≥6位短前缀 / 省略 --source 自动反查 / latest */
export async function resolveSingleTarget(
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

/** 从 --id 或位置参数解析窗口命令的 id 与 sourceHint */
export function resolveIdFilterForWindowCmd(args: CliArgs): { id?: string; source: SourceId | 'all' } {
  if (!args.id) return { id: undefined, source: args.source };
  const parsed = parseSessionRefInput(args.id);
  return {
    id: parsed.ref || args.id,
    source: args.source !== 'all' ? args.source : (parsed.sourceHint ?? 'all'),
  };
}

/** 仅预热本次待扫描 sessions 实际涉及的 source，避免 --id 过滤成单条还触发全源 warm 扫盘 */
export async function warmSourcesForSessions(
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
