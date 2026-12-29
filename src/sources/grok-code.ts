/**
 * Grok Build CLI 本地数据访问服务
 * 读取 ~/.grok/sessions/<encoded-cwd>/<session-uuid>/ 下的:
 *   summary.json + chat_history.jsonl + compaction/ + compaction_checkpoints/ (compact 前原始消息)
 * 参考 Kimi Code 集成方式 (issues/2)
 *
 * compact 数据还原: chat_history.jsonl compact 后旧消息被替换为续写摘要, pre-compact 得从旁路捞回。
 * CLI 换过两种落盘（见 grok-compact-segment.ts）, listGrokCodeMessages 按可用的一种自动合并:
 * - 旧版 (≤ 2026-09-29): compaction_requests/<uuid>.json 的 chat_history（完整 wire entries）
 * - 新版 (≥ 2026-09-30): compaction/segment_NNN.md 的 markdown 转录 + updates.jsonl 的 tool_call 回填
 *
 * TODO(issue #16): grok-build@3af4d5d3 (2026-07-21) 起 updates.jsonl 的 turn_completed
 * 携带真实 PromptUsage（input/output/cache/reasoning/costUsdTicks）。优先 tryReadGrokRealUsage；
 * 旧 session 无 usage 时回落 context 快照估算。探测脚本: scripts/bash/probe-grok-usage-format.ts
 *
 * 数据通路:
 * - 真实: params.update.sessionUpdate=turn_completed → params.update.usage
 * - 估算: params._meta.totalTokens 上下文窗口快照 + GROK_CONTEXT_TOKEN_SPLIT_PCT
 * - TTFT: events.jsonl `loop_started` → `first_token`（勿用 updates coalesced thought 时间戳）
 */

import { readJsonlCached, readJsonlCachedAsync } from '../lib/jsonl-cache';
import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { resolveDataRoot, resolveHomeDir } from '../lib/home-paths';
import { parseGrokSegmentMarkdown, type GrokSegmentTurn } from './grok-compact-segment';
import { normalizeThinkingEffort } from '../core';
import type { UserQueueOrigin } from './types';

/** Grok sessions 根：GROK_HOME → ~/.grok/sessions（env 可指 ~/.grok 或 sessions 目录） */
export function resolveGrokSessionsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const home = resolveHomeDir(env);
  const normalize = (p: string) => {
    const abs = path.resolve(p);
    if (path.basename(abs) === 'sessions') return abs;
    const nested = path.join(abs, 'sessions');
    return nested;
  };
  return resolveDataRoot({
    envValue: env.GROK_HOME || env.GROK_SESSIONS_DIR,
    defaults: [path.join(home, '.grok', 'sessions')],
    normalize,
    isOk: (p) => {
      try {
        return fs.existsSync(p);
      } catch {
        return false;
      }
    },
  });
}

/** 每次 re-resolve，便于 GROK_HOME / GROK_SESSIONS_DIR / 测试注入 */
function grokSessionsRoot(): string {
  return resolveGrokSessionsRoot();
}

/**
 * 无分项用量时，按上下文总量拆成 cache / input / output 预估（百分比）。
 * 仅作旧 session / 无 turn_completed.usage 时的 fallback。
 */
export const GROK_CONTEXT_TOKEN_SPLIT_PCT = {
  cacheRead: 95,
  input: 4.2,
  output: 0.8,
} as const;

/** grok-build cost_usd_ticks：1 tick = 1e-10 USD */
export const GROK_COST_USD_TICK = 1e-10;

export function ticksToUsd(ticks: number | undefined | null): number | null {
  if (ticks == null || !Number.isFinite(ticks)) return null;
  return ticks * GROK_COST_USD_TICK;
}

/**
 * 归一化 Grok model id（chat_history / turn_completed.modelUsage / summary.current_model_id）
 * - wire 常用 `grok-4.5-build`，计价表与 summary 为 `grok-4.5` → 剥掉版本后的 `-build` 后缀
 * - 单独的 `grok-build` 是旧产品名，保留（勿当成 4.5）
 * - 禁止用 `grok-build` 做缺省猜测
 */
export function normalizeGrokModelId(
  raw?: string | null,
  fallback?: string | null,
): string | undefined {
  const pick = (v?: string | null) => {
    const s = (v || '').trim();
    return s || undefined;
  };
  const id = pick(raw) || pick(fallback);
  if (!id) return undefined;
  // grok-4.5-build / grok-3-build → grok-4.5 / grok-3
  const versionBuild = id.match(/^(grok-\d+(?:\.\d+)?)-build$/i);
  if (versionBuild) return versionBuild[1];
  return id;
}

/**
 * 将 context window 快照总量按经验比例拆为 cache / input / output。
 * 仅 fallback；有真实 usage 时不要走这里。
 */
export function splitGrokContextTokens(total: number): {
  total: number;
  cacheRead: number;
  input: number;
  output: number;
  reasoning: number;
} {
  if (total <= 0) {
    return { total: 0, cacheRead: 0, input: 0, output: 0, reasoning: 0 };
  }
  const { cacheRead: cPct, input: iPct, output: oPct } = GROK_CONTEXT_TOKEN_SPLIT_PCT;
  const sum = cPct + iPct + oPct;
  const cacheRead = Math.round((total * cPct) / sum);
  const input = Math.round((total * iPct) / sum);
  const output = Math.max(0, total - cacheRead - input);
  return { total, cacheRead, input, output, reasoning: 0 };
}

// ==================== 类型 ====================

export type GrokSubagentMeta = {
  parentId: string;
  childSessionId: string;
  tokensUsed?: number;
  toolCalls?: number;
  turns?: number;
  durationMs?: number;
};

export type GrokSessionItem = {
  sessionId: string;
  sessionDir: string;
  workDir: string; // cwd
  title: string;
  createdAt: number;
  updatedAt: number;
  numMessages?: number;
  numChatMessages?: number;
  modelId?: string;
  /** summary.reasoning_effort（session 级；chat_history 每条也会冗余落） */
  reasoningEffort?: string;
  parentId?: string;
  subagentMeta?: GrokSubagentMeta;
  /** 该 session 作为 parent 时，其直接 subagent 的元数据 */
  subagentChildren?: GrokSubagentMeta[];
};

export type GrokMessagePart =
  // compact summary 等合成文本块会带 state: 'done'
  | { type: 'text'; text: string; state?: 'done' | 'pending' }
  | { type: 'reasoning'; text: string; state?: 'done' | 'pending' };

/** turn_completed.usage / modelUsage 单项（camelCase，与 grok-build wire 一致） */
export type GrokPromptUsageModel = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedReadTokens: number;
  reasoningTokens: number;
  modelCalls: number;
  apiDurationMs: number;
  costUsdTicks?: number;
};

/** 单次 turn_completed 的 usage */
export type GrokTurnRealUsage = GrokPromptUsageModel & {
  promptId?: string;
  stopReason?: string;
  timestamp?: number;
  numTurns?: number;
  modelUsage: Record<string, GrokPromptUsageModel>;
};

/**
 * session 级真实用量（多 turn 累加）。
 * input = wire.inputTokens - cachedRead（与 claude/kimi 的 non-cache input 对齐）
 */
export type GrokRealUsage = {
  source: 'real';
  input: number;
  output: number;
  total: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  modelCalls: number;
  apiDurationMs: number;
  /** 有 ticks 时优先用；否则 null，由定价表估算 */
  costUsd: number | null;
  costUsdTicks: number | null;
  turnCount: number;
  modelUsage: Record<string, GrokPromptUsageModel>;
  turns: GrokTurnRealUsage[];
  /**
   * 实测 TTFT（每次模型调用一条）：events.jsonl `loop_started` → `first_token`。
   * 不要用 updates 里 coalesced thought 的 agentTimestampMs - streamStartMs，
   * 那是思考结束时刻（整段 thought 合成一条），会把 ttft 抬成 thinking duration。
   */
  ttftMsList?: number[];
};

export type GrokMessageItem = {
  uuid: string;
  sessionId: string;
  role: 'user' | 'assistant';
  timestamp: number;
  /** 墙钟结束时间（assistant step 完成；无则与 timestamp 相同） */
  completedAt?: number;
  /** 时间戳来源：wall=updates 墙钟；synthetic=线性/序号合成 */
  timeSource?: 'wall' | 'synthetic';
  text: string;
  thinking?: string;
  toolCalls: Array<{
    toolCallId: string;
    name: string;
    args: Record<string, unknown>;
    result?: unknown;
    /** updates tool_call_update.status（failed 优先）或 chat_history tool_result → completed；soft fail 会降为 completed */
    status?: string;
    /** 失败分类（含 soft，便于聚合） */
    errorKind?: GrokToolErrorKind;
    errorSeverity?: GrokToolErrorSeverity;
    /** tool 墙钟 start/end（updates agentTimestampMs） */
    startMs?: number;
    endMs?: number;
    /** tool 执行跨度：首次 tool_call → 最后一次 tool_call_update（任意 status，ms）；end 缺失=该 tool 无 update */
    toolSpan?: { start: number; end?: number };
  }>;
  model?: string;
  /** reasoning effort（chat_history 顶层 reasoning_effort，或 summary 兜底） */
  thinkingEffort?: string;
  parentID?: string;
  parts?: GrokMessagePart[];
  /** context compact 合成消息（对齐 Kimi [Context Compacted]） */
  compaction?: boolean;
  /** 运行中插入：insert=while working；interrupt=prior_turn_interrupt mid_turn_abort */
  origin?: UserQueueOrigin;
  /** 合成终态：updates 最后一条 retry_state 已失败 / 重试中途死掉 */
  error?: { name: string; message: string };
  /**
   * 来自 updates.jsonl 的该 assistant 步骤对应时刻的 totalTokens（上下文窗口快照）。
   * 不是真实计费 token，仅反映该步骤发生时模型上下文的大小，用于 UI 展示与 session 总用量估算。
   */
  contextTokens?: number;
  /**
   * 若该步骤能挂上 turn_completed.usage（当前仅 session 聚合有可靠数据），
   * 则带真实分项；否则 undefined，走 context 估算。
   */
  realUsage?: {
    input: number;
    output: number;
    cached: number;
    reasoning: number;
    costUsdTicks?: number;
    /** 多步均分整轮 usage 时置 true（单步精确归因不写） */
    prorated?: boolean;
  };
};

/** updates.jsonl 推导的墙钟事件（避免 chat_history +1ms 假序） */
export type GrokWallClockEvents = {
  userStarts: number[];
  turnEnds: number[];
  /** 每个 model step 的首个 tool_call / agent_message 时间 */
  assistantStarts: number[];
  toolTimes: Map<string, { start: number; end?: number }>;
  /** tool 执行跨度（首次 tool_call → 最后一次 tool_call_update，任意 status）；与 toolTimes 的终态 end 区分 */
  toolSpans: Map<string, { start: number; end?: number }>;
};

/** compact 记录来源：`compaction_requests` = 旧版 wire 原始 chat_history；`segment_md` = 新版 markdown 转录 */
export type GrokCompactionRecordSource = 'compaction_requests' | 'segment_md';

/** compact 元数据（用于 meta + 详情缝合点消息） */
export type GrokCompactionRecord = {
  requestId: string;
  createdAt: string;
  createdAtMs: number;
  trigger?: string;
  model?: string;
  summary?: string;
  error?: string | null;
  entries: any[];
  /** 决定 merge 策略：旧版 entries 需剔 system/compaction prompt 并「续写摘要后追加」，新版按段序直拼 */
  source: GrokCompactionRecordSource;
  /** segment_NNN 的序号（仅 segment_md） */
  index?: number;
};

export type GrokCompactionMeta = {
  compact_count: number;
  time_compacting?: number;
  tokensBefore?: number;
  records: GrokCompactionRecord[];
};

/**
 * updates.jsonl 中 params._meta.totalTokens 的快照聚合。
 * 无真实 usage 时的 fallback；有 tryReadGrokRealUsage 时 session total 不依赖此。
 */
export type GrokTurnTokenSnapshot = {
  turnStartMs: number;
  promptId?: string;
  minTotalTokens: number;
  maxTotalTokens: number;
  /** 该 turn 内按时间顺序的所有 totalTokens 快照，用于给中间 assistant 步骤挂 context */
  snapshots?: number[];
};

/**
 * Grok 会话 token 估算结果（context 快照路径）。
 * hasGranularUsage 在存在 turn_completed.usage 时为 true。
 */
export type GrokSessionTokenEstimate = {
  hasGranularUsage: boolean;
  finalContextTokens: number;
  turns: GrokTurnTokenSnapshot[];
};

/**
 * 列表/详情会话总用量估算：各 assistant 步骤 context 快照之和。
 * 这是“各步骤发生时上下文大小”的累加，不是 xAI 的真实计费 token；仅用于在没有真实 usage 时
 * 让 session total 与每个步骤的 token 展示保持数量级一致。
 */
export function grokSumAssistantContextTokens(messages: GrokMessageItem[]): number {
  return messages
    .filter((m) => m.role === 'assistant')
    .reduce((sum, m) => sum + (m.contextTokens ?? 0), 0);
}

// ==================== 工具函数 ====================

/** 由 sessionId + jsonl 行号生成稳定 message id，避免每次请求 randomUUID */
function grokStableMessageId(sessionId: string, lineIndex: number): string {
  const h = createHash('sha256').update(`${sessionId}:${lineIndex}`).digest('hex').slice(0, 32);
  return `grok-${h}`;
}

function findSessionDirById(sessionId: string): string | null {
  if (!fs.existsSync(grokSessionsRoot())) return null;
  try {
    const projDirs = fs.readdirSync(grokSessionsRoot()).filter(d => !d.startsWith('.') && !d.endsWith('.sqlite'));
    for (const proj of projDirs) {
      const cand = path.join(grokSessionsRoot(), proj, sessionId);
      const sum = path.join(cand, 'summary.json');
      if (fs.existsSync(sum)) return cand;
    }
  } catch {}
  return null;
}

function parseSummary(p: string): any | null {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch {
    return null;
  }
}

/**
 * 扫描所有 Grok session 的 updates.jsonl，提取 subagent 元数据。
 * Grok subagent 的 parent 关系与真实用量（subagent_finished.tokens_used）
 * 都只记录在 parent session 的 updates.jsonl 里。
 */
function scanGrokSubagentMetaMap(): Promise<Map<string, GrokSubagentMeta>> {
  return scanGrokSubagentRelations().then(r => r.metaByChild);
}

/**
 * 扫描所有 Grok session 的 updates.jsonl，提取 subagent 的 parent/children 关系。
 * 返回按 childId 索引的 meta 映射，以及按 parentId 索引的子 agent 列表。
 */
export async function scanGrokSubagentRelations(): Promise<{
  metaByChild: Map<string, GrokSubagentMeta>;
  childrenByParent: Map<string, GrokSubagentMeta[]>;
}> {
  const metaByChild = new Map<string, GrokSubagentMeta>();
  const childrenByParent = new Map<string, GrokSubagentMeta[]>();
  if (!fs.existsSync(grokSessionsRoot())) return { metaByChild, childrenByParent };

  let projDirs: string[] = [];
  try {
    projDirs = fs.readdirSync(grokSessionsRoot()).filter((d) => {
      const full = path.join(grokSessionsRoot(), d);
      return fs.statSync(full).isDirectory() && !d.endsWith('.sqlite');
    });
  } catch {
    return { metaByChild, childrenByParent };
  }

  // 先收集全部 updates.jsonl 路径, 再并发异步读取 (IO 交错, mtime 缓存与 convert 复用)
  const updatesPaths: string[] = [];
  for (const projEnc of projDirs) {
    const projDir = path.join(grokSessionsRoot(), projEnc);
    let sessIds: string[] = [];
    try {
      sessIds = fs.readdirSync(projDir).filter((d) => {
        const full = path.join(projDir, d);
        return fs.statSync(full).isDirectory();
      });
    } catch { continue; }
    for (const sid of sessIds) {
      updatesPaths.push(path.join(projDir, sid, 'updates.jsonl'));
    }
  }

  const allRows = await Promise.all(updatesPaths.map(p => readJsonlCachedAsync(p)));
  for (const rows of allRows) {
    if (!rows) continue;
    try {
      for (const row of rows) {
        const update = row?.params?.update;
        if (!isGrokSessionUpdateMethod(row?.method)) continue;
        const childId = update?.child_session_id || update?.subagent_id;
        if (!childId) continue;

        if (update?.sessionUpdate === 'subagent_spawned') {
          const parentId = update?.parent_session_id;
          if (parentId && childId !== parentId) {
            const existing = metaByChild.get(childId);
            metaByChild.set(childId, {
              ...existing,
              parentId,
              childSessionId: childId,
            });
          }
        } else if (update?.sessionUpdate === 'subagent_finished') {
          const meta: Partial<GrokSubagentMeta> = metaByChild.get(childId) || {
            parentId: update?.parent_session_id,
            childSessionId: childId,
          };
          meta.childSessionId = childId;
          meta.tokensUsed = typeof update?.tokens_used === 'number' ? update.tokens_used : meta.tokensUsed;
          meta.toolCalls = typeof update?.tool_calls === 'number' ? update.tool_calls : meta.toolCalls;
          meta.turns = typeof update?.turns === 'number' ? update.turns : meta.turns;
          meta.durationMs = typeof update?.duration_ms === 'number' ? update.duration_ms : meta.durationMs;
          if (meta.parentId) {
            const final = meta as GrokSubagentMeta;
            metaByChild.set(childId, final);
            const siblings = childrenByParent.get(final.parentId) || [];
            // 同一 subagent 可能 finish 多次，去重保留最新
            const idx = siblings.findIndex((s) => s.childSessionId === childId);
            if (idx >= 0) siblings[idx] = final;
            else siblings.push(final);
            childrenByParent.set(final.parentId, siblings);
          }
        }
      }
    } catch { /* ignore single file errors */ }
  }

  return { metaByChild, childrenByParent };
}

// ==================== Session 列表 ====================

