/**
 * Kimi Code → OpenCode 转换
 */

import path from 'path';
import dayjs from 'dayjs';
import Debug from 'debug';
import { diffLines } from 'diff';
import {
  listKimiCodeSessions,
  listKimiCodeMessages,
  listKimiSubagentsFromMainWire,
  parseKimiVirtualSessionId,
  buildKimiSubagentToolMetadata,
  collectKimiModelsUsed,
  normalizeKimiToolTime,
  readKimiTurnOutcome,
  type KimiSessionItem,
  type KimiMessageItem,
  type KimiSubagentMeta,
  type KimiToolCallItem,
  type KimiUsage,
  type KimiMessageRole,
} from './kimi-code';
import { checkSessionStatus } from './opencode';
import { calculateSessionPricingFromUnifiedMessages, type SessionPricing } from '../pricing';
import type { UnifiedSessionInfo, UnifiedSessionDetail, UnifiedMessage, UserQueueOrigin } from './types';
import type { BashSignals } from '../core';
import { classifyBashCommands, extractBashCommands, EMPTY_BASH_SIGNALS } from './bash-signals';
import { inferDeliverableSignals } from './deliverable-signals';
import { classifySoftToolError } from './tool-error-soft';
import { maxContextFromUnifiedMessages, sanitizeUserTextParts, buildLastTokenInfo, thinkingEffortFields } from './utils';
import { buildActivitySpanFromUnifiedMessages } from './usage-by-day';
import {
  createTimingLists,
  pushAssistantTimingSample,
  summarizeTimingLists,
} from '../lib/timing-stats';

const debugFallback = Debug('fetchav:kimi:fallback');

/** 短于这档的 stream 被 Date.now 量化主导，除下去是假 TPS。与 kimi debug-timing 同阈值。 */
const MIN_KIMI_DECODE_STREAM_MS = 50;

function visibleStreamText(msg: KimiMessageItem): string {
  const parts = msg.parts;
  if (parts?.length) {
    const chunks: string[] = [];
    for (const p of parts) {
      if ((p.type === 'text' || p.type === 'reasoning') && p.text) chunks.push(String(p.text));
      else if (p.type === 'tool') chunks.push(JSON.stringify(p.state?.input ?? {}));
    }
    return chunks.join('');
  }
  const chunks: string[] = [];
  if (msg.text) chunks.push(msg.text);
  if (msg.thinking) chunks.push(msg.thinking);
  for (const tc of msg.toolCalls || []) chunks.push(JSON.stringify(tc.args ?? {}));
  return chunks.join('');
}

function estimateVisibleTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    if (c >= 0x4e00 && c <= 0x9fff) cjk++;
    else other++;
  }
  return Math.max(1, Math.round(cjk / 1.6 + other / 4));
}

/**
 * decode TPS 的分子，只计流式窗口里打出来的 token。
 * openai_responses 的 usage.output 含 TTFT 期间的 reasoning（wire 里是空 think），
 * 而 llmStreamDurationMs 从第一个可见 part 才开始。token 数大于可见字符数时这段文本装不下，改用粗估。
 */
export function kimiDecodeOutputTokens(msg: KimiMessageItem): number {
  const output = msg.usage?.output || 0;
  if (output <= 0) return 0;
  const stream = msg.streamDurationMs || 0;
  if (stream > 0 && stream < MIN_KIMI_DECODE_STREAM_MS) return 0;
  const visible = visibleStreamText(msg);
  if (!visible) return output;
  const est = estimateVisibleTokens(visible);
  // 空 think 的 reasoning 算进了 output，但发生在 TTFT，不在 stream 窗口里。
  // 可见文本粗估的 2 倍以内信 provider；超出的部分装不进这段流，分子改用粗估。
  return output <= est * 2 ? output : est;
}

// ==================== Kimi Code → OpenCode 转换 ====================

function convertKimiUsageToTokens(usage: KimiUsage | undefined): {
  total: number;
  input: number;
  output: number;
  cache?: { read: number; write: number };
  context?: { total: number; input: number; cacheRead: number };
} | undefined {
  if (!usage) return undefined;
  // total 与 opencode 语义对齐：input + cache_read + output
  const tokens: {
    total: number;
    input: number;
    output: number;
    cache?: { read: number; write: number };
    context?: { total: number; input: number; cacheRead: number };
  } = {
    total: usage.inputOther + usage.inputCacheRead + usage.output,
    input: usage.inputOther,
    output: usage.output,
  };
  if (usage.inputCacheRead > 0 || usage.inputCacheCreation > 0) {
    tokens.cache = {
      read: usage.inputCacheRead,
      write: usage.inputCacheCreation,
    };
  }
  return tokens;
}

