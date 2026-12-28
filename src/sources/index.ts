/**
 * AI Coding Stats 统一服务（listSessions / getSessionDetail / init）
 * 多数据源对齐 OpenCode 协议；详情含按实际模型的 pricing
 * 架构说明: docs/ai-coding-architecture.md
 */

import { listClaudeCodeSessions } from './claude-code';
import {
  listKimiCodeSessions,
  listKimiSubagentsFromMainWire,
  getKimiSessionItemsByIds,
} from './kimi-code';
import { listGrokCodeSessions, getGrokSessionItemsByIds } from './grok-code';
import { listCodexSessions, closeCodexDb } from './codex-code';
import { listZcodeSessions, closeZcodeDb, initZcodeDb } from './zcode-code';
import {
  listWorkbuddySessions,
  listWorkbuddySubagentsFromMainJsonl,
  closeWorkbuddyDb,
  initWorkbuddyDb,
} from './workbuddy-code';
import { listCursorSessions, closeCursorDb, initCursorDb } from './cursor-code';
import { convertPiSession, getPiSessionDetail, listPiSessionsForListing } from './pi-source';
import { listPiCodeSessions, listPiSessionRefs } from './pi-code';
import {
  initOpencodeDb,
  closeOpencodeDb,
  getSessionList as getOpencodeSessionList,
  getSessionDetail as getOpencodeSessionDetail,
  checkSessionStatus,
  OpenCodeSessionInfoSchema,
  OpenCodeMessageSchema,
  OpenCodeSessionExportSchema,
} from './opencode';
import { ensureModelsDevData, calculateSessionPricing } from '../pricing';
import { withConcurrencyLimit, thinkingEffortFields } from './utils';
import { syncDur } from '../lib/sync-logger';
import { filterActivityOverlap, filterTimestampInRange, getSessionActivityBounds } from '../lib/date-utils';
import { convertClaudeSession, getClaudeSessionDetail } from './claude-source';
import { convertKimiSession, convertKimiSubagentSession, getKimiSessionDetail } from './kimi-source';
import { convertGrokSession, getGrokSessionDetail } from './grok-source';
import { convertCodexSession, getCodexSessionDetail } from './codex-source';
import { convertZcodeSession, getZcodeSessionDetail } from './zcode-source';
import {
  convertWorkbuddySession,
  convertWorkbuddySubagentSession,
  getWorkbuddySessionDetail,
} from './workbuddy-source';
import { convertCursorSession, getCursorSessionDetail } from './cursor-source';
import { convertDshSession, getDshSessionDetail, listDshSessionsForListing } from './dsh-source';
import { getDshSessionItemsByIds } from './dsh-code';
import { convertMmxSession, getMmxSessionDetail, listMmxSessionsForListing } from './mmx-source';
import { getMmxSessionItemsByIds } from './mmx-code';
import { convertQoderSession, convertQoderSubagentSession, getQoderSessionDetail } from './qoder-source';
import {
  listQoderCodeSessions,
  listQoderSubagents,
  getQoderSessionItemsByIds,
} from './qoder-code';
import {
  convertDoubaoSession,
  convertDoubaoSubagentSession,
  getDoubaoSessionDetail,
  listDoubaoSessionsForListing,
  getDoubaoSessionRefsByIds,
} from './doubao-source';
import {
  initAntigravityDb,
  closeAntigravityDb,
  listAntigravitySessions,
  getAntigravitySessionItemsByIds,
} from './antigravity-code';
import { convertAntigravitySession, getAntigravitySessionDetail } from './antigravity-source';
import type { SourceId } from '../store/schema';
import type {
  UnifiedSessionInfo,
  UnifiedSessionDetail,
  ListSessionsOptions,
  ListSessionsResult,
  GetSessionDetailOptions,
} from './types';

// ==================== 统一接口实现 ====================

let initialized = false;

/**
 * 初始化服务
 */
