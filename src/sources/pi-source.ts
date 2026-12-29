/**
 * Pi → OpenCode 统一协议转换
 *
 * 数据: ~/.pi/agent/sessions/<cwd-slug>/<ISO-ts>_<uuid>.jsonl
 * - 事件流 session | model_change | thinking_level_change | message
 * - message.role: user / assistant / toolResult
 * - toolCall 与 toolResult 分属两条 message envelope，按 toolCallId 配对
 * - usage/cost 为 agent 真实上报（对齐 grok usage_source='real'）
 * - custom entry（extensions/pi-timing.ts 落盘）→ 真 TTFT/流式时长：
 *   jsonl 顺序为 custom 紧邻 assistant message 之前（扩展先于持久化），FIFO 配对
 *   t0=请求发起 / t1=首 token / t2=流结束 → decodeStart=t1、decodeEnd=t2、tps {prefill,decode}
 *
 * 映射语义:
 * - assistant.content[thinking] → reasoning part
 * - assistant.content[text] → text part
 * - assistant.content[toolCall] → tool part（state.input, 状态暂记 completed，output 由后续 toolResult 补回）
 * - toolResult.message.content[text] → 注入对应 toolCallId 的 state.output
 * - last assistant stopReason → session_status（stop/done / toolUse/in-progress / aborted / error）
 * - user 排队来源：源 jsonl 无 flag；parent=toolResult / stop=toolUse → insert，提交时刻落在上一轮窗口 → queued
 *
 * 分支: v1 线性全收（不剪 message parentId 树）
 * 弱标题: 首条 user text 截断；isWeakTitle 不认截断 prompt（issue 开放问题 2，v1 接受）
 * 子会话: pi-subagents sidecar jsonl → UnifiedSessionInfo.parent_id / spawn_group_id
 */

import path from 'path';
import {
  listPiCodeSessions,
  readPiEventsForConvert,
  getPiSession,
  readDelegateDirective,
  resolvePiRuntimeRoot,
  type PiSessionItem,
  type PiMessageEnvelope,
  type PiCustomEnvelope,
  type PiCompactionEnvelope,
  type PiEvent,
} from './pi-code';
import { checkSessionStatus } from './opencode';
import { syncDur } from '../lib/sync-logger';
import { calculateSessionPricingFromUnifiedMessages, type SessionPricing } from '../pricing';
import type { UnifiedSessionInfo, UnifiedSessionDetail, UnifiedMessage, UserQueueOrigin } from './types';
import { isOffPeakTime, normalizeThinkingEffort, type BashSignals, type TokenUsageBreakdown } from '../core';
import { classifyBashCommands, extractBashCommands, EMPTY_BASH_SIGNALS } from './bash-signals';
import { inferDeliverableSignals } from './deliverable-signals';
import {
  maxContextFromUnifiedMessages,
  sanitizeUserTextParts,
  buildLastTokenInfo,
  thinkingEffortFields,
} from './utils';
import { buildActivitySpanFromUnifiedMessages } from './usage-by-day';
import {
  createTimingLists,
  pushAssistantTimingSample,
  summarizeTimingLists,
  MAX_DECODE_TPS,
} from '../lib/timing-stats';

// ==================== title ====================

const TITLE_MAX = 50;