/**
 * list 结果进程内 TTL 缓存: 全量扫描 (subagent relations + 逐 session summary)
 * 本机规模可达数秒 (768 session / 2GB+ updates)。detail 走 getGrokSessionItemsByIds，
 * 不经此缓存。TTL 归属缓存条目 (写入时声明): 默认 3s,
 * 批量扫描入口可 warm 更长 ttlMs (fresh: true 强制重扫); sync 脏检测走 listRefs 不受影响。
 */
const GROK_LIST_TTL_MS = 3000;
let grokListCache: { at: number; ttl: number; root: string; sessions: GrokSessionItem[] } | null = null;

export async function listGrokCodeSessions(opts?: { fresh?: boolean; ttlMs?: number }): Promise<GrokSessionItem[]> {
  const root = grokSessionsRoot();
  const cached = grokListCache;
  if (!opts?.fresh && cached?.root === root && Date.now() - cached.at < cached.ttl) {
    return cached.sessions;
  }
  if (!fs.existsSync(root)) return [];

  // 提前扫描所有 session 的 updates.jsonl，建立 subagent 元数据映射
  const { metaByChild, childrenByParent } = await scanGrokSubagentRelations();

  const sessions: GrokSessionItem[] = [];
  let projDirs: string[] = [];
  try {
    projDirs = fs.readdirSync(grokSessionsRoot()).filter((d) => {
      const full = path.join(grokSessionsRoot(), d);
      return fs.statSync(full).isDirectory() && !d.endsWith('.sqlite');
    });
  } catch {
    return [];
  }

  for (const projEnc of projDirs) {
    const projDir = path.join(grokSessionsRoot(), projEnc);
    let sessIds: string[] = [];
    try {
      sessIds = fs.readdirSync(projDir).filter((d) => {
        const full = path.join(projDir, d);
        return fs.statSync(full).isDirectory();
      });
    } catch { continue; }

    for (const sid of sessIds) {
      const sumPath = path.join(projDir, sid, 'summary.json');
      const sum = parseSummary(sumPath);
      if (!sum || !sum.info || !sum.info.id) continue;

      const cwd = sum.info.cwd || decodeURIComponent(projEnc);
      const title = sum.generated_title || sum.session_summary || 'Untitled';
      const created = sum.created_at ? new Date(sum.created_at).getTime() : 0;
      // Grok CLI 会持续刷新 updated_at（可能是心跳/空闲状态），用 last_active_at 更准确
      const updated = sum.last_active_at
        ? new Date(sum.last_active_at).getTime()
        : (sum.updated_at ? new Date(sum.updated_at).getTime() : created);

      const sessionId = sum.info.id;
      const subagentMeta = metaByChild.get(sessionId);
      sessions.push({
        sessionId,
        sessionDir: path.join(projDir, sid),
        workDir: cwd,
        title: title || 'Untitled',
        createdAt: created,
        updatedAt: updated,
        numMessages: sum.num_messages,
        numChatMessages: sum.num_chat_messages,
        modelId: sum.current_model_id,
        reasoningEffort: sum.reasoning_effort,
        parentId: subagentMeta?.parentId,
        subagentMeta,
        subagentChildren: childrenByParent.get(sessionId),
      });
    }
  }

  return (grokListCache = { at: Date.now(), ttl: opts?.ttlMs ?? GROK_LIST_TTL_MS, root, sessions }).sessions.sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * listRefs 用：只扫目录 + 活动文件 mtime:size，不读 updates 内容、不解析 subagent。
 * dirty_mark 优先 updates.jsonl（真实 turn 写入），避免 summary last_active 心跳刷脏。
 */
export type GrokSessionRef = {
  sessionId: string;
  sessionDir: string;
  dirtyMark: string;
  updatedAt: number;
};

function fileMtimeSizeMark(filePath: string): { mark: string; mtime: number } | null {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return null;
    const mtime = Math.floor(st.mtimeMs);
    return { mark: `${mtime}:${st.size}`, mtime };
  } catch {
    return null;
  }
}

/** 活动脏标记：updates → chat_history → summary（后两者仅兜底） */
export function grokActivityDirtyMark(sessionDir: string): { mark: string; mtime: number } {
  const updates = fileMtimeSizeMark(path.join(sessionDir, 'updates.jsonl'));
  if (updates) return updates;
  const chat = fileMtimeSizeMark(path.join(sessionDir, 'chat_history.jsonl'));
  if (chat) return chat;
  const sum = fileMtimeSizeMark(path.join(sessionDir, 'summary.json'));
  if (sum) return sum;
  return { mark: '0:0', mtime: 0 };
}

function walkGrokSessionDirs(): Array<{ sessionId: string; sessionDir: string; projEnc: string }> {
  const out: Array<{ sessionId: string; sessionDir: string; projEnc: string }> = [];
  if (!fs.existsSync(grokSessionsRoot())) return out;
  let projDirs: string[] = [];
  try {
    projDirs = fs.readdirSync(grokSessionsRoot()).filter((d) => {
      const full = path.join(grokSessionsRoot(), d);
      return fs.statSync(full).isDirectory() && !d.endsWith('.sqlite');
    });
  } catch {
    return out;
  }
  for (const projEnc of projDirs) {
    const projDir = path.join(grokSessionsRoot(), projEnc);
    let sessIds: string[] = [];
    try {
      sessIds = fs.readdirSync(projDir).filter((d) => {
        const full = path.join(projDir, d);
        return fs.statSync(full).isDirectory();
      });
    } catch {
      continue;
    }
    for (const sid of sessIds) {
      const sessionDir = path.join(projDir, sid);
      if (!fs.existsSync(path.join(sessionDir, 'summary.json'))) continue;
      out.push({ sessionId: sid, sessionDir, projEnc });
    }
  }
  return out;
}

export async function listGrokSessionRefs(): Promise<GrokSessionRef[]> {
  const refs: GrokSessionRef[] = [];
  for (const { sessionId, sessionDir } of walkGrokSessionDirs()) {
    const { mark, mtime } = grokActivityDirtyMark(sessionDir);
    refs.push({
      sessionId,
      sessionDir,
      dirtyMark: mark,
      updatedAt: mtime,
    });
  }
  return refs;
}

