/**
 * CLI 统计与诊断命令：perf / failures / stats
 */
import { ALL_SOURCES } from '../schema';
import { initStoreDb, closeStoreDb } from '../db';
import {
  initAiCodingStats,
  closeAiCodingStats,
  listSessions,
  getSessionDetail,
  warmSourceListCache,
} from '../../sources/index';
import { queryCached } from '../query';
import { computeCliStats } from '../session-stats';
import { collectSessionFailures, isFailureSource, type FailureSource } from '../failure-stats';
import { extractSkillReads } from '../session-skill-reads';
import { loadMeta } from '../meta';
import { resolveStorePaths } from '../paths';
import type { UnifiedSessionDetail } from '../../sources/types';
import { resolveWindow, type CliArgs } from '../cli-args';
import { formatStatsMarkdown, formatStatsTable, stripNullFields } from '../cli-format';
import { emitExport, maybeEnsureFresh, printJson, resolveCommandFormat } from './shared';

export async function cmdPerf(args: CliArgs) {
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

/** failures: 跨 source 失败事件汇总（API 异常 + Tool Call Fail） */
export async function cmdFailures(args: CliArgs) {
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

export async function cmdStats(args: CliArgs) {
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

    const allowedSections = new Set(['source', 'model', 'day', 'fails']);
    const byDims = new Set(
      (args.by || '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );
    const badDim = [...byDims].find((d) => !allowedSections.has(d));
    if (badDim) {
      throw new Error(`--by expects comma-separated subset of source,model,day,fails; got "${badDim}"`);
    }

    const stats = computeCliStats(result.sessions, {
      startDate,
      endDate,
      topFail: args.limit ?? 10,
      modelFilter: args.model,
      includeModelDay: byDims.has('model') && byDims.has('day'),
    });

    const formatOpts = {
      source: args.source,
      model: args.model,
      cwd: args.cwd,
      ...(byDims.size > 0
        ? { sections: byDims as Set<'source' | 'model' | 'day' | 'fails'> }
        : {}),
    };

    if (format === 'table') {
      emitExport(
        formatStatsTable(stats, formatOpts),
        args,
        'table',
        { sessions: stats.sessions },
      );
      return;
    }
    if (format === 'md') {
      emitExport(
        formatStatsMarkdown(stats, formatOpts),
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