/** 首条 user text 截断 → title；空或缺 user 时回退 sessionId 截断 */
export function derivePiTitle(firstUserText: string | undefined, sessionId: string): string {
  let t = (firstUserText || '').trim();
  if (!t) return sessionId.slice(0, 8);
  // pi-subagents / fork worker：砍掉 Task: 套话，避免子会话标题撞车
  if (/^Task:\s*/i.test(t)) {
    t = t.replace(/^Task:\s*/i, '');
    if (/^You are a delegated subagent/i.test(t)) {
      // forks/*.jsonl：英文 preamble + 第二个 Task: / 任务：；优先 ## 你的主题
      t = t.replace(/^You are a delegated subagent[\s\S]*?(?=(?:Task:\s*|任务[：:]))/i, '');
      t = t.replace(/^Task:\s*/i, '');
      const topic = t.match(/##\s*你的主题[^\n]*\n([^\n]+)/);
      if (topic) t = topic[1].replace(/·\s*文件名[\s\S]*$/u, '').trim();
      else {
        const job = t.match(/任务[：:]\s*([^\n。]+)/);
        if (job) t = job[1].trim();
      }
    } else {
      const cut = t.search(/[。]/);
      if (cut >= 24 && cut <= 240) {
        const rest = t.slice(cut + 1).trim();
        if (rest.length >= 8) t = rest;
      }
    }
  }
  const oneLine = t.replace(/\s+/g, ' ');
  if (oneLine.length <= TITLE_MAX) return oneLine;
  return `${oneLine.slice(0, TITLE_MAX - 1)}…`;
}

// ==================== model / tokens ====================

function numTs(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  if (typeof v === 'string' && v.trim()) {
    const d = Date.parse(v);
    if (Number.isFinite(d) && d > 0) return d;
  }
  return 0;
}

function normalizeProviderModel(
  provider?: string | null,
  model?: string | null,
): { providerID: string; modelID: string } | undefined {
  const p = (provider || '').trim();
  const m = (model || '').trim();
  if (!m) return undefined;
  return {
    providerID: p || 'unknown',
    modelID: m,
  };
}

// ==================== status 映射 ====================

function mapPiStatus(
  messages: UnifiedMessage[],
  lastStopReason?: string,
): UnifiedSessionInfo['session_status'] {
  const r = String(lastStopReason || '').toLowerCase();
  if (r === 'stop' || r === 'end_turn' || r === 'eos') return 'done';
  if (r === 'tooluse' || r === 'tool_use' || r === 'tool_calls') return 'in-progress';
  if (r === 'aborted' || r === 'cancelled' || r === 'canceled') return 'aborted';
  if (r === 'error' || r === 'failed') return 'error';
  // fallback: 看末条消息的 info.error
  return checkSessionStatus(messages);
}

/** 工具循环未收束：assistant stop=toolUse，或上一条是 toolResult */
function isPiToolLoopFinish(finish?: string | null): boolean {
  const r = String(finish || '').toLowerCase();
  return r === 'tooluse' || r === 'tool_use' || r === 'tool_calls';
}

/**
 * 推断 user prompt 是否为运行中插入（源 jsonl 无显式 flag）。
 *
 * - insert: 插在 tool 循环中间（Enter while streaming）
 * - queued: 提交时刻落在上一轮已完成 assistant 的 [created, completed)（Alt+Enter）
 * - 普通输入 / 子会话 `Task:` 系统注入 → undefined
 */
export function classifyPiUserQueueOrigin(opts: {
  text?: string;
  lastNonUserRole?: 'assistant' | 'toolResult' | 'user' | null;
  lastAssistantFinish?: string | null;
  submittedAt?: number | null;
  lastAssistantCreated?: number | null;
  lastAssistantCompleted?: number | null;
}): UserQueueOrigin | undefined {
  const text = String(opts.text || '').trim();
  if (/^Task:\s*/i.test(text)) return undefined;
  const finish = opts.lastAssistantFinish;
  if (opts.lastNonUserRole === 'toolResult' || isPiToolLoopFinish(finish)) return 'insert';
  const r = String(finish || '').toLowerCase();
  const completed = r === 'stop' || r === 'end_turn' || r === 'eos';
  const submitted = opts.submittedAt || 0;
  const created = opts.lastAssistantCreated || 0;
  const done = opts.lastAssistantCompleted || 0;
  if (completed && submitted > created && submitted < done) return 'queued';
  return undefined;
}

// ==================== events → unified messages ====================

type PendingTool = { messageIndex: number; partIndex: number };

/** pi-timing custom entry data（extensions/pi-timing.ts schema） */
type PiTimingData = {
  t0: number;
  t1: number;
  t2: number;
  ttftMs: number;
  streamDurationMs: number;
};

/** TPS 上限统一由 lib/timing-stats.ts 提供（防御性，不裁剪真实样本） */
const MAX_LATENCY_MS = 300_000;

function validPiTiming(raw: unknown): PiTimingData | null {
  const d = raw as PiTimingData | undefined;
  if (!d || typeof d !== 'object') return null;
  if (typeof d.t0 !== 'number' || typeof d.t1 !== 'number' || typeof d.t2 !== 'number') return null;
  if (!(d.t1 > d.t0) || !(d.t2 > d.t1)) return null;
  if (typeof d.ttftMs !== 'number' || typeof d.streamDurationMs !== 'number') return null;
  return d;
}

/**
 * 把整段 pi events 转成 unified messages。
 *
 * 设计:
 * - 未知 type（model_change / thinking_level_change 等）容错跳过
 * - assistant toolCall 部分作为 tool part 加入当前 message；用 toolCallId 登记位置
 * - toolResult 来时回填到对应 toolCall 的 state.output，按 isError 决定 status
 * - assistant message 带 usage/stopReason/provider/model/time
 */
export function convertPiEventsToMessages(
  sessionId: string,
  events: PiEvent[],
  opts: { fallbackCwd?: string; substituteSeed?: (text: string) => string } = {},
): { messages: UnifiedMessage[]; lastStopReason?: string } {
  const fallbackCwd = opts.fallbackCwd || '';
  const out: UnifiedMessage[] = [];
  const pendingTools = new Map<string, PendingTool>();
  // pi-timing custom entry 队列：jsonl 中紧邻其 assistant message 之前，FIFO 配对
  const pendingTiming: PiTimingData[] = [];
  let lastUserId: string | undefined;
  let lastStopReason: string | undefined;
  // 推断 insert / queued：跟踪上一条非 user 角色与最近 assistant 窗口
  let lastNonUserRole: 'assistant' | 'toolResult' | 'user' | null = null;
  let lastAssistantFinish: string | undefined;
  let lastAssistantCreated = 0;
  let lastAssistantCompleted = 0;
  /** thinking_level_change 事件驱动的当前档位 */
  let currentThinkingLevel: string | undefined;

  let partCounter = 0;
  const newPartId = (msgId: string, prefix: string) => `${msgId}-${prefix}${partCounter++}`;

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;

    // 扩展时序数据：custom entry 先于其 assistant message 持久化，先入队
    if ((ev as PiCustomEnvelope).type === 'custom') {
      const custom = ev as PiCustomEnvelope;
      if (custom.customType === 'pi-timing') {
        const timing = validPiTiming(custom.data);
        if (timing) pendingTiming.push(timing);
      }
      continue;
    }

    if (ev.type === 'compaction') {
      // compaction entry → 合成 assistant 消息（对齐 kimi [Context Compacted]）；usage 为生成 summary 的真实调用
      const cp = ev as PiCompactionEnvelope;
      const tsMs = numTs(cp.timestamp) || Date.now();
      const envId = String(cp.id || `cp-${out.length}`);
      const text = [`[Context Compacted]${cp.fromHook ? '（hook 自动）' : ''}`, cp.summary || '']
        .filter(Boolean).join('\n');
      const info: any = {
        id: envId,
        sessionID: sessionId,
        role: 'assistant',
        parentID: lastUserId,
        time: { created: tsMs, completed: tsMs },
        path: { cwd: fallbackCwd, root: '' },
        compaction: true,
        finish: 'stop',
      };
      const u = cp.usage;
      if (u) {
        const input = u.input || 0;
        const output = u.output || 0;
        info.tokens = {
          total: u.totalTokens || (input + output),
          input,
          output,
          reasoning: u.reasoning || 0,
          cache: { read: u.cacheRead || 0, write: u.cacheWrite || 0 },
        };
        const costTotal = u.cost?.total;
        if (typeof costTotal === 'number' && costTotal > 0) info.piUsageCost = costTotal;
      }
      out.push({
        info,
        parts: [{ id: newPartId(envId, 't'), type: 'text', text, sessionID: sessionId, messageID: envId }],
      });
      lastStopReason = 'stop';
      continue;
    }

    if (ev.type === 'thinking_level_change') {
      const level = normalizeThinkingEffort((ev as any).thinkingLevel);
      if (level) currentThinkingLevel = level;
      continue;
    }

    if (ev.type !== 'message') continue;
    const env = ev as PiMessageEnvelope;
    const m = env.message;
    if (!m || !m.role) continue;

    // pi 时间语义: m.timestamp(ms)=LLM 请求发起时刻; env.timestamp=本次写盘(完成)时刻
    // assistant 用发起时刻作 created、完成时刻作 completed → 单次调用时长(对齐 grok decodeDuration)
    const envMs = numTs(env.timestamp) || Date.now();
    const msgMs = numTs(m.timestamp) || 0;
    const created = m.role === 'assistant' && msgMs ? msgMs : envMs;
    const completed = envMs >= created ? envMs : created;
    const envId = String(env.id || `ev-${out.length}`);

    if (m.role === 'user') {
      // flush：toolResult 总跟在 toolCall 后面，但 assistant 可能后续也接 user
      const texts: string[] = [];
      for (const c of m.content || []) {
        if (c && c.type === 'text' && typeof c.text === 'string') {
          texts.push(c.text);
        }
      }
      const text = opts.substituteSeed ? opts.substituteSeed(texts.join('\n')) : texts.join('\n');
      const parts: any[] = [];
      if (text) {
        parts.push({
          id: newPartId(envId, 't'),
          type: 'text',
          text,
          sessionID: sessionId,
          messageID: envId,
        });
      }
      const origin = classifyPiUserQueueOrigin({
        text,
        lastNonUserRole,
        lastAssistantFinish,
        submittedAt: msgMs || created,
        lastAssistantCreated,
        lastAssistantCompleted,
      });
      out.push({
        info: {
          id: envId,
          sessionID: sessionId,
          role: 'user',
          time: { created },
          path: { cwd: fallbackCwd, root: '' },
          ...(origin ? { user_origin: origin } : {}),
        } as any,
        parts,
      });
      lastUserId = envId;
      lastNonUserRole = 'user';
      continue;
    }

    if (m.role === 'toolResult') {
      const callId = m.toolCallId;
      const text = (m.content || [])
        .map((c: any) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : ''))
        .filter(Boolean)
        .join('\n');
      const isError = !!m.isError;
      const pending = callId ? pendingTools.get(callId) : undefined;
      if (pending) {
        const msg = out[pending.messageIndex];
        if (msg) {
          const parts = (msg.parts || []) as any[];
          const part = parts[pending.partIndex];
          if (part && part.state) {
            part.state.output = text;
            part.state.status = isError ? 'error' : 'completed';
            // pi ≥ 2026-10-08 的 toolResult 落 durationMs（毫秒）: 回填真实 tool 耗时窗口
            // （更早版本无该字段 → 保持 toolCall 时刻占位, 不臆测）
            const durMs = m.durationMs;
            if (typeof durMs === 'number' && Number.isFinite(durMs) && durMs >= 0) {
              const end = msgMs || completed;
              part.state.time = { start: end - durMs, end };
            }
          }
        }
      }
      lastNonUserRole = 'toolResult';
      // 没有匹配的 toolCall：丢弃（v1 不重建孤儿 tool）
      continue;
    }

    if (m.role === 'assistant') {
      // FIFO 取本消息的扩展时序（无则 legacy：decodeStart=created，lag 恒 0）
      const timing = pendingTiming.shift();
      const model = normalizeProviderModel(m.provider, m.model);
      const parts: any[] = [];
      const messageInfo: any = {
        id: envId,
        sessionID: sessionId,
        role: 'assistant',
        parentID: lastUserId,
        // decodeStart 兜底 = 发起时刻（lag 恒 0 不误示 ttft）；有 pi-timing 时被真首 token 覆盖
        time: { created, completed, decodeStart: created },
        path: { cwd: fallbackCwd, root: '' },
      };
      if (model) {
        messageInfo.model = model;
        messageInfo.providerID = model.providerID;
        messageInfo.modelID = model.modelID;
      }
      if (currentThinkingLevel) messageInfo.thinkingEffort = currentThinkingLevel;

      // usage → tokens
      const usage = m.usage;
      if (usage) {
        const rawInput = usage.input || 0;
        const cacheRead = usage.cacheRead || 0;
        const cacheWrite = usage.cacheWrite || 0;
        // pi-ai 的 usage.input 已剔除 cacheRead/cacheWrite（pi-ai openai-completions.ts:1534 等），勿再扣
        const input = rawInput;
        const output = usage.output || 0;
        const reasoning = usage.reasoning || 0;
        const total = usage.totalTokens || (input + output);
        messageInfo.tokens = {
          total,
          input,
          output,
          reasoning,
          cache: { read: cacheRead, write: cacheWrite },
          context: { total: input + cacheRead, input, cacheRead },
        };
        // pi 自带 usage.cost.total → reported-cost rescale 用
        const costTotal = usage.cost?.total;
        if (typeof costTotal === 'number' && Number.isFinite(costTotal) && costTotal > 0) {
          (messageInfo as any).piUsageCost = costTotal;
        }
      }

      // 扩展时序（pi-timing）：真 TTFT → lag_ms；流式窗口 → decode tps
      // （与 opencode/kimi 同构：prefill 用非 cache input，decode 用 output+reasoning）
      if (timing) {
        messageInfo.time.decodeStart = timing.t1;
        if (timing.t2 > timing.t1) messageInfo.time.decodeEnd = timing.t2;
        const tok = messageInfo.tokens || {};
        const input = tok.input || 0;
        const output = tok.output || 0;
        const reasoning = tok.reasoning || 0;
        const tps: { prefill?: number; decode?: number } = {};
        if (timing.ttftMs > 0 && timing.ttftMs < MAX_LATENCY_MS && input > 0) {
          tps.prefill = Number((input / (timing.ttftMs / 1000)).toFixed(2));
        }
        if (timing.streamDurationMs > 0 && output + reasoning > 0) {
          const v = (output + reasoning) / (timing.streamDurationMs / 1000);
          if (v > 0 && v < MAX_DECODE_TPS) tps.decode = Number(v.toFixed(2));
        }
        if (tps.prefill || tps.decode) messageInfo.tps = tps;
      }

      if (m.stopReason) {
        messageInfo.finish = m.stopReason;
        lastStopReason = m.stopReason;
      }
      // pi 把 provider 错误原文落 errorMessage；透传为 info.error，
      // 否则空 content 的 error step 会被详情页过滤掉，末组状态被误判 in-progress。
      if (m.errorMessage) messageInfo.error = m.errorMessage;
      if (m.api) messageInfo.api = m.api;
      if (m.responseId) messageInfo.responseId = m.responseId;

      // content parts
      for (const c of m.content || []) {
        if (!c || !c.type) continue;
        if (c.type === 'thinking') {
          const thinking = (c as any).thinking || '';
          if (!thinking) continue;
          parts.push({
            id: newPartId(envId, 'r'),
            type: 'reasoning',
            text: thinking,
            sessionID: sessionId,
            messageID: envId,
          });
        } else if (c.type === 'text') {
          const text = (c as any).text || '';
          if (!text) continue;
          parts.push({
            id: newPartId(envId, 't'),
            type: 'text',
            text,
            sessionID: sessionId,
            messageID: envId,
          });
        } else if (c.type === 'toolCall') {
          const tc = c as any;
          const callId = String(tc.id || '');
          const partIndex = parts.length;
          const part: any = {
            id: newPartId(envId, 'tool'),
            type: 'tool',
            tool: String(tc.name || 'unknown'),
            callID: callId,
            sessionID: sessionId,
            messageID: envId,
            state: {
              status: 'completed', // 占位：toolResult 到达后会被覆盖
              input: tc.arguments || {},
              output: '',
              title: tc.name,
              time: { start: created, end: created },
            },
          };
          parts.push(part);
          if (callId) {
            pendingTools.set(callId, { messageIndex: out.length, partIndex });
          }
        }
      }

      out.push({ info: messageInfo, parts });
      lastNonUserRole = 'assistant';
      lastAssistantFinish = m.stopReason;
      lastAssistantCreated = created;
      lastAssistantCompleted = completed;
      continue;
    }
  }

  return { messages: out, lastStopReason };
}