/** 进行中 tool 只有起点 (无 end), 供前端「运行中」读秒; 非有限正数不给 */
function kimiToolStartTime(start: unknown): { start: number } | undefined {
  return typeof start === 'number' && Number.isFinite(start) && start > 0 ? { start } : undefined;
}

function convertKimiToolCallToPart(
  toolCall: KimiToolCallItem,
  sessionId: string,
  messageId: string,
): UnifiedMessage['parts'][number] {
  const result = toolCall.result;
  const hasResult = result !== undefined;
  const isError = !!(
    hasResult
    && typeof result === 'object'
    && result !== null
    && 'isError' in result
    && (result as { isError?: unknown }).isError
  );
  const soft = isError ? classifySoftToolError({ result }) : { soft: false as const };
  const hardFail = isError && !soft.soft;
  const subMeta = buildKimiSubagentToolMetadata({
    rootSessionId: sessionId,
    toolName: toolCall.name,
    args: toolCall.args,
    result,
  });
  const metadata = {
    ...(subMeta || {}),
    ...(soft.soft ? { errorSeverity: 'soft', errorKind: soft.kind } : {}),
  };
  // 工具耗时走 state.time（顶层 time 是模型解码窗口口径），配对不上就不给
  const stateTime = normalizeKimiToolTime(toolCall.stateTime?.start, toolCall.stateTime?.end);
  return {
    type: 'tool',
    // 稳定 id：同一 toolCallId 轮询重拉保持一致
    id: `${messageId}-tool-${toolCall.toolCallId}`,
    sessionID: sessionId,
    messageID: messageId,
    tool: toolCall.name,
    callID: toolCall.toolCallId,
    state: {
      // soft（Interrupted by user 等）→ completed
      status: hasResult ? (hardFail ? 'failed' : 'completed') : 'calling',
      input: toolCall.args,
      output: result,
      title: toolCall.description,
      ...(stateTime ? { time: stateTime } : {}),
      ...(hardFail ? { error: result } : {}),
      ...(Object.keys(metadata).length ? { metadata } : {}),
    },
  };
}

/** kimi finishReason → OpenCode finish */
function normalizeKimiFinish(reason?: string): string | undefined {
  if (!reason) return undefined;
  if (reason === 'end_turn') return 'stop';
  if (reason === 'tool_use') return 'tool-calls';
  return reason;
}

