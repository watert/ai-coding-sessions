/**
 * CLI 会话检查与追溯命令：handoff / detail / trace / tool-errors
 */
import { relative, resolve } from 'node:path';
import { initStoreDb, closeStoreDb } from '../db';
import { initAiCodingStats, closeAiCodingStats, getSessionDetail } from '../../sources/index';
import {
  buildTraceSteps,
  buildTurnIndex,
  shapeDetailMessages,
  summarizeTraceTools,
  summarizeTraceTurns,
  collectToolErrors,
  formatTraceMarkdown,
  formatTraceJsonl,
  summarizeSessionTimingFromMessages,
  type TraceExportFormat,
} from '../session-trace';
import {
  buildL1Rounds,
  formatL1RoundsMarkdown,
  parseTurnSelector,
} from '../session-l1';
import { summarizeAdvisorFromMessages } from '../../sources/advisor-details';
import { buildHandoff, buildHandoffNextCommands, formatHandoffMarkdown } from '../session-handoff';
import type { UnifiedSessionInfo } from '../../sources/types';
import type { CliArgs } from '../cli-args';
import { formatDetailMarkdown, stripNullFields } from '../cli-format';
import {
  compactSession,
  emitExport,
  loadChildrenFromCache,
  maybeEnsureFresh,
  overlayLiveDetail,
  printJson,
  resolveCommandFormat,
  resolveSingleTarget,
} from './shared';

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

export async function cmdHandoff(args: CliArgs) {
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
      ...(args.recentTurns != null ? { recentTurns: args.recentTurns } : {}),
      ...(args.toolDisplay != null ? { toolDisplay: args.toolDisplay } : {}),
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

export async function cmdDetail(args: CliArgs) {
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

    // 稳定 prefill/lag：优先 info 上已有聚合，否则从 messages 重算
    const rawMessages = detail.messages || [];
    const timingFromMsgs = summarizeSessionTimingFromMessages(rawMessages);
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
    const advisor = summarizeAdvisorFromMessages(rawMessages);
    // --after-msg=N 仅在未显式传 --from 时生效，等效于 from=N+1
    const effectiveFrom = args.from ?? (args.afterMsg != null ? args.afterMsg + 1 : undefined);

    if (args.view === 'l1') {
      const { turnOf } = buildTurnIndex(rawMessages);
      const totalTurns = new Set(turnOf).size;
      const rounds = args.messages
        ? buildL1Rounds(rawMessages, {
            turns: args.turns,
            from: effectiveFrom,
            to: args.to,
            msgIds: args.msgIds,
            tool: args.tool,
            status: args.status,
            toolDisplay: args.toolDisplay,
          })
        : [];
      const toolDisplay = args.toolDisplay ?? 'condensed';

      if (format === 'md') {
        const md = formatL1RoundsMarkdown(rounds, {
          source,
          id,
          title: detail.info?.title,
          includeHeader: true,
          headingLevel: 2,
          totalTurns,
        });
        emitExport(md, args, 'md', {
          source,
          id,
          view: 'l1',
          tool_display: toolDisplay,
          turn_count: totalTurns,
          rounds_returned: rounds.length,
          message_count: rawMessages.length,
        });
        return;
      }

      const l1Payload: Record<string, unknown> = {
        ok: true,
        source,
        id,
        view: 'l1',
        tool_display: toolDisplay,
        thinking_effort: info?.thinking_effort ?? null,
        info: args.compact ? compactSession(detail.info) : detail.info,
        editDiffs: detail.editDiffs,
        pricing: detail.pricing ?? null,
        timing,
        ...(advisor ? { advisor } : {}),
        turn_count: totalTurns,
        rounds_returned: rounds.length,
        message_count: rawMessages.length,
        shape: {
          view: 'l1',
          tool_display: toolDisplay,
          turns: args.turns ?? null,
          from: args.from ?? null,
          to: args.to ?? null,
          after_msg: args.afterMsg ?? null,
          msg_ids: args.msgIds ?? null,
          tool: args.tool ?? null,
          status: args.status ?? null,
        },
        ...(args.messages ? { rounds } : {}),
      };

      if (args.withChildren) {
        await initStoreDb({ dbPath: args.dbPath, metaPath: args.metaPath });
        try {
          l1Payload.children = loadChildrenFromCache(source, id, args.compact);
        } finally {
          closeStoreDb();
        }
      }

      if (args.out) {
        const data = args.sparse ? stripNullFields(l1Payload) : l1Payload;
        const body = args.pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
        emitExport(body.endsWith('\n') ? body : `${body}\n`, args, 'json', {
          source,
          id,
          view: 'l1',
          rounds_returned: rounds.length,
        });
        return;
      }
      printJson(l1Payload, args.pretty, args.sparse);
      return;
    }

    let messages = rawMessages;
    if (args.messages) {
      let shapedSource = messages;
      let shapeFrom = effectiveFrom;
      let shapeTo = args.to;
      if (args.turns && !args.msgIds?.length) {
        const { turnOf } = buildTurnIndex(rawMessages);
        const turnSet = parseTurnSelector(args.turns, turnOf);
        const fromIdx = Math.max(0, effectiveFrom ?? 0);
        const toIdx = Math.min(rawMessages.length, args.to ?? rawMessages.length);
        shapedSource = rawMessages.filter((_, idx) =>
          idx >= fromIdx && idx < toIdx && (!turnSet || turnSet.has(turnOf[idx])),
        );
        shapeFrom = undefined;
        shapeTo = undefined;
      }
      messages = shapeDetailMessages(shapedSource, {
        toolsOnly: args.toolsOnly,
        noReasoning: args.noReasoning,
        // 0 表示不截断：不传给 shapeDetailMessages，由 formatDetailMarkdown 处理 0=不截断
        maxOutputChars: args.maxOutputChars != null && args.maxOutputChars > 0 ? args.maxOutputChars : undefined,
        from: shapeFrom,
        to: shapeTo,
        msgIds: args.msgIds,
        tool: args.tool,
        status: args.status,
      });
    }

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
          maxOutputChars: args.maxOutputChars,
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
        turns: args.turns ?? null,
        from: args.from ?? null,
        to: args.to ?? null,
        after_msg: args.afterMsg ?? null,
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

export async function cmdTrace(args: CliArgs) {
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

    // 先跑全量 buildTraceSteps 保留原始 i 与 turn 编号，过滤 turns/afterMsg 后再截 maxSteps
    const allSteps = buildTraceSteps(detail.messages, {
      includeTools: true,
      includeIo: args.includeIo,
      includeReasoning: args.includeReasoning,
      textPreview: args.textPreview,
      maxOutputChars: args.maxOutputChars ?? 400,
      tool: args.tool,
      status: args.status,
      from: args.from,
      to: args.to,
    });
    const turnSet = args.turns
      ? parseTurnSelector(args.turns, allSteps.map((s) => s.turn))
      : null;
    let steps = allSteps.filter((s) => {
      if (turnSet && !turnSet.has(s.turn)) return false;
      if (args.afterMsg != null && s.i <= args.afterMsg) return false;
      return true;
    });
    const maxSteps = args.maxSteps ?? args.limit;
    if (maxSteps != null) {
      steps = steps.slice(0, Math.max(0, maxSteps));
    }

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
        turns: args.turns ?? null,
        after_msg: args.afterMsg ?? null,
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

export async function cmdToolErrors(args: CliArgs) {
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
