/**
 * CLI 批量导出命令：tool-calls、skill-reads 与 texts 的增量物化及流式导出
 */
import { writeFileSync } from 'node:fs';
import { isSourceId, type SourceId } from '../schema';
import { initStoreDb, closeStoreDb } from '../db';
import { initAiCodingStats, closeAiCodingStats, getSessionDetail } from '../../sources/index';
import type { UnifiedSessionInfo } from '../../sources/types';
import { queryCached, getSessionPrompts } from '../query';
import {
  extractToolCalls,
  getToolCallsBuiltAt,
  queryToolCallsBySession,
  replaceToolCalls,
  toolCallDay,
  toolCallHeader,
  toolCallsCoverage,
} from '../session-tool-calls';
import {
  extractSkillReads,
  getSkillReads,
  getSkillReadsBuiltAt,
  replaceSkillReads,
  type SkillReadEvent,
} from '../session-skill-reads';
import {
  extractTextParts,
  flattenTextParts,
  getSessionTexts,
  getTextsBuiltAt,
  replaceTexts,
  shapeTextParts,
  textsCoverage,
  type TextPartEvent,
} from '../session-texts';
import { resolveWindow, type CliArgs } from '../cli-args';
import {
  maybeEnsureFresh,
  printJson,
  resolveIdFilterForWindowCmd,
  warmSourcesForSessions,
} from './shared';

/**
 * 跨 session tool call 导出 (jsonl 流, 数据出口与检索解耦):
 * 默认 cache-first 读物化表; --build live 提取物化 (增量); --live 仅本次 live 直读。
 * 支持 --build --out=... 一步物化并导出。
 */
export async function cmdToolCalls(args: CliArgs) {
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

export async function cmdSkillReads(args: CliArgs) {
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

export async function cmdTexts(args: CliArgs) {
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
