/**
 * MiniMax Code (mmx) → OpenCode 统一协议转换
 *
 * 数据: ~/.minimax/v2/sessions/<YYYY>/<MM>/<DD>/<HH-mm-ss-SSS>-session_<b64>/messages.jsonl
 * - compaction 布局下 user 行移入 user-message-locators.jsonl（指向 snapshot 产物），
 *   读取时由 readMmxMessagesWithLocators 合并回来
 * - message.role: user / assistant / toolResult（与 pi 同 Anthropic-style content parts）
 * - toolCall 与 toolResult 分属两条 envelope，按 toolCallId 配对
 * - usage 由 runtime 真实上报（input/output/cacheRead/cacheWrite/totalTokens），usage_source='real'
 * - cost 本机恒为 0 → 不做 reported-cost rescale，pricing 一律走 models.dev 现算
 *
 * 映射语义:
 * - assistant.content[thinking] → reasoning part
 * - assistant.content[text] → text part
 * - assistant.content[toolCall] → tool part（state.input；output 由后续 toolResult 回填）
 * - toolResult.message.content[text] → 注入对应 toolCallId 的 state.output，isError → status='error'
 * - user 真实输入 = content text 按 canonicalTextRange 切片（注入的 agent-context 不算）
 * - last assistant stopReason → session_status（stop→done / toolUse→in-progress）
 * - user 排队来源：同一 turn_id 内出现第 2 条及以后的 user → insert（mmx turn = 一轮）
 * - cwd：runtime-state.sqlite 的 workspace_dir 优先（manifest 不带 cwd；
 *   新版 agent-context 已不再注入 YOUR WORKSPACE DIRECTORY），老 session 才回退注入串
 *
 * 时间语义:
 * - messages.jsonl 的 assistant.timestamp = LLM 请求发起时刻，不含完成/首 token 时刻
 * - 真时序在 runtime-state.sqlite 的 local_runtime_message_rows.data_json.usage：
 *   request_duration_ms（请求全程）/ decode_duration_ms（首个有效输出→结束）
 *   → TTFT = request - decode；TPS = output / decode（按 message_id 对位，宁缺勿造）
 */

import fs from 'fs';
import path from 'path';
import { isOffPeakTime, normalizeThinkingEffort, type TokenUsageBreakdown } from '../core';
import {
  listMmxCodeSessions,
  readMmxMessagesWithLocators,
  getMmxSession,
  loadMmxAssistantTimingMap,
  mmxTextOf,
  mmxUserText,
  isMmxSystemUserMessage,
  extractWorkspaceDir,
  type MmxSessionItem,
  type MmxMessageEnvelope,
  type MmxMessage,
  type MmxAssistantTiming,
} from './mmx-code';
import { checkSessionStatus } from './opencode';
import { calculateSessionPricingFromUnifiedMessages, type SessionPricing } from '../pricing';
import type { UnifiedSessionInfo, UnifiedSessionDetail, UnifiedMessage, UserQueueOrigin } from './types';
import type { BashSignals } from '../core';
import { classifyBashCommands, extractBashCommands, EMPTY_BASH_SIGNALS } from './bash-signals';
import { inferDeliverableSignals } from './deliverable-signals';
import {
  maxContextFromUnifiedMessages,
  sanitizeUserTextParts,
  buildLastTokenInfo,
  withConcurrencyLimit,
} from './utils';
import { buildActivitySpanFromUnifiedMessages } from './usage-by-day';
import { createTimingLists, pushAssistantTimingSample, summarizeTimingLists } from '../lib/timing-stats';
import { parseAdvisorDetails } from './advisor-details';

// ==================== title ====================

const TITLE_MAX = 50;

/** 首条真实 user text 截断 → title；空或缺 user 时回退 sessionId 截断 */
export function deriveMmxTitle(firstUserText: string | undefined, sessionId: string): string {
  const t = (firstUserText || '').trim();
  if (!t) return sessionId.slice(0, 8);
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
  return { providerID: p || 'unknown', modelID: m };
}

// ==================== status 映射 ====================