/** parent/subagents/<child>/meta.json → GrokSubagentMeta（child 自己的 updates 没有 spawn 事件） */
function parseGrokSubagentSidecar(metaPath: string, fallbackParentId: string): GrokSubagentMeta | null {
  try {
    const raw = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
    const parentId = raw?.parent_session_id || fallbackParentId;
    const childSessionId = raw?.child_session_id || raw?.subagent_id;
    if (!parentId || !childSessionId || parentId === childSessionId) return null;
    return {
      parentId,
      childSessionId,
      tokensUsed: typeof raw.tokens_used === 'number' ? raw.tokens_used : undefined,
      toolCalls: typeof raw.tool_calls === 'number' ? raw.tool_calls : undefined,
      turns: typeof raw.turns === 'number' ? raw.turns : undefined,
      durationMs: typeof raw.duration_ms === 'number' ? raw.duration_ms : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * 按 childId 在各 session 的 subagents/ sidecar 里找 parent 元数据。
 * 只读 meta.json，不碰 updates.jsonl。
 */
function lookupGrokSubagentSidecars(
  childIds: Set<string>,
  walked: Array<{ sessionId: string; sessionDir: string }>,
): Map<string, GrokSubagentMeta> {
  const found = new Map<string, GrokSubagentMeta>();
  if (!childIds.size) return found;
  for (const { sessionId, sessionDir } of walked) {
    const subRoot = path.join(sessionDir, 'subagents');
    if (!fs.existsSync(subRoot)) continue;
    let names: string[] = [];
    try {
      names = fs.readdirSync(subRoot);
    } catch {
      continue;
    }
    for (const childId of names) {
      if (!childIds.has(childId) || found.has(childId)) continue;
      const meta = parseGrokSubagentSidecar(
        path.join(subRoot, childId, 'meta.json'),
        sessionId,
      );
      if (meta) found.set(childId, meta);
      if (found.size === childIds.size) return found;
    }
  }
  return found;
}

/**
 * 按 id 批量取 GrokSessionItem（仅扫指定 dirs 的 updates 建 parent 关系）。
 * 供 incremental sync / detail 用，避免全量 listGrokCodeSessions。
 * subagent 的 parent 在父 session 的 updates 里，by-ids 扫不到时回退 sidecar meta.json。
 */
export async function getGrokSessionItemsByIds(sessionIds: string[]): Promise<GrokSessionItem[]> {
  if (!sessionIds.length) return [];
  const want = new Set(sessionIds);
  const allWalked = walkGrokSessionDirs();
  const walked = allWalked.filter((w) => want.has(w.sessionId));
  if (!walked.length) return [];

  const updatesPaths = walked.map((w) => path.join(w.sessionDir, 'updates.jsonl'));
  const { metaByChild, childrenByParent } = await scanGrokSubagentRelationsForPaths(updatesPaths);

  const summaries = new Map<string, any>();
  const needSidecar = new Set<string>();
  for (const w of walked) {
    const sum = parseSummary(path.join(w.sessionDir, 'summary.json'));
    if (!sum?.info?.id) continue;
    summaries.set(w.sessionId, sum);
    if (!metaByChild.has(sum.info.id) && sum.session_kind === 'subagent') {
      needSidecar.add(sum.info.id);
    }
  }
  const sidecars = lookupGrokSubagentSidecars(needSidecar, allWalked);

  const sessions: GrokSessionItem[] = [];
  for (const w of walked) {
    const sum = summaries.get(w.sessionId);
    if (!sum?.info?.id) continue;
    const created = sum.created_at ? new Date(sum.created_at).getTime() : 0;
    const updated = sum.last_active_at
      ? new Date(sum.last_active_at).getTime()
      : (sum.updated_at ? new Date(sum.updated_at).getTime() : created);
    const sessionId = sum.info.id;
    const subagentMeta = metaByChild.get(sessionId) || sidecars.get(sessionId);
    sessions.push({
      sessionId,
      sessionDir: w.sessionDir,
      workDir: sum.info.cwd || decodeURIComponent(w.projEnc),
      title: sum.generated_title || sum.session_summary || 'Untitled',
      createdAt: created,
      updatedAt: updated,
      numMessages: sum.num_messages,
      numChatMessages: sum.num_chat_messages,
      modelId: sum.current_model_id,
      reasoningEffort: sum.reasoning_effort,
      parentId: subagentMeta?.parentId,
      subagentMeta,
      subagentChildren: childrenByParent.get(sessionId),
    });
  }
  return sessions;
}

/** 仅解析给定 updates.jsonl 路径的 subagent 关系（增量 sync 用） */
async function scanGrokSubagentRelationsForPaths(updatesPaths: string[]): Promise<{
  metaByChild: Map<string, GrokSubagentMeta>;
  childrenByParent: Map<string, GrokSubagentMeta[]>;
}> {
  const metaByChild = new Map<string, GrokSubagentMeta>();
  const childrenByParent = new Map<string, GrokSubagentMeta[]>();
  if (!updatesPaths.length) return { metaByChild, childrenByParent };

  const allRows = await Promise.all(updatesPaths.map((p) => readJsonlCachedAsync(p)));
  for (const rows of allRows) {
    if (!rows) continue;
    try {
      for (const row of rows) {
        const update = row?.params?.update;
        if (!isGrokSessionUpdateMethod(row?.method)) continue;
        const childId = update?.child_session_id || update?.subagent_id;
        if (!childId) continue;

        if (update?.sessionUpdate === 'subagent_spawned') {
          const parentId = update?.parent_session_id;
          if (parentId && childId !== parentId) {
            const existing = metaByChild.get(childId);
            metaByChild.set(childId, {
              ...existing,
              parentId,
              childSessionId: childId,
            });
          }
        } else if (update?.sessionUpdate === 'subagent_finished') {
          const meta: Partial<GrokSubagentMeta> = metaByChild.get(childId) || {
            parentId: update?.parent_session_id,
            childSessionId: childId,
          };
          meta.childSessionId = childId;
          meta.tokensUsed = typeof update?.tokens_used === 'number' ? update.tokens_used : meta.tokensUsed;
          meta.toolCalls = typeof update?.tool_calls === 'number' ? update.tool_calls : meta.toolCalls;
          meta.turns = typeof update?.turns === 'number' ? update.turns : meta.turns;
          meta.durationMs = typeof update?.duration_ms === 'number' ? update.duration_ms : meta.durationMs;
          if (meta.parentId) {
            const final = meta as GrokSubagentMeta;
            metaByChild.set(childId, final);
            const siblings = childrenByParent.get(final.parentId) || [];
            const idx = siblings.findIndex((s) => s.childSessionId === childId);
            if (idx >= 0) siblings[idx] = final;
            else siblings.push(final);
            childrenByParent.set(final.parentId, siblings);
          }
        }
      }
    } catch {
      /* ignore */
    }
  }
  return { metaByChild, childrenByParent };
}

// ==================== 消息重建 (chat_history.jsonl) ====================

function readUpdatesJsonl(sessionDir: string): any[] {
  const p = path.join(sessionDir, 'updates.jsonl');
  return readJsonlCached(p) ?? [];
}

function parseUsageModel(raw: any): GrokPromptUsageModel | null {
  if (!raw || typeof raw !== 'object') return null;
  const inputTokens = Number(raw.inputTokens) || 0;
  const outputTokens = Number(raw.outputTokens) || 0;
  const totalTokens = Number(raw.totalTokens) || inputTokens + outputTokens;
  const cachedReadTokens = Number(raw.cachedReadTokens) || 0;
  const reasoningTokens = Number(raw.reasoningTokens) || 0;
  const modelCalls = Number(raw.modelCalls) || 0;
  const apiDurationMs = Number(raw.apiDurationMs) || 0;
  const costUsdTicks = raw.costUsdTicks != null && Number.isFinite(Number(raw.costUsdTicks))
    ? Number(raw.costUsdTicks)
    : undefined;
  // 至少要有 token 或 cost，避免空对象
  if (totalTokens <= 0 && !costUsdTicks && modelCalls <= 0) return null;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    cachedReadTokens,
    reasoningTokens,
    modelCalls,
    apiDurationMs,
    costUsdTicks,
  };
}

const GROK_TTFT_MAX_MS = 300_000;

function grokEventTsMs(ts: unknown): number {
  if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
    return ts < 1e12 ? ts * 1000 : ts;
  }
  if (typeof ts === 'string' && ts) {
    const n = Date.parse(ts);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

/**
 * 从 events.jsonl 提取每次模型调用的 TTFT。
 * 配对 `loop_started` → 随后第一条 `first_token`（新 loop_started 覆盖未配对的起点）。
 * grok-shell 会把 AgentThoughtChunk 合成一条再落 updates.jsonl，meta 是最后一包的
 * agentTimestampMs，不能当首 token。
 */
export function readGrokEventsTtftMs(sessionDir: string): number[] {
  if (!sessionDir) return [];
  const rows = readJsonlCached(path.join(sessionDir, 'events.jsonl')) ?? [];
  const out: number[] = [];
  let loopStart = 0;
  for (const row of rows) {
    const type = row?.type;
    const t = grokEventTsMs(row?.ts);
    if (type === 'loop_started' && t > 0) {
      loopStart = t;
      continue;
    }
    if (type !== 'first_token' || loopStart <= 0 || t <= loopStart) continue;
    const ttft = t - loopStart;
    if (ttft > 0 && ttft < GROK_TTFT_MAX_MS) out.push(ttft);
    loopStart = 0;
  }
  return out;
}

/**
 * 读取 session 真实 usage（grok-build ≥ 7-21 / CLI 含 PromptUsage）。
 * 来源: updates.jsonl → turn_completed.usage，多 turn 累加。
 * 旧 session 无此字段时返回 null。
 */
export function tryReadGrokRealUsage(sessionDir: string): GrokRealUsage | null {
  if (!sessionDir || !fs.existsSync(sessionDir)) return null;
  const rows = readUpdatesJsonl(sessionDir);
  const turns: GrokTurnRealUsage[] = [];
  const ttftMsList = readGrokEventsTtftMs(sessionDir);

  for (const row of rows) {
    if (!isGrokSessionUpdateMethod(row?.method)) continue;
    const update = row?.params?.update;
    const rawUsage = update?.usage;
    if (!rawUsage) continue;
    // 主通路 turn_completed；兼容其它带 usage 的 update
    if (update.sessionUpdate && update.sessionUpdate !== 'turn_completed') continue;

    const base = parseUsageModel(rawUsage);
    if (!base) continue;

    const modelUsage: Record<string, GrokPromptUsageModel> = {};
    if (rawUsage.modelUsage && typeof rawUsage.modelUsage === 'object') {
      for (const [mid, mu] of Object.entries(rawUsage.modelUsage)) {
        const parsed = parseUsageModel(mu);
        if (parsed) modelUsage[mid] = parsed;
      }
    }

    turns.push({
      ...base,
      promptId: typeof update.prompt_id === 'string' ? update.prompt_id : undefined,
      stopReason: typeof update.stop_reason === 'string' ? update.stop_reason : undefined,
      timestamp: typeof row.timestamp === 'number'
        ? row.timestamp
        : (typeof row?.params?._meta?.agentTimestampMs === 'number'
          ? row.params._meta.agentTimestampMs
          : undefined),
      numTurns: Number(rawUsage.numTurns) || undefined,
      modelUsage,
    });
  }

  if (!turns.length) return null;

  let inputTokens = 0;
  let output = 0;
  let total = 0;
  let cacheRead = 0;
  let reasoning = 0;
  let modelCalls = 0;
  let apiDurationMs = 0;
  let costUsdTicks: number | null = null;
  let ticksSeen = false;
  const modelUsageAcc = new Map<string, GrokPromptUsageModel>();

  for (const t of turns) {
    inputTokens += t.inputTokens;
    output += t.outputTokens;
    total += t.totalTokens;
    cacheRead += t.cachedReadTokens;
    reasoning += t.reasoningTokens;
    modelCalls += t.modelCalls;
    apiDurationMs += t.apiDurationMs;
    if (t.costUsdTicks != null) {
      costUsdTicks = (costUsdTicks ?? 0) + t.costUsdTicks;
      ticksSeen = true;
    }
    for (const [mid, mu] of Object.entries(t.modelUsage)) {
      const prev = modelUsageAcc.get(mid);
      if (!prev) {
        modelUsageAcc.set(mid, { ...mu });
      } else {
        prev.inputTokens += mu.inputTokens;
        prev.outputTokens += mu.outputTokens;
        prev.totalTokens += mu.totalTokens;
        prev.cachedReadTokens += mu.cachedReadTokens;
        prev.reasoningTokens += mu.reasoningTokens;
        prev.modelCalls += mu.modelCalls;
        prev.apiDurationMs += mu.apiDurationMs;
        if (mu.costUsdTicks != null) {
          prev.costUsdTicks = (prev.costUsdTicks ?? 0) + mu.costUsdTicks;
        }
      }
    }
  }

  // wire.inputTokens 含 cache 部分（totalTokens ≈ inputTokens + outputTokens）
  const input = Math.max(0, inputTokens - cacheRead);

  return {
    source: 'real',
    input,
    output,
    total: total || input + cacheRead + output,
    cacheRead,
    cacheWrite: 0,
    reasoning,
    modelCalls,
    apiDurationMs,
    costUsd: ticksSeen ? ticksToUsd(costUsdTicks) : null,
    costUsdTicks: ticksSeen ? costUsdTicks : null,
    turnCount: turns.length,
    modelUsage: Object.fromEntries(modelUsageAcc),
    turns,
    ...(ttftMsList.length ? { ttftMsList } : {}),
  };
}

/**
 * 从 updates.jsonl 按 turnStartMs 聚合 totalTokens 快照。
 * 注意: 这些 totalTokens 只是上下文窗口大小，不是真实 usage，聚合结果用于 fallback 估算。
 */
export function parseGrokUpdatesTokenEstimate(sessionDir: string): GrokSessionTokenEstimate {
  const rows = readUpdatesJsonl(sessionDir);
  const byTurn = new Map<number, GrokTurnTokenSnapshot>();
  let hasRealUsage = false;

  for (const row of rows) {
    if (row?.method === '_x.ai/session/update' && row?.params?.update?.usage) {
      hasRealUsage = true;
    }
    const meta = row?.params?._meta;
    const total = meta?.totalTokens;
    const turnStartMs = meta?.turnStartMs;
    if (typeof total !== 'number' || typeof turnStartMs !== 'number') continue;

    let snap = byTurn.get(turnStartMs);
    if (!snap) {
      snap = {
        turnStartMs,
        promptId: meta.promptId,
        minTotalTokens: total,
        maxTotalTokens: total,
        snapshots: [total],
      };
      byTurn.set(turnStartMs, snap);
    } else {
      snap.minTotalTokens = Math.min(snap.minTotalTokens, total);
      snap.maxTotalTokens = Math.max(snap.maxTotalTokens, total);
      snap.snapshots!.push(total);
      if (!snap.promptId && meta.promptId) snap.promptId = meta.promptId;
    }
  }

  const turns = Array.from(byTurn.values()).sort((a, b) => a.turnStartMs - b.turnStartMs);
  const finalContextTokens = turns.length ? turns[turns.length - 1].maxTotalTokens : 0;

  return {
    hasGranularUsage: hasRealUsage,
    finalContextTokens,
    turns,
  };
}

/**
 * 从 updates 取真实 user turn 开始时间（ms）。
 * 优先 `_meta.turnStartMs`（与 token estimate 同源）；否则用 user_message_chunk 的 promptIndex 首包。
 */
export function readGrokUserTurnStartMs(sessionDir: string): number[] {
  const fromMeta = parseGrokUpdatesTokenEstimate(sessionDir).turns
    .map((t) => t.turnStartMs)
    .filter((t): t is number => typeof t === 'number' && Number.isFinite(t) && t > 1e11);
  if (fromMeta.length > 0) return fromMeta;

  const rows = readUpdatesJsonl(sessionDir);
  const byPrompt = new Map<number, number>();
  for (const row of rows) {
    const update = row?.params?.update;
    if (update?.sessionUpdate !== 'user_message_chunk') continue;
    const promptIndex = update?._meta?.promptIndex;
    if (typeof promptIndex !== 'number') continue;
    if (byPrompt.has(promptIndex)) continue;
    const ts = grokWireTsToMs(row.timestamp)
      || grokWireTsToMs(row?.params?._meta?.agentTimestampMs);
    if (ts > 1e11) byPrompt.set(promptIndex, ts);
  }
  return Array.from(byPrompt.entries())
    .sort(([a], [b]) => a - b)
    .map(([, ts]) => ts);
}

function eventWallMs(row: any): number {
  const meta = row?.params?._meta || {};
  // agentTimestampMs 优先（已是 ms）；其次 wire timestamp 秒/毫秒兼容
  return grokWireTsToMs(meta.agentTimestampMs)
    || grokWireTsToMs(row?.timestamp)
    || 0;
}

/**
 * 从 updates.jsonl 扫墙钟：user 起点、assistant step 起点、turn 结束、tool 起止。
 * assistant step 边界：同批并发 tool_call 算一步；全部完成后的下一次 tool_call / 纯文本 agent_message 为新步。
 */
export function readGrokWallClockEvents(sessionDir: string): GrokWallClockEvents {
  const userStarts: number[] = [];
  const turnEnds: number[] = [];
  const assistantStarts: number[] = [];
  const toolTimes = new Map<string, { start: number; end?: number }>();
  const toolSpans = new Map<string, { start: number; end?: number }>();

  const rows = readUpdatesJsonl(sessionDir)
    .map((row) => ({ row, t: eventWallMs(row) }))
    .filter((x) => x.t > 1e11)
    .sort((a, b) => a.t - b.t);

  /** 当前 step 尚未完成的 tool ids */
  const openTools = new Set<string>();
  let openAssistant = false;
  /** 当前 step 是否已出现过 tool（用于区分「thought→tools 同 step」vs「tools 完成后新 step」） */
  let stepHadTools = false;

  const openAssistantStep = (t: number) => {
    if (!openAssistant) {
      assistantStarts.push(t);
      openAssistant = true;
    }
  };

  for (const { row, t } of rows) {
    const update = row?.params?.update;
    if (!update?.sessionUpdate) continue;
    const su = update.sessionUpdate as string;

    if (su === 'user_message_chunk') {
      // 同一 user 多 chunk：只记首包
      const last = userStarts[userStarts.length - 1];
      if (last == null || t - last > 50) {
        userStarts.push(t);
      }
      openTools.clear();
      openAssistant = false;
      stepHadTools = false;
      continue;
    }

    if (su === 'tool_call') {
      const id = update.toolCallId as string | undefined;
      // 上一批 tool 已全部结束 → 新 model step（thought 后首批 tools 不新开）
      if (openTools.size === 0 && stepHadTools) {
        openAssistant = false;
        stepHadTools = false;
      }
      openAssistantStep(t);
      stepHadTools = true;
      if (id) {
        openTools.add(id);
        const prev = toolTimes.get(id);
        if (!prev || t < prev.start) {
          toolTimes.set(id, { start: t, end: prev?.end });
        }
        const span = toolSpans.get(id);
        if (!span) toolSpans.set(id, { start: t });
        else if (t < span.start) span.start = t;
      }
      continue;
    }

    if (su === 'tool_call_update') {
      const id = update.toolCallId as string | undefined;
      const status = String(update.status || '').toLowerCase();
      if (id) {
        const prev = toolTimes.get(id) || { start: t };
        if (!prev.start || prev.start <= 0) prev.start = t;
        if (status === 'completed' || status === 'failed' || status === 'error') {
          prev.end = prev.end != null ? Math.max(prev.end, t) : t;
          openTools.delete(id);
        }
        toolTimes.set(id, prev);
        // 跨度取最后一次 update（不看 status）：流式中/中断的工具也有可解释的结束时刻
        const span = toolSpans.get(id) || { start: t };
        span.end = span.end != null ? Math.max(span.end, t) : t;
        toolSpans.set(id, span);
        openAssistantStep(prev.start);
        stepHadTools = true;
      }
      continue;
    }

    if (su === 'agent_message_chunk' || su === 'agent_thought_chunk') {
      // 纯文本 / reasoning：step 未开则开；tools 全部结束后的收尾文本保持同 step
      if (!openAssistant) openAssistantStep(t);
      continue;
    }

    if (su === 'turn_completed') {
      turnEnds.push(t);
      openTools.clear();
      openAssistant = false;
      stepHadTools = false;
    }
  }

  return { userStarts, turnEnds, assistantStarts, toolTimes, toolSpans };
}

/** 按 userAnchors 的半开区间 [anchors[k], anchors[k+1]) 定位桶下标；早于首锚点归 0 */
function locateTurnBucket(ts: number, anchors: number[]): number {
  if (ts < anchors[0]) return 0;
  for (let k = anchors.length - 1; k >= 0; k--) {
    if (ts >= anchors[k]) return k;
  }
  return 0;
}

/** 将时间戳钳制到本轮窗口 [turnStart, nextTurnStart - 1] 内 */
function clampToTurnWindow(
  ts: number,
  turnStart: number | undefined,
  nextTurnStart: number | undefined,
): number {
  let out = turnStart != null && ts < turnStart ? turnStart : ts;
  if (nextTurnStart != null && out >= nextTurnStart) {
    const ceil = turnStart != null && nextTurnStart > turnStart ? nextTurnStart - 1 : nextTurnStart;
    out = turnStart != null ? Math.max(turnStart, ceil) : ceil;
  }
  return out;
}

/**
 * chat_history 无真实墙钟；合成 timestamp 从 last_active 起 +1ms 会导致 duration≈0。
 * 优先 updates 墙钟（按 turn 窗口分桶消费 user / assistant step / tool / turn_completed）；
 * 桶耗尽时优先用 toolTimes 兜底墙钟，最后才回落同 turn 内 +1ms synthetic 或 created→lastActive 线性插值。
 */
export function attachGrokWallClockTimestamps(
  messages: GrokMessageItem[],
  opts: {
    turnStartMs?: number[];
    createdMs?: number;
    lastActiveMs?: number;
    wall?: GrokWallClockEvents;
  },
): void {
  if (!messages.length) return;

  const wall = opts.wall;
  // 回填 tool 墙钟
  if (wall?.toolTimes?.size) {
    for (const m of messages) {
      for (const tc of m.toolCalls || []) {
        const tt = wall.toolTimes.get(tc.toolCallId);
        if (!tt) continue;
        tc.startMs = tt.start;
        if (tt.end != null) tc.endMs = tt.end;
      }
    }
  }

  if (wall?.toolSpans?.size) {
    for (const m of messages) {
      for (const tc of m.toolCalls || []) {
        const span = wall.toolSpans.get(tc.toolCallId);
        if (!span) continue;
        tc.toolSpan = { start: span.start, ...(span.end != null ? { end: span.end } : {}) };
      }
    }
  }

  const userAnchors = (
    (wall?.userStarts?.length ? wall.userStarts : null)
    || (opts.turnStartMs || []).filter((t) => typeof t === 'number' && Number.isFinite(t) && t > 1e11)
  ) as number[];

  const assistantStarts = (wall?.assistantStarts || []).filter((t) => t > 1e11);
  const turnEnds = (wall?.turnEnds || []).filter((t) => t > 1e11);

  if (userAnchors.length > 0 || assistantStarts.length > 0) {
    const hasAnchors = userAnchors.length > 0;
    const assistantBuckets: number[][] = hasAnchors ? userAnchors.map(() => []) : [assistantStarts];
    const turnEndBuckets: number[][] = hasAnchors ? userAnchors.map(() => []) : [turnEnds];

    if (hasAnchors) {
      for (const t of assistantStarts) {
        assistantBuckets[locateTurnBucket(t, userAnchors)].push(t);
      }
      for (const e of turnEnds) {
        // turnEnd 必须落在 [userAnchors[k], userAnchors[k+1]) 内，早于首轮的丢弃
        if (e < userAnchors[0]) continue;
        turnEndBuckets[locateTurnBucket(e, userAnchors)].push(e);
      }
    }

    const bucketCursors = assistantBuckets.map(() => 0);
    const lastTurnTs: Array<number | undefined> = hasAnchors ? userAnchors.map((t) => t) : [undefined];
    const hasExplicitUserQuery = messages.some((m) => m.role === 'user' && m.text.includes('<user_query>'));

    let turnIdx = -1;
    let fallbackLastTs: number | undefined;

    for (let mi = 0; mi < messages.length; mi++) {
      const m = messages[mi];
      const isUserQuery = m.role === 'user' && m.text.includes('<user_query>');
      if (isUserQuery) {
        turnIdx++;
        if (hasAnchors && turnIdx < userAnchors.length) {
          m.timestamp = userAnchors[turnIdx];
          m.completedAt = m.timestamp;
          m.timeSource = 'wall';
          lastTurnTs[turnIdx] = m.timestamp;
          fallbackLastTs = m.timestamp;
        } else if (fallbackLastTs != null) {
          m.timestamp = fallbackLastTs + 1;
          m.completedAt = m.timestamp;
          m.timeSource = 'synthetic';
          fallbackLastTs = m.timestamp;
        }
        continue;
      }

      // 确定当前消息归属桶与本轮窗口上下界
      let bucketIdx = -1;
      let turnStart: number | undefined;
      let nextTurnStart: number | undefined;
      let turnEndList: number[] = turnEnds;

      if (!hasAnchors) {
        bucketIdx = 0;
      } else if (turnIdx >= 0 && turnIdx < userAnchors.length) {
        bucketIdx = turnIdx;
        turnStart = userAnchors[turnIdx];
        nextTurnStart = turnIdx + 1 < userAnchors.length ? userAnchors[turnIdx + 1] : undefined;
        turnEndList = turnEndBuckets[turnIdx];
      } else if (turnIdx < 0) {
        if (!hasExplicitUserQuery) {
          bucketIdx = 0;
          turnStart = userAnchors[0];
          nextTurnStart = userAnchors.length > 1 ? userAnchors[1] : undefined;
          turnEndList = turnEndBuckets[0];
        } else {
          // 首条 <user_query> 之前的孤儿消息不抢占 Turn 0 桶，仅钳制到首轮之前
          nextTurnStart = userAnchors[0];
          turnEndList = [];
        }
      } else {
        // chat_history turn 超出 userAnchors 长度时，不跨桶消费其它轮墙钟
        turnEndList = [];
      }

      if (m.role === 'assistant') {
        const turnStarts = bucketIdx >= 0 ? assistantBuckets[bucketIdx] : [];
        const aIdx = bucketIdx >= 0 ? bucketCursors[bucketIdx] : 0;

        if (bucketIdx >= 0 && aIdx < turnStarts.length) {
          bucketCursors[bucketIdx] = aIdx + 1;
          m.timestamp = turnStarts[aIdx];
          m.timeSource = 'wall';
          const toolEnds = (m.toolCalls || [])
            .map((tc) => tc.endMs)
            .filter((x): x is number => typeof x === 'number' && x > 0);
          let done: number | undefined = toolEnds.length ? Math.max(...toolEnds) : undefined;
          if (done == null && aIdx + 1 < turnStarts.length) {
            done = Math.max(m.timestamp, turnStarts[aIdx + 1] - 1);
          }
          if (done == null) {
            const nextEnd = turnEndList.find((e) => e >= m.timestamp);
            if (nextEnd != null) done = nextEnd;
          }
          if (done != null && nextTurnStart != null && done >= nextTurnStart) {
            done = Math.max(m.timestamp, nextTurnStart - 1);
          }
          m.completedAt = done != null && done >= m.timestamp ? done : m.timestamp;
          lastTurnTs[bucketIdx] = Math.max(lastTurnTs[bucketIdx] ?? 0, m.completedAt);
          fallbackLastTs = Math.max(fallbackLastTs ?? 0, m.completedAt);
          continue;
        }

        // 本轮 assistantStarts 耗尽：优先用 wall.toolTimes 兜底真实墙钟
        const toolStarts = (m.toolCalls || [])
          .map((tc) => tc.startMs)
          .filter((x): x is number => typeof x === 'number' && x > 1e11);
        const toolEnds = (m.toolCalls || [])
          .map((tc) => tc.endMs)
          .filter((x): x is number => typeof x === 'number' && x > 1e11);
        if (toolStarts.length > 0 || toolEnds.length > 0) {
          const rawStart = toolStarts.length > 0 ? Math.min(...toolStarts) : Math.min(...toolEnds);
          const ts = clampToTurnWindow(rawStart, turnStart, nextTurnStart);
          let done = toolEnds.length > 0 ? Math.max(...toolEnds) : ts;
          if (nextTurnStart != null && done >= nextTurnStart) {
            done = Math.max(ts, nextTurnStart - 1);
          }
          if (done < ts) done = ts;
          m.timestamp = ts;
          m.completedAt = done;
          m.timeSource = 'wall';
          if (bucketIdx >= 0) {
            lastTurnTs[bucketIdx] = Math.max(lastTurnTs[bucketIdx] ?? 0, done);
          }
          fallbackLastTs = Math.max(fallbackLastTs ?? 0, done);
          continue;
        }

        // 仍无真实时间：回落同 turn 内前一条消息之后 +1ms synthetic（锚底 userAnchors[turnIdx]）
        const anchorBase = (bucketIdx >= 0 ? lastTurnTs[bucketIdx] : undefined) ?? turnStart ?? fallbackLastTs;
        if (anchorBase != null) {
          const ts = clampToTurnWindow(anchorBase + 1, turnStart, nextTurnStart);
          m.timestamp = ts;
          m.completedAt = ts;
          m.timeSource = 'synthetic';
          if (bucketIdx >= 0) lastTurnTs[bucketIdx] = Math.max(lastTurnTs[bucketIdx] ?? 0, ts);
          fallbackLastTs = Math.max(fallbackLastTs ?? 0, ts);
          continue;
        }
      }

      // 其它 user（continuation 等）：保序贴在前一条后，且受本轮上界约束
      if (mi > 0) {
        const prevTs = (bucketIdx >= 0 ? lastTurnTs[bucketIdx] : undefined)
          ?? fallbackLastTs
          ?? (messages[mi - 1]?.timeSource === 'wall' ? messages[mi - 1]?.timestamp : undefined);
        if (prevTs) {
          const rawTs = Math.max(m.timestamp || 0, prevTs + 1);
          const ts = clampToTurnWindow(rawTs, turnStart, nextTurnStart);
          m.timestamp = ts;
          m.completedAt = ts;
          m.timeSource = m.timeSource || 'synthetic';
          if (bucketIdx >= 0) lastTurnTs[bucketIdx] = Math.max(lastTurnTs[bucketIdx] ?? 0, ts);
          fallbackLastTs = Math.max(fallbackLastTs ?? 0, ts);
        }
      }
    }
    return;
  }

  // 无任何锚点：created→lastActive 线性插值
  const start = opts.createdMs;
  const end = opts.lastActiveMs;
  if (!start || !end || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;
  const n = messages.length;
  if (n === 1) {
    messages[0].timestamp = start;
    messages[0].completedAt = end;
    messages[0].timeSource = 'synthetic';
    return;
  }
  for (let i = 0; i < n; i++) {
    messages[i].timestamp = Math.round(start + ((end - start) * i) / (n - 1));
    messages[i].completedAt = i + 1 < n
      ? Math.round(start + ((end - start) * (i + 1)) / (n - 1))
      : end;
    messages[i].timeSource = 'synthetic';
  }
}

/**
 * 应跳过的注入噪声（不进 msgs / trend）。
 * 注意：compact 续写摘要 (This session is being continued...) 在上游 merge 阶段已剥离；
 * compaction_requests 保存了 compact 前的完整 chat_history，无需再依赖摘要行。
 */
const GROK_INSERT_PREFIX = /^The user sent a message while you were working:\s*/i;
const GROK_INTERRUPT_PREFIX = /^The user interrupted the previous turn:\s*/i;
const GROK_CONTINUE_SUFFIX = /\s*Make sure to complete any unfinished tasks from previous turns\.?\s*$/i;

/** grok chat_history 显式标记：while-working 前缀 → insert；prior_turn_interrupt / interrupted 前缀 → interrupt */
export function classifyGrokUserQueueOrigin(raw: {
  prior_turn_interrupt?: unknown;
  text: string;
}): UserQueueOrigin | undefined {
  if (raw.prior_turn_interrupt === 'mid_turn_abort') return 'interrupt';
  const t = String(raw.text || '').trim();
  if (GROK_INTERRUPT_PREFIX.test(t)) return 'interrupt';
  if (GROK_INSERT_PREFIX.test(t)) return 'insert';
  return undefined;
}

/** 列表预览：剥掉 while-working / interrupt 包装，只留 user_query 正文 */
export function unwrapGrokUserQueryText(text: string): string {
  let t = String(text || '');
  t = t.replace(GROK_INSERT_PREFIX, '').replace(GROK_INTERRUPT_PREFIX, '');
  t = t.replace(GROK_CONTINUE_SUFFIX, '');
  const m = t.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/);
  if (m) return m[1].trim();
  return t.replace(/<\/?user_query>/g, '').trim();
}

export function isGrokSyntheticUserText(text: string): boolean {
  const t = (text || '').trim();
  if (!t) return true;
  if (t === '[system]') return true;
  // 仅匹配开头注入标签（允许可选属性），避免误杀正文中讨论这些标签的真人消息
  if (/^<(?:user_info|system-reminder)(?:[\s>])/i.test(t)) return true;
  return false;
}

/** compact / resume 续写摘要：保留展示，但不抢 parentID、不占趋势轮次锚点 */
export function isGrokContinuationSummary(text: string): boolean {
  return /^This session is being continued from a previous conversation/i.test((text || '').trim());
}

/** 合成 compact 消息 / Kimi 风格文案 */
export function isGrokCompactionText(text: string): boolean {
  return /^\[Context Compacted\]/i.test((text || '').trim());
}

/** session compact 元数据：compaction_requests 优先（无则 segment markdown），signals 兜底计数 */
export function getGrokCompactionMeta(sessionDir: string): GrokCompactionMeta {
  const fromRequests = readCompactionRequests(sessionDir);
  const records = fromRequests.length > 0 ? fromRequests : readCompactionSegments(sessionDir);
  const signals = readGrokSignals(sessionDir);
  const okRecords = records.filter((r) => !r.error || r.summary);
  const fromReqs = okRecords.length;
  const fromSignals = typeof signals?.compactionCount === 'number' && signals.compactionCount > 0
    ? signals.compactionCount
    : 0;
  const compact_count = Math.max(fromReqs, fromSignals);
  const timeFromReqs = okRecords
    .map((r) => r.createdAtMs)
    .filter((t) => t > 0);
  const time_compacting = timeFromReqs.length > 0
    ? Math.max(...timeFromReqs)
    : undefined;
  const tokensBefore = typeof signals?.totalTokensBeforeCompaction === 'number'
    && signals.totalTokensBeforeCompaction > 0
    ? signals.totalTokensBeforeCompaction
    : undefined;
  return {
    compact_count,
    time_compacting,
    tokensBefore,
    records: okRecords,
  };
}

function readGrokSignals(sessionDir: string): {
  compactionCount?: number;
  totalTokensBeforeCompaction?: number;
} | null {
  const p = path.join(sessionDir, 'signals.json');
  if (!fs.existsSync(p)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf-8'));
    if (!data || typeof data !== 'object') return null;
    return {
      compactionCount: typeof data.compactionCount === 'number' ? data.compactionCount : undefined,
      totalTokensBeforeCompaction: typeof data.totalTokensBeforeCompaction === 'number'
        ? data.totalTokensBeforeCompaction
        : undefined,
    };
  } catch {
    return null;
  }
}

function buildGrokCompactMessageText(
  rec: GrokCompactionRecord,
  tokensBefore?: number,
): string {
  const trigger = (rec.trigger || '').toLowerCase();
  const sourceLabel = trigger === 'manual' ? '手动' : trigger === 'auto' ? '自动' : undefined;
  const lines: string[] = [
    sourceLabel ? `[Context Compacted] ${sourceLabel}压缩` : '[Context Compacted]',
  ];
  if (tokensBefore != null && tokensBefore > 0) {
    lines.push(`压缩前上下文约 ${tokensBefore.toLocaleString()} tokens。`);
  }
  if (rec.summary) {
    lines.push('', '## 摘要', rec.summary);
  }
  return lines.join('\n');
}

/**
 * 在 pre/post compact 缝合点插入 assistant compact 消息（对齐 Kimi）。
 * afterMsgIndex：该 entry 处理完后 messages 的最后下标（-1 表示尚无消息）。
 */
function injectGrokCompactMessages(
  messages: GrokMessageItem[],
  sessionId: string,
  inserts: Array<{ afterMsgIndex: number; rec: GrokCompactionRecord }>,
  tokensBefore?: number,
): void {
  if (!inserts.length) return;
  // 从后往前插，保持 earlier 下标有效
  const ordered = [...inserts].sort((a, b) => b.afterMsgIndex - a.afterMsgIndex);
  for (const { afterMsgIndex, rec } of ordered) {
    const idx = Math.max(-1, Math.min(afterMsgIndex, messages.length - 1));
    const prev = idx >= 0 ? messages[idx] : undefined;
    const next = idx + 1 < messages.length ? messages[idx + 1] : undefined;
    let parentID: string | undefined;
    for (let i = idx; i >= 0; i--) {
      const m = messages[i];
      if (m.role !== 'user') continue;
      if (isGrokContinuationSummary(m.text) || isGrokCompactionText(m.text)) continue;
      parentID = m.uuid;
      break;
    }
    // 优先夹在相邻消息之间（墙钟回填后顺序稳定）；createdAt 落在区间内则用真实时间
    let ts: number;
    if (
      rec.createdAtMs > 1e11
      && prev
      && next
      && rec.createdAtMs > prev.timestamp
      && rec.createdAtMs < next.timestamp
    ) {
      ts = rec.createdAtMs;
    } else if (prev && next && next.timestamp > prev.timestamp) {
      ts = Math.floor((prev.timestamp + next.timestamp) / 2);
    } else if (rec.createdAtMs > 1e11) {
      ts = rec.createdAtMs;
    } else if (prev) {
      ts = prev.timestamp + 1;
    } else if (next) {
      ts = Math.max(1, next.timestamp - 1);
    } else {
      ts = Date.now();
    }
    const text = buildGrokCompactMessageText(rec, tokensBefore);
    const uuid = `grok-compact-${rec.requestId || String(rec.createdAtMs || ts)}`;
    const item: GrokMessageItem = {
      uuid,
      sessionId,
      role: 'assistant',
      timestamp: ts,
      text,
      toolCalls: [],
      model: normalizeGrokModelId(rec.model),
      parentID,
      compaction: true,
      parts: [{ type: 'text', text, state: 'done' }],
      // 不计费：compact summary 用量未稳定落在 turn_completed
      realUsage: { input: 0, output: 0, cached: 0, reasoning: 0 },
    };
    messages.splice(idx + 1, 0, item);
  }
}

/** 按 <user_query> 轮次分桶 assistant 步骤（subagent 无 query 时整段一条） */
function bucketAssistantsByUserTurn(messages: GrokMessageItem[]): GrokMessageItem[][] {
  type TurnBucket = { assistants: GrokMessageItem[] };
  const buckets: TurnBucket[] = [];
  let current: TurnBucket | null = null;
  let hasExplicitQuery = false;

  for (const msg of messages) {
    if (msg.role === 'user' && msg.text.includes('<user_query>')) {
      hasExplicitQuery = true;
      current = { assistants: [] };
      buckets.push(current);
      continue;
    }
    if (msg.role === 'assistant' && current) {
      current.assistants.push(msg);
    }
  }

  if (!hasExplicitQuery && buckets.length === 0) {
    const firstRealUserIdx = messages.findIndex(
      (m) => m.role === 'user' && !isGrokSyntheticUserText(m.text),
    );
    if (firstRealUserIdx >= 0) {
      current = { assistants: [] };
      buckets.push(current);
      for (let i = firstRealUserIdx + 1; i < messages.length; i++) {
        if (messages[i].role === 'assistant') current.assistants.push(messages[i]);
      }
    }
  }

  return buckets.map((b) => b.assistants);
}

/**
 * 把 updates 里的 context 窗口快照挂到 assistant。
 * estimate.turns 是 API/agent 轮次，数量常 > user_query 桶；1:1 会对齐截断，
 * 末尾 high-context 快照（compact 后继续涨）会丢。按桶权重分完所有 turn。
 */
function attachContextTokensToMessages(
  messages: GrokMessageItem[],
  estimate: GrokSessionTokenEstimate,
): void {
  const turns = estimate.turns;
  if (!turns.length) return;

  const activeBuckets = bucketAssistantsByUserTurn(messages).filter(b => b.length > 0);
  if (!activeBuckets.length) return;

  const weights = activeBuckets.map(b => b.length);
  const quotas = allocateTurnQuotas(weights, turns.length);

  let turnIdx = 0;
  for (let bi = 0; bi < activeBuckets.length; bi++) {
    const assistants = activeBuckets[bi];
    const q = quotas[bi] || 0;
    const slice = q > 0 ? turns.slice(turnIdx, turnIdx + q) : [];
    turnIdx += q;

    // 合并该桶分到的各 turn 的 snapshots（时间序），再按 assistant 下标插值
    const allSnaps: number[] = [];
    for (const t of slice) {
      const snaps = t.snapshots?.length ? t.snapshots : [t.maxTotalTokens];
      for (const s of snaps) {
        if (typeof s === 'number' && s > 0) allSnaps.push(s);
      }
      if (!t.snapshots?.length && t.maxTotalTokens > 0) {
        // already pushed via fallback above
      }
    }
    if (!allSnaps.length) continue;

    const n = assistants.length;
    for (let i = 0; i < n; i++) {
      const snapIdx = n === 1
        ? allSnaps.length - 1
        : Math.round((i * (allSnaps.length - 1)) / (n - 1));
      assistants[i].contextTokens = allSnaps[snapIdx];
    }
  }
}

/** 按权重把 T 个 turn 分给 B 个桶；T>=B 时每桶至少 1 */
export function allocateTurnQuotas(weights: number[], turnCount: number): number[] {
  const B = weights.length;
  const quotas = new Array(B).fill(0);
  if (B === 0 || turnCount <= 0) return quotas;
  if (turnCount <= B) {
    for (let i = 0; i < turnCount; i++) quotas[i] = 1;
    return quotas;
  }
  for (let i = 0; i < B; i++) quotas[i] = 1;
  let rem = turnCount - B;
  const totalW = weights.reduce((a, b) => a + b, 0) || 1;
  const exact = weights.map(w => (rem * w) / totalW);
  const floors = exact.map(Math.floor);
  for (let i = 0; i < B; i++) quotas[i] += floors[i];
  let left = rem - floors.reduce((a, b) => a + b, 0);
  const order = exact
    .map((e, i) => ({ i, frac: e - floors[i] }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; k < left; k++) quotas[order[k].i]++;
  return quotas;
}

function mergeGrokTurns(turns: GrokTurnRealUsage[]): GrokTurnRealUsage {
  const acc: GrokTurnRealUsage = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedReadTokens: 0,
    reasoningTokens: 0,
    modelCalls: 0,
    apiDurationMs: 0,
    modelUsage: {},
  };
  let ticks: number | null = null;
  for (const t of turns) {
    acc.inputTokens += t.inputTokens || 0;
    acc.outputTokens += t.outputTokens || 0;
    acc.totalTokens += t.totalTokens || 0;
    acc.cachedReadTokens += t.cachedReadTokens || 0;
    acc.reasoningTokens += t.reasoningTokens || 0;
    acc.modelCalls += t.modelCalls || 0;
    acc.apiDurationMs += t.apiDurationMs || 0;
    if (t.costUsdTicks != null) ticks = (ticks ?? 0) + t.costUsdTicks;
    for (const [mid, mu] of Object.entries(t.modelUsage || {})) {
      const prev = acc.modelUsage[mid];
      if (!prev) {
        acc.modelUsage[mid] = { ...mu };
      } else {
        prev.inputTokens += mu.inputTokens || 0;
        prev.outputTokens += mu.outputTokens || 0;
        prev.totalTokens += mu.totalTokens || 0;
        prev.cachedReadTokens += mu.cachedReadTokens || 0;
        prev.reasoningTokens += mu.reasoningTokens || 0;
        prev.modelCalls += mu.modelCalls || 0;
        prev.apiDurationMs += mu.apiDurationMs || 0;
        if (mu.costUsdTicks != null) {
          prev.costUsdTicks = (prev.costUsdTicks ?? 0) + mu.costUsdTicks;
        }
      }
    }
  }
  if (ticks != null) acc.costUsdTicks = ticks;
  return acc;
}

/** 把单个（可已合并的）turn usage 均分到 assistants */
function distributeTurnUsageToAssistants(
  turn: GrokTurnRealUsage,
  assistants: GrokMessageItem[],
): void {
  const n = assistants.length;
  if (n <= 0) return;
  const nonCacheInput = Math.max(0, (turn.inputTokens || 0) - (turn.cachedReadTokens || 0));
  const baseCached = turn.cachedReadTokens || 0;
  const baseOutput = turn.outputTokens || 0;
  const baseReason = turn.reasoningTokens || 0;
  const baseTicks = turn.costUsdTicks;

  const splitInt = (total: number, idx: number) => {
    const q = Math.floor(total / n);
    const r = total - q * n;
    return q + (idx === n - 1 ? r : 0);
  };

  for (let i = 0; i < n; i++) {
    assistants[i].realUsage = {
      input: splitInt(nonCacheInput, i),
      output: splitInt(baseOutput, i),
      cached: splitInt(baseCached, i),
      reasoning: splitInt(baseReason, i),
      costUsdTicks: baseTicks != null
        ? (i === n - 1
          ? baseTicks - Math.floor(baseTicks / n) * (n - 1)
          : Math.floor(baseTicks / n))
        : undefined,
      // 多步均分整轮 usage 时标 prorated，避免下游拿均分 token/真耗时算出假 TPS
      ...(n > 1 ? { prorated: true } : {}),
    };
  }
}

/**
 * 从 updates.jsonl 的 turn 序列构建完整 trend（compact 前后都在）。
 * 主轴：estimate.turns（prompt 级 context 快照，通常 ≥ real 且含 pre-compact）。
 * token 增量：按 promptId 对齐 real.turns；无 real 时 delta 为 0（仍保留 context 曲线）。
 *
 * 注意：chat_history 在 compact 后会丢旧 prompt，不能再用 message 分组当 trend 点数。
 */
export function buildGrokTrendsFromTurns(
  real: GrokRealUsage | null | undefined,
  estimate: GrokSessionTokenEstimate | null | undefined,
): Array<{
  userMsgId: string;
  startTime: number;
  endTime: number;
  startTokens: { total: number; input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number };
  endTokens: { total: number; input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number };
  delta: { total: number; input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number };
  msgCount: number;
  contextSize: number;
  deltaCost?: {
    input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number; total: number;
  };
  endCost?: {
    input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number; total: number;
  };
  /** 该 turn 的 ticks 成本 USD（若有） */
  costUsdTicks?: number;
  modelId?: string;
}> {
  const estTurns = estimate?.turns || [];
  const realTurns = real?.turns || [];
  if (!estTurns.length && !realTurns.length) return [];

  const emptyTok = () => ({
    total: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0,
  });

  // estimate 作主轴（完整 prompt 序列）；否则退化为 real
  type SpineItem = {
    id: string;
    startMs: number;
    contextSize: number;
    promptId?: string;
    real?: GrokTurnRealUsage;
  };

  const realByPrompt = new Map<string, GrokTurnRealUsage>();
  for (const t of realTurns) {
    if (t.promptId) realByPrompt.set(t.promptId, t);
  }
  const usedReal = new Set<GrokTurnRealUsage>();

  const takeReal = (promptId?: string, startMs?: number): GrokTurnRealUsage | undefined => {
    if (promptId && realByPrompt.has(promptId)) {
      const r = realByPrompt.get(promptId)!;
      usedReal.add(r);
      return r;
    }
    // 时间最近的未用 real（秒/毫秒兼容）
    if (startMs == null || !realTurns.length) return undefined;
    let best: GrokTurnRealUsage | undefined;
    let bestDist = Infinity;
    for (const r of realTurns) {
      if (usedReal.has(r)) continue;
      const rms = grokWireTsToMs(r.timestamp);
      if (!rms) continue;
      const d = Math.abs(rms - startMs);
      if (d < bestDist) {
        bestDist = d;
        best = r;
      }
    }
    if (best && bestDist < 15 * 60 * 1000) {
      usedReal.add(best);
      return best;
    }
    return undefined;
  };

  let spine: SpineItem[];
  if (estTurns.length > 0) {
    spine = estTurns.map((t, i) => ({
      id: t.promptId || `grok-est-turn-${i}`,
      startMs: t.turnStartMs || 0,
      contextSize: t.maxTotalTokens || 0,
      promptId: t.promptId,
      real: takeReal(t.promptId, t.turnStartMs),
    }));
    // 若有 real 未对齐（极少），追加到末尾以免丢 token
    for (let i = 0; i < realTurns.length; i++) {
      const r = realTurns[i];
      if (usedReal.has(r)) continue;
      spine.push({
        id: r.promptId || `grok-real-orphan-${i}`,
        startMs: grokWireTsToMs(r.timestamp) || 0,
        contextSize: 0,
        promptId: r.promptId,
        real: r,
      });
      usedReal.add(r);
    }
  } else {
    spine = realTurns.map((r, i) => ({
      id: r.promptId || `grok-real-turn-${i}`,
      startMs: grokWireTsToMs(r.timestamp) || 0,
      contextSize: 0,
      promptId: r.promptId,
      real: r,
    }));
  }

  spine.sort((a, b) => a.startMs - b.startMs);

  let cum = emptyTok();
  let cumCost = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  const trends: ReturnType<typeof buildGrokTrendsFromTurns> = [];

  for (const s of spine) {
    const ru = s.real;
    const cacheRead = ru?.cachedReadTokens || 0;
    const input = ru ? Math.max(0, (ru.inputTokens || 0) - cacheRead) : 0;
    const output = ru?.outputTokens || 0;
    const reasoning = ru?.reasoningTokens || 0;
    const delta = {
      total: input + output + cacheRead,
      input,
      output,
      reasoning,
      cacheRead,
      cacheWrite: 0,
    };
    const startTokens = { ...cum };
    cum = {
      total: cum.total + delta.total,
      input: cum.input + delta.input,
      output: cum.output + delta.output,
      reasoning: cum.reasoning + delta.reasoning,
      cacheRead: cum.cacheRead + delta.cacheRead,
      cacheWrite: 0,
    };

    const modelId = ru
      ? (Object.keys(ru.modelUsage || {}).map(k => normalizeGrokModelId(k)).find(Boolean)
        || normalizeGrokModelId(Object.keys(ru.modelUsage || {})[0]))
      : undefined;

    trends.push({
      userMsgId: s.id,
      startTime: s.startMs,
      endTime: s.startMs,
      startTokens,
      endTokens: { ...cum },
      delta,
      msgCount: ru?.modelCalls || (delta.total > 0 ? 1 : 0),
      contextSize: s.contextSize,
      costUsdTicks: ru?.costUsdTicks,
      modelId,
    });
  }

  return trends;
}

/** updates.jsonl timestamp 秒/毫秒兼容 */
function grokWireTsToMs(ts?: number | null): number {
  if (ts == null || !Number.isFinite(ts) || ts <= 0) return 0;
  return ts < 1e12 ? ts * 1000 : ts;
}

/**
 * 把 turn_completed 真实 usage 挂到 assistant 步骤。
 *
 * 重要：wire 的 turn ≠ user_query 桶。一次 user 提问可多轮 tool loop（多个 turn_completed）。
 * 旧逻辑 1:1 按桶下标对齐会丢掉后续 turn（trend 点数/token 都偏少）。
 * 现按「有 assistant 的 user 桶」× assistant 数加权，把全部 turn 分完。
 */
function attachRealUsageToMessages(
  messages: GrokMessageItem[],
  real: GrokRealUsage,
): void {
  if (!real.turns?.length) return;
  const activeBuckets = bucketAssistantsByUserTurn(messages).filter(b => b.length > 0);
  if (!activeBuckets.length) return;

  const turns = real.turns;
  const weights = activeBuckets.map(b => b.length);
  const quotas = allocateTurnQuotas(weights, turns.length);

  let turnIdx = 0;
  for (let bi = 0; bi < activeBuckets.length; bi++) {
    const q = quotas[bi] || 0;
    if (q <= 0) continue;
    const slice = turns.slice(turnIdx, turnIdx + q);
    turnIdx += q;
    if (!slice.length) continue;
    const merged = slice.length === 1 ? slice[0] : mergeGrokTurns(slice);
    distributeTurnUsageToAssistants(merged, activeBuckets[bi]);
  }
}

function pushGrokAssistantStep(
  messages: GrokMessageItem[],
  sessionId: string,
  lineIndex: number,
  parentUserUuid: string | undefined,
  modelId: string | undefined,
  init: Partial<Pick<GrokMessageItem, 'text' | 'thinking' | 'toolCalls' | 'parts'>>,
  /** session.current_model_id 等可信回落；禁止默认成 grok-build */
  fallbackModelId?: string,
): GrokMessageItem {
  const item: GrokMessageItem = {
    uuid: grokStableMessageId(sessionId, lineIndex),
    sessionId,
    role: 'assistant',
    timestamp: 0,
    text: init.text || '',
    thinking: init.thinking,
    toolCalls: init.toolCalls || [],
    model: normalizeGrokModelId(modelId, fallbackModelId),
    parentID: parentUserUuid,
    parts: init.parts || [],
  };
  messages.push(item);
  return item;
}

async function readChatHistory(sessionDir: string): Promise<any[]> {
  const p = path.join(sessionDir, 'chat_history.jsonl');
  return (await readJsonlCachedAsync(p)) ?? [];
}

/** 读取 compaction_requests 目录（grok CLI 旧版 ≤ 2026-09-29），返回按 created_at 升序的 pre-compact 记录 */
function readCompactionRequests(sessionDir: string): GrokCompactionRecord[] {
  const dir = path.join(sessionDir, 'compaction_requests');
  if (!fs.existsSync(dir)) return [];
  const results: GrokCompactionRecord[] = [];
  try {
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.json')) continue;
      const p = path.join(dir, file);
      try {
        const raw = fs.readFileSync(p, 'utf-8');
        const data = JSON.parse(raw);
        if (!Array.isArray(data.chat_history) || data.chat_history.length === 0) continue;
        const createdAt = typeof data.created_at === 'string' ? data.created_at : '';
        const createdAtMs = createdAt ? Date.parse(createdAt) : NaN;
        results.push({
          requestId: String(data.request_id || file.replace(/\.json$/, '')),
          createdAt,
          createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : 0,
          trigger: typeof data.trigger === 'string' ? data.trigger : undefined,
          model: typeof data.model === 'string' ? data.model : undefined,
          summary: typeof data.summary === 'string' ? data.summary : undefined,
          error: data.error == null ? null : String(data.error),
          entries: data.chat_history,
          source: 'compaction_requests',
        });
      } catch { /* 跳过损坏文件 */ }
    }
  } catch { return []; }
  results.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return results;
}

// ==================== compact: 新版 segment markdown（CLI ≥ 2026-09-30） ====================

/** segment 转录里的工具调用占位 id 前缀；真 id 由 updates.jsonl 的 tool_call 更新回填 */
const SEGMENT_TOOL_ID_PREFIX = 'grok-seg-';

/**
 * backend tool（ws_/ctc_ 前缀）子动作 id → 轮次 key，非 backend 返回 null。
 * 服务端 agentic sampler 在一次模型响应里 fan-out 多个子动作（search/open_page 各一条），
 * id 形如 `ws_<响应id>_call-<call组>-<全局工具序号>`；同 (类型, 响应id, call组) = 一轮搜索。
 * （id 由服务端生成、CLI 原样透传，见 grok-build xai-grok-sampler responses.rs）
 */
export function grokBackendToolRoundKey(toolCallId: string): string | null {
  const m = /^(ws|ctc)_(.+?)_(call-.+?)-\d+$/.exec(toolCallId || '');
  return m ? `${m[1]}|${m[2]}|${m[3]}` : null;
}

/** updates.jsonl `tool_call` 更新解析出的工具真值 */
type GrokToolIndexEntry = {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** xAI 后端工具（web / x search）：正文侧常缺，靠 updates 补齐 */
  backend: boolean;
};

function grokSegmentToolCallId(sessionId: string, segIndex: number, turn: number, i: number): string {
  return `${SEGMENT_TOOL_ID_PREFIX}${sessionId}-${segIndex}-${turn}-${i}`;
}

/**
 * segment turn 序列 → wire 形状 entries，让下游 entry 循环零改动复用。
 * - System / 纯 preamble 的 Human：原样带出，下游既有 isGrokSyntheticUserText 判定会跳过
 * - Assistant：文本 + 工具调用占位（参数留空，等 updates 回填）
 * - Function：FIFO 配给最早的未配对 tool_call（markdown 严格按「请求→回包」顺序渲染）
 */
function grokSegmentTurnsToEntries(
  turns: GrokSegmentTurn[],
  sessionId: string,
  segIndex: number,
): any[] {
  const entries: any[] = [];
  const pending: string[] = [];
  for (let ti = 0; ti < turns.length; ti++) {
    const turn = turns[ti];
    if (turn.kind === 'function') {
      const callId = pending.shift();
      if (!callId) continue; // 无对应请求（markdown 截断）→ 丢弃，避免造出无主 tool_result
      entries.push({ type: 'tool_result', tool_call_id: callId, content: turn.text });
      continue;
    }
    if (turn.kind === 'system') {
      entries.push({ type: 'system', content: turn.text });
      continue;
    }
    if (turn.kind === 'human') {
      // 首个 turn 可能把 <user_info>/<rules> 前言与 <user_query> 渲染进同一条 Human，
      // 不剥前言就会被 isGrokSyntheticUserText 当 synthetic 整条丢掉（prompt 就没了）
      const text = stripGrokUserPreamble(turn.text) || turn.text;
      entries.push({
        type: 'user',
        content: [{ type: 'text', text }],
        ...(/<user_query>/.test(text) ? {} : { synthetic_reason: 'system_reminder' }),
      });
      continue;
    }
    const toolCalls = turn.tools.map((name, i) => {
      const id = grokSegmentToolCallId(sessionId, segIndex, turn.n, i);
      pending.push(id);
      return { id, name, arguments: '' };
    });
    entries.push({ type: 'assistant', content: turn.text, tool_calls: toolCalls });
  }
  return entries;
}

/** 剥掉 user 前言块（<user_info> / <system-reminder>），只留 <user_query> 等真内容 */
function stripGrokUserPreamble(text: string): string {
  return (text || '')
    .replace(/<user_info>[\s\S]*?<\/user_info>/gi, '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .trim();
}

/**
 * updates.jsonl 的 `tool_call` 更新 → 按落盘顺序的工具真值队列（真 id / 真名 / 真参数）。
 * compact 前后的调用都在同一份 updates 里，靠顺序与 segment 转录 / chat_history 天然对齐。
 * 这份清单是**权威口径**：grok 自落的 `signals.toolCallCount` 与它逐条一致。
 */
function readGrokToolCallIndex(sessionDir: string): GrokToolIndexEntry[] {
  const out: GrokToolIndexEntry[] = [];
  for (const row of readUpdatesJsonl(sessionDir)) {
    const update = row?.params?.update;
    if (update?.sessionUpdate !== 'tool_call' || !update.toolCallId) continue;
    const args = parseGrokRawInput(update.rawInput);
    const name = grokToolCallDisplayName(update, args);
    if (!name) continue;
    out.push({
      id: String(update.toolCallId),
      name,
      args,
      // 只信 _meta.backend：`web_fetch` 之类虽像 web 工具，却是 grok 的本地工具，照常进转录
      backend: update._meta?.backend === true,
    });
  }
  return out;
}

/**
 * 工具展示名。backend_tool（xAI 的 Web search / X search）的 `title` 是
 * `'Web search:'`（搜索词为空、名字里带冒号），真名在 `rawInput.variant`（`WebSearch` / `XSearch`）。
 */
function grokToolCallDisplayName(update: any, args: Record<string, unknown>): string {
  const variant = typeof args.variant === 'string' ? args.variant : '';
  if (variant) {
    if (/^X[A-Z]/.test(variant)) return 'x_' + variant.slice(1).toLowerCase();
    return variant
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .toLowerCase();
  }
  const title = String(update?.title || update?._meta?.['x.ai/tool']?.name || '').trim();
  return title.replace(/[:：]\s*$/, '');
}

/** 工具真实状态：updates 的 `tool_call_update.status` + events 的 `tool_completed.outcome`（failed 优先） */
function readGrokToolStatusMap(sessionDir: string): Map<string, string> {
  const map = new Map<string, string>();
  const put = (id: string, status: string) => {
    if (!id || !status) return;
    const prev = map.get(id);
    if (!prev || grokToolStatusRank(status) >= grokToolStatusRank(prev)) map.set(id, status);
  };
  for (const row of readUpdatesJsonl(sessionDir)) {
    const update = row?.params?.update;
    if (update?.sessionUpdate !== 'tool_call_update' || !update.toolCallId) continue;
    put(String(update.toolCallId), typeof update.status === 'string' ? update.status : '');
  }
  for (const row of readGrokToolCompletedEvents(sessionDir)) {
    if (row.outcome === 'error') put(row.id, 'failed');
  }
  return map;
}

/** events.jsonl 的 `tool_completed`（失败真相：updates 的 status 恒 completed） */
function readGrokToolCompletedEvents(sessionDir: string): Array<{ id: string; outcome: string }> {
  const out: Array<{ id: string; outcome: string }> = [];
  for (const row of readJsonlCached(path.join(sessionDir, 'events.jsonl')) ?? []) {
    if (row?.type !== 'tool_completed' || !row.tool_call_id) continue;
    out.push({ id: String(row.tool_call_id), outcome: String(row.outcome || '') });
  }
  return out;
}

/**
 * 名字序列对齐：返回 aIndex → bIndex。
 *
 * 刻意用**顺序贪心**而非 LCS：segment 转录的 `[tool_request:]` 序列与 updates 的 `tool_call`
 * 序列实测**逐条同名、顺序一致**（pre-compact 就是 updates 的连续前缀），从 cursor 往后找第一个
 * 同名就够。LCS 只保证长度最优、不保证位置，回溯会把靠后的调用配到 post-compact 区域去
 * （实测 146→149、153→176），反而让真正的 pre-compact 调用被当成"缺失"再补一遍 → 重复计数。
 *
 * 单个名字找不到时不推进 cursor，后续继续往后找，避免一处缺失导致整段错位。
 */
function alignToolNameSequence(a: string[], b: string[]): Map<number, number> {
  const pairs = new Map<number, number>();
  let j = 0;
  for (let i = 0; i < a.length; i++) {
    while (j < b.length && b[j] !== a[i]) j++;
    if (j >= b.length) break;
    pairs.set(i, j);
    j++;
  }
  return pairs;
}

/**
 * 工具调用真值回填（对所有 grok session 生效，不限有无 compact）：
 *
 * 1. **占位回填** —— segment 转录还原出的 `grok-seg-*` 占位 id 换成 updates.jsonl 的真 id / 名 / 参数。
 *    实测 compact 前的调用数与转录的 `[tool_request:]` 数严格一致，正常情况全量命中。
 * 2. **backend 补齐** —— updates.jsonl 是工具调用的权威清单，但 backend_tool（xAI 的
 *    `Web search` / `X search`）**不进 segment 转录，compact 时又会从 chat_history 被删**，
 *    只剩元数据。这类按 updates 序号挂到时间上最近的前一个 assistant step 上。
 *
 * status 统一由 `collectToolResultsFromUpdates` 给；补进来的 backend tool 若无终态，
 * 这里显式补 `completed` —— 不给会被 `applyGrokStaleToolTimeouts` 当成卡死而误报超时失败。
 */
function resolveGrokToolCalls(sessionDir: string, entries: any[]): void {
  const index = readGrokToolCallIndex(sessionDir);
  if (!index.length) return;

  const toolCalls: Array<{ call: any; entry: any }> = [];
  const assistants: any[] = [];
  for (const entry of entries) {
    if (entry?.type !== 'assistant') continue;
    assistants.push(entry);
    if (!Array.isArray(entry.tool_calls)) entry.tool_calls = [];
    for (const call of entry.tool_calls) toolCalls.push({ call, entry });
  }
  if (!assistants.length) return;

  // ---- 1. segment 占位 id → 真值（按工具名 LCS 对齐） ----
  const placeholders = toolCalls.filter((t) => String(t.call?.id || '').startsWith(SEGMENT_TOOL_ID_PREFIX));
  if (placeholders.length) {
    const pairs = alignToolNameSequence(
      placeholders.map((t) => String(t.call?.name || '')),
      index.map((t) => t.name),
    );
    const remap = new Map<string, string>();
    for (const [ai, bi] of pairs) {
      const { call } = placeholders[ai];
      const real = index[bi];
      const oldId = String(call.id || '');
      if (!oldId) continue;
      call.id = real.id;
      if (real.args && Object.keys(real.args).length) call.arguments = real.args;
      remap.set(oldId, real.id);
    }
    for (const entry of entries) {
      if (entry?.type !== 'tool_result' || !entry.tool_call_id) continue;
      const real = remap.get(String(entry.tool_call_id));
      if (real) entry.tool_call_id = real;
    }
    // 对不上的占位是**无源数据**（转录渲染了但 updates 没记），没有真 id / 参数 / 状态，
    // 留着只污染统计。走到这里说明 updates 可用，故直接剔除。
    const stale = new Set(placeholders.filter((_, i) => !pairs.has(i)).map((t) => t.call));
    if (stale.size) {
      for (const entry of assistants) {
        entry.tool_calls = entry.tool_calls.filter((c: any) => !stale.has(c));
      }
    }
  }

  // ---- 2. backend_tool_call entry 的 id 与 updates 共享同一套编号（实测 17/17 全命中），
  //         故只补它缺的参数/状态，不改 id；改 id 会与第 3 步的补挂重复计数。
  const indexById = new Map<string, GrokToolIndexEntry>();
  for (const t of index) indexById.set(t.id, t);
  const statuses = readGrokToolStatusMap(sessionDir);
  /** tool_call id → 承载它的 assistant entry（补挂时用它就近落位） */
  const host = new Map<string, any>();
  const covered = new Set<string>();
  for (const t of toolCalls) {
    const id = String(t.call?.id || '');
    if (!id) continue;
    covered.add(id);
    host.set(id, t.entry);
  }
  for (const entry of entries) {
    if (entry?.type !== 'backend_tool_call') continue;
    const kind = (entry.kind && typeof entry.kind === 'object' ? entry.kind : {}) as Record<string, unknown>;
    const id = String(kind.id || kind.call_id || kind.toolCallId || '');
    if (!id) continue;
    covered.add(id);
    const real = indexById.get(id);
    if (real) {
      // 参数优先用 entry 独有的 action（query/url 是子动作级真信息）；
      // updates 的 rawInput 只有 {variant, backend}，作兜底
      const action = (kind.action && typeof kind.action === 'object'
        ? kind.action
        : null) as Record<string, unknown> | null;
      const actionArgs: Record<string, unknown> = action
        ? {
          ...(typeof action.type === 'string' ? { action: action.type } : {}),
          ...(typeof action.query === 'string' ? { query: action.query } : {}),
          ...(typeof action.url === 'string' ? { url: action.url } : {}),
        }
        : {};
      if (Object.keys(actionArgs).length) kind.input = actionArgs;
      else if (real.args && Object.keys(real.args).length) kind.input = real.args;
      const status = statuses.get(id);
      if (status) entry.status = status;
    }
  }

  // ---- 3. updates 里有、正文侧完全没出现的调用（compact 吞掉的 backend_tool）按 updates 序号补挂 ----
  // 从前往后走，维护「最近的前一个已覆盖调用」作为补挂宿主
  let cursor: any = null;
  for (const real of index) {
    if (covered.has(real.id)) {
      cursor = host.get(real.id) || cursor;
      continue;
    }
    // 就近挂到前一个已覆盖调用的 assistant step；没有就挂到第一个 assistant
    const target = cursor || assistants[0];
    target.tool_calls.push({
      id: real.id,
      name: real.name,
      arguments: real.args,
      // 无结果正文可给；状态缺失时补 completed，否则会被 applyGrokStaleToolTimeouts 误判超时失败
      status: statuses.get(real.id) || 'completed',
    });
    covered.add(real.id);
    host.set(real.id, target);
    cursor = target;
  }
}

/** 读取 compaction/segment_*.md（grok CLI 新版），每段 = 一次 compact 前的完整转录 */
function readCompactionSegments(sessionDir: string): GrokCompactionRecord[] {
  const dir = path.join(sessionDir, 'compaction');
  if (!fs.existsSync(dir)) return [];
  const records: GrokCompactionRecord[] = [];
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => /^segment_\d+\.md$/.test(f));
  } catch {
    return [];
  }
  for (const file of files.sort()) {
    try {
      const seg = parseGrokSegmentMarkdown(fs.readFileSync(path.join(dir, file), 'utf-8'), file);
      if (!seg || !seg.turns.length) continue;
      const entries = grokSegmentTurnsToEntries(seg.turns, path.basename(sessionDir), seg.index);
      if (!entries.length) continue;
      records.push({
        requestId: `segment-${seg.index}`,
        createdAt: seg.createdAt || '',
        createdAtMs: seg.createdAtMs,
        summary: seg.summary,
        entries,
        source: 'segment_md',
        index: seg.index,
      });
    } catch { /* 跳过损坏的段 */ }
  }
  // 真 id 回填统一在 listGrokCodeMessages 里对全部 entries 做（那里才看得到 chat_history 侧）
  return records.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
}

/** 从 entry 提取文本内容（用于判断续写摘要等） */
function getEntryText(e: any): string {
  if (Array.isArray(e.content)) {
    return e.content.map((c: any) => c.text || '').filter(Boolean).join('\n');
  }
  return String(e.content || '');
}

/** 是否为 compaction prompt（compact 时发给 LLM 的摘要请求，不是真实用户消息） */
function isCompactionPrompt(text: string): boolean {
  return /^Your task is to produce a faithful, concise summary/i.test((text || '').trim());
}

/**
 * `rawInput` 是 Python dict 字面量（`{'target_file': '/a/b'}`），不是 JSON。
 * 先试 JSON，再做 Python→JSON 转换（单引号字符串 + `True/False/None` 字面量），
 * 最后退化成 {raw}（无损，UI 仍能看到原文）。
 */
function parseGrokRawInput(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  const tryJson = (s: string): Record<string, unknown> | null => {
    try {
      const v = JSON.parse(s || '{}');
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const direct = tryJson(raw);
  if (direct) return direct;
  // Python 单引号字符串 → JSON 双引号；内部已转义的 \" \\ \n 保持原样
  const quoted = /'((?:[^'\\]|\\.)*)'/g;
  let converted = raw.replace(quoted, (_, body: string) => `"${body.replace(/"/g, '\\"')}"`);
  // Python 的 True/False/None 不是合法 JSON，光换引号仍会解析失败（grok 的 rawInput 里遍地都是）。
  // 只替换「作为 dict 值 / list 元素」位置上的裸字面量，字符串内容不受影响。
  converted = converted.replace(
    /([:,[]\s*)(True|False|None)(\s*[,}\]])/g,
    (_, pre: string, kw: string, post: string) => `${pre}${kw === 'True' ? 'true' : kw === 'False' ? 'false' : 'null'}${post}`,
  );
  const asJson = tryJson(converted);
  if (asJson) return asJson;
  return { raw };
}