// ==================== reported-cost rescale（对齐 grok） ====================

type PiReportedCost = {
  modelKey: string;
  provider: string;
  model: string;
  cost: number;
};

/**
 * 累加 assistant message 自带的 usage.cost.total → 按 provider/model 聚合并拿到 session 真实成本。
 * 与 `calculateSessionPricingFromUnifiedMessages` 算出来的 details 求差，超阈值即 rescale。
 * 兜底 pi 的 modelKey miss 时 cost=0 问题。
 */
function piReportedCostSummary(
  messages: UnifiedMessage[],
): { totalUsd: number; byModel: Map<string, PiReportedCost> } | null {
  const byModel = new Map<string, PiReportedCost>();
  let total = 0;
  let any = false;
  for (const m of messages) {
    if (m.info?.role !== 'assistant') continue;
    // 直接读 raw cost 字段：convert 时挂在 info 上
    const raw = (m.info as any).piUsageCost as number | undefined;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) continue;
    any = true;
    total += raw;
    const provider = String((m.info as any).providerID || m.info.model?.providerID || 'unknown');
    const model = String((m.info as any).modelID || m.info.model?.modelID || 'unknown');
    const key = `${provider}/${model}`;
    const cur = byModel.get(key);
    if (cur) {
      cur.cost += raw;
    } else {
      byModel.set(key, { modelKey: key, provider, model, cost: raw });
    }
  }
  return any ? { totalUsd: total, byModel } : null;
}