/**
 * mmx stopReason / runtime status → session_status
 * - runtime-state.sqlite 的 local_runtime_sessions.status 是权威终态信号：
 *   以 send_to_user 等工具收尾的 turn 最后一条 assistant stopReason 常为 toolUse，
 *   仅靠 stopReason 会误判 in-progress；runtime 已落 idle / aborted / error 时直接采信
 * - 非终态（started 等）或 sqlite 缺失时回退末条 assistant stopReason（实测：stop / toolUse）
 */
function mapMmxStatus(
  messages: UnifiedMessage[],
  lastStopReason?: string,
  runtimeStatus?: string,
): UnifiedSessionInfo['session_status'] {
  const rs = String(runtimeStatus || '').toLowerCase();
  if (rs === 'idle' || rs === 'ended' || rs === 'completed' || rs === 'done') return 'done';
  if (rs === 'aborted' || rs === 'cancelled' || rs === 'canceled') return 'aborted';
  if (rs === 'error' || rs === 'failed') return 'error';
  const r = String(lastStopReason || '').toLowerCase();
  if (r === 'stop' || r === 'end_turn' || r === 'eos') return 'done';
  if (r === 'tooluse' || r === 'tool_use' || r === 'tool_calls') return 'in-progress';
  if (r === 'aborted' || r === 'cancelled' || r === 'canceled') return 'aborted';
  if (r === 'error' || r === 'failed') return 'error';
  return checkSessionStatus(messages);
}

// ==================== messages.jsonl → unified messages ====================

type PendingTool = { messageIndex: number; partIndex: number };

/**
 * 把整段 mmx messages 转成 unified messages。
 *
 * 设计:
 * - assistant toolCall 部分作为 tool part 加入当前 message；用 toolCallId 登记位置
 * - toolResult 来时回填到对应 toolCall 的 state.output，按 isError 决定 status
 * - 同 turn 的第 2 条及以后 user → user_origin='insert'
 */