/** updates.jsonl 的 method 两种：session/update（主流）与 _x.ai/session/update（turn_completed 等） */
function isGrokSessionUpdateMethod(method: unknown): boolean {
  return method === 'session/update' || method === '_x.ai/session/update';
}

/** 取消类 stop_reason：用户按 ESC / harness 取消本轮 */
const GROK_CANCEL_STOP_REASONS = new Set([
  'cancelled',
  'canceled',
  'cancel',
  'aborted',
  'interrupted',
  'user_cancel',
  'user_cancelled',
]);

/** 会话「仍在跑」的 update 类型（新一轮 turn / 新工具 / 新输出） */
const GROK_ACTIVITY_UPDATES = new Set([
  'turn_started',
  'tool_call',
  'tool_call_update',
  'agent_message',
  'user_message',
  'message',
]);

/**
 * 读 updates.jsonl 最后一条 turn_completed 的 stop_reason。
 *
 * 关键：用户取消时 grok 只在 updates.jsonl 落 turn_completed(stop_reason=cancelled)，
 * chat_history 里既没有 abort 记录、也没有 assistant 收尾消息（最后一条常是 tool_result），
 * 于是 checkSessionStatus 会把 session 误判成 in-progress（列表/详情都显示「进行中」）。
 *
 * 判定要忽略 turn_completed 之后的非活动尾行（grok 会补写 session_recap 之类摘要），
 * 但若其后出现新活动（新一轮 turn / 新工具调用），说明会话又跑起来了，不算取消终态。
 */
