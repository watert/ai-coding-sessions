/**
 * AI Coding Stats 统一类型定义
 */

import type { OpenCodeMessage } from './opencode';
import type { SessionPricing } from '../pricing';
import type { BashSignals, DeliverableSignals, SessionKind, TokenUsageBreakdown } from '../core';

/**
 * 统一的 Session 信息 (基于 OpenCode 协议，添加 source 字段)
 */
export interface UnifiedSessionInfo {
  id: string;
  project_id: string;
  parent_id?: string | null;
  /** 会话分类（配置 sessionRules 后在读时计算；parent_id 非空固定为 subagent，未命中为 human） */
  session_kind?: SessionKind;
  /** 命中的 sessionRule id（仅命中宿主自定义分类规则时存在） */
  session_kind_rule?: string;
  /**
   * subagent 并发轮次分组键：
   * - OpenCode: 父 session 中 task 工具所在 message_id（同 message 多 task = 一轮并发）
   * - Kimi: Agent/AgentSwarm 的 toolCallId（同 id 多 agent = 一轮并发）
   * - pi: 同父 sidecar 子会话按 createdAt 间隔 ≤30s 分簇（`parentId:groupStartMs`）
   */
  spawn_group_id?: string;
  slug: string;
  directory: string;
  title: string;
  /** 源侧原始标题（缓存 overlay 后保留；无 custom 时与 title 相同） */
  source_title?: string;
  /** 缓存层 Agent/用户覆盖标题；sync 不覆盖 */
  custom_title?: string | null;
  /** title 是否来自 custom_title */
  title_is_custom?: boolean;
  version: string;
  share_url?: string | null;
  summary_additions?: number | null;
  summary_deletions?: number | null;
  summary_files?: number | null;
  summary_diffs?: string | null;
  revert?: string | null;
  permission?: string | null;
  time_created: number;
  time_updated: number;
  time_compacting?: number | null;
  time_archived?: number | null;
  workspace_id?: string | null;
  project_name?: string | null;
  project_worktree?: string | null;

  // 来自 SessionListItem 的统计字段
  total_messages?: number;
  total_user_messages?: number;
  total_tool_calls?: number;
  total_tool_calls_success?: number;
  total_tool_calls_failed?: number;
  /**
   * 工具调用「轮」数（grok 专用）：
   * 服务端 agentic sampler 一次模型响应 fan-out 的 backend 搜索子动作（ws_/ctc_）
   * 按 (类型,响应id,call组) 折叠成 1 轮，非 backend 工具各计 1 轮。
   * 独立于 total_tool_calls（后者遵循 LLM 轨迹 = 子动作粒度，与其他 source 对齐）。
   */
  total_tool_rounds?: number;
  total_tokens?: number;
  total_input?: number;
  total_output?: number;
  total_reasoning?: number;
  total_cache_read?: number;
  total_cache_write?: number;
  /** WorkBuddy credits 消耗（per-call providerData.rawUsage.credit 汇总；仅 workbuddy source） */
  total_credits?: number;
  /** 源侧附加元数据（如 WorkBuddy credits 明细 / DB credit 快照）；缓存列 meta 镜像 */
  meta?: Record<string, unknown>;
  last_active_at?: string;
  /** 最后活跃时间 ISO 8601，供前端 dayjs 解析 */
  last_active_at_iso?: string;
  models_used?: string;
  /** session 内出现过的 thinking / reasoning effort（逗号分隔、去重、按出现顺序） */
  thinking_effort?: string;
  session_status?: 'in-progress' | 'done' | 'error' | 'aborted' | 'unknown';
  last_message_tokens?: number;
  /** session 内最大 context window（input+cacheRead；compact 前峰值） */
  max_context_tokens?: number;
  /** 本 session compact 次数（assistant 摘要 / Kimi [Context Compacted]） */
  compact_count?: number;
  /** 运行中插入的 user 条数（pi 插在 tool 循环；kimi turn.steer / prompt.steered） */
  insert_count?: number;
  /** 排队等本轮结束再送的 user 条数（pi Alt+Enter follow-up） */
  queued_count?: number;
  /** 打断当前轮后再说的 user 条数（kimi Esc → interruption injection） */
  interrupt_count?: number;
  last_message?: any;
  lastTokenInfo?: { input: number; cacheRead: number; output: number; reasoning: number; total: number };
  textParts?: any[];
  userParts?: any[];
  /** 按自然日统计的真人 user prompt 条数（列表预览隐藏计数；opencode 源直出） */
  user_messages_by_day?: Record<string, number>;
  /** sync 内部：列表采样前的完整 user prompts（只用于落 prompts 表，不写入 payload/API） */
  allUserParts?: any[];
  avg_tps?: number;
  avg_latency_ms?: number;
  avg_prefill_tps?: number;
  /** 429 等限流重试总次数与 backoff 总等待（Kimi） */
  rate_limit_retries?: number;
  rate_limit_wait_ms?: number;
  assistant_tps_list?: number[];
  latency_list?: number[];
  prefill_tps_list?: number[];
  editDiffs?: { additions: number; deletions: number; filesChanged: number; files?: string[] };
  /** Bash/Shell 工具调用嗅探信号（纯代码执行，非 LLM） */
  bashSignals?: BashSignals;
  /** issue/comment/doc/analysis/decision 等交付物嗅探信号（纯代码执行，非 LLM） */
  deliverableSignals?: DeliverableSignals;
  avg_msgs_per_user_msg?: number;