/**
 * 把 pi 自带 cost 当真值，对 calculateSessionPricingFromUnifiedMessages 输出做 rescale（grok 式）。
 * 阈值与 grok 对齐：相对差 > 1e-6 才缩放。
 */
function rescalePiPricingToReported(
  pricing: SessionPricing,
  reported: { totalUsd: number; byModel: Map<string, PiReportedCost> },
): SessionPricing {
  if (reported.totalUsd <= 0) return pricing;
  const reportedUsd = reported.totalUsd;
  const baselineUsd = (pricing.details || []).reduce((s, d) => s + (d.usd || 0), 0);
  if (baselineUsd <= 0) {
    // 全部 modelKey miss 或 hooks 未注入（pricing 为 0）→ 直接用 reported total
    // details 优先按 reported byModel 1:1 填（带 token 计数）；空 byModel 时用 pricing 现有 details 但 usd=0
    const fromReported = Array.from(reported.byModel.values()).map((m) => ({
      modelKey: m.modelKey,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      usd: m.cost,
      cny: 0,
    }));
    const details = fromReported.length
      ? fromReported
      : (pricing.details || []).map((d) => ({ ...d, usd: 0, cny: 0 }));
    return { usd: reportedUsd, cny: 0, details };
  }
  const denom = Math.max(reportedUsd, baselineUsd);
  if (Math.abs(reportedUsd - baselineUsd) / denom <= 1e-6) return pricing;
  const s = reportedUsd / baselineUsd;
  const cny = (pricing.cny || 0) * s;
  const details = (pricing.details || []).map((d) => ({
    ...d,
    usd: (d.usd || 0) * s,
    cny: (d.cny || 0) * s,
    inputCost: (d.inputCost || 0) * s,
    outputCost: (d.outputCost || 0) * s,
    cacheReadCost: (d.cacheReadCost || 0) * s,
    cacheWriteCost: (d.cacheWriteCost || 0) * s,
  }));
  return { usd: reportedUsd, cny, details };
}