export function convertMmxMessages(
  sessionId: string,
  envelopes: MmxMessageEnvelope[],
  opts: { fallbackCwd?: string } = {},
): { messages: UnifiedMessage[]; lastStopReason?: string } {
  const fallbackCwd = opts.fallbackCwd || '';
  const out: UnifiedMessage[] = [];
  const pendingTools = new Map<string, PendingTool>();
  const userCountByTurn = new Map<string, number>();
  let lastUserId: string | undefined;
  let lastStopReason: string | undefined;

  let partCounter = 0;
  const newPartId = (msgId: string, prefix: string) => `${msgId}-${prefix}${partCounter++}`;

  for (const env of envelopes) {
    const m = env?.message;
    if (!m || !m.role) continue;

    const msgMs = numTs(m.timestamp);
    const envId = String(env.message_id || `mm-${out.length}`);
    const turnId = String(env.turn_id || '');
    // mmx 只落盘发起时刻；completed 兜底 = created，避免造出假的调用时长
    const created = msgMs;

    if (m.role === 'compactionSummary') {
      const header = typeof m.tokensBefore === 'number' && m.tokensBefore > 0
        ? `[Context Compacted] (${m.tokensBefore.toLocaleString('en-US')} tokens before)`
        : '[Context Compacted]';
      const text = [header, m.summary || ''].filter(Boolean).join('\n');
      out.push({
        info: {
          id: envId,
          sessionID: sessionId,
          role: 'assistant',
          parentID: lastUserId,
          time: { created, completed: created },
          path: { cwd: fallbackCwd, root: '' },
          compaction: true,
          finish: 'stop',
        } as any,
        parts: [{
          id: newPartId(envId, 't'),
          type: 'text',
          text,
          sessionID: sessionId,
          messageID: envId,
        }],
      });
      continue;
    }

    if (m.role === 'user') {
      const full = mmxTextOf(m);
      const cwd = !fallbackCwd ? extractWorkspaceDir(full) : undefined;
      if (isMmxSystemUserMessage(m)) {
        // 系统注入的 <background-task-finished> 作为合成事件挂在上一条真实 user 下，不污染 userParts/title
        if (full.includes('<background-task-finished>')) {
          out.push({
            info: {
              id: envId,
              sessionID: sessionId,
              role: 'assistant',
              parentID: lastUserId,
              time: { created, completed: created },
              path: { cwd: cwd || fallbackCwd, root: '' },
              synthetic: true,
              syntheticKind: 'task-result',
            } as any,
            parts: [{
              id: newPartId(envId, 't'),
              type: 'text',
              text: full.trim(),
              sessionID: sessionId,
              messageID: envId,
            }],
          });
        }
        continue;
      }

      const text = mmxUserText(m);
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

      // 同 turn 出现第 2 条及以后 user → 运行中插入
      const seen = userCountByTurn.get(turnId) || 0;
      userCountByTurn.set(turnId, seen + 1);
      const origin: UserQueueOrigin | undefined = seen > 0 ? 'insert' : undefined;

      out.push({
        info: {
          id: envId,
          sessionID: sessionId,
          role: 'user',
          time: { created },
          path: { cwd: cwd || fallbackCwd, root: '' },
          ...(origin ? { user_origin: origin } : {}),
        } as any,
        parts,
      });
      lastUserId = envId;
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
            if (msgMs) part.state.time = { ...(part.state.time || {}), end: msgMs };
            // 仅对 advisor 提取结构化 details（避免把 read/bash/edit 的大 payload 塞进统一协议）
            const toolName = String(part.tool || m.toolName || '').toLowerCase();
            if (toolName === 'advisor') {
              const advisorDetails = parseAdvisorDetails(m.details);
              if (advisorDetails) {
                part.state.metadata = {
                  ...part.state.metadata,
                  advisor: advisorDetails,
                };
              }
            }
          }
        }
      }
      // 没有匹配的 toolCall：丢弃（不重建孤儿 tool）
      continue;
    }

    if (m.role === 'assistant') {
      const model = normalizeProviderModel(m.provider, m.model);
      const parts: any[] = [];
      const messageInfo: any = {
        id: envId,
        sessionID: sessionId,
        role: 'assistant',
        parentID: lastUserId,
        time: { created, completed: created },
        path: { cwd: fallbackCwd, root: '' },
      };
      if (model) {
        messageInfo.model = model;
        messageInfo.providerID = model.providerID;
        messageInfo.modelID = model.modelID;
      }

      const usage = m.usage;
      if (usage) {
        const input = usage.input || 0;
        const cacheRead = usage.cacheRead || 0;
        const cacheWrite = usage.cacheWrite || 0;
        const output = usage.output || 0;
        const reasoning = usage.reasoning || 0;
        // mmx totalTokens = input + output + cacheRead（input 为已剔除 cache 的非缓存输入）
        const total = usage.totalTokens || (input + output + cacheRead);
        messageInfo.tokens = {
          total,
          input,
          output,
          reasoning,
          cache: { read: cacheRead, write: cacheWrite },
          context: { total: input + cacheRead, input, cacheRead },
        };
      }

      if (m.stopReason) {
        messageInfo.finish = m.stopReason;
        lastStopReason = m.stopReason;
      }
      if (m.api) messageInfo.api = m.api;
      if (m.responseId) messageInfo.responseId = m.responseId;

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
              time: { start: created },
            },
          };
          parts.push(part);
          if (callId) pendingTools.set(callId, { messageIndex: out.length, partIndex });
        }
      }

      out.push({ info: messageInfo, parts });
      continue;
    }
  }

  return { messages: out, lastStopReason };
}

// ==================== editDiffs ====================