export function readGrokLastTurnStopReason(sessionDir: string): string | undefined {
  if (!sessionDir || !fs.existsSync(sessionDir)) return undefined;
  const rows = readUpdatesJsonl(sessionDir);
  let turnIdx = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!isGrokSessionUpdateMethod(row?.method)) continue;
    if (row?.params?.update?.sessionUpdate === 'turn_completed') {
      turnIdx = i;
      break;
    }
  }
  if (turnIdx < 0) return undefined;
  // turn_completed 之后还有新活动 → 会话已续上，不是取消终态
  for (let i = turnIdx + 1; i < rows.length; i++) {
    const row = rows[i];
    if (!isGrokSessionUpdateMethod(row?.method)) continue;
    const su = row?.params?.update?.sessionUpdate;
    if (typeof su === 'string' && GROK_ACTIVITY_UPDATES.has(su)) return undefined;
  }
  const reason = rows[turnIdx]?.params?.update?.stop_reason;
  const norm = typeof reason === 'string' ? reason.toLowerCase() : undefined;
  return norm && GROK_CANCEL_STOP_REASONS.has(norm) ? norm : undefined;
}

/** Grok tool 失败分类（wire failed 后可 soft 降级） */
export type GrokToolErrorKind =
  | 'file_not_found'
  | 'file_too_large'
  | 'file_read_error'
  | 'invalid_args'
  | 'edit_no_match'
  | 'edit_noop'
  | 'cross_host_redirect'
  | 'http_error'
  | 'blocked'
  | 'mcp_error'
  | 'execution_failed'
  | 'timeout'
  | 'unknown';

