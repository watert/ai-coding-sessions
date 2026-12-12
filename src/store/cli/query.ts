/**
 * CLI 检索与浏览类子命令：list / resolve / children / digest / scan / prompts
 */
import { isSourceId, type SourceId } from '../schema';
import { initStoreDb, closeStoreDb } from '../db';
import {
  initAiCodingStats,
  closeAiCodingStats,
  listSessions,
  getSessionDetail,
} from '../../sources/index';
import {
  queryCached,
  getCachedSession,
  getSessionPrompts,
  listSessionPrompts,
  truncatePromptRows,
  type ListSessionPromptsOptions,
} from '../query';
import { buildDigest, formatDigestMarkdown } from '../session-digest';
import { filterSessionsByCwd } from '../session-resolve';
import { modelsUsedMatches } from '../session-stats';
import { scanSessions, prefilterPromptSessionKeys } from '../session-scan';
import { applyCustomTitles, isWeakTitle } from '../session-title';
import type { UnifiedSessionInfo } from '../../sources/types';
import { resolveWindow, type CliArgs } from '../cli-args';
import {
  formatListMarkdown,
  formatListTable,
  formatScanMarkdown,
  formatScanTable,
  stripNullFields,
} from '../cli-format';
import {
  compactSession,
  emitExport,
  maybeEnsureFresh,
  printJson,
  resolveCommandFormat,
  resolveSingleTarget,
} from './shared';

function parsePromptsSpec(spec: string): { source: SourceId; sessionId: string } {
  const [source, ...rest] = spec.split(':');
  const sessionId = rest.join(':');
  if (!isSourceId(source) || !sessionId) {
    throw new Error('--prompts expects source:sessionId');
  }
  return { source, sessionId };
}

export async function cmdResolve(args: CliArgs) {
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

export async function cmdChildren(args: CliArgs) {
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
export async function cmdDigest(args: CliArgs) {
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

export async function cmdList(args: CliArgs) {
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

/** 跨 session prompt 检索 (缓存 prompts 表; 非 regex 时 SQL 预筛避免 N+1 全表扫描) */
export async function cmdScan(args: CliArgs) {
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

export async function cmdPrompts(args: CliArgs) {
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