  /** 根据实际模型价格计算出的会话成本（USD/CNY） */
  pricing?: SessionPricing;

  /**
   * token/cost 数据来源：
   * - real: 日志含真实 usage（如 grok turn_completed.usage）
   * - estimate: 估算（如 grok context 快照拆分）
   * - 缺省: 其它 source 视为 real
   */
  usage_source?: 'real' | 'estimate';

  /** cancel/timeout/error 导致 usage 可能截断 */
  usage_is_incomplete?: boolean;
  /** cost 未上报或部分上报（估算 / 缺 ticks） */
  cost_is_partial?: boolean;
  /** 缺 cost 的 model call 数（有则暴露） */
  cost_missing_calls?: number;

  /**
   * 执行时长 ms: 按 user prompt 切轮后相加, 不含轮次之间等用户的空档.
   * 列表缓存可能没有; 缺了由 payload 活动点或 OpenCode 消息表现算.
   */
  active_duration_ms?: number;
  /** 首次活动时间 ISO（message 最早时间） */
  first_active_at_iso?: string;
  /** 跨自然日数（含首尾），>=2 表示跨天 */
  span_days?: number;
  /** 按 message 时间切日的 token/成本（日统计用） */
  usage_by_day?: Array<{
    date: string;
    tokens: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    usd: number;
    cny: number;
    byModel?: Array<{
      modelKey: string;
      tokens: number;
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      usd: number;
      cny: number;
      /** 低谷时段 token 分量（北京时间工作日 09-12 / 14-18 之外） */
      offpeak?: TokenUsageBreakdown;
    }>;
  }>;

  /**
   * 分模型用量明细（缓存列 / 无 pricing 路径）
   * API 层用此字段现算 AUTO pricing
   */
  usage_by_model?: Array<{
    provider?: string;
    model?: string;
    modelKey?: string;
    input: number;
    output: number;
    cache_read?: number;
    cache_write?: number;
    cacheRead?: number;
    cacheWrite?: number;
    reasoning?: number;
    tokens?: number;
    /** 低谷时段 token 分量（供峰谷分时定价精确现算） */
    offpeak?: TokenUsageBreakdown;
  }>;

  source: 'claude' | 'opencode' | 'kimi' | 'grok' | 'codex' | 'zcode' | 'workbuddy' | 'cursor' | 'pi' | 'dsh' | 'mmx' | 'qoder' | 'doubao' | 'antigravity'; // 数据来源标识
}

/**
 * user prompt 运行中插入来源（普通输入不设）
 * - insert: 不中断当前轮，插进正在跑的 turn（pi tool 循环中插入；kimi Ctrl-S / turn.steer）
 * - queued: 排队，等本轮结束后再送（pi Alt+Enter）
 * - interrupt: 先打断当前轮再发（kimi Esc → interruption）
 */
export type UserQueueOrigin = 'insert' | 'queued' | 'interrupt';

/**
 * 统一的 Message 信息 (基于 OpenCode 协议)
 */
export type UnifiedMessage = OpenCodeMessage;

/**
 * 统一的 Session 详情
 */
export interface UnifiedSessionDetail {
  info: UnifiedSessionInfo;
  messages: UnifiedMessage[];
  editDiffs: {
    additions: number;
    deletions: number;
    filesChanged: number;
    files?: string[];
  };
  /** 按消息实际模型汇总的成本，与列表项 pricing 语义一致 */
  pricing?: SessionPricing;
  /**
   * 预计算 trend（如 Grok 从 updates turn 序列，含 compact 前）。
   * 有则详情页优先于 getOverallStats(messages) 的 prompt 桶趋势。
   */
  trends?: import('ai-coding-sessions/core').TokenTrendPoint[];
}

// ==================== 接口参数定义 ====================

export interface ListSessionsOptions {
  source?: 'claude' | 'opencode' | 'kimi' | 'grok' | 'codex' | 'zcode' | 'workbuddy' | 'cursor' | 'pi' | 'dsh' | 'mmx' | 'qoder' | 'doubao' | 'antigravity' | 'all'; // 默认 'all'
  startDate?: string; // YYYY-MM-DD
  endDate?: string; // YYYY-MM-DD
  projectId?: string; // 按项目过滤
  models?: string[]; // 按使用的模型过滤
}

export interface ListSessionsResult {
  sessions: UnifiedSessionInfo[];
  total: number;
  bySource: {
    claude: number;
    opencode: number;
    kimi: number;
    grok: number;
    codex: number;
    zcode: number;
    workbuddy: number;
    cursor: number;
    pi: number;
    dsh: number;
    mmx: number;
    qoder: number;
    doubao: number;
    antigravity: number;
  };
  lastUpdatedAt?: Date;
}

export interface GetSessionDetailOptions {
  sessionId: string;
  source: 'claude' | 'opencode' | 'kimi' | 'grok' | 'codex' | 'zcode' | 'workbuddy' | 'cursor' | 'pi' | 'dsh' | 'mmx' | 'qoder' | 'doubao' | 'antigravity';
}