// ==================== stats ====================

async function getPiSessionStats(
  session: PiSessionItem,
  preloadedEvents?: PiEvent[],
  preloadedMessages?: UnifiedMessage[],
): Promise<{
  stats: {
    total_messages: number;
    total_user_messages: number;
    total_tool_calls: number;
    total_tool_calls_success: number;
    total_tool_calls_failed: number;
    total_tokens: number;
    total_input: number;
    total_output: number;
    total_reasoning: number;
    total_cache_read: number;
    total_cache_write: number;
    models_used: string;
    editDiffs: { additions: number; deletions: number; filesChanged: number; files?: string[] };
    bashSignals: BashSignals;
    last_message?: any;
    last_message_tokens?: number;
    max_context_tokens?: number;
    textParts?: any[];
    userParts?: any[];
    avg_tps?: number;
    avg_latency_ms?: number;
    avg_prefill_tps?: number;
    assistant_tps_list?: number[];
    latency_list?: number[];
    prefill_tps_list?: number[];
    usage_source?: 'real' | 'estimate';
    cost_is_partial?: boolean;
    usage_is_incomplete?: boolean;
    compact_count?: number;
    time_compacting?: number;
    insert_count?: number;
    queued_count?: number;
    usage_by_model?: Array<{
      provider: string;
      model: string;
      modelKey?: string;
      input: number;
      output: number;
      cache_read: number;
      cache_write: number;
      reasoning?: number;
      tokens?: number;
      offpeak?: TokenUsageBreakdown;
    }>;
  };
  unifiedMessages: UnifiedMessage[];
  pricing: SessionPricing;
}> {
  const emptyStats = {
    total_messages: 0,
    total_user_messages: 0,
    total_tool_calls: 0,
    total_tool_calls_success: 0,
    total_tool_calls_failed: 0,
    total_tokens: 0,
    total_input: 0,
    total_output: 0,
    total_reasoning: 0,
    total_cache_read: 0,
    total_cache_write: 0,
    models_used: '',
    editDiffs: { additions: 0, deletions: 0, filesChanged: 0 },
    bashSignals: EMPTY_BASH_SIGNALS,
    usage_source: 'real' as const,
    cost_is_partial: true,
    usage_is_incomplete: false,
    compact_count: 0,
    time_compacting: undefined as number | undefined,
  };

  try {
    let messages: UnifiedMessage[];
    if (preloadedMessages) {
      messages = preloadedMessages;
    } else {
      const tRead = Date.now();
      const events = preloadedEvents || readPiEventsForConvert(session);
      syncDur('pi/inner readEvents', Date.now() - tRead, {
        preloaded: !!preloadedEvents,
        id: session.sessionId.slice(0, 8),
      });
      const tConv = Date.now();
      const r = convertPiEventsToMessages(session.sessionId, events, {
        fallbackCwd: session.cwd,
        substituteSeed: makeDelegateSeedSubstituter(session),
      });
      syncDur('pi/inner toMessages', Date.now() - tConv, { events: events.length });
      messages = r.messages;
      // reported-cost 标记注入（list 路径已在 listPiSessionsForListing 注入；events 路径此处补齐）
      for (const ev of events) {
        if (!ev || (ev as any).type !== 'message') continue;
        const env = ev as PiMessageEnvelope;
        const m = env.message;
        if (!m || m.role !== 'assistant' || !m.usage?.cost) continue;
        const target = messages.find((x) => x.info.id === String((ev as any).id || ''));
        if (target) (target.info as any).piUsageCost = m.usage.cost.total || 0;
      }
    }

    const stats: typeof emptyStats & {
      max_context_tokens?: number;
      usage_by_model?: Array<{
        provider: string;
        model: string;
        modelKey?: string;
        input: number;
        output: number;
        cache_read: number;
        cache_write: number;
        reasoning?: number;
        tokens?: number;
        offpeak?: TokenUsageBreakdown;
      }>;
    } = { ...emptyStats };
    stats.total_messages = messages.length;
    stats.editDiffs = calculatePiEditDiffs(messages);
    stats.bashSignals = classifyBashCommands(extractBashCommands(messages));

    const models = new Set<string>();
    const modelUsage = new Map<string, {
      provider: string;
      model: string;
      input: number;
      output: number;
      cache_read: number;
      cache_write: number;
      reasoning: number;
      offpeak: TokenUsageBreakdown;
    }>();
    const textParts: any[] = [];
    const userTextParts: any[] = [];
    const timingLists = createTimingLists();

    for (const um of messages) {
      const role = um.info.role;
      const created = um.info.time?.created || 0;
      if (role === 'user') {
        stats.total_user_messages++;
      }
      for (const part of um.parts || []) {
        if (part.type !== 'tool') continue;
        stats.total_tool_calls++;
        const st = (part.state as any)?.status;
        if (st === 'error' || st === 'failed') stats.total_tool_calls_failed++;
        else stats.total_tool_calls_success++;
      }

      if (um.info.tokens) {
        stats.total_input += um.info.tokens.input || 0;
        stats.total_output += um.info.tokens.output || 0;
        stats.total_reasoning += um.info.tokens.reasoning || 0;
        stats.total_cache_read += um.info.tokens.cache?.read || 0;
        stats.total_cache_write += um.info.tokens.cache?.write || 0;
      }

      const providerID = um.info.providerID || um.info.model?.providerID;
      const modelID = um.info.modelID || um.info.model?.modelID;
      if (modelID) {
        models.add(modelID);
        const key = `${providerID || 'unknown'}/${modelID}`;
        const cur = modelUsage.get(key) || {
          provider: providerID || 'unknown',
          model: modelID,
          input: 0,
          output: 0,
          cache_read: 0,
          cache_write: 0,
          reasoning: 0,
          offpeak: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        };
        const msgIn = um.info.tokens?.input || 0;
        const msgOut = um.info.tokens?.output || 0;
        const msgCr = um.info.tokens?.cache?.read || 0;
        const msgCw = um.info.tokens?.cache?.write || 0;
        cur.input += msgIn;
        cur.output += msgOut;
        cur.cache_read += msgCr;
        cur.cache_write += msgCw;
        cur.reasoning += um.info.tokens?.reasoning || 0;
        if (created > 0 && isOffPeakTime(created)) {
          cur.offpeak.input += msgIn;
          cur.offpeak.output += msgOut;
          cur.offpeak.cacheRead += msgCr;
          cur.offpeak.cacheWrite += msgCw;
        }
        modelUsage.set(key, cur);
      }

      const texts = (um.parts || [])
        .filter((p: any) => p.type === 'text' || p.type === 'reasoning')
        .map((p: any) => p.text)
        .filter(Boolean);
      if (texts.length) {
        textParts.push({
          role,
          text: texts.join('\n'),
          tool: '',
          duration: 0,
          startTime: created,
          endTime: created,
        });
        if (role === 'user') {
          const origin = (um.info as any).user_origin as UserQueueOrigin | undefined;
          userTextParts.push({
            role,
            text: texts.join('\n'),
            tool: '',
            duration: 0,
            startTime: created,
            endTime: created,
            ...(origin ? { origin } : {}),
          });
        }
      }

      if (role === 'assistant') {
        const tokens = um.info.tokens;
        // 真 TTFT（pi-timing 扩展）：latency = 首 token - 发起；decode 窗口 = 流结束 - 首 token
        const time = (um.info.time || {}) as { created?: number; decodeStart?: number; decodeEnd?: number; completed?: number };
        const startTs = time.created || 0;
        const decodeStartTs = time.decodeStart || 0;
        const latencyMs = decodeStartTs > startTs ? decodeStartTs - startTs : 0;
        const decodeEnd = time.decodeEnd || time.completed || 0;
        const decodeMs = latencyMs > 0 && decodeEnd > decodeStartTs ? decodeEnd - decodeStartTs : 0;
        if (latencyMs > 0) {
          pushAssistantTimingSample(timingLists, {
            latencyMs,
            outputTokens: (tokens?.output || 0) + (tokens?.reasoning || 0),
            decodeDurationMs: decodeMs > 0 ? decodeMs : undefined,
            inputTokens: (tokens?.input || 0) + (tokens?.cache?.read || 0),
          });
        } else {
          // legacy 无扩展：单次调用时长 = 完成(env.ts) - 发起(m.ts)，每条 assistant 都采样（含工具循环）
          // decodeDuration → tps；不传 latencyMs（避免把完整调用时长当 ttft 展示）
          const endTs = time.completed || startTs;
          const callMs = endTs > startTs ? endTs - startTs : 0;
          if (callMs > 0) {
            pushAssistantTimingSample(timingLists, {
              outputTokens: (tokens?.output || 0) + (tokens?.reasoning || 0),
              decodeDurationMs: callMs,
            });
          }
        }
      }
    }

    stats.total_tokens = stats.total_input + stats.total_cache_read + stats.total_output;
    stats.models_used = Array.from(models).join(',');
    stats.max_context_tokens = maxContextFromUnifiedMessages(messages) || undefined;

    // compaction 合成消息 → compact 次数与最近一次压缩时间
    const compactMsgs = messages.filter((m) => (m.info as any).compaction);
    if (compactMsgs.length) {
      stats.compact_count = compactMsgs.length;
      stats.time_compacting = compactMsgs[compactMsgs.length - 1].info.time?.created;
    }

    // 用 usage_by_model 构造 pricing（calculate 内部会读 messages.tokens；这里也直接现算）
    let pricing = calculateSessionPricingFromUnifiedMessages(messages);
    // reported-cost rescale
    const reported = piReportedCostSummary(messages);
    if (reported) {
      pricing = rescalePiPricingToReported(pricing, reported);
      // reported 兜底后，cost_is_partial 视「details 是否有非 0 usd」判定
      const anyNonZero = pricing.details?.some((d) => (d.usd || 0) > 0);
      stats.cost_is_partial = !anyNonZero;
    } else {
      // 无 reported cost：保持 partial
      stats.cost_is_partial = true;
    }
    // 摘掉 rescale 用过的内部字段（不污染 message info 输出）
    for (const um of messages) {
      if ((um.info as any).piUsageCost != null) {
        delete (um.info as any).piUsageCost;
      }
    }

    // usage_by_model 输出（cache 缓存列与 API 层 modelKey 共用）
    stats.usage_by_model = Array.from(modelUsage.entries()).map(([k, v]) => ({
      provider: v.provider,
      model: v.model,
      modelKey: k,
      input: v.input,
      output: v.output,
      cache_read: v.cache_read,
      cache_write: v.cache_write,
      reasoning: v.reasoning,
      tokens: v.input + v.output + v.cache_read + v.cache_write,
      offpeak: v.offpeak,
    }));

    const timingSummary = summarizeTimingLists(timingLists);

    // userParts 过滤（truncated prompt 不算重复）
    let userParts = sanitizeUserTextParts(userTextParts);
    userParts = userParts.filter((r, i) => {
      const prevText = i > 0 ? userParts[i - 1].text : '';
      return prevText !== r.text;
    });

    const lastWithTokens = [...messages].reverse().find((m) => m.info.tokens?.total);
    const last_message = lastWithTokens?.info
      || [...messages].reverse().find((m) => m.info.role === 'assistant')?.info;
    const last_message_tokens = lastWithTokens?.info.tokens?.total;
    const insert_count = userParts.filter((p) => (p as any).origin === 'insert').length;
    const queued_count = userParts.filter((p) => (p as any).origin === 'queued').length;

    return {
      stats: {
        ...stats,
        total_user_messages: userParts.length || stats.total_user_messages,
        last_message,
        last_message_tokens,
        textParts: textParts.length ? textParts : undefined,
        userParts: userParts.length ? userParts : undefined,
        insert_count: insert_count || undefined,
        queued_count: queued_count || undefined,
        ...timingSummary,
      },
      unifiedMessages: messages,
      pricing,
    };
  } catch (e) {
    console.warn(`[pi-source] stats 失败: ${session.sessionId}`, e);
    return {
      stats: emptyStats,
      unifiedMessages: [],
      pricing: { usd: 0, cny: 0 },
    };
  }
}