function convertKimiMessage(
  msg: KimiMessageItem,
  sessionId: string,
  onFallback?: (msgId: string, streamDurationMs: number, latencyMs: number, timestamp: number) => void,
): UnifiedMessage {
  const timestamp = msg.timestamp;
  // kimi 的 timestamp 是 step 完成/开始时间；用 latency/streamDuration 反推完整时间线
  const streamDurationMs = msg.streamDurationMs || 0;
  const latencyMs = msg.latencyMs || 0;
  const isCompaction = !!msg.text?.startsWith('[Context Compacted]');
  // step.end 才会写入 finishReason；无 finishReason 视为 step 未结束（进行中）
  // compact 合成消息视作已结束
  const stepEnded = !!msg.finishReason || msg.role === 'user' || isCompaction;
  const decodeStart = streamDurationMs > 0 ? timestamp - streamDurationMs : timestamp;
  const created = latencyMs > 0 ? decodeStart - latencyMs : decodeStart;
  // 时间字段缺失时静默回退会产生错位时间线；通过回调由调用方汇总，避免单条消息刷屏
  // user / compact 消息本身没有正常 step 时序，不视为异常
  if ((streamDurationMs <= 0 || latencyMs <= 0) && onFallback && msg.role === 'assistant' && !isCompaction) {
    onFallback(msg.uuid, streamDurationMs, latencyMs, timestamp);
  }

  const finish = normalizeKimiFinish(msg.finishReason) || (isCompaction ? 'stop' : undefined);
  const messageInfo: UnifiedMessage['info'] = {
    id: msg.uuid,
    sessionID: sessionId,
    role: msg.role,
    time: {
      created,
      decodeStart,
      // 仅 step 结束后写 completed，避免进行中消息被误判为 done
      ...(stepEnded ? { completed: timestamp } : {}),
    },
    parentID: msg.parentID,
    path: { cwd: msg.cwd || '', root: '' },
    ...(finish ? { finish } : {}),
    ...(isCompaction ? { compaction: true } : {}),
    ...(msg.retryCount ? {
      retry: { count: msg.retryCount, waitMs: msg.retryWaitMs || 0, ...(msg.rateLimit429 ? { rateLimit: true } : {}) },
    } : {}),
    ...(msg.origin ? { user_origin: msg.origin } : {}),
  } as UnifiedMessage['info'];

  if (msg.model) {
    const modelParts = msg.model.split('/');
    if (modelParts.length >= 2) {
      messageInfo.model = { providerID: modelParts[0], modelID: modelParts.slice(1).join('/') };
    } else {
      messageInfo.model = { providerID: 'unknown', modelID: msg.model };
    }
  }

  if (msg.thinkingEffort) {
    messageInfo.thinkingEffort = msg.thinkingEffort;
  }

  if (msg.usage) {
    const tokens = convertKimiUsageToTokens(msg.usage);
    messageInfo.tokens = tokens;
    // 用最终 step 的用量标记真实 context window，与 turn 总消耗区分
    if (tokens && msg.lastStepUsage) {
      tokens.context = {
        total: msg.lastStepUsage.inputOther + msg.lastStepUsage.inputCacheRead,
        input: msg.lastStepUsage.inputOther,
        cacheRead: msg.lastStepUsage.inputCacheRead,
      };
    }
  }

  // assistant 消息计算 prefill / decode TPS
  if (msg.role === 'assistant' && messageInfo.tokens) {
    const { input = 0 } = messageInfo.tokens;
    const tps: { prefill?: number; decode?: number } = {};
    // 与 list 视图一致：过滤极端 latency，避免跨接口数据漂移
    if (latencyMs > 0 && latencyMs < 300000 && input > 0) {
      tps.prefill = Number((input / (latencyMs / 1000)).toFixed(2));
    }
    const decodeTokens = kimiDecodeOutputTokens(msg);
    if (streamDurationMs > 0 && decodeTokens > 0) {
      tps.decode = Number((decodeTokens / (streamDurationMs / 1000)).toFixed(2));
    }
    if (tps.prefill || tps.decode) {
      messageInfo.tps = tps;
    }
  }

  const parts: UnifiedMessage['parts'] = [];
  if (msg.parts && msg.parts.length > 0) {
    // 使用按原始顺序重建的 parts，对齐 OpenCode 协议
    // part id 确定性生成（messageID + 下标 / callID），避免轮询重拉导致 React key 漂移
    msg.parts.forEach((p, i) => {
      if (p.type === 'text') {
        parts.push({
          type: 'text',
          id: `${msg.uuid}-p${i}`,
          sessionID: sessionId,
          messageID: msg.uuid,
          text: p.text,
        });
      } else if (p.type === 'reasoning') {
        parts.push({
          type: 'reasoning',
          id: `${msg.uuid}-p${i}`,
          sessionID: sessionId,
          messageID: msg.uuid,
          text: p.text,
          state: p.state || 'done',
        });
      } else if (p.type === 'tool') {
        const input = p.state?.input || {};
        const output = p.state?.output;
        const subMeta = buildKimiSubagentToolMetadata({
          rootSessionId: sessionId,
          toolName: p.tool,
          args: input,
          result: output,
        });
        const partStatus = p.state?.status || 'completed';
        // 进行中保留起点 (UI 读秒); 完成态必须两端配对成功才算耗时
        const stateTime = normalizeKimiToolTime(p.state?.time?.start, p.state?.time?.end)
          ?? (partStatus === 'calling' ? kimiToolStartTime(p.state?.time?.start) : undefined);
        parts.push({
          type: 'tool',
          id: `${msg.uuid}-tool-${p.callID || i}`,
          sessionID: sessionId,
          messageID: msg.uuid,
          tool: p.tool,
          callID: p.callID,
          state: {
            status: partStatus,
            input,
            output,
            title: p.state?.title,
            ...(stateTime ? { time: stateTime } : {}),
            ...(subMeta ? { metadata: subMeta } : {}),
          },
        });
      }
    });
  } else {
    // fallback：旧式聚合字段
    if (msg.text) {
      parts.push({
        type: 'text',
        id: `${msg.uuid}-text`,
        sessionID: sessionId,
        messageID: msg.uuid,
        text: msg.text,
      });
    }
    if (msg.thinking) {
      parts.push({
        type: 'reasoning',
        id: `${msg.uuid}-reasoning`,
        sessionID: sessionId,
        messageID: msg.uuid,
        text: msg.thinking,
        state: 'done',
      });
    }
    for (const tc of msg.toolCalls) {
      parts.push(convertKimiToolCallToPart(tc, sessionId, msg.uuid));
    }
  }

  return { info: messageInfo, parts };
}