export async function initAiCodingStats(): Promise<void> {
  if (initialized) return;

  // 初始化 OpenCode 数据库
  try {
    await initOpencodeDb();
  } catch (e) {
    console.warn('[ai-coding-stats] OpenCode 数据库初始化失败:', e);
    // 不抛出错误，因为可能只需要使用 Claude Code 数据源
  }

  try {
    await initZcodeDb();
  } catch (e) {
    console.warn('[ai-coding-stats] ZCode 数据库初始化失败:', e);
  }

  try {
    await initWorkbuddyDb();
  } catch (e) {
    console.warn('[ai-coding-stats] WorkBuddy 数据库初始化失败:', e);
  }

  try {
    await initCursorDb();
  } catch (e) {
    console.warn('[ai-coding-stats] Cursor state.vscdb 初始化失败:', e);
  }

  try {
    await initAntigravityDb();
  } catch (e) {
    console.warn('[ai-coding-stats] Antigravity 数据库初始化失败:', e);
  }

  // 预加载 models.dev 价格数据（失败不影响主流程）
  try {
    await ensureModelsDevData();
  } catch (e) {
    console.warn('[ai-coding-stats] 价格数据初始化失败:', e);
  }

  initialized = true;
}

/**
 * 清理资源
 */
export function closeAiCodingStats(): void {
  closeOpencodeDb();
  closeCodexDb();
  closeZcodeDb();
  closeWorkbuddyDb();
  closeCursorDb();
  closeAntigravityDb();
  initialized = false;
}

/**
 * 列出 Sessions
 */