// ==================== editDiffs ====================

function calculatePiEditDiffs(messages: UnifiedMessage[]): {
  additions: number;
  deletions: number;
  filesChanged: number;
  files?: string[];
} {
  const files = new Set<string>();
  let additions = 0;
  let deletions = 0;
  for (const m of messages) {
    for (const part of m.parts || []) {
      if (part.type !== 'tool') continue;
      const name = String((part as any).tool || '').toLowerCase();
      const input = ((part as any).state?.input || {}) as Record<string, any>;
      const fp = input.path || input.file_path || input.filePath || input.targetFile || input.target_file;
      if (fp && (name === 'edit' || name === 'write' || name === 'multiedit' || name === 'multi_edit')) {
        files.add(String(fp));
      }
      if (name === 'write' && input.content) {
        additions += String(input.content).split('\n').length;
      } else if (name === 'edit' && (input.new_string || input.newString || input.content)) {
        additions += String(input.new_string || input.newString || input.content).split('\n').length;
        const old = input.old_string || input.oldString;
        if (old) deletions += String(old).split('\n').length;
      }
    }
  }
  return {
    additions,
    deletions,
    filesChanged: files.size,
    files: files.size ? Array.from(files) : undefined,
  };
}

// ==================== convert / detail ====================

/**
 * delegate child 的首条 user message 是 pi-background-tasks 注入的 TASK SEED：
 * 一段前言 + 父会话上下文的 JSON 投影（实测 59KB 起，`allowed_input_tokens`
 * 上限 233K 就是为它准备的）。原样渲染既刷屏又没信息量，而真正的任务描述在
 * 同目录 seed.json 的 `directive.text` 里——那才是父 agent 交代的活。
 *
 * 只替换以 TASK SEED 开头的注入块；子会话后续的正常 user 输入原样保留。
 */