function countLines(text: string): number {
  if (!text) return 0;
  const lines = text.split('\n');
  // 文本以换行结尾时，最后一行为空行，不计入有效行数
  return text.endsWith('\n') ? lines.length - 1 : lines.length;
}

/** 用 diff 库计算两段文本的行级差异 */
function calculateLineDiff(oldText: string, newText: string): { additions: number; deletions: number } {
  const changes = diffLines(oldText, newText);
  let additions = 0;
  let deletions = 0;
  for (const change of changes) {
    if (change.added) additions += change.count || 0;
    if (change.removed) deletions += change.count || 0;
  }
  return { additions, deletions };
}

/** 供测试 / 宿主复用：从 kimi tool parts 统计 editDiffs */
export function calculateEditDiffsFromKimiMessages(messages: UnifiedMessage[]): {
  additions: number;
  deletions: number;
  filesChanged: number;
  files: string[];
} {
  let totalAdditions = 0;
  let totalDeletions = 0;
  const filesChanged = new Set<string>();

  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== 'tool') continue;
      const name = (part.tool || '').toLowerCase();
      if (!['edit', 'write'].includes(name)) continue;

      const state = typeof part.state === 'object' && part.state !== null ? part.state : {};
      const input = (state as { input?: Record<string, unknown> }).input || {};
      const output = state.output;
      const resultText = typeof output === 'object' ? JSON.stringify(output) : String(output || '');

      let filePath = (input.path as string) || (input.filePath as string) || (state.title as string) || '';
      let additions = 0;
      let deletions = 0;

      if (name === 'edit') {
        // Kimi Edit 的 result 只有 "Replaced N occurrence in ..."，没有 +/-/行数，
        // 因此用 diff 库从 args.old_string / new_string 计算真实差异
        const oldStr = String(input.old_string || '');
        const newStr = String(input.new_string || '');
        const diff = calculateLineDiff(oldStr, newStr);
        additions = diff.additions;
        deletions = diff.deletions;
      } else if (name === 'write' && input.content) {
        additions = countLines(String(input.content));
      }

      // fallback：若 input 无法计算，尝试从 result 文本中解析 +xx / -xx 行数
      if (additions === 0 && deletions === 0) {
        const diffMatch = resultText.match(/\+\d+\s*\/\s*-\d+/);
        if (diffMatch) {
          const [a, d] = diffMatch[0].split('/').map(s => parseInt(s.replace(/[+\s-]/g, ''), 10));
          if (!isNaN(a)) additions = a;
          if (!isNaN(d)) deletions = d;
        }
      }

      totalAdditions += additions;
      totalDeletions += deletions;
      if (filePath) filesChanged.add(filePath);
    }
  }

  return {
    additions: totalAdditions,
    deletions: totalDeletions,
    filesChanged: filesChanged.size,
    files: [...filesChanged],
  };
}

interface KimiTextPart {
  role: KimiMessageRole;
  text: string;
  tool: string;
  duration: number;
  startTime: number;
  endTime: number;
  origin?: UserQueueOrigin;
}