export async function listSessions(
  options?: ListSessionsOptions
): Promise<ListSessionsResult> {
  const {
    source = 'all',
    startDate,
    endDate,
    projectId,
    models,
  } = options || {};

  const sessions: UnifiedSessionInfo[] = [];
  let claudeCount = 0;
  let opencodeCount = 0;
  let kimiCount = 0;
  let grokCount = 0;
  let codexCount = 0;
  let zcodeCount = 0;
  let workbuddyCount = 0;
  let cursorCount = 0;
  let piCount = 0;
  let dshCount = 0;
  let mmxCount = 0;
  let qoderCount = 0;
  let doubaoCount = 0;
  let antigravityCount = 0;

  const dateRange = { startDate, endDate };
  /** 预筛：last_active >= start（放宽，精确重叠在 convert 后） */
  const prefilterByLastActive = (timestamp: number) => {
    if (!startDate) return true;
    return filterTimestampInRange(timestamp, { startDate, endDate: undefined });
  };
  /** convert 后精确过滤：用 message 级 first/last_active，勿用可能被刷新的 time_updated */
  const filterBySessionOverlap = (s: {
    first_active_at_iso?: string;
    last_active_at_iso?: string;
    time_created?: number;
    time_updated?: number;
  }) => {
    const { firstMs, lastMs } = getSessionActivityBounds(s);
    return filterActivityOverlap(firstMs, lastMs, dateRange);
  };

  // 处理项目过滤
  const filterByProject = (projectId: string | undefined): (s: UnifiedSessionInfo) => boolean => {
    if (!projectId) return () => true;
    return (s) => s.project_id === projectId;
  };

  // 处理模型过滤
  const targetModelSet = models && models.length > 0 ? new Set(models) : null;
  const filterByModels = (s: { models_used?: string }): boolean => {
    if (!targetModelSet) return true;
    const used = (s.models_used || '').split(',').map(m => m.trim()).filter(Boolean);
    return used.some(id => targetModelSet.has(id));
  };

  // 各数据源并行抓取，单个源失败不影响其它源
  const tasks: Promise<void>[] = [];

  if (source === 'claude' || source === 'all') {
    tasks.push((async () => {
      const claudeSessions = await listClaudeCodeSessions();
      const filteredClaudeSessions = claudeSessions.filter(s => prefilterByLastActive(s.timestamp));

      // 限制并发，避免同时加载大量 session 消息导致内存尖峰
      const filteredClaude = (await withConcurrencyLimit(
        filteredClaudeSessions,
        convertClaudeSession,
        3,
      )).filter(filterByModels).filter(filterBySessionOverlap);

      sessions.push(...filteredClaude);
      claudeCount = filteredClaude.length;
    })().catch(e => {
      console.warn('[ai-coding-stats] Claude Code sessions 获取失败:', e);
    }));
  }

  if (source === 'opencode' || source === 'all') {
    tasks.push((async () => {
      const { list: opencodeSessions } = getOpencodeSessionList(startDate, endDate, true, undefined, undefined, true);
      const filteredOpencode = opencodeSessions
        .filter(s => filterByProject(projectId)(s as any))
        .filter(filterByModels)
        .map(mapOpencodeListItem);

      sessions.push(...filteredOpencode);
      opencodeCount = filteredOpencode.length;
    })().catch(e => {
      console.warn('[ai-coding-stats] OpenCode sessions 获取失败:', e);
    }));
  }

  if (source === 'kimi' || source === 'all') {
    tasks.push((async () => {
      const kimiSessions = await listKimiCodeSessions();
      const filteredKimiSessions = kimiSessions.filter(s => prefilterByLastActive(s.updatedAt));
      // 并发转换 Kimi sessions, 限制并发数避免 IO 尖峰
      const kimiExpanded = await withConcurrencyLimit(
        filteredKimiSessions,
        async (s) => {
          const results: UnifiedSessionInfo[] = [];
          results.push(await convertKimiSession(s));
          const subagents = await listKimiSubagentsFromMainWire(s.sessionDir, s.sessionId);
          for (const meta of subagents) {
            results.push(await convertKimiSubagentSession(s, meta));
          }
          return results;
        },
        3,
      );
      const flatKimiExpanded = kimiExpanded.flat().filter(filterByModels).filter(filterBySessionOverlap);
      sessions.push(...flatKimiExpanded);
      kimiCount = flatKimiExpanded.length;
    })().catch(e => {
      console.warn('[ai-coding-stats] Kimi Code sessions 获取失败:', e);
    }));
  }

  if (source === 'grok' || source === 'all') {
    tasks.push((async () => {
      const grokSessions = await listGrokCodeSessions();
      const filtered = grokSessions.filter(s => prefilterByLastActive(s.updatedAt));
      const converted = (await withConcurrencyLimit(
        filtered,
        convertGrokSession,
        3,
      )).filter(filterByModels).filter(filterBySessionOverlap);
      sessions.push(...converted);
      grokCount = converted.length;
    })().catch(e => {
      console.warn('[ai-coding-stats] Grok sessions 获取失败:', e);
    }));
  }

  if (source === 'codex' || source === 'all') {
    tasks.push((async () => {
      const codexSessions = await listCodexSessions();
      const filtered = codexSessions.filter(s => prefilterByLastActive(s.updatedAt));
      const converted = (await withConcurrencyLimit(
        filtered,
        convertCodexSession,
        3,
      )).filter(filterByModels).filter(filterBySessionOverlap);
      sessions.push(...converted);
      codexCount = converted.length;
    })().catch(e => {
      console.warn('[ai-coding-stats] Codex sessions 获取失败:', e);
    }));
  }

  if (source === 'zcode' || source === 'all') {
    tasks.push((async () => {
      const zcodeSessions = await listZcodeSessions();
      const filtered = zcodeSessions.filter(s => prefilterByLastActive(s.updatedAt));
      const converted = (await withConcurrencyLimit(
        filtered,
        convertZcodeSession,
        3,
      )).filter(filterByModels).filter(filterBySessionOverlap);
      sessions.push(...converted);
      zcodeCount = converted.length;
    })().catch(e => {
      console.warn('[ai-coding-stats] ZCode sessions 获取失败:', e);
    }));
  }

  if (source === 'workbuddy' || source === 'all') {
    tasks.push((async () => {
      const wbSessions = await listWorkbuddySessions();
      const filtered = wbSessions.filter(s => prefilterByLastActive(s.updatedAt));
      // 与 kimi 一致：展开 Agent tool 对应的 subagent 虚拟 session
      const wbExpanded = await withConcurrencyLimit(
        filtered,
        async (s) => {
          const results: UnifiedSessionInfo[] = [];
          results.push(await convertWorkbuddySession(s));
          const subagents = listWorkbuddySubagentsFromMainJsonl(s);
          for (const meta of subagents) {
            results.push(await convertWorkbuddySubagentSession(s, meta));
          }
          return results;
        },
        3,
      );
      const flatWb = wbExpanded.flat().filter(filterByModels).filter(filterBySessionOverlap);
      sessions.push(...flatWb);
      workbuddyCount = flatWb.length;
    })().catch(e => {
      console.warn('[ai-coding-stats] WorkBuddy sessions 获取失败:', e);
    }));
  }

  if (source === 'cursor' || source === 'all') {
    tasks.push((async () => {
      const cursorSessions = await listCursorSessions();
      const filtered = cursorSessions.filter(s => prefilterByLastActive(s.updatedAt));
      const converted = (await withConcurrencyLimit(
        filtered,
        convertCursorSession,
        3,
      )).filter(filterByModels).filter(filterBySessionOverlap);
      sessions.push(...converted);
      cursorCount = converted.length;
    })().catch(e => {
      console.warn('[ai-coding-stats] Cursor sessions 获取失败:', e);
    }));
  }

  if (source === 'pi' || source === 'all') {
    tasks.push((async () => {
      const piSessions = await listPiSessionsForListing();
      const filtered = piSessions.filter(s => prefilterByLastActive(s.time_updated));
      const converted = filtered
        .filter(filterByModels)
        .filter(filterBySessionOverlap);
      sessions.push(...converted);
      piCount = converted.length;
    })().catch(e => {
      console.warn('[ai-coding-stats] Pi sessions 获取失败:', e);
    }));
  }

  if (source === 'dsh' || source === 'all') {
    tasks.push((async () => {
      const dshSessions = await listDshSessionsForListing();
      const filtered = dshSessions.filter(s => prefilterByLastActive(s.time_updated));
      const converted = filtered
        .filter(filterByModels)
        .filter(filterBySessionOverlap);
      sessions.push(...converted);
      dshCount = converted.length;
    })().catch(e => {
      console.warn('[ai-coding-stats] DSH sessions 获取失败:', e);
    }));
  }

  if (source === 'mmx' || source === 'all') {
    tasks.push((async () => {
      const mmxSessions = await listMmxSessionsForListing();
      const filtered = mmxSessions.filter(s => prefilterByLastActive(s.time_updated));
      const converted = filtered
        .filter(filterByModels)
        .filter(filterBySessionOverlap);
      sessions.push(...converted);
      mmxCount = converted.length;
    })().catch(e => {
      console.warn('[ai-coding-stats] MiniMax Code sessions 获取失败:', e);
    }));
  }

  if (source === 'doubao' || source === 'all') {
    tasks.push((async () => {
      const doubaoList = await listDoubaoSessionsForListing();
      const filtered = doubaoList.filter(s => prefilterByLastActive(s.time_updated));
      const converted = filtered.filter(filterByModels).filter(filterBySessionOverlap);
      sessions.push(...converted);
      doubaoCount = converted.length;
    })().catch(e => {
      console.warn('[ai-coding-stats] Doubao sessions 获取失败:', e);
    }));
  }

  if (source === 'qoder' || source === 'all') {
    tasks.push((async () => {
      const qoderSessions = await listQoderCodeSessions();
      const filtered = qoderSessions.filter(s => prefilterByLastActive(s.updatedAt));
      // 与 workbuddy 一致：展开 Agent tool 对应的 subagent 虚拟子 session
      const qoderExpanded = await withConcurrencyLimit(
        filtered,
        async (s) => {
          const results: UnifiedSessionInfo[] = [await convertQoderSession(s)];
          for (const meta of listQoderSubagents(s)) {
            try {
              results.push(await convertQoderSubagentSession(s, meta));
            } catch (e) {
              console.warn(`[ai-coding-stats] Qoder subagent 转换失败: ${meta.virtualSessionId}`, e);
            }
          }
          return results;
        },
        3,
      );
      const flatQoder = qoderExpanded.flat().filter(filterByModels).filter(filterBySessionOverlap);
      sessions.push(...flatQoder);
      qoderCount = flatQoder.length;
    })().catch(e => {
      console.warn('[ai-coding-stats] Qoder sessions 获取失败:', e);
    }));
  }

  if (source === 'antigravity' || source === 'all') {
    tasks.push((async () => {
      const agSessions = await listAntigravitySessions();
      const filtered = agSessions.filter(s => prefilterByLastActive(s.updatedAt));
      const converted = (await withConcurrencyLimit(
        filtered,
        convertAntigravitySession,
        3,
      )).filter(filterByModels).filter(filterBySessionOverlap);
      sessions.push(...converted);
      antigravityCount = converted.length;
    })().catch(e => {
      console.warn('[ai-coding-stats] Antigravity sessions 获取失败:', e);
    }));
  }

  await Promise.all(tasks);

  // 按时间排序 (最新的在前)
  sessions.sort((a, b) => b.time_updated - a.time_updated);

  return {
    sessions,
    total: sessions.length,
    bySource: {
      claude: claudeCount,
      opencode: opencodeCount,
      kimi: kimiCount,
      grok: grokCount,
      codex: codexCount,
      zcode: zcodeCount,
      workbuddy: workbuddyCount,
      cursor: cursorCount,
      pi: piCount,
      dsh: dshCount,
      mmx: mmxCount,
      qoder: qoderCount,
      doubao: doubaoCount,
      antigravity: antigravityCount,
    },
    lastUpdatedAt: new Date(),
  };
}