/** 与 pi 同构：edit / write / multiedit 工具的入参推断改动行数 */
function calculateMmxEditDiffs(messages: UnifiedMessage[]): {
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

// ==================== stats ====================

async function getMmxSessionStats(
  session: MmxSessionItem,
  preloadedMessages?: UnifiedMessage[],
  timingMap?: Map<string, MmxAssistantTiming>,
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
    insert_count?: number;
    compact_count?: number;
    time_compacting?: number;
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
  };

  try {
    let messages: UnifiedMessage[];
    if (preloadedMessages) {
      messages = preloadedMessages;
    } else {
      const envelopes = readMmxMessagesWithLocators(session.messagesPath, session.sessionDir);
      messages = convertMmxMessages(session.sessionId, envelopes, {
        fallbackCwd: session.cwd || '',
      }).messages;
    }

    const stats: typeof emptyStats & {
      max_context_tokens?: number;
      compact_count?: number;
      time_compacting?: number;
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
    stats.editDiffs = calculateMmxEditDiffs(messages);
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
      if (role === 'user') stats.total_user_messages++;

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

      if (role === 'assistant' && timingMap?.size) {
        const timing = timingMap.get(String(um.info.id || ''));
        if (timing && timing.decodeDurationMs > 0) {
          const latencyMs = timing.requestDurationMs > timing.decodeDurationMs
            ? timing.requestDurationMs - timing.decodeDurationMs
            : 0;
          const tokens = um.info.tokens;
          pushAssistantTimingSample(timingLists, {
            ...(latencyMs > 0 ? { latencyMs } : {}),
            outputTokens: (tokens?.output || 0) + (tokens?.reasoning || 0),
            decodeDurationMs: timing.decodeDurationMs,
            ...(latencyMs > 0
              ? { inputTokens: (tokens?.input || 0) + (tokens?.cache?.read || 0) }
              : {}),
          });
        }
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
      if (texts.length && !(um.info as any).synthetic) {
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

    // 时序样本已在遍历中按 message_id 从 runtime-state.sqlite 填入（无 timing 的旧 session 返回空）
    const timingSummary = summarizeTimingLists(timingLists);

    const pricing = calculateSessionPricingFromUnifiedMessages(messages);
    // cost 全 0 上报（本地 runtime）→ 以 models.dev 现算为准；无细节即视为 partial
    stats.cost_is_partial = !pricing.details?.some((d) => (d.usd || 0) > 0);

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

    // userParts 过滤（截断 prompt 不算重复）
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

    return {
      stats: {
        ...stats,
        total_user_messages: userParts.length || stats.total_user_messages,
        last_message,
        last_message_tokens,
        textParts: textParts.length ? textParts : undefined,
        userParts: userParts.length ? userParts : undefined,
        insert_count: insert_count || undefined,
        ...timingSummary,
      },
      unifiedMessages: messages,
      pricing,
    };
  } catch (e) {
    console.warn(`[mmx-source] stats 失败: ${session.sessionId}`, e);
    return { stats: emptyStats, unifiedMessages: [], pricing: { usd: 0, cny: 0 } };
  }
}

// ==================== convert / detail ====================

function deriveProjectName(cwd: string): string {
  if (!cwd) return '';
  return path.basename(cwd) || cwd;
}

/**
 * 转 unified session info（list 用）
 *
 * 实现要点:
 * - title: canonicalTextRange 剪出的首条真实 user text 截断
 * - project: cwd 来自 runtime-state.sqlite（project_workspace_dir / workspace_dir）
 * - session_status: 末条 assistant stopReason 映射（stop→done / toolUse→in-progress）
 * - usage_source: 'real'（runtime 上报 usage；cost 本地恒 0，pricing 走 models.dev）
 * - usage_by_day: 按 assistant message timestamp 切日
 */
export async function convertMmxSession(
  session: MmxSessionItem,
  preloadedMessages?: UnifiedMessage[],
  timingMap?: Map<string, MmxAssistantTiming>,
): Promise<UnifiedSessionInfo> {
  const resolvedTiming = timingMap
    ?? (await loadMmxAssistantTimingMap([session.sessionId])).get(session.sessionId);
  const { stats, unifiedMessages, pricing } = await getMmxSessionStats(session, preloadedMessages, resolvedTiming);
  const lastAsst = [...unifiedMessages].reverse().find((m) => m.info.role === 'assistant');
  const lastStopReason = lastAsst?.info.finish || (lastAsst?.info as any)?.stopReason;
  const session_status = mapMmxStatus(unifiedMessages, lastStopReason, session.runtimeStatus);

  const activity = buildActivitySpanFromUnifiedMessages(
    unifiedMessages,
    session.updatedAt,
    session.createdAt,
  );

  // cwd：优先 item（list 时已用 sqlite project workspace 补全），其次 agent-context 注入
  let cwd = session.cwd || '';
  if (!cwd) {
    const firstUser = unifiedMessages.find((m) => m.info.role === 'user');
    cwd = (firstUser?.info as any)?.path?.cwd || '';
  }

  // 未预取 firstUserText 的调用方（增量 convert / 直接 convert）从此处兜底
  let firstUserText = session.firstUserText;
  if (!firstUserText) {
    const firstUser = unifiedMessages.find((m) => m.info.role === 'user');
    firstUserText = (firstUser?.parts?.find((p: any) => p.type === 'text') as any)?.text;
  }

  // runtime sqlite 的 title 优先（自动生成/审核过），缺省再回退首条真实 user text
  const title = (session.title || '').trim() || deriveMmxTitle(firstUserText, session.sessionId);

  // llm-call.json 是 session 级快照（thinkingLevel: default/medium/...）
  let thinkingEffort: string | undefined;
  try {
    const llmCall = JSON.parse(fs.readFileSync(path.join(session.sessionDir, 'llm-call.json'), 'utf-8'));
    thinkingEffort = normalizeThinkingEffort(llmCall?.thinkingLevel);
  } catch {
    // 无 llm-call.json 的旧 session 直接跳过
  }

  return {
    id: session.sessionId,
    project_id: cwd || session.sessionDir,
    parent_id: session.parentSessionId || undefined,
    slug: session.sessionId,
    directory: cwd || session.sessionDir,
    title,
    source_title: title,
    version: 'mmx',
    time_created: session.createdAt,
    time_updated: session.updatedAt,
    project_name: cwd ? deriveProjectName(cwd) : undefined,
    project_worktree: cwd || undefined,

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
    ...(thinkingEffort ? { thinking_effort: thinkingEffort } : {}),
    usage_by_model: stats.usage_by_model,
    session_status,
    insert_count: stats.insert_count || undefined,
    ...(stats.compact_count ? { compact_count: stats.compact_count, time_compacting: stats.time_compacting } : {}),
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

    source: 'mmx',
  };
}

/**
 * detail：live 重读 messages.jsonl，转 unified messages + detail info
 * 复用 convertMmxSession 输出 UnifiedSessionInfo 作 detail.info
 */
export async function getMmxSessionDetail(
  sessionId: string,
): Promise<UnifiedSessionDetail | null> {
  const session = await getMmxSession(sessionId);
  if (!session) return null;

  const envelopes = readMmxMessagesWithLocators(session.messagesPath, session.sessionDir);
  const firstUserText = firstUserTextFromEnvelopes(envelopes);
  const cwd = session.cwd || extractCwdFromEnvelopes(envelopes);
  const { messages } = convertMmxMessages(session.sessionId, envelopes, { fallbackCwd: cwd });
  const info = await convertMmxSession({ ...session, cwd, firstUserText }, messages);
  const pricing = info.pricing || { usd: 0, cny: 0 };
  const editDiffs = calculateMmxEditDiffs(messages);

  return {
    info: { ...info, pricing },
    messages,
    editDiffs,
    pricing,
  };
}

// ==================== list export ====================

/** listSessions 调度用：并发 convert，纯 CPU + 文件解析（不读 DB） */
export async function listMmxSessionsForListing(): Promise<UnifiedSessionInfo[]> {
  const list = await listMmxCodeSessions();
  const timingBySession = await loadMmxAssistantTimingMap(list.map((s) => s.sessionId));
  return withConcurrencyLimit(list, async (s) => {
    const envelopes = readMmxMessagesWithLocators(s.messagesPath, s.sessionDir);
    const firstUserText = firstUserTextFromEnvelopes(envelopes);
    const cwd = s.cwd || extractCwdFromEnvelopes(envelopes);
    const { messages } = convertMmxMessages(s.sessionId, envelopes, { fallbackCwd: cwd });
    return convertMmxSession({ ...s, cwd, firstUserText }, messages, timingBySession.get(s.sessionId));
  }, 3);
}

function firstUserTextFromEnvelopes(envelopes: MmxMessageEnvelope[]): string | undefined {
  for (const env of envelopes) {
    const m: MmxMessage | undefined = env?.message;
    if (m?.role !== 'user') continue;
    const text = mmxUserText(m);
    if (text) return text;
  }
  return undefined;
}

function extractCwdFromEnvelopes(envelopes: MmxMessageEnvelope[]): string {
  for (const env of envelopes) {
    const m = env?.message;
    if (m?.role !== 'user') continue;
    const cwd = extractWorkspaceDir(mmxTextOf(m));
    if (cwd) return cwd;
  }
  return '';
}