async function getKimiSessionStats(
  session: KimiSessionItem,
  preloadedMessages?: KimiMessageItem[],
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
    editDiffs: { additions: number; deletions: number; filesChanged: number };
    bashSignals?: BashSignals;
    fallbackCount?: number;
    last_message?: UnifiedSessionInfo['last_message'];
    last_message_tokens?: number;
    lastTokenInfo?: UnifiedSessionInfo['lastTokenInfo'];
    max_context_tokens?: number;
    textParts?: KimiTextPart[];
    userParts?: KimiTextPart[];
    avg_tps?: number;
    avg_latency_ms?: number;
    avg_prefill_tps?: number;
    assistant_tps_list?: number[];
    latency_list?: number[];
    prefill_tps_list?: number[];
    /** 429 等限流重试总次数与 backoff 总等待（assistant message 聚合） */
    rate_limit_retries?: number;
    rate_limit_wait_ms?: number;
    time_compacting?: number;
    compact_count?: number;
    insert_count?: number;
    queued_count?: number;
    interrupt_count?: number;
  };
  messages: KimiMessageItem[];
  unifiedMessages: UnifiedMessage[];
  pricing: SessionPricing;
}> {
  const stats = {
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
    rate_limit_retries: 0,
    rate_limit_wait_ms: 0,
  };

  try {
    const messages = preloadedMessages || await listKimiCodeMessages({ sessionId: session.sessionId, sessionDir: session.sessionDir });
    stats.total_messages = messages.length;

    const models = new Set<string>();
    const textParts: KimiTextPart[] = [];
    const timingLists = createTimingLists();
    let firstModel: string | undefined;

    for (const msg of messages) {
      if (msg.role === 'user') {
        stats.total_user_messages++;
      }
      stats.total_tool_calls += msg.toolCalls.length;
      for (const part of msg.parts || []) {
        if (part.type !== 'tool') continue;
        if (part.state?.status === 'completed') stats.total_tool_calls_success++;
        else if (['failed', 'error'].includes(part.state?.status)) stats.total_tool_calls_failed++;
      }

      if (msg.usage) {
        stats.total_input += msg.usage.inputOther || 0;
        stats.total_output += msg.usage.output || 0;
        stats.total_cache_read += msg.usage.inputCacheRead || 0;
        stats.total_cache_write += msg.usage.inputCacheCreation || 0;
      }

      if (msg.model) {
        models.add(msg.model);
        if (!firstModel) firstModel = msg.model;
      }

      if (msg.text || msg.thinking) {
        textParts.push({
          role: msg.role,
          text: [msg.text, msg.thinking].filter(Boolean).join('\n'),
          tool: '',
          duration: msg.streamDurationMs || 0,
          startTime: msg.timestamp,
          endTime: msg.timestamp + (msg.streamDurationMs || 0),
          ...(msg.role === 'user' && msg.origin ? { origin: msg.origin } : {}),
        });
      }

      if (msg.role === 'assistant' && msg.latencyMs && msg.latencyMs > 0 && msg.latencyMs < 300000) {
        const decodeTokens = kimiDecodeOutputTokens(msg);
        pushAssistantTimingSample(timingLists, {
          latencyMs: msg.latencyMs,
          outputTokens: decodeTokens,
          decodeDurationMs: decodeTokens > 0 && msg.streamDurationMs && msg.streamDurationMs > 0 ? msg.streamDurationMs : undefined,
          inputTokens: msg.usage?.inputOther || 0,
        });
      }

      if (msg.role === 'assistant' && msg.retryCount) {
        stats.rate_limit_retries = (stats.rate_limit_retries || 0) + msg.retryCount;
        stats.rate_limit_wait_ms = (stats.rate_limit_wait_ms || 0) + (msg.retryWaitMs || 0);
      }
    }

    stats.total_tokens = stats.total_input + stats.total_cache_read + stats.total_output;
    stats.models_used = collectKimiModelsUsed(models) || firstModel || '';

    const timingSummary = summarizeTimingLists(timingLists);

    let fallbackCount = 0;
    const unifiedMessages = messages.map(msg => convertKimiMessage(msg, session.sessionId, () => fallbackCount++));
    stats.editDiffs = calculateEditDiffsFromKimiMessages(unifiedMessages);
    stats.bashSignals = classifyBashCommands(extractBashCommands(unifiedMessages));

    const pricing = calculateSessionPricingFromUnifiedMessages(unifiedMessages);

    const compactTimestamps = messages
      .filter(m => m.text?.startsWith('[Context Compacted]'))
      .map(m => m.timestamp);
    const compact_count = compactTimestamps.length || undefined;
    const time_compacting = compactTimestamps.length > 0
      ? Math.max(...compactTimestamps)
      : undefined;

    let userParts = sanitizeUserTextParts(textParts.filter(p => p.role === 'user'));
    userParts = userParts.filter((r, i) => {
      const prevText = i > 0 ? userParts[i - 1].text : '';
      return prevText !== r.text;
    });

    const lastMsg = messages.length > 0 ? messages[messages.length - 1] : null;
    let last_message_tokens: number | undefined;
    let last_message: UnifiedSessionInfo['last_message'] | undefined;
    if (lastMsg) {
      try {
        const converted = convertKimiMessage(lastMsg, session.sessionId);
        last_message = converted.info;
        last_message_tokens = converted.info.tokens?.total;
      } catch {
        // ignore
      }
    }
    const lastTokenInfo = buildLastTokenInfo(unifiedMessages);

    return {
      stats: {
        ...stats,
        total_user_messages: userParts.length,
        fallbackCount,
        last_message,
        last_message_tokens,
        lastTokenInfo,
        max_context_tokens: maxContextFromUnifiedMessages(unifiedMessages) || undefined,
        textParts: textParts.length > 0 ? textParts : undefined,
        userParts: userParts.length > 0 ? userParts : undefined,
        ...timingSummary,
        time_compacting,
        compact_count,
        insert_count: userParts.filter((p) => p.origin === 'insert').length || undefined,
        queued_count: userParts.filter((p) => p.origin === 'queued').length || undefined,
        interrupt_count: userParts.filter((p) => p.origin === 'interrupt').length || undefined,
      },
      messages,
      unifiedMessages,
      pricing,
    };
  } catch (e) {
    console.warn(`[ai-coding-stats] 获取 Kimi session 统计失败: ${session.sessionId}`, e);
    return { stats, messages: [], unifiedMessages: [], pricing: { usd: 0, cny: 0 } };
  }
}