/** OpenCode 列表行 → UnifiedSessionInfo（全量 list 与增量 convert 共用同一映射，字段一字不差） */
function mapOpencodeListItem(s: any): UnifiedSessionInfo {
  const lastMs = s.session_time_updated
    ?? (s.last_active_at_iso ? new Date(s.last_active_at_iso).getTime() : 0);
  const firstMs = s.session_time_created
    ?? (s.first_active_at_iso ? new Date(s.first_active_at_iso).getTime() : lastMs);
  return {
    id: s.session_id,
    project_id: s.project_id,
    parent_id: s.parent_id ?? undefined,
    spawn_group_id: s.spawn_group_id ?? undefined,
    slug: s.session_id,
    directory: s.session_dir,
    title: s.session_title,
    version: 'unknown',
    time_created: firstMs,
    time_updated: lastMs,
    project_name: s.project_name,
    project_worktree: s.project_worktree,
    summary_additions: s.editDiffs?.additions,
    summary_deletions: s.editDiffs?.deletions,
    summary_files: s.editDiffs?.filesChanged,

    total_messages: s.total_messages,
    total_user_messages: s.total_user_messages,
    total_tool_calls: s.total_tool_calls,
    total_tool_calls_success: s.total_tool_calls_success,
    total_tool_calls_failed: s.total_tool_calls_failed,
    total_tokens: s.total_tokens,
    total_input: s.total_input,
    total_output: s.total_output,
    total_reasoning: s.total_reasoning,
    total_cache_read: s.total_cache_read,
    last_active_at_iso: s.last_active_at_iso,
    last_active_at: s.last_active_at_iso || s.last_active_at,
    first_active_at_iso: s.first_active_at_iso,
    span_days: s.span_days,
    usage_by_day: s.usage_by_day,
    models_used: s.models_used,
    thinking_effort: s.thinking_effort,
    last_message_tokens: s.last_message_tokens,
    max_context_tokens: s.max_context_tokens || undefined,
    compact_count: s.compact_count || undefined,
    time_compacting: s.time_compacting || undefined,
    insert_count: s.insert_count || undefined,
    queued_count: s.queued_count || undefined,
    interrupt_count: s.interrupt_count || undefined,
    last_message: s.last_message,
    lastTokenInfo: s.lastTokenInfo,
    session_status: s.session_status,
    textParts: s.textParts,
    userParts: s.userParts,
    user_messages_by_day: s.user_messages_by_day,
    allUserParts: s.allUserParts,
    avg_tps: s.avg_tps,
    avg_latency_ms: s.avg_latency_ms,
    avg_prefill_tps: s.avg_prefill_tps,
    assistant_tps_list: s.assistant_tps_list,
    latency_list: s.latency_list,
    prefill_tps_list: s.prefill_tps_list,
    editDiffs: s.editDiffs,
    bashSignals: s.bashSignals,
    deliverableSignals: s.deliverableSignals,
    pricing: s.pricing,

    source: 'opencode',
  };
}

