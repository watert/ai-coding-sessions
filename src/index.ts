/**
 * Node 主入口：sources list/detail + store 缓存 + pricing hooks
 * 同构层请用 `ai-coding-sessions/core`
 */

export * from './pricing';

export * from './lib/sqlite';
export * from './lib/jsonl-cache';
export * from './lib/date-utils';
export * from './lib/timing-stats';

export * from './sources/types';
export * from './sources/utils';
export * from './sources/usage-by-day';
export * from './sources/bash-signals';
export * from './sources/deliverable-signals';
export * from './sources/tool-error-soft';
export * from './sources/advisor-details';

export * from './sources/claude-code';
export * from './sources/claude-main-chain';
export * from './sources/codex-code';
export * from './sources/grok-code';
export * from './sources/kimi-code';
export * from './sources/zcode-code';
export * from './sources/workbuddy-code';
export * from './sources/cursor-code';
export * from './sources/cursor-agent-host';
export * from './sources/cursor-billing';
export * from './sources/pi-code';
export * from './sources/dsh-code';
export * from './sources/mmx-code';
export * from './sources/qoder-code';
export * from './sources/doubao-code';
export * from './sources/antigravity-code';
export * from './sources/opencode';

export * from './sources/claude-source';
export * from './sources/codex-source';
export * from './sources/grok-source';
export * from './sources/kimi-source';
export * from './sources/zcode-source';
export * from './sources/workbuddy-source';
export * from './sources/cursor-source';
export * from './sources/pi-source';
export * from './sources/dsh-source';
export * from './sources/mmx-source';
export * from './sources/qoder-source';
export * from './sources/doubao-source';
export * from './sources/antigravity-source';

export {
  initAiCodingStats,
  closeAiCodingStats,
  getSessionDetail as getSessionDetailLive,
  OpenCodeSessionInfoSchema,
  OpenCodeMessageSchema,
  OpenCodeSessionExportSchema,
} from './sources/index';

export {
  configureUserPromptFilter,
  hasUserPromptFilter,
  hasSessionKindRules,
  matchUserPromptFilter,
  matchSessionKindRule,
  isHumanRootSession,
  classifySessionKind,
  applyUserPromptFilterToSession,
  applyUserPromptFilterToDetail,
  isSyntheticUserMessage,
  type BuiltinSessionKind,
  type SessionKind,
  type SessionKindRule,
  type UserPromptFilterRule,
  type UserPromptFilterConfig,
  type UserPromptFilterHit,
} from './core/user-prompt-filter';

import {
  listSessions as listSessionsLiveFn,
  convertSessionsByIds as convertSessionsByIdsLiveFn,
  getSessionDetail as getSessionDetailLiveFn,
} from './sources/index';
import type {
  GetSessionDetailOptions,
  ListSessionsOptions,
  ListSessionsResult,
  UnifiedSessionDetail,
  UnifiedSessionInfo,
} from './sources/types';
import type { SourceId } from './store/schema';
import { overlaySessionDetail } from './store/session-title';
import { initStoreDb, isStoreDbReady } from './store/db';
import {
  applyUserPromptFilterToDetail,
  applyUserPromptFilterToSession,
} from './core/user-prompt-filter';

/** 去掉 sync 内部字段（完整 prompts 只用于落 prompts 表，不进 live API 返回） */
function stripInternalPromptFields(s: UnifiedSessionInfo): UnifiedSessionInfo {
  if (!('allUserParts' in s)) return s;
  const { allUserParts: _a, ...rest } = s as UnifiedSessionInfo & { allUserParts?: unknown };
  return rest as UnifiedSessionInfo;
}

/** live list：套用宿主配置的 user prompt 过滤（sync 走 sources 原函数，缓存存原文） */
export async function listSessions(options?: ListSessionsOptions): Promise<ListSessionsResult> {
  const result = await listSessionsLiveFn(options);
  return {
    ...result,
    sessions: result.sessions.map((s) =>
      applyUserPromptFilterToSession(stripInternalPromptFields(s)),
    ),
  };
}

/** 按 id 增量 convert：同样套用过滤（宿主调用时与 listSessions 同口径） */
export async function convertSessionsByIds(
  source: SourceId,
  ids: string[],
): Promise<UnifiedSessionInfo[]> {
  const sessions = await convertSessionsByIdsLiveFn(source, ids);
  return sessions.map((s) =>
    applyUserPromptFilterToSession(stripInternalPromptFields(s)),
  );
}