async function getKimiSubagentSessionStats(
  root: KimiSessionItem,
  meta: KimiSubagentMeta,
  preloadedMessages?: KimiMessageItem[],
) {
  const pseudo: KimiSessionItem = {
    sessionId: meta.virtualSessionId,
    sessionDir: root.sessionDir,
    workDir: root.workDir,
    title: meta.description || `${meta.subagentType} (${meta.agentDir})`,
    createdAt: root.createdAt,
    updatedAt: root.updatedAt,
  };
  return getKimiSessionStats(pseudo, preloadedMessages);
}

/**
 * 子 agent 最终状态: outcome 仅覆盖确凿的失败/中断。
 * aborted: 父 agent 提前收尾时框架会把存活 subagent 统一标 aborted,
 * 若 wire 已自主收尾(end_turn/step.end 无 error)则视为"做完被收割", 保留 done
 * started/running: 是占位/过期信息(main wire 缺失时的兜底), 不降级 wire 已 done 的会话
 */
export function resolveSubagentSessionStatus(
  wireStatus: ReturnType<typeof checkSessionStatus>,
  outcome?: string,
): ReturnType<typeof checkSessionStatus> {
  if (outcome === 'failed') return 'error';
  if (outcome === 'aborted' && wireStatus !== 'done') return 'aborted';
  return wireStatus;
}