/**
 * 按 session id 增量 convert（sync 脏 session 专用）。
 *
 * 全量 listSessions 要读遍整个源（opencode 千级 session、grok 千兆级尖峰），
 * 而一轮脏 session 通常是个位数；这里只 convert 命中的 id。
 * 每个源复用全量路径的同一个 convertXxxSession，保证 upsert 指纹/字段与全量一致。
 * 子 session 展开（kimi/workbuddy 的虚拟 subagent）与全量路径保持一致。
 */
export async function convertSessionsByIds(
  source: SourceId,
  ids: string[],
): Promise<UnifiedSessionInfo[]> {
  if (ids.length === 0) return [];
  const want = new Set(ids);
  const pick = <T extends { sessionId: string }>(items: T[]) => items.filter((s) => want.has(s.sessionId));

  switch (source) {
    case 'claude':
      return withConcurrencyLimit(pick(await listClaudeCodeSessions()), convertClaudeSession, 3);
    case 'codex':
      return withConcurrencyLimit(pick(await listCodexSessions()), convertCodexSession, 3);
    case 'zcode':
      return withConcurrencyLimit(pick(await listZcodeSessions()), convertZcodeSession, 3);
    case 'cursor':
      return withConcurrencyLimit(pick(await listCursorSessions()), convertCursorSession, 3);
    case 'pi': {
      // 增量 convert 只要 dirty id 的文件路径；listPiCodeSessions 不 peek 正文
      // （listPiSessionRefs 会给全部 1481 个文件各读 64KB，只为找 1 个脏 id —— 白给 600ms）
      const tList = Date.now();
      const allRefs = await listPiCodeSessions();
      syncDur('convert pi/list', Date.now() - tList, { all: allRefs.length, dirty: ids.length });
      const picked = pick(allRefs);
      const tConv = Date.now();
      const out = await withConcurrencyLimit(picked, convertPiSession, 3);
      syncDur('convert pi/convert', Date.now() - tConv, { picked: picked.length });
      return out;
    }
    case 'dsh':
      return withConcurrencyLimit(await getDshSessionItemsByIds(ids), convertDshSession, 3);
    case 'mmx':
      return withConcurrencyLimit(await getMmxSessionItemsByIds(ids), convertMmxSession, 3);
    case 'qoder': {
      const expanded = await withConcurrencyLimit(
        await getQoderSessionItemsByIds(ids),
        async (s) => {
          const results: UnifiedSessionInfo[] = [await convertQoderSession(s)];
          for (const meta of listQoderSubagents(s)) {
            results.push(await convertQoderSubagentSession(s, meta));
          }
          return results;
        },
        3,
      );
      return expanded.flat();
    }
    case 'workbuddy': {
      const expanded = await withConcurrencyLimit(
        pick(await listWorkbuddySessions()),
        async (s) => {
          const results: UnifiedSessionInfo[] = [await convertWorkbuddySession(s)];
          for (const meta of listWorkbuddySubagentsFromMainJsonl(s)) {
            results.push(await convertWorkbuddySubagentSession(s, meta));
          }
          return results;
        },
        3,
      );
      return expanded.flat();
    }
    case 'doubao': {
      const expanded = await withConcurrencyLimit(
        getDoubaoSessionRefsByIds(ids),
        async (ref) => {
          const items = [await convertDoubaoSession(ref)];
          for (const agent of ref.agents.filter((a) => a.role === 'sub')) {
            items.push(await convertDoubaoSubagentSession(ref, agent));
          }
          return items;
        },
        3,
      );
      return expanded.flat();
    }
    case 'opencode': {
      const tList = Date.now();
      // 第 6 参 skipLastUpdated：sync 只取 .list，跳过 v2 全表 ORDER BY 的 2s 查询
      const list = getOpencodeSessionList(undefined, undefined, true, undefined, ids, true);
      syncDur('convert opencode/query', Date.now() - tList, { dirty: ids.length, n: list.list.length });
      return list.list.map(mapOpencodeListItem);
    }
    case 'grok':
      return withConcurrencyLimit(await getGrokSessionItemsByIds(ids), convertGrokSession, 3);
    case 'antigravity':
      return withConcurrencyLimit(await getAntigravitySessionItemsByIds(ids), convertAntigravitySession, 3);
    case 'kimi': {
      const expanded = await withConcurrencyLimit(
        await getKimiSessionItemsByIds(ids),
        async (s) => {
          const results: UnifiedSessionInfo[] = [await convertKimiSession(s)];
          for (const meta of await listKimiSubagentsFromMainWire(s.sessionDir, s.sessionId)) {
            results.push(await convertKimiSubagentSession(s, meta));
          }
          return results;
        },
        3,
      );
      return expanded.flat();
    }
    default: {
      const never: never = source;
      throw new Error(`convertSessionsByIds: 未支持的 source ${String(never)}`);
    }
  }
}

