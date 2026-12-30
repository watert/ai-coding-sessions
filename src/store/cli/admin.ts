/**
 * CLI 标题维护、缓存同步与元数据诊断子命令：set-title / title-review / schema / refs / sync
 */
import { readFileSync } from 'node:fs';
import { isSourceId, type SourceId } from '../schema';
import { syncSessions, reconcileSessions } from '../sync';
import { sweepOrphans } from '../orphan-sweep';
import { listRefs } from '../list-refs';
import { initStoreDb, closeStoreDb, getStoreDb } from '../db';
import { initAiCodingStats, closeAiCodingStats } from '../../sources/index';
import { initOpencodeDb, updateSessionTitle } from '../../sources/opencode';
import { listTitleReview } from '../query';
import { parseSessionRefInput } from '../session-resolve';
import { loadMeta } from '../meta';
import { resolveStorePaths } from '../paths';
import { setSessionTitle } from '../session-title';
import { resolveWindow, type CliArgs } from '../cli-args';
import {
  formatTitleReviewJsonl,
  formatTitleReviewTable,
  stripNullFields,
} from '../cli-format';
import {
  emitExport,
  maybeEnsureFresh,
  printJson,
  resolveCommandFormat,
  resolveSingleTarget,
} from './shared';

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

export async function cmdSetTitle(args: CliArgs) {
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

/** 标题审查候选：当前标题 + prompt count + truncated prompts（Agent 判断是否需重写标题） */
export async function cmdTitleReview(args: CliArgs) {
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

/** 缓存表口径（Agent 裸查 sqlite 的第一站; 与 references/cli.md「直查 sqlite」同源） */
const TABLE_SEMANTICS: Record<string, string> = {
  sessions:
    '一行一 session; payload 是 UnifiedSessionInfo JSON(parent_id/spawn_group_id/total_* 在里头); models 为逗号拼接的 modelKey; thinking_effort 为逗号拼接的 effort 序列; custom_title 是本地 overlay(sync 不覆盖)',
  usage_by_day:
    '一行一 (session, day); day 为 YYYY-MM-DD(按消息时间归天, 与 list --days 的 last_active_at 口径不同); usage_by_model 是 JSON 数组, 查库需 json_each 展开',
  tool_calls:
    '一行一 tool call(tool-calls --build 物化); msg_idx = 统一 messages 数组下标, 同一 msg_idx 多条 = 一个 assistant message 内的并行调用; created_at 为 ms epoch; dur_ms 为 tool 耗时(优先 details.durationMs, 无耗时信息为 NULL); details 为 JSON(advisor 等结构化明细, 无则为 NULL)',
  prompts:
    '缓存 user prompts; origin = insert/queued/interrupt(普通轮次为 NULL); synthetic = 1 表示 harness 注入而非真人输入(subagent 父指令等), synthetic_kind 为注入种类',
  skill_reads: '一行一 skill 命中(Skill tool 调用 + read 类工具命中 skills/<name>/); reads 为 JSON 列',
  session_texts:
    '一行一 session 的可见正文(texts --build 物化); texts 为 JSON 列 [{idx,role,text,msg_idx,turn,created_at}], 只含 text part(无 reasoning/tool), chars 为入库字符和, built_at 为物化时间(增量判据)',
};

/** 缓存表结构 + 口径速查; 只读 sqlite_master / PRAGMA, 不碰业务数据 */
export async function cmdSchema(args: CliArgs) {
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

export async function cmdRefs(args: CliArgs) {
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

export async function cmdSweep(args: CliArgs) {
  await initAiCodingStats();
  try {
    const result = await sweepOrphans({
      source: args.source,
      dbPath: args.dbPath,
      metaPath: args.metaPath,
    });
    printJson(result, args.pretty, args.sparse);
  } finally {
    closeAiCodingStats();
    closeStoreDb();
  }
}

export async function cmdSync(args: CliArgs) {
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