export async function convertKimiSubagentSession(
  root: KimiSessionItem,
  meta: KimiSubagentMeta,
  preloadedMessages?: KimiMessageItem[],
): Promise<UnifiedSessionInfo> {
  const { stats, unifiedMessages, pricing } = await getKimiSubagentSessionStats(root, meta, preloadedMessages);
  if ((stats.fallbackCount ?? 0) > 0) {
    debugFallback(`[convertKimiSubagentSession] 时间字段回退汇总 sessionId=${meta.virtualSessionId} fallbackCount=${stats.fallbackCount}/${unifiedMessages.length}`);
  }
  // AgentSwarm 返回的 outcome 比 wire 文件本身更准确地反映子 agent 是否失败/被中断
  const session_status = resolveSubagentSessionStatus(checkSessionStatus(unifiedMessages), meta.outcome);

  const title = meta.description
    ? `${meta.subagentType}: ${meta.description}`
    : `${meta.subagentType} (${meta.agentDir})`;

  // 仅真正失败/中断时注入 AgentSwarm 错误详情（"做完被收割"已保留 done，body 不是 error）
  const last_message: UnifiedSessionInfo['last_message'] =
    (meta.outcome === 'failed' || (meta.outcome === 'aborted' && session_status !== 'done')) && meta.errorInfo
      ? {
          ...(stats.last_message || {}),
          id: `${meta.virtualSessionId}-error`,
          sessionID: meta.virtualSessionId,
          role: 'assistant',
          text: meta.errorInfo,
          error: meta.errorInfo,
          time: {
            created: root.updatedAt,
            decodeStart: root.updatedAt,
            completed: root.updatedAt,
          },
        }
      : stats.last_message;

  const activity = buildActivitySpanFromUnifiedMessages(
    unifiedMessages,
    root.updatedAt,
    root.createdAt,
  );
  // subagent 活跃时间以自身 wire 为准；root.state.updatedAt 在 swarm 运行期间往往不刷新
  const time_updated = activity.last_active_at_iso
    ? new Date(activity.last_active_at_iso).getTime()
    : root.updatedAt;
  const time_created = activity.first_active_at_iso
    ? new Date(activity.first_active_at_iso).getTime()
    : root.createdAt;

  return {
    id: meta.virtualSessionId,
    project_id: root.workDir,
    parent_id: meta.parentSessionId,
    spawn_group_id: meta.toolCallId || undefined,
    slug: meta.virtualSessionId,
    directory: path.join(root.sessionDir, 'agents', meta.agentDir),
    title,
    version: 'unknown',
    share_url: undefined,
    summary_additions: stats.editDiffs.additions,
    summary_deletions: stats.editDiffs.deletions,
    summary_files: stats.editDiffs.filesChanged,
    summary_diffs: undefined,
    revert: undefined,
    permission: undefined,
    time_created,
    time_updated,
    time_compacting: stats.time_compacting,
    compact_count: stats.compact_count,
    insert_count: stats.insert_count,
    queued_count: stats.queued_count,
    interrupt_count: stats.interrupt_count,
    time_archived: undefined,
    workspace_id: undefined,
    project_name: undefined,
    project_worktree: root.workDir,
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
    session_status,
    last_message_tokens: stats.last_message_tokens,
    lastTokenInfo: stats.lastTokenInfo,
    max_context_tokens: stats.max_context_tokens,
    last_message,
    textParts: stats.textParts,
    userParts: stats.userParts,
    avg_tps: stats.avg_tps,
    avg_latency_ms: stats.avg_latency_ms,
    avg_prefill_tps: stats.avg_prefill_tps,
    assistant_tps_list: stats.assistant_tps_list,
    latency_list: stats.latency_list,
    prefill_tps_list: stats.prefill_tps_list,
    rate_limit_retries: stats.rate_limit_retries,
    rate_limit_wait_ms: stats.rate_limit_wait_ms,
    editDiffs: stats.editDiffs,
    bashSignals: stats.bashSignals,
    deliverableSignals: inferDeliverableSignals({ messages: unifiedMessages }),
    pricing,
    source: 'kimi',
  };
}

/**
 * kimi 会话终态判定。
 *
 * checkSessionStatus 只看消息：kimi 用户取消后 wire 尾部只留
 * turn.cancel(user_cancelled) → turn.ended(cancelled) → prompt.aborted，
 * 且随后追加一条 injection 形态的 user 消息（system-reminder），
 * 于是「最后一条是 user」被判 in-progress —— 页面永远挂「进行中」。
 * 这里用 wire 的 turn 终态信号补齐：取消 → aborted，末轮 step 报错 → error。
 */
async function resolveKimiSessionStatus(
  unifiedMessages: UnifiedMessage[],
  sessionDir: string,
): Promise<UnifiedSessionInfo['session_status']> {
  const status = checkSessionStatus(unifiedMessages);
  if (status !== 'in-progress') return status;
  const outcome = await readKimiTurnOutcome(sessionDir);
  if (outcome.cancelled) return 'aborted';
  if (outcome.failed) return 'error';
  return status;
}