/**
 * 获取 Session 详情
 */
export async function getSessionDetail(
  options: GetSessionDetailOptions
): Promise<UnifiedSessionDetail | null> {
  const { sessionId, source } = options;

  if (source === 'claude') {
    // 对于 Claude Code，需要先找到对应的 session 以获取 project 信息
    const sessions = await listClaudeCodeSessions();
    const session = sessions.find(s => s.sessionId === sessionId);

    if (!session) {
      return null;
    }

    return getClaudeSessionDetail(sessionId, session.project);
  } else if (source === 'kimi') {
    return getKimiSessionDetail(sessionId, '');
  } else if (source === 'grok') {
    return getGrokSessionDetail(sessionId);
  } else if (source === 'codex') {
    return getCodexSessionDetail(sessionId);
  } else if (source === 'zcode') {
    return getZcodeSessionDetail(sessionId);
  } else if (source === 'workbuddy') {
    return getWorkbuddySessionDetail(sessionId);
  } else if (source === 'cursor') {
    return getCursorSessionDetail(sessionId);
  } else if (source === 'pi') {
    return getPiSessionDetail(sessionId);
  } else if (source === 'dsh') {
    return getDshSessionDetail(sessionId);
  } else if (source === 'mmx') {
    return getMmxSessionDetail(sessionId);
  } else if (source === 'qoder') {
    return getQoderSessionDetail(sessionId);
  } else if (source === 'doubao') {
    return getDoubaoSessionDetail(sessionId);
  } else if (source === 'antigravity') {
    return getAntigravitySessionDetail(sessionId);
  } else {
    // OpenCode 直接透传
    const detail = getOpencodeSessionDetail(sessionId);
    if (!detail) {
      console.warn(`[ai-coding-stats] OpenCode session not found: ${sessionId}`);
      return null;
    }

    // OpenCode 的 tokens.output 不含 reasoning，显式并入计费输出以对齐 list / usage_by_day / opencode.ts 口径
    const pricingInputs = detail.messages
      .filter((m) => m.info?.modelID || m.info?.model?.modelID)
      .map((m) => ({
        providerID: m.info.providerID || m.info.model?.providerID,
        modelID: (m.info.modelID || m.info.model?.modelID)!,
        tokens: {
          input: m.info.tokens?.input || 0,
          output: (m.info.tokens?.output || 0) + (m.info.tokens?.reasoning || 0),
          cacheRead: m.info.tokens?.cache?.read || 0,
          cacheWrite: m.info.tokens?.cache?.write || 0,
          total: m.info.tokens?.total,
        },
        timestamp: m.info.time?.created || undefined,
      }));
    const pricing = calculateSessionPricing(pricingInputs);
    return {
      ...detail,
      info: {
        ...detail.info,
        source: 'opencode',
        pricing,
        ...thinkingEffortFields(detail.messages),
        session_status: detail.info.session_status ?? checkSessionStatus(detail.messages),
      },
      pricing,
    };
  }
}

// ==================== 导出 Schema ====================

export {
  OpenCodeSessionInfoSchema,
  OpenCodeMessageSchema,
  OpenCodeSessionExportSchema,
};

/**
 * 预热 source 侧 list 缓存并声明长 TTL (grok/kimi 有进程内 list TTL 缓存, 其余 source no-op)。
 * 批量 detail 扫描入口 (skill-reads/tool-calls --build、perf --all) 应先调用,
 * 避免 TTL 过期重扫的 ~800ms 尖刺被打进某个 session 的 detail 计时。
 */
export async function warmSourceListCache(source: string, ttlMs = 60_000): Promise<void> {
  if (source === 'grok' || source === 'all') await listGrokCodeSessions({ fresh: true, ttlMs });
  if (source === 'kimi' || source === 'all') await listKimiCodeSessions({ fresh: true, ttlMs });
}

// Re-export types
export type {
  UnifiedSessionInfo,
  UnifiedSessionDetail,
  ListSessionsOptions,
  ListSessionsResult,
  GetSessionDetailOptions,
} from './types';