export type GrokToolErrorSeverity = 'hard' | 'soft';

/** soft：可重试引导（截断/跨域跳转），不计入 ToolSucc 失败 */
const GROK_SOFT_ERROR_KINDS = new Set<GrokToolErrorKind>([
  'file_too_large',
  'cross_host_redirect',
]);

function stringifyGrokToolVal(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (typeof o.message === 'string') return o.message;
    if (typeof o.error === 'string') return o.error;
    if (typeof o.Error === 'string') return o.Error;
    if (typeof o.text === 'string') return o.text;
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  }
  return String(v);
}

function extractGrokContentText(content: unknown): string | undefined {
  if (content == null) return undefined;
  if (typeof content === 'string' && content) return content;
  if (!Array.isArray(content)) return undefined;
  const texts = content
    .map((c: any) => c?.content?.text ?? c?.text ?? (typeof c === 'string' ? c : null))
    .filter(Boolean);
  return texts.length ? texts.join('\n') : undefined;
}

/** 从 rawOutput 结构取 kind + 文本 */
function extractGrokRawOutputInfo(raw: unknown): { kind?: GrokToolErrorKind; text?: string } {
  if (raw == null) return {};
  if (typeof raw === 'string') return { text: raw };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { text: stringifyGrokToolVal(raw) };
  }
  const o = raw as Record<string, unknown>;

  // { error: 'tool_execution_failed', message }
  if (typeof o.error === 'string' || typeof o.message === 'string') {
    const msg = [typeof o.message === 'string' ? o.message : '', typeof o.error === 'string' ? o.error : '']
      .filter(Boolean)
      .join(': ');
    const lower = msg.toLowerCase();
    let kind: GrokToolErrorKind = 'execution_failed';
    if (/auto mode blocked|was not executed/i.test(msg)) kind = 'blocked';
    else if (/http|redirect|request failed/i.test(lower)) kind = 'http_error';
    return { kind, text: msg };
  }

  if (o.FileNotFound != null) {
    return { kind: 'file_not_found', text: stringifyGrokToolVal(o.FileNotFound) };
  }
  if (o.FileTooLarge != null) {
    return { kind: 'file_too_large', text: stringifyGrokToolVal(o.FileTooLarge) };
  }
  if (o.FileReadError != null) {
    return { kind: 'file_read_error', text: stringifyGrokToolVal(o.FileReadError) };
  }
  if (o.CrossHostRedirect != null) {
    const cr = o.CrossHostRedirect as Record<string, unknown>;
    const host = cr.original_host ?? cr.originalHost ?? '';
    const url = cr.redirect_url ?? cr.redirectUrl ?? '';
    return {
      kind: 'cross_host_redirect',
      text: `Error: cross-host redirect from ${host} to ${url}. Make a new web_fetch call with the redirect URL if needed.`,
    };
  }
  if (o.NoMatchesFound != null) {
    return { kind: 'edit_no_match', text: stringifyGrokToolVal(o.NoMatchesFound) };
  }
  if (o.InvalidInput != null) {
    const t = stringifyGrokToolVal(o.InvalidInput);
    if (/same/i.test(t)) return { kind: 'edit_noop', text: t };
    return { kind: 'invalid_args', text: t };
  }
  // MCP: { type:'MCP', tool_name, output: { Error } }
  if (o.type === 'MCP' || o.tool_name != null || o.server_name != null) {
    const out = o.output;
    const toolName = typeof o.tool_name === 'string' ? o.tool_name : 'mcp';
    let body = '';
    if (out && typeof out === 'object') {
      const oo = out as Record<string, unknown>;
      body = stringifyGrokToolVal(oo.Error ?? oo.error ?? oo.message ?? out);
    } else {
      body = stringifyGrokToolVal(out);
    }
    return {
      kind: 'mcp_error',
      text: body ? `MCP ${toolName}: ${body}` : `MCP ${toolName} failed`,
    };
  }

  // 成功类结构化输出
  if (typeof o.output_for_prompt === 'string') return { text: o.output_for_prompt };
  if (typeof (o.FileContent as any)?.content === 'string') {
    return { text: (o.FileContent as any).content };
  }
  if (typeof (o.Content as any)?.content === 'string') {
    return { text: (o.Content as any).content };
  }
  if (Array.isArray(o.output) && o.output.length) {
    return {
      text: o.output.map((x: any) => (typeof x === 'string' ? x : JSON.stringify(x))).join('\n'),
    };
  }
  return { text: stringifyGrokToolVal(raw) };
}

/** 从失败文本推断 kind（chat_history-only 或 raw 缺字段时） */
export function classifyGrokToolErrorText(text: string): {
  kind: GrokToolErrorKind;
  severity: GrokToolErrorSeverity;
} {
  const t = text || '';
  let kind: GrokToolErrorKind = 'unknown';
  if (/exceeds the maximum allowed tokens|FileTooLarge|try a smaller `limit`/i.test(t)) {
    kind = 'file_too_large';
  } else if (/cross-host redirect/i.test(t)) {
    kind = 'cross_host_redirect';
  } else if (/does not exist|FileNotFound|No such file/i.test(t)) {
    kind = 'file_not_found';
  } else if (/Failed to parse arguments|missing field|invalid type|InvalidInput/i.test(t)) {
    kind = 'invalid_args';
  } else if (/string to replace was not found|NoMatchesFound/i.test(t)) {
    kind = 'edit_no_match';
  } else if (/Old string and new string are the same/i.test(t)) {
    kind = 'edit_noop';
  } else if (/Auto mode blocked|was not executed/i.test(t)) {
    kind = 'blocked';
  } else if (/Cannot read binary|not readable as UTF-8|FileReadError/i.test(t)) {
    kind = 'file_read_error';
  } else if (/HTTP request failed|too many redirects|error sending request/i.test(t)) {
    kind = 'http_error';
  } else if (/timed out|timeout/i.test(t)) {
    kind = 'timeout';
  } else if (/MCP |via `use_tool`|Managed MCP/i.test(t)) {
    kind = 'mcp_error';
  } else if (/Tool `.+` failed/i.test(t)) {
    kind = 'execution_failed';
  }
  const severity: GrokToolErrorSeverity = GROK_SOFT_ERROR_KINDS.has(kind) ? 'soft' : 'hard';
  return { kind, severity };
}

/**
 * 对 wire failed 做分类：soft（截断/跨域跳转）不计入 hard fail。
 * rawOutput 优先，其次 result/content 文本。
 */
export function classifyGrokToolFailure(input: {
  result?: unknown;
  rawOutput?: unknown;
  content?: unknown;
}): {
  kind: GrokToolErrorKind;
  severity: GrokToolErrorSeverity;
  message: string;
} {
  const fromRaw = extractGrokRawOutputInfo(input.rawOutput);
  const fromContent = extractGrokContentText(input.content);
  const fromResult = typeof input.result === 'string'
    ? input.result
    : input.result != null
      ? stringifyGrokToolVal(input.result)
      : undefined;
  const message = (fromRaw.text || fromContent || fromResult || '').trim();
  if (fromRaw.kind) {
    const severity: GrokToolErrorSeverity = GROK_SOFT_ERROR_KINDS.has(fromRaw.kind) ? 'soft' : 'hard';
    return { kind: fromRaw.kind, severity, message };
  }
  const cls = classifyGrokToolErrorText(message);
  return { ...cls, message };
}

/** 把 updates 里 content/rawOutput 压成前端好展示的 result（优先可读文本） */
function normalizeGrokToolResult(u: any): unknown {
  const contentText = extractGrokContentText(u.content);
  if (contentText) return contentText;

  if (typeof u.content === 'string' && u.content) return u.content;

  const raw = u.rawOutput;
  if (raw == null) {
    return u.status === 'completed' ? { status: 'completed', title: u.title } : undefined;
  }
  const info = extractGrokRawOutputInfo(raw);
  if (info.text) return info.text;
  return raw;
}

/**
 * chat_history tool_result content 内嵌的后台任务状态：
 * `<task-id>…</task-id>\n<status>running</status>` → running（任务已后台化、仍在跑）；
 * 无 `<status>` 标记（普通 exit/workspace_result）→ undefined，调用方回落 completed。
 */
function grokToolResultStatusFromContent(content: unknown): string | undefined {
  if (typeof content !== 'string') return undefined;
  const m = content.match(/<status>\s*([^<\s]+)\s*<\/status>/i);
  if (!m) return undefined;
  const s = m[1].toLowerCase();
  if (['in_progress', 'pending', 'running'].includes(s)) return 'running';
  if (['completed', 'success', 'done'].includes(s)) return 'completed';
  return s; // failed/error 等原样保留
}

/** updates tool_call_update：`[bg]` 前缀的 completed 表示「已后台化」而非任务完成 */
function grokUpdatesToolStatus(u: any): string | undefined {
  let status = typeof u.status === 'string' && u.status ? u.status : undefined;
  if (status === 'completed' && String(u.title || '').startsWith('[bg]')) {
    return 'running';
  }
  return status;
}