export async function convertKimiSession(
  session: KimiSessionItem,
  preloadedMessages?: KimiMessageItem[],
): Promise<UnifiedSessionInfo> {
  const { stats, unifiedMessages, pricing } = await getKimiSessionStats(session, preloadedMessages);
  if ((stats.fallbackCount ?? 0) > 0) {
    debugFallback(`[convertKimiSession] 时间字段回退汇总 sessionId=${session.sessionId} fallbackCount=${stats.fallbackCount}/${unifiedMessages.length}`);
  }
  const session_status = await resolveKimiSessionStatus(unifiedMessages, session.sessionDir);
  // state.json 缺失时 createdAt/updatedAt 为 0，落到 epoch(1970-01-01) 会污染趋势按天展开与列表排序
  const nowMs = Date.now();
  const updatedAtMs = session.updatedAt > 0 ? session.updatedAt : nowMs;
  const createdAtMs = session.createdAt > 0 ? session.createdAt : updatedAtMs;
  const activity = buildActivitySpanFromUnifiedMessages(
    unifiedMessages,
    updatedAtMs,
    createdAtMs,
  );
  // root.state.updatedAt 在 swarm 中常冻结；与 subagent 一致用 message 活动时间
  const time_updated = activity.last_active_at_iso
    ? new Date(activity.last_active_at_iso).getTime()
    : updatedAtMs;
  const time_created = activity.first_active_at_iso
    ? new Date(activity.first_active_at_iso).getTime()
    : createdAtMs;

  return {
    id: session.sessionId,
    project_id: session.workDir,
    parent_id: undefined,
    slug: session.sessionId,
    directory: session.sessionDir,
    title: session.title,
    version: 'unknown',
    share_url: undefined,
    summary_additions: stats.editDiffs.additions,
    summary_deletions: stats.editDiffs.deletions,
    summary_files: stats.editDiffs.filesChanged,
    summary_diffs: undefined,
    revert: undefined,
    permission: undefined,
    time_created,
    time_updated,
    time_compacting: stats.time_compacting,
    compact_count: stats.compact_count,
    insert_count: stats.insert_count,
    queued_count: stats.queued_count,
    interrupt_count: stats.interrupt_count,
    time_archived: undefined,
    workspace_id: undefined,
    project_name: undefined,
    project_worktree: session.workDir,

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
    session_status,
    last_message_tokens: stats.last_message_tokens,
    lastTokenInfo: stats.lastTokenInfo,
    max_context_tokens: stats.max_context_tokens,
    last_message: stats.last_message,
    textParts: stats.textParts,
    userParts: stats.userParts,
    avg_tps: stats.avg_tps,
    avg_latency_ms: stats.avg_latency_ms,
    avg_prefill_tps: stats.avg_prefill_tps,
    assistant_tps_list: stats.assistant_tps_list,
    latency_list: stats.latency_list,
    prefill_tps_list: stats.prefill_tps_list,
    rate_limit_retries: stats.rate_limit_retries,
    rate_limit_wait_ms: stats.rate_limit_wait_ms,
    editDiffs: stats.editDiffs,
    bashSignals: stats.bashSignals,
    deliverableSignals: inferDeliverableSignals({ messages: unifiedMessages }),
    pricing,

    source: 'kimi',
  };
}

export async function getKimiSessionDetail(sessionId: string, sessionDir: string): Promise<UnifiedSessionDetail | null> {
  const parsed = parseKimiVirtualSessionId(sessionId);
  const sessions = await listKimiCodeSessions();
  const root = sessions.find(s => s.sessionId === parsed.rootSessionId);
  if (!root) {
    return null;
  }
  const dir = sessionDir || root.sessionDir;

  if (parsed.agentDir) {
    const metas = await listKimiSubagentsFromMainWire(dir, parsed.rootSessionId);
    const meta = metas.find(m => m.agentDir === parsed.agentDir);
    if (!meta) return null;
    const messages = await listKimiCodeMessages({ sessionId, sessionDir: dir });
    let fallbackCount = 0;
    const unifiedMessages = messages.map(msg => convertKimiMessage(msg, sessionId, () => fallbackCount++));
    if (fallbackCount > 0) {
      debugFallback(`[getKimiSessionDetail] 时间字段回退汇总 sessionId=${sessionId} fallbackCount=${fallbackCount}/${messages.length}`);
    }
    const pricing = calculateSessionPricingFromUnifiedMessages(unifiedMessages);
    const info = await convertKimiSubagentSession(root, meta, messages);
    return {
      info: { ...info, pricing },
      messages: unifiedMessages,
      editDiffs: calculateEditDiffsFromKimiMessages(unifiedMessages),
      pricing,
    };
  }

  const messages = await listKimiCodeMessages({ sessionId: parsed.rootSessionId, sessionDir: dir });
  let fallbackCount = 0;
  const unifiedMessages = messages.map(msg => convertKimiMessage(msg, parsed.rootSessionId, () => fallbackCount++));
  if (fallbackCount > 0) {
    debugFallback(`[getKimiSessionDetail] 时间字段回退汇总 sessionId=${parsed.rootSessionId} fallbackCount=${fallbackCount}/${messages.length}`);
  }
  const editDiffs = calculateEditDiffsFromKimiMessages(unifiedMessages);
  const pricing = calculateSessionPricingFromUnifiedMessages(unifiedMessages);
  const info = await convertKimiSession(root, messages);

  return {
    info: { ...info, pricing },
    messages: unifiedMessages,
    editDiffs,
    pricing,
  };
}