export function makeDelegateSeedSubstituter(session: PiSessionItem): (text: string) => string {
  const marker = 'TASK SEED (JSON).';
  return (text: string): string => {
    if (!text.startsWith(marker)) return text;
    const directive =
      session.delegateRunDir && session.delegateTaskId
        ? readDelegateDirective(resolvePiRuntimeRoot(), session.delegateRunDir, session.delegateTaskId)
        : undefined;
    const head = session.titleHint ? `${session.titleHint}` : 'delegate 子会话';
    const body = directive
      ? directive
      : text.slice(0, 500).trim() + '\n\n（未能从 seed.json 读到 directive.text，此处为注入块开头摘录）';
    return `[delegate 任务]\n${head}\n\n${body}\n\n（TASK SEED 里的父上下文投影已省略：${formatSize(
      Buffer.byteLength(text),
    )}）`;
  };
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

function deriveProjectName(cwd: string): string {
  if (!cwd) return '';
  return path.basename(cwd) || cwd;
}

/**
 * 转 unified session info（list 用）
 *
 * 实现要点:
 * - title: 首条 user text 截断（v1 接受 isWeakTitle 不认现状）
 * - session_status: 末条 assistant stopReason 映射
 * - usage_source: 'real'（pi 自带 usage + cost）
 * - pricing: calculateSessionPricingFromUnifiedMessages → reported-cost rescale
 * - usage_by_day: 按 assistant message timestamp 切日
 */
export async function convertPiSession(
  session: PiSessionItem,
  preloadedEvents?: PiEvent[],
  preloadedMessages?: UnifiedMessage[],
): Promise<UnifiedSessionInfo> {
  const { stats, unifiedMessages, pricing } = await getPiSessionStats(
    session,
    preloadedEvents,
    preloadedMessages,
  );
  const lastAsst = [...unifiedMessages].reverse().find((m) => m.info.role === 'assistant');
  const lastStopReason = lastAsst?.info.finish || (lastAsst?.info as any)?.stopReason;
  const session_status = mapPiStatus(unifiedMessages, lastStopReason);

  const activity = buildActivitySpanFromUnifiedMessages(
    unifiedMessages,
    session.updatedAt,
    session.createdAt,
  );

  // title：取首条 user text 截断；预载 events 可以让我们直接拿
  let firstUserText: string | undefined;
  if (preloadedEvents) {
    for (const ev of preloadedEvents) {
      if (ev && (ev as any).type === 'message' && (ev as PiMessageEnvelope).message?.role === 'user') {
        const c = (ev as PiMessageEnvelope).message.content?.[0];
        if (c && (c as any).type === 'text') {
          firstUserText = (c as any).text;
          break;
        }
      }
    }
  } else {
    // 兜底：读 unified messages 的第一条 user
    const firstUser = unifiedMessages.find((m) => m.info.role === 'user');
    const tp = firstUser?.parts?.find((p: any) => p.type === 'text') as any;
    firstUserText = tp?.text;
  }
  // delegate child 的首条 user 是 59KB+ 的 TASK SEED（父上下文投影），截断出来是
  // 「TASK SEED (JSON). conversation_projection is…」这种废话；真实标题在任务元数据里。
  const title = session.titleHint || derivePiTitle(firstUserText, session.sessionId);

  return {
    id: session.sessionId,
    project_id: session.cwd || session.cwdSlug,
    parent_id: session.parentId || undefined,
    spawn_group_id: session.spawnGroupId || undefined,
    slug: session.sessionId,
    directory: session.cwd,
    title,
    source_title: title,
    version: 'pi',
    time_created: session.createdAt,
    time_updated: session.updatedAt,
    project_name: session.cwd ? deriveProjectName(session.cwd) : undefined,
    project_worktree: session.cwd || undefined,

    total_messages: stats.total_messages,
    total_user_messages: stats.total_user_messages,
    total_tool_calls: stats.total_tool_calls,
    total_tool_calls_success: stats.total_tool_calls_success,
    total_tool_calls_failed: stats.total_tool_calls_failed,
    total_tokens: stats.total_tokens,
    total_input: stats.total_input,
    total_output: stats.total_output,
    total_reasoning: stats.total_reasoning,
    total_cache_read: stats.total_cache_read,
    total_cache_write: stats.total_cache_write,
    last_active_at_iso: activity.last_active_at_iso,
    last_active_at: activity.last_active_at_iso,
    first_active_at_iso: activity.first_active_at_iso,
    span_days: activity.span_days,
    usage_by_day: activity.usage_by_day,
    models_used: stats.models_used,
    ...thinkingEffortFields(unifiedMessages),
    usage_by_model: stats.usage_by_model,
    session_status,
    compact_count: stats.compact_count || undefined,
    time_compacting: stats.time_compacting ?? null,
    insert_count: stats.insert_count || undefined,
    queued_count: stats.queued_count || undefined,
    last_message_tokens: stats.last_message_tokens,
    max_context_tokens: stats.max_context_tokens,
    last_message: stats.last_message,
    lastTokenInfo: buildLastTokenInfo(unifiedMessages),
    textParts: stats.textParts,
    userParts: stats.userParts,
    avg_tps: stats.avg_tps,
    avg_latency_ms: stats.avg_latency_ms,
    avg_prefill_tps: stats.avg_prefill_tps,
    assistant_tps_list: stats.assistant_tps_list,
    latency_list: stats.latency_list,
    prefill_tps_list: stats.prefill_tps_list,
    editDiffs: stats.editDiffs,
    bashSignals: stats.bashSignals,
    deliverableSignals: inferDeliverableSignals({ messages: unifiedMessages }),
    pricing,
    usage_source: stats.usage_source,
    cost_is_partial: stats.cost_is_partial,
    usage_is_incomplete: stats.usage_is_incomplete,

    source: 'pi',
  };
}

/**
 * detail：live 重读 jsonl，转 unified messages + detail info
 *
 * 设计:
 * - 读 events 时挂 piUsageCost（用于 reported-cost rescale）
 * - 复用 convertPiSession 输出 UnifiedSessionInfo 作 detail.info
 */
export async function getPiSessionDetail(
  sessionId: string,
): Promise<UnifiedSessionDetail | null> {
  const session = await getPiSession(sessionId);
  if (!session) return null;

  const events = readPiEventsForConvert(session);
  // 第一遍：临时挂 raw cost 到 message info，便于 reported-cost 抓取
  const interim = convertPiEventsToMessages(session.sessionId, events, {
    fallbackCwd: session.cwd,
    substituteSeed: makeDelegateSeedSubstituter(session),
  });
  for (const ev of events) {
    if (!ev || (ev as any).type !== 'message') continue;
    const env = ev as PiMessageEnvelope;
    const m = env.message;
    if (!m || m.role !== 'assistant' || !m.usage?.cost) continue;
    const target = interim.messages.find((x) => x.info.id === String((ev as any).id || ''));
    if (target) {
      (target.info as any).piUsageCost = m.usage.cost.total || 0;
    }
  }

  const info = await convertPiSession(session, events, interim.messages);
  const pricing = info.pricing || { usd: 0, cny: 0 };
  const editDiffs = calculatePiEditDiffs(interim.messages);

  return {
    info: { ...info, pricing },
    messages: interim.messages,
    editDiffs,
    pricing,
  };
}

// ==================== list export ====================

/** list 子命令需要的 live 数据（listSessions 调度用） */
export async function listPiSessionsForListing(): Promise<UnifiedSessionInfo[]> {
  const list = await listPiCodeSessions();
  // 限制并发；pi 的 convert 不读 DB，纯 CPU + 解析
  const { withConcurrencyLimit } = await import('./utils');
  const out = await withConcurrencyLimit(list, async (s) => {
    // 优先快路径：只读 events + 首条 user text，不走完整 stats
    const events = readPiEventsForConvert(s);
    const firstUserText = firstUserTextFromEvents(events);
    const interim = convertPiEventsToMessages(s.sessionId, events, {
      fallbackCwd: s.cwd,
      substituteSeed: makeDelegateSeedSubstituter(s),
    });
    for (const ev of events) {
      if (!ev || (ev as any).type !== 'message') continue;
      const env = ev as PiMessageEnvelope;
      const m = env.message;
      if (!m || m.role !== 'assistant' || !m.usage?.cost) continue;
      const target = interim.messages.find((x) => x.info.id === String((ev as any).id || ''));
      if (target) (target.info as any).piUsageCost = m.usage.cost.total || 0;
    }
    return convertPiSession({ ...s, firstUserText }, events, interim.messages);
  }, 3);
  return out;
}

function firstUserTextFromEvents(events: PiEvent[]): string | undefined {
  for (const ev of events) {
    if (!ev || (ev as any).type !== 'message') continue;
    const env = ev as PiMessageEnvelope;
    if (env.message?.role !== 'user') continue;
    const c = env.message.content?.[0];
    if (c && (c as any).type === 'text') return (c as any).text;
  }
  return undefined;
}