/** tool 结果 + wire status（in_progress 时仍可有 partial result 供展示） */
type GrokToolResultEntry = {
  result?: unknown;
  status?: string;
  errorKind?: GrokToolErrorKind;
  errorSeverity?: GrokToolErrorSeverity;
};

/**
 * tool status 终态优先级（越高越“最终”）。
 * chat_history 的 tool_result 一律可标 completed，但 updates 的 failed 必须能盖掉它；
 * 同时 completed 不可被 in_progress 回退。
 */
function grokToolStatusRank(status?: string): number {
  const s = (status || '').toLowerCase();
  if (s === 'failed' || s === 'error') return 40;
  if (s === 'completed' || s === 'success' || s === 'done') return 30;
  if (s === 'in_progress' || s === 'pending' || s === 'running' || s === 'calling') return 10;
  return 0;
}

/** 合并 tool result/status：result 取有值侧；status 取 rank 更高者 */
function mergeGrokToolResultEntry(
  prev: GrokToolResultEntry | undefined,
  next: GrokToolResultEntry,
): GrokToolResultEntry {
  if (!prev) return next;
  const prevRank = grokToolStatusRank(prev.status);
  const nextRank = grokToolStatusRank(next.status);
  const status = nextRank >= prevRank
    ? (next.status || prev.status)
    : (prev.status || next.status);
  // kind 跟随更高 rank 侧；同 rank 时 next 覆盖
  const useNextMeta = nextRank >= prevRank;
  return {
    result: next.result !== undefined ? next.result : prev.result,
    status,
    errorKind: useNextMeta
      ? (next.errorKind ?? prev.errorKind)
      : (prev.errorKind ?? next.errorKind),
    errorSeverity: useNextMeta
      ? (next.errorSeverity ?? prev.errorSeverity)
      : (prev.errorSeverity ?? next.errorSeverity),
  };
}

/**
 * wire failed → 分类；soft 降为 completed（不计入 ToolSucc 失败），
 * hard 保留 failed，并规范化 result 文本。
 */
function finalizeGrokToolEntry(entry: GrokToolResultEntry): GrokToolResultEntry {
  const st = (entry.status || '').toLowerCase();
  if (st !== 'failed' && st !== 'error') return entry;
  const cls = classifyGrokToolFailure({ result: entry.result });
  const kind = entry.errorKind || cls.kind;
  const severity: GrokToolErrorSeverity = entry.errorSeverity
    || (GROK_SOFT_ERROR_KINDS.has(kind) ? 'soft' : 'hard');
  const result = cls.message || entry.result;
  if (severity === 'soft') {
    return {
      result,
      status: 'completed',
      errorKind: kind,
      errorSeverity: 'soft',
    };
  }
  return {
    result,
    status: 'failed',
    errorKind: kind,
    errorSeverity: 'hard',
  };
}

/** 从 updates.jsonl 收集 tool_call_update / task_completed 的 result/status（未 soft 降级；调用方 merge 后再 finalize） */
function collectToolResultsFromUpdates(sessionDir: string): Map<string, GrokToolResultEntry> {
  const map = new Map<string, GrokToolResultEntry>();
  // bg 任务 task_id → 原 toolCallId（新版两者相同；旧版 task_id 是独立 uuid）
  const taskIdToCall = new Map<string, string>();
  for (const row of readUpdatesJsonl(sessionDir)) {
    if (!isGrokSessionUpdateMethod(row?.method)) continue;
    const u = row?.params?.update;
    if (!u) continue;
    // bg 任务终态回填：`[bg]` completed 只是后台化，真正终态在 task_completed。
    // 缺此回填 tool 会永远停在 running，全局扫描的 checkSessionStatus 便误判
    // 整个 session 为 in-progress。bg 命令 exit_code 语义由后续
    // get_command_or_subagent_output 承载，此处只标启动成功。
    if (u.sessionUpdate === 'task_backgrounded') {
      const taskId = typeof u.task_id === 'string' ? u.task_id : undefined;
      const callId = typeof u.tool_call_id === 'string' ? u.tool_call_id : undefined;
      if (taskId && callId) taskIdToCall.set(taskId, callId);
      continue;
    }
    if (u.sessionUpdate === 'task_completed') {
      const taskId = typeof u.task_snapshot?.task_id === 'string' ? u.task_snapshot.task_id : undefined;
      const id = taskId ? taskIdToCall.get(taskId) ?? taskId : undefined;
      if (id) {
        map.set(id, mergeGrokToolResultEntry(map.get(id), { status: 'completed' }));
      }
      continue;
    }
    if (u.sessionUpdate !== 'tool_call_update') continue;
    const id = u.toolCallId;
    if (!id) continue;
    const result = normalizeGrokToolResult(u);
    const status = grokUpdatesToolStatus(u);
    if (status === 'failed' || status === 'error') {
      const cls = classifyGrokToolFailure({
        result,
        rawOutput: u.rawOutput,
        content: u.content,
      });
      // 保留 wire failed；message 补全 MCP 等空 content
      map.set(id, mergeGrokToolResultEntry(map.get(id), {
        result: cls.message || result,
        status,
        errorKind: cls.kind,
        errorSeverity: cls.severity,
      }));
    } else {
      map.set(id, mergeGrokToolResultEntry(map.get(id), { result, status }));
    }
  }
  // events.jsonl 的 `tool_completed.outcome` 才是失败真相：updates 的 status 恒为 completed，
  // 失败只落在 events 上（compact 前后的调用都在同一份 events 里，故两条路径都受益）
  for (const ev of readGrokToolCompletedEvents(sessionDir)) {
    if (ev.outcome !== 'error') continue;
    const prev = map.get(ev.id);
    const cls = classifyGrokToolFailure({ result: prev?.result });
    map.set(ev.id, mergeGrokToolResultEntry(prev, {
      status: 'failed',
      ...(cls.kind !== 'unknown' ? { errorKind: cls.kind, errorSeverity: cls.severity } : {}),
    }));
  }
  return map;
}

function parseToolArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== 'string') return {};
  try {
    const v = JSON.parse(raw || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : { value: v };
  } catch {
    return { raw };
  }
}

/** 按 toolCallId 回填已创建 assistant 的 toolCalls.result/status（status 不降级） */
function backfillToolResult(
  messages: GrokMessageItem[],
  callId: string,
  result: unknown,
  status = 'completed',
): void {
  if (!callId || result === undefined) return;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'assistant') continue;
    const tc = m.toolCalls.find((t) => t.toolCallId === callId);
    if (tc) {
      if (tc.result === undefined) tc.result = result;
      if (grokToolStatusRank(status) >= grokToolStatusRank(tc.status)) {
        tc.status = status;
      }
      return;
    }
  }
}

function toolEntryToFields(entry?: GrokToolResultEntry): {
  result?: unknown;
  status?: string;
  errorKind?: GrokToolErrorKind;
  errorSeverity?: GrokToolErrorSeverity;
} {
  if (!entry) return {};
  return {
    result: entry.result,
    status: entry.status,
    errorKind: entry.errorKind,
    errorSeverity: entry.errorSeverity,
  };
}

/** updates 末尾 retry_state（其后若有其它 sessionUpdate 则不算卡住） */
export type GrokRetryState = {
  type: string;
  attempt?: number;
  maxRetries?: number;
  reason: string;
  tsMs: number;
  lastDeltaMs?: number;
};

export function readGrokLastRetryState(sessionDir: string): GrokRetryState | null {
  const rows = readUpdatesJsonl(sessionDir);
  let lastSu: string | undefined;
  let last: GrokRetryState | null = null;
  let prevRetryTs = 0;
  for (const row of rows) {
    if (!isGrokSessionUpdateMethod(row?.method)) continue;
    const u = row?.params?.update;
    if (!u?.sessionUpdate) continue;
    lastSu = u.sessionUpdate;
    if (u.sessionUpdate !== 'retry_state') {
      last = null;
      continue;
    }
    const tsMs = grokWireTsToMs(row?.params?._meta?.agentTimestampMs)
      || grokWireTsToMs(row?.timestamp);
    const reason = String(u.message || u.reason || '').trim();
    last = {
      type: typeof u.type === 'string' ? u.type : 'retrying',
      attempt: Number.isFinite(Number(u.attempt)) ? Number(u.attempt) : undefined,
      maxRetries: Number.isFinite(Number(u.max_retries)) ? Number(u.max_retries) : undefined,
      reason,
      tsMs,
      lastDeltaMs: prevRetryTs > 0 && tsMs > prevRetryTs ? tsMs - prevRetryTs : undefined,
    };
    if (tsMs > 0) prevRetryTs = tsMs;
  }
  return lastSu === 'retry_state' ? last : null;
}

/**
 * retry_state 是否已是终态：type=failed 立即算；retrying 则看是否错过下一次 backoff。
 * 本机实测间隔约 10s→37s 递增；无间隔时兜底 15min，上限 30min，避免晚段 backoff 误杀。
 */
export function isGrokRetryStateTerminal(state: GrokRetryState, now = Date.now()): boolean {
  if (state.type === 'failed' || state.type === 'exhausted') return true;
  if (state.maxRetries != null && state.attempt != null && state.attempt >= state.maxRetries) {
    return true;
  }
  if (state.type !== 'retrying' || !state.tsMs) return false;
  const gap = state.lastDeltaMs != null
    ? Math.min(30 * 60_000, Math.max(120_000, state.lastDeltaMs * 3))
    : 15 * 60_000;
  return now - state.tsMs > gap;
}

/** calling/pending 超过此时长且 session 无新 updates → 视为 tool timeout */
export const GROK_CALLING_STALE_MS = 5 * 60_000;

function grokUpdatesLastActivityMs(sessionDir: string): number {
  let last = 0;
  for (const row of readUpdatesJsonl(sessionDir)) {
    if (!isGrokSessionUpdateMethod(row?.method)) continue;
    const ts = grokWireTsToMs(row?.params?._meta?.agentTimestampMs)
      || grokWireTsToMs(row?.timestamp);
    if (ts > last) last = ts;
  }
  return last;
}

/** 首 token 之前就静默超过此时长：进程大概率死在 waiting_for_model（与 tool timeout 同档） */
export const GROK_NEVER_TOKEN_STALE_MS = 5 * 60_000;

function grokFileMtimeMs(p: string): number {
  try { return fs.statSync(p).mtimeMs; } catch { return 0; }
}

/**
 * 会话在首 token 之前死掉：events.jsonl 有 turn_started/loop_started 却从无 first_token，
 * 且 updates/events 心跳静默超过 GROK_NEVER_TOKEN_STALE_MS。此时末条停在 user，
 * checkSessionStatus 会一直误判 in-progress —— 既无 retry_state、也无 tool call，
 * 两条既有兜底（retry 终态 / tool timeout）都不命中。
 * updates 末尾为 retry_state 时交回 retry 兜底（isGrokRetryStateTerminal），不抢判。
 * 保守兜底：已有 assistant 输出、无 events（旧会话）、心跳仍新鲜 → 一律不判。
 */
export function isGrokStaleBeforeFirstToken(
  sessionDir: string,
  hasAssistantOutput: boolean,
  now = Date.now(),
): boolean {
  if (hasAssistantOutput || !sessionDir) return false;
  const eventsPath = path.join(sessionDir, 'events.jsonl');
  if (!fs.existsSync(eventsPath)) return false;
  let started = false;
  for (const row of readJsonlCached(eventsPath) ?? []) {
    if (row?.type === 'first_token') return false;
    if (row?.type === 'turn_started' || row?.type === 'loop_started') started = true;
  }
  if (!started) return false;
  if (readGrokLastRetryState(sessionDir)) return false;
  const lastMs = Math.max(
    grokUpdatesLastActivityMs(sessionDir),
    grokFileMtimeMs(eventsPath),
    grokFileMtimeMs(path.join(sessionDir, 'updates.jsonl')),
  );
  return lastMs > 0 && now - lastMs > GROK_NEVER_TOKEN_STALE_MS;
}

function isGrokCallingLikeStatus(status?: string): boolean {
  const s = (status || '').toLowerCase();
  return !s || s === 'calling' || s === 'pending' || s === 'in_progress';
}

/**
 * 会话已停（无新 updates）但 tool 仍 calling：典型是 web_search/tool timeout 后进程死掉。
 * 不碰 running（后台任务可能很长）；由 last activity 相对 now 判断。
 */
function applyGrokStaleToolTimeouts(
  messages: GrokMessageItem[],
  sessionDir: string,
  summaryLastMs = 0,
  now = Date.now(),
): void {
  const lastMs = Math.max(grokUpdatesLastActivityMs(sessionDir), summaryLastMs);
  if (!lastMs || now - lastMs <= GROK_CALLING_STALE_MS) return;
  for (const m of messages) {
    if (m.role !== 'assistant') continue;
    const timed: string[] = [];
    for (const tc of m.toolCalls || []) {
      if (!isGrokCallingLikeStatus(tc.status)) continue;
      tc.status = 'failed';
      tc.errorKind = 'timeout';
      tc.errorSeverity = 'hard';
      if (tc.result == null) tc.result = 'tool timed out (session stalled)';
      timed.push(tc.name);
    }
    if (timed.length && !m.error) {
      m.error = {
        name: 'ToolTimeoutError',
        message: `${timed.join(', ')} timed out`,
      };
    }
  }
}

/**
 * user_cancel：用户/harness 取消工具执行时，chat_history 落一条 tool_result
 * `Tool execution was halted by the harness (user_cancel); the tool ... was not executed.`
 * （区别于 auto mode blocked 的 soft 拦截，故只认 user_cancel / halted by the harness）。
 * 缺此标记时最后一步停在 finish=tool-calls，checkSessionStatus 全局无终态 tool 便误判 in-progress。
 * 给承载该步的 assistant 补 MessageAbortedError，使会话终态归 aborted。
 */
function applyGrokUserCancelTerminal(messages: GrokMessageItem[]): void {
  for (const m of messages) {
    if (m.role !== 'assistant' || m.error) continue;
    const cancelled = (m.toolCalls || []).filter(
      (tc) => typeof tc.result === 'string' && /halted by the harness|user_cancel/i.test(tc.result),
    );
    if (!cancelled.length) continue;
    m.error = { name: 'MessageAbortedError', message: 'user cancelled tool execution' };
  }
}

function appendGrokRetryErrorMessage(
  messages: GrokMessageItem[],
  sessionId: string,
  sessionDir: string,
): void {
  const st = readGrokLastRetryState(sessionDir);
  if (!st || !isGrokRetryStateTerminal(st)) return;
  const errId = `grok-retry-error-${sessionId}`;
  const last = messages[messages.length - 1];
  if (last?.uuid === errId || last?.error) return;
  const ts = st.tsMs || last?.timestamp || Date.now();
  const reason = st.reason || 'request error: model request failed';
  messages.push({
    uuid: errId,
    sessionId,
    role: 'assistant',
    timestamp: ts,
    completedAt: ts,
    text: reason,
    toolCalls: [],
    parts: [{ type: 'text', text: reason, state: 'done' }],
    error: { name: 'RequestError', message: reason },
    parentID: last?.role === 'user' ? last.uuid : last?.parentID,
    timeSource: 'wall',
  });
}