/** live detail + 缓存 custom_title overlay + user prompt 过滤（显式 init，避免误开默认库） */
export async function getSessionDetail(
  options: GetSessionDetailOptions,
): Promise<UnifiedSessionDetail | null> {
  const detail = await getSessionDetailLiveFn(options);
  if (!detail) return null;
  let out = detail;
  if (!isStoreDbReady()) {
    try {
      await initStoreDb();
    } catch {
      return applyUserPromptFilterToDetail(out);
    }
  }
  out = await overlaySessionDetail(out);
  return applyUserPromptFilterToDetail(out);
}

// M3 store：sync / queryCached / meta / listRefs
export {
  SCHEMA_VERSION,
  ALL_SOURCES,
  isSourceId,
  resolveStorePaths,
  initStoreDb,
  closeStoreDb,
  getStoreDb,
  getStorePaths,
  loadMeta,
  saveMeta,
  emptyMeta,
  listRefs,
  listRefsDetailed,
  syncSessions,
  reconcileSessions,
  sweepOrphans,
  computeOrphanIds,
  shouldSweepOrphans,
  ORPHAN_SWEEP_INTERVAL_MS,
  FULL_ORPHAN_SWEEP_INTERVAL_MS,
  IN_PROGRESS_SWEEP_WINDOW_MS,
  ensureFresh,
  setSyncLogger,
  queryCached,
  getCachedSession,
  getSessionPrompts,
  queryUsageByDay,
  upsertSession,
  markOrphans,
  countStats,
  contentFingerprint,
  extractUsageByModel,
  extractPrompts,
  stripPricingForPayload,
  buildTraceSteps,
  buildTurnIndex,
  shapeDetailMessages,
  summarizeTraceTools,
  summarizeTraceTurns,
  collectToolErrors,
  formatTraceMarkdown,
  formatTraceJsonl,
  inferTraceFormat,
  extractStepTiming,
  summarizeSessionTimingFromMessages,
  // L1 骨架
  buildL1Rounds,
  parseTurnSelector,
  formatL1RoundsMarkdown,
  sanitizeL1Text,
  compactL1ToolInput,
  computeCliStats,
  clipSessionToDateRange,
  clipSessionsToDateRange,
  isRootSession,
  toDayKey,
  // P0 handoff / resolve
  buildHandoff,
  buildHandoffNextCommands,
  formatHandoffMarkdown,
  resolveSessionRef,
  filterSessionsByCwd,
  matchesCwd,
  normalizeCwd,
  sessionIdFromPath,
  sessionPathCandidates,
  isWeakTitle,
  normalizeCustomTitle,
  overlaySessionFields,
  getCustomTitle,
  applyCustomTitle,
  applyCustomTitles,
  overlaySessionDetail,
  setSessionTitle,
  isStoreDbReady,
  // failures：API 异常 + Tool Call Fail 查询
  collectSessionFailures,
  collectFailureEvents,
  dailyTopFailedTools,
  aggregateSourceModelTool,
  wrapBashBreakdown,
  resolveFailureWindow,
  // skill-read 抽取与物化
  extractSkillReads,
  replaceSkillReads,
  getSkillReads,
  getSkillReadsBuiltAt,
  querySkillReads,
} from './store';

export type {
  SourceId,
  UsageByModelEntry,
  SessionPromptRow,
  CachedSessionRow,
  StorePaths,
  StoreMeta,
  SourceSyncMeta,
  SessionRef,
  ListRefsOptions,
  SyncOptions,
  SyncResult,
  SyncSourceResult,
  QueryCachedOptions,
  TitleReviewEntry,
  TitleReviewOptions,
  TraceBuildOptions,
  TraceStep,
  TraceTurn,
  TraceToolRow,
  ToolErrorRow,
  StepTiming,
  DetailShapeOptions,
  CollectToolErrorsOptions,
  TraceExportMeta,
  TraceExportFormat,
  L1Round,
  L1RoundItem,
  L1ToolEvent,
  L1ToolDisplay,
  BuildL1Options,
  FormatL1MarkdownOptions,
  CliStatsResult,
  StatsTokenBucket,
  StatsQuality,
  ModelStatRow,
  ToolFailSnapshot,
  ToolFailTopSession,
  ComputeCliStatsOptions,
  SessionHandoff,
  HandoffWarning,
  BuildHandoffOptions,
  ResolveResult,
  ResolveMatchKind,
  SetSessionTitleResult,
  // failures 类型（宿主薄适配 #11 T5）
  FailureEvent,
  FailureKind,
  FailureSource,
  FailureCollectOptions,
  FailureAnalyzeResult,
  SkillReadEvent,
  SkillReadsRecord,
} from './store';