export async function listGrokCodeMessages(params: {
  sessionId: string;
  sessionDir?: string;
}): Promise<GrokMessageItem[]> {
  const { sessionId, sessionDir: dirParam } = params;
  const dir = dirParam || findSessionDirById(sessionId);
  if (!dir || !fs.existsSync(dir)) {
    throw new Error(`Grok session not found: ${sessionId}`);
  }

  // 读取 summary 拿基础时间 + session 默认模型
  const sum = parseSummary(path.join(dir, 'summary.json'));
  // baseTime 用 last_active_at（agent 运行时不漂移），避免 updated_at 持续刷新导致 last_active_at 前移
  const baseTime = sum?.last_active_at
    ? new Date(sum.last_active_at).getTime()
    : (sum?.updated_at ? new Date(sum.updated_at).getTime() : Date.now());
  // summary.current_model_id 优先于 wire 缺省；勿硬编码 grok-build
  const sessionDefaultModel = normalizeGrokModelId(sum?.current_model_id);

  const chatEntries = await readChatHistory(dir);

  // 合并 compact 前的消息：compaction_requests 保存了 compact 时刻的完整 chat_history
  const compactionMeta = getGrokCompactionMeta(dir);
  const compactionReqs = compactionMeta.records;
  /** 每个 compact 缝合点：处理完该 entry 下标后插入 compact 消息 */
  const compactSeamEntryIndexes: Array<{ entryIndex: number; rec: GrokCompactionRecord }> = [];
  let entries: any[];
  /**
   * 后续 compact 及当前 chat_history：找到续写摘要后的新消息追加。
   * `dedupeTailQuery` 仅 segment 路径需要：compact 后的 chat_history 会**保留 compact 前的最后一条
   * user query**，而 segment 转录里也有它，不跳一次就会重复。老路径的 target 来自
   * compaction_requests，不存在这个重叠，保持原行为。
   */
  const appendAfterContinuation = (target: any[], source: any[], dedupeTailQuery = false) => {
    let found = false;
    for (const e of source) {
      if (!found) {
        if (isGrokContinuationSummary(getEntryText(e))) { found = true; }
        continue;
      }
      target.push(e);
    }
    // 安全兜底：若未找到续写摘要标记，退回全量追加
    if (!found) {
      const tail = dedupeTailQuery
        ? [...target].reverse().find((e) => e?.type === 'user')
        : undefined;
      const tailText = tail ? getEntryText(tail) : '';
      let skipped = false;
      for (const e of source) {
        if (e.type === 'system') continue;
        if (!skipped && tailText && e.type === 'user' && getEntryText(e) === tailText) {
          skipped = true;
          continue;
        }
        target.push(e);
      }
    }
  };
  /** 记录缝合点：处理完 entries 末条后插入该次 compact 的合成消息 */
  const pushSeam = (rec: GrokCompactionRecord) => {
    if (entries.length > 0) compactSeamEntryIndexes.push({ entryIndex: entries.length - 1, rec });
  };

  if (compactionReqs.length > 0 && compactionReqs[0].source === 'segment_md') {
    // 新版：每段 markdown 就是该次 compact 前的完整转录，段序直拼即可（段尾 = 缝合点）
    entries = [];
    for (const rec of compactionReqs) {
      entries.push(...rec.entries);
      pushSeam(rec);
    }
    appendAfterContinuation(entries, chatEntries, true);
  } else if (compactionReqs.length > 0) {
    // 旧版：最早一次 compact 的 chat_history：去 system prompt + 去末尾 compaction prompt
    const first = compactionReqs[0].entries;
    entries = first.filter((e: any, i: number) => {
      if (e.type === 'system') return false;
      // 末尾 compaction prompt（"Your task is to produce a faithful, concise summary..."）
      if (i === first.length - 1 && e.type === 'user'
        && isCompactionPrompt(getEntryText(e))) return false;
      return true;
    });
    pushSeam(compactionReqs[0]);
    for (let i = 1; i < compactionReqs.length; i++) {
      appendAfterContinuation(entries, compactionReqs[i].entries);
      pushSeam(compactionReqs[i]);
    }
    appendAfterContinuation(entries, chatEntries);
  } else {
    entries = chatEntries;
  }
  // 工具真值：segment 占位 id → updates 真 id；正文侧缺失的 backend_tool 按 updates 序号补挂
  resolveGrokToolCalls(dir, entries);

  const seamByEntryIndex = new Map<number, GrokCompactionRecord>();
  for (const s of compactSeamEntryIndexes) {
    seamByEntryIndex.set(s.entryIndex, s.rec);
  }
  const compactInserts: Array<{ afterMsgIndex: number; rec: GrokCompactionRecord }> = [];

  const messages: GrokMessageItem[] = [];
  /** 仅 <user_query> 用户轮次，避免 system-reminder 抢走 parentID */
  let lastRealUserUuid: string | undefined;
  /** 本 session 内最近一次见到的 model_id（backend_tool 常缺 model_id） */
  let lastSeenModelId: string | undefined = sessionDefaultModel;
  let t = baseTime;

  const resolveEntryModel = (...candidates: Array<string | undefined>) => {
    for (const c of candidates) {
      const n = normalizeGrokModelId(c);
      if (n) {
        lastSeenModelId = n;
        return n;
      }
    }
    return lastSeenModelId || sessionDefaultModel;
  };

  // pass1: 预扫 tool_result（chat_history 有 content 即视为 completed，但 updates.failed 可盖掉；
  // 后台任务内嵌 `<status>running</status>` → running，勿当完成）
  const toolResultsByCallId = new Map<string, GrokToolResultEntry>();
  for (const e of entries) {
    if (e.type === 'tool_result' && e.tool_call_id) {
      toolResultsByCallId.set(
        e.tool_call_id,
        mergeGrokToolResultEntry(toolResultsByCallId.get(e.tool_call_id), {
          result: e.content,
          status: grokToolResultStatusFromContent(e.content) ?? 'completed',
        }),
      );
    }
  }
  // updates 的 status 按 rank 合并：failed > completed > in_progress
  collectToolResultsFromUpdates(dir).forEach((entry, id) => {
    toolResultsByCallId.set(id, mergeGrokToolResultEntry(toolResultsByCallId.get(id), entry));
  });
  // soft（FileTooLarge / CrossHostRedirect）降为 completed；hard 规范化 message
  for (const [id, entry] of toolResultsByCallId) {
    toolResultsByCallId.set(id, finalizeGrokToolEntry(entry));
  }

  /**
   * chat_history 里同一 model step 常拆成:
   *   reasoning → assistant(text+tools) → tool_result*
   * 或 reasoning → backend_tool_call
   * 若各自成 msg，detail 会把同一调用的 context/usage 累加两遍。
   * 缓存 pending reasoning，并入下一条 action 消息。
   */
  let pendingReasoning: { text: string; modelId?: string } | null = null;

  const takePendingReasoning = (): { thinking?: string; parts: GrokMessagePart[] } => {
    if (!pendingReasoning?.text) return { parts: [] };
    const text = pendingReasoning.text;
    pendingReasoning = null;
    return {
      thinking: text,
      parts: [{ type: 'reasoning', text, state: 'done' }],
    };
  };

  const flushOrphanReasoning = (lineIndex: number) => {
    if (!pendingReasoning?.text) return;
    const modelId = resolveEntryModel(pendingReasoning.modelId);
    const { thinking, parts } = takePendingReasoning();
    const item = pushGrokAssistantStep(
      messages,
      sessionId,
      lineIndex,
      lastRealUserUuid,
      modelId,
      { thinking, parts },
      sessionDefaultModel,
    );
    item.timestamp = t;
  };

  for (let lineIndex = 0; lineIndex < entries.length; lineIndex++) {
    const e = entries[lineIndex];
    t += 1; // 保序递增
    // try/finally：continue 也记录 compact 缝合点
    try {
    if (e.type === 'tool_result') {
      // 已预扫；若 assistant 已创建则回填（兼容乱序）。status 不覆盖 updates.failed
      if (e.tool_call_id) {
        const merged = mergeGrokToolResultEntry(toolResultsByCallId.get(e.tool_call_id), {
          result: e.content,
          status: grokToolResultStatusFromContent(e.content) ?? 'completed',
        });
        toolResultsByCallId.set(e.tool_call_id, merged);
        backfillToolResult(
          messages,
          e.tool_call_id,
          e.content,
          merged.status || 'completed',
        );
      }
      continue;
    }
    // chat_history 顶层 system（agent prompt）不进会话流
    if (e.type === 'system') continue;

    if (e.type === 'user') {
      // 用户轮次开始前，落盘未合并的 reasoning
      flushOrphanReasoning(lineIndex);
      const text = Array.isArray(e.content)
        ? e.content.map((c: any) => c.text || '').filter(Boolean).join('\n')
        : String(e.content || '');
      // user_info / system-reminder：跳过（勿 push [system] 假 user）
      if (isGrokSyntheticUserText(text)) continue;

      const uuid = grokStableMessageId(sessionId, lineIndex);
      const origin = classifyGrokUserQueueOrigin({
        prior_turn_interrupt: (e as any).prior_turn_interrupt,
        text,
      });
      messages.push({
        uuid,
        sessionId,
        role: 'user',
        timestamp: t,
        text,
        toolCalls: [],
        ...(origin ? { origin } : {}),
      });
      // compact 续写摘要：若有 compaction_requests 数据已在 merge 阶段剥离；
      // 此处为无 compaction 数据的旧 session 兜底：保留展示但不更新 lastRealUserUuid
      if (isGrokContinuationSummary(text)) continue;
      if (text.includes('<user_query>')) {
        lastRealUserUuid = uuid;
      } else if (!lastRealUserUuid) {
        // subagent 等场景没有 <user_query>，第一个真实 user 作为轮次锚点
        lastRealUserUuid = uuid;
      }
      continue;
    }
    if (e.type === 'reasoning') {
      const summaryBits = (e.summary || []).map((s: any) => s.text || '').filter(Boolean).join('\n');
      const reasoningText = summaryBits.trim();
      if (!reasoningText) continue;
      // 连续 reasoning 拼接（部分 session 会拆多段）
      if (pendingReasoning?.text) {
        pendingReasoning.text = `${pendingReasoning.text}\n${reasoningText}`;
        if (e.model_id) pendingReasoning.modelId = e.model_id;
      } else {
        pendingReasoning = { text: reasoningText, modelId: e.model_id };
      }
      continue;
    }
    if (e.type === 'assistant') {
      const text = e.content || '';
      const tcs = (e.tool_calls || []).map((tc: any) => ({
        toolCallId: tc.id,
        name: tc.name,
        args: parseToolArgs(tc.arguments),
        ...toolEntryToFields(toolResultsByCallId.get(tc.id)),
      }));
      const pendingModel = pendingReasoning?.modelId;
      const pending = takePendingReasoning();
      const parts: GrokMessagePart[] = [...pending.parts];
      if (text) parts.push({ type: 'text', text });
      const modelId = resolveEntryModel(e.model_id, pendingModel);
      const item = pushGrokAssistantStep(
        messages,
        sessionId,
        lineIndex,
        lastRealUserUuid,
        modelId,
        { text, thinking: pending.thinking, toolCalls: tcs, parts },
        sessionDefaultModel,
      );
      item.timestamp = t;
      const effort = normalizeThinkingEffort((e as any).reasoning_effort);
      if (effort) item.thinkingEffort = effort;
      continue;
    }
    // 新格式：backend_tool_call（x_search 等），result 来自 updates tool_call_update
    if (e.type === 'backend_tool_call') {
      const k = e.kind || {};
      const id = k.id || k.call_id || k.toolCallId;
      if (!id) continue;
      const name = k.name || k.tool_type || 'backend_tool';
      const args = parseToolArgs(k.input);
      const pendingModel = pendingReasoning?.modelId;
      const pending = takePendingReasoning();
      // backend_tool 几乎从不带 model_id → 用 session/最近 assistant 模型
      const modelId = resolveEntryModel(e.model_id, pendingModel);
      const item = pushGrokAssistantStep(
        messages,
        sessionId,
        lineIndex,
        lastRealUserUuid,
        modelId,
        {
          thinking: pending.thinking,
          toolCalls: [{
            toolCallId: id,
            name,
            args,
            ...toolEntryToFields(toolResultsByCallId.get(id)),
          }],
          parts: [...pending.parts],
        },
        sessionDefaultModel,
      );
      item.timestamp = t;
      continue;
    }
    if (['text', 'summary_text'].includes(e.type)) {
      const summaryBits = (e.summary || []).map((s: any) => s.text || '').filter(Boolean).join('\n');
      const content = summaryBits
        || (typeof e.content === 'string' ? e.content : (e.text || ''));
      if (!content) continue;
      const pendingModel = pendingReasoning?.modelId;
      const pending = takePendingReasoning();
      const modelId = resolveEntryModel(e.model_id, pendingModel);
      const item = pushGrokAssistantStep(
        messages,
        sessionId,
        lineIndex,
        lastRealUserUuid,
        modelId,
        {
          text: content,
          thinking: pending.thinking,
          parts: [...pending.parts, { type: 'text', text: content }],
        },
        sessionDefaultModel,
      );
      item.timestamp = t;
    }
    } finally {
      // compact 缝合点：本 entry 处理完后的 message 下标
      const seamRec = seamByEntryIndex.get(lineIndex);
      if (seamRec) {
        compactInserts.push({ afterMsgIndex: messages.length - 1, rec: seamRec });
      }
    }
  }
  flushOrphanReasoning(entries.length);

  const tokenEstimate = parseGrokUpdatesTokenEstimate(dir);
  attachContextTokensToMessages(messages, tokenEstimate);

  // 合成 timestamp 全挤在 last_active 日 → 列表跨天 badge 错误；回填真实墙钟
  const createdMs = sum?.created_at ? new Date(sum.created_at).getTime() : undefined;
  const turnStartMs = tokenEstimate.turns.map((t) => t.turnStartMs).filter(
    (t): t is number => typeof t === 'number' && t > 1e11,
  );
  const wall = readGrokWallClockEvents(dir);
  attachGrokWallClockTimestamps(messages, {
    turnStartMs: turnStartMs.length > 0 ? turnStartMs : readGrokUserTurnStartMs(dir),
    createdMs,
    lastActiveMs: baseTime,
    wall,
  });

  // 有真实 usage 时挂到各 step，detail 累加与 list session total 对齐
  const real = tryReadGrokRealUsage(dir);
  if (real) {
    attachRealUsageToMessages(messages, real);
    // usage.modelUsage 的 key 也可作最终回落
    const usageModel = Object.keys(real.modelUsage || {})
      .map((k) => normalizeGrokModelId(k))
      .find(Boolean);
    // 未挂上的 step（进行中 turn / 无 turn_completed）不计费，避免 context 估算再掺进 total
    for (const m of messages) {
      if (m.role !== 'assistant') continue;
      if (!m.model) {
        m.model = usageModel || sessionDefaultModel;
      } else {
        m.model = normalizeGrokModelId(m.model) || m.model;
      }
      if (!m.realUsage) {
        m.realUsage = { input: 0, output: 0, cached: 0, reasoning: 0 };
      }
    }
  } else {
    for (const m of messages) {
      if (m.role === 'assistant' && !m.model) {
        m.model = sessionDefaultModel;
      } else if (m.role === 'assistant' && m.model) {
        m.model = normalizeGrokModelId(m.model) || m.model;
      }
    }
  }

  // compact 消息在 usage 挂载后插入，避免抢 turn 计费桶
  injectGrokCompactMessages(
    messages,
    sessionId,
    compactInserts,
    compactionMeta.tokensBefore,
  );

  // user_cancel：工具被取消（tool_result 文本），补终态避免停在 tool-calls 误判 in-progress
  applyGrokUserCancelTerminal(messages);
  // calling 过期：tool timeout 后进程死掉，避免全局扫描误判 in-progress
  applyGrokStaleToolTimeouts(messages, dir, baseTime);
  // 请求失败 / 重试中途死掉：补一条 error assistant，避免最后停在 user → 误判 in-progress
  appendGrokRetryErrorMessage(messages, sessionId, dir);

  // chat_history 未带 reasoning_effort 时，用 summary 的 session 级值兜底
  const defaultEffort = normalizeThinkingEffort(sum?.reasoning_effort);
  if (defaultEffort) {
    for (const m of messages) {
      if (m.role === 'assistant' && !m.thinkingEffort) m.thinkingEffort = defaultEffort;
    }
  }

  return messages;
}

/** 从消息列表推导 compact 次数/时间（合成消息 + 无 req 时的续写摘要兜底） */
export function deriveGrokCompactionStats(
  messages: GrokMessageItem[],
  sessionDir?: string,
): { compact_count?: number; time_compacting?: number } {
  const meta = sessionDir ? getGrokCompactionMeta(sessionDir) : null;
  const fromMsgs = messages.filter(
    (m) => m.compaction || isGrokCompactionText(m.text) || isGrokContinuationSummary(m.text),
  );
  const count = Math.max(meta?.compact_count || 0, fromMsgs.length);
  if (count <= 0) return {};
  const times = [
    ...(meta?.time_compacting ? [meta.time_compacting] : []),
    ...fromMsgs.map((m) => m.timestamp).filter((t) => t > 0),
  ];
  return {
    compact_count: count,
    time_compacting: times.length ? Math.max(...times) : meta?.time_compacting,
  };
}

/** 从 messages + usage + session 汇总 models_used（逗号分隔、已归一） */
export function collectGrokModelsUsed(
  messages: GrokMessageItem[],
  opts?: {
    sessionModelId?: string;
    modelUsageKeys?: string[];
  },
): string {
  const set = new Set<string>();
  for (const k of opts?.modelUsageKeys || []) {
    const n = normalizeGrokModelId(k);
    if (n) set.add(n);
  }
  for (const m of messages) {
    if (m.role !== 'assistant') continue;
    const n = normalizeGrokModelId(m.model);
    if (n) set.add(n);
  }
  if (set.size === 0) {
    const n = normalizeGrokModelId(opts?.sessionModelId);
    if (n) set.add(n);
  }
  return Array.from(set).join(',') || 'unknown';
}

// ==================== 用量汇总 ====================

export type GrokSessionUsageSummary = {
  input: number;
  output: number;
  total: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning?: number;
  /** real = turn_completed.usage；estimate = context 快照拆分 */
  usageSource: 'real' | 'estimate';
  costUsd?: number | null;
  costUsdTicks?: number | null;
  modelUsage?: Record<string, GrokPromptUsageModel>;
  real?: GrokRealUsage;
  estimate?: GrokSessionTokenEstimate;
};

/**
 * 汇总 Grok session 用量。
 * 优先 tryReadGrokRealUsage（turn_completed.usage）；否则 context 快照估算。
 */
export async function getGrokSessionUsageSummary(
  sessionIdOrDir: string,
  messages?: GrokMessageItem[],
  subagentMeta?: GrokSubagentMeta,
): Promise<GrokSessionUsageSummary> {
  const dir = fs.existsSync(sessionIdOrDir) && fs.statSync(sessionIdOrDir).isDirectory()
    ? sessionIdOrDir
    : findSessionDirById(sessionIdOrDir);
  if (!dir) {
    return { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0, usageSource: 'estimate' };
  }
  const estimate = parseGrokUpdatesTokenEstimate(dir);
  const real = tryReadGrokRealUsage(dir);
  if (real) {
    return {
      input: real.input,
      output: real.output,
      total: real.total,
      cacheRead: real.cacheRead,
      cacheWrite: real.cacheWrite,
      reasoning: real.reasoning,
      usageSource: 'real',
      costUsd: real.costUsd,
      costUsdTicks: real.costUsdTicks,
      modelUsage: real.modelUsage,
      real,
      estimate,
    };
  }

  const msgs = messages || await listGrokCodeMessages({ sessionId: path.basename(dir), sessionDir: dir });
  // subagent tokens_used 接近真实，但无分项；作 total fallback
  const rawTotal = subagentMeta?.tokensUsed ?? grokSumAssistantContextTokens(msgs);
  const split = splitGrokContextTokens(rawTotal);
  return {
    input: split.input,
    output: split.output,
    total: split.total,
    cacheRead: split.cacheRead,
    cacheWrite: 0,
    reasoning: split.reasoning,
    usageSource: 'estimate',
    estimate,
  };
}

// CLI 测试
if (require.main === module) {
  (async () => {
    const ss = await listGrokCodeSessions();
    console.log('Grok sessions:', ss.length);
    if (ss[0]) {
      console.log('最新:', ss[0]);
      const msgs = await listGrokCodeMessages({ sessionId: ss[0].sessionId, sessionDir: ss[0].sessionDir });
      console.log('消息数:', msgs.length);
      msgs.slice(0, 3).forEach(m => console.log(m.role, m.text.slice(0, 80).replace(/\n/g, ' '), 'tools:', m.toolCalls.length));
    }
  })();
}
