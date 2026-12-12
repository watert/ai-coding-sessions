/**
 * Antigravity → OpenCode 统一协议转换
 * 索引来自 conversation_summaries.db，消息与 token 来自 transcript_full.jsonl
 */

import path from 'path';
import { diffLines } from 'diff';
import {
  listAntigravitySessions,
  readAntigravityTranscript,
  type AntigravitySessionItem,
  type AntigravityTranscriptStep,
} from './antigravity-code';
import { checkSessionStatus } from './opencode';
import { calculateSessionPricingFromUnifiedMessages } from '../pricing';
import { normalizeThinkingEffort } from '../core';
import type { UnifiedSessionInfo, UnifiedSessionDetail, UnifiedMessage } from './types';
import { classifyBashCommands, extractBashCommands } from './bash-signals';
import { inferDeliverableSignals } from './deliverable-signals';
import {
  maxContextFromUnifiedMessages,
  sanitizeUserTextParts,
  buildLastTokenInfo,
  thinkingEffortFields,
} from './utils';
import { buildActivitySpanFromUnifiedMessages } from './usage-by-day';

/** 从 USER_INPUT.content 剥离 <USER_REQUEST> / <ADDITIONAL_METADATA> 外壳 */
export function extractAntigravityUserText(raw?: string): string {
  if (!raw) return '';
  const m = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (m) return m[1].trim();
  return raw.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '').trim();
}

const EFFORT_SUFFIX_RE = /-(minimal|low|medium|high|xhigh|max|none|off|default)$/i;

/** 从 Antigravity 模型名剥离 thinking effort 后缀（如 gemini-4-hydrogen-medium → gemini-4-hydrogen + medium） */
export function splitAntigravityModelEffort(rawModel?: string): {
  modelID?: string;
  thinkingEffort?: string;
} {
  if (!rawModel) return {};
  const trimmed = rawModel.trim();
  const m = trimmed.match(EFFORT_SUFFIX_RE);
  if (!m) return { modelID: trimmed };
  const modelID = trimmed.slice(0, m.index).trim() || trimmed;
  const thinkingEffort = normalizeThinkingEffort(m[1]);
  return { modelID, thinkingEffort };
}

function inferProviderFromModel(modelId?: string): string {
  if (!modelId) return 'antigravity';
  const low = modelId.toLowerCase();
  if (low.startsWith('gemini')) return 'google';
  if (low.startsWith('claude')) return 'anthropic';
  if (low.startsWith('gpt') || /^o[134]/.test(low)) return 'openai';
  return 'antigravity';
}

function parseStepMs(iso?: string, fallback = 0): number {
  if (!iso) return fallback;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : fallback;
}

function parseGenericTiming(content?: string, fallbackEnd = 0): { start?: number; end?: number } {
  if (!content) return { end: fallbackEnd || undefined };
  const cMatch = content.match(/^Created At:\s*(.+)$/m);
  const eMatch = content.match(/^Completed At:\s*(.+)$/m);
  const start = cMatch ? parseStepMs(cMatch[1].trim()) : undefined;
  const end = eMatch ? parseStepMs(eMatch[1].trim(), fallbackEnd) : fallbackEnd || undefined;
  return { start: start || undefined, end: end || undefined };
}

/** 后台任务 id（run_command 转后台时 GENERIC content 里的提示） */
const BG_TASK_ID_RE = /background task with task id:\s*(\S+)/i;

export interface AntigravitySystemMessage {
  /** [Message] 头里的发送方：父会话 id，或 <conv>/task-15 形式的后台任务 */
  sender?: string;
  /** sender 形如 <conv>/task-15 时的任务号（task-15） */
  taskId?: string;
  content: string;
}

/**
 * 解析 SYSTEM_MESSAGE 外壳：剥掉「The following is a <SYSTEM_MESSAGE>…」前缀 + <SYSTEM_MESSAGE> 标签 + [Message] 头。
 * subagent 会话没有 USER_INPUT，任务指令与后台任务结果都走这里。
 */
export function parseAntigravitySystemMessage(raw?: string): AntigravitySystemMessage {
  if (!raw) return { content: '' };
  let body = raw.trim();
  const inner = body.match(/<SYSTEM_MESSAGE>[ \t]*\n([\s\S]*?)(?:<\/SYSTEM_MESSAGE>\s*$|$)/);
  if (inner) {
    body = inner[1].trim();
  } else {
    const open = body.indexOf('<SYSTEM_MESSAGE>');
    if (open >= 0) {
      body = body.slice(open + '<SYSTEM_MESSAGE>'.length).replace(/<\/SYSTEM_MESSAGE>\s*$/, '').trim();
    }
  }
  const head = body.match(/^\[Message\]\s+([\s\S]*)$/);
  if (!head) return { content: body };
  const meta = head[1];
  // content= 之后是正文（可能含 sender= 字样），故只在 content= 之前的元信息段里取 sender
  const contentAt = meta.search(/\bcontent=/);
  const metaPart = contentAt >= 0 ? meta.slice(0, contentAt) : meta;
  const content = contentAt >= 0 ? meta.slice(contentAt + 'content='.length).trim() : meta.trim();
  const sender = metaPart.match(/\bsender=(\S+)/)?.[1];
  const taskId = sender?.match(/\/(task-[^/\s]+)$/)?.[1];
  return { sender, taskId, content };
}

/** 取出并注销后台任务对应的 tool part（完整 id 或 task-N 后缀都能匹配） */
function takeBackgroundTask(map: Map<string, any>, key: string): any | undefined {
  const direct = map.get(key);
  if (direct) {
    map.delete(key);
    return direct;
  }
  const suffix = key.split('/').pop();
  if (!suffix) return undefined;
  for (const [k, part] of map) {
    if (k === suffix || k.endsWith(`/${suffix}`)) {
      map.delete(k);
      return part;
    }
  }
  return undefined;
}

function parseToolArgs(args: unknown): Record<string, any> {
  if (!args) return {};
  if (typeof args === 'object' && !Array.isArray(args)) return args as Record<string, any>;
  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      return { raw: args };
    }
  }
  return {};
}

export function convertAntigravityStepsToMessages(
  sessionId: string,
  steps: AntigravityTranscriptStep[],
  directory = '',
  parentId?: string,
): UnifiedMessage[] {
  const messages: UnifiedMessage[] = [];
  const pendingTools: any[] = [];
  /** 本会话是否出现过真人 USER_INPUT（父会话 id 未知时用于判定 sender 方向） */
  const hasHumanInput = steps.some(
    (s) => s.type === 'USER_INPUT' && (!s.source || s.source === 'USER_EXPLICIT'),
  );
  /** 后台任务 id → tool part，等 SYSTEM_MESSAGE 的 task result 回填（pendingTools 被清空也不丢） */
  const backgroundTasks = new Map<string, any>();
  let lastAssistant: UnifiedMessage | null = null;
  let lastTs = 0;

  /** 合成消息：SYSTEM_MESSAGE / 无主 GENERIC 等没有原生 message 承载的内容 */
  const pushSynthetic = (
    id: string,
    role: 'user' | 'assistant',
    text: string,
    ts: number,
    extra: Record<string, any>,
  ) => {
    messages.push({
      info: {
        id,
        sessionID: sessionId,
        role,
        time: { created: ts, completed: ts },
        path: { cwd: directory, root: directory },
        synthetic: true,
        ...extra,
      } as any,
      parts: [{ id: `${id}_txt`, sessionID: sessionId, messageID: id, type: 'text', text } as any],
    });
  };

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const ts = parseStepMs(step.created_at, lastTs || Date.now());
    lastTs = ts;
    const msgId = `ag_${sessionId}_${step.step_index ?? i}`;

    if (step.type === 'SYSTEM_MESSAGE') {
      const parsed = parseAntigravitySystemMessage(step.content);
      if (!parsed.content) continue;
      if (parsed.taskId) {
        // 后台任务完成通知 → 回填对应 tool output（此前 RUNNING 的 GENERIC 只是启动提示）
        const toolPart = takeBackgroundTask(backgroundTasks, parsed.sender || parsed.taskId);
        if (toolPart) {
          toolPart.state.status = 'completed';
          toolPart.state.output = parsed.content;
          toolPart.state.time = { start: toolPart.state.time?.start ?? ts, end: ts };
          continue;
        }
        pushSynthetic(msgId, 'assistant', parsed.content, ts, {
          systemSender: parsed.sender,
          syntheticKind: 'task-result',
        });
        continue;
      }
      if (parsed.sender) {
        // 方向判定：sender === 父会话 id → 父会话下发给 subagent 的任务指令（subagent 视角的 prompt）；
        // 否则是 subagent 干完活经 send_message 回报给父会话的成果，不是用户输入。
        // 父会话 id 未知（只有 brain 目录、无 DB 行）时退化为「本会话有无真人 USER_INPUT」判断。
        const fromParent = parentId ? parsed.sender === parentId : !hasHumanInput;
        if (fromParent) {
          pushSynthetic(msgId, 'user', parsed.content, ts, {
            systemSender: parsed.sender,
            syntheticKind: 'parent-instruction',
          });
        } else {
          pushSynthetic(msgId, 'assistant', parsed.content, ts, {
            systemSender: parsed.sender,
            syntheticKind: 'subagent-report',
          });
        }
        continue;
      }
      pushSynthetic(msgId, 'assistant', parsed.content, ts, { syntheticKind: 'system' });
      continue;
    }

    if (step.type === 'USER_INPUT') {
      pendingTools.length = 0;
      const text = extractAntigravityUserText(step.content);
      // 硬门禁：只有 source=USER_EXPLICIT 是真人输入；缺 source 时按 type 兜底（兼容旧转录）
      if (step.source && step.source !== 'USER_EXPLICIT') {
        if (text) pushSynthetic(msgId, 'assistant', text, ts, { syntheticKind: 'non-explicit-input' });
        continue;
      }
      messages.push({
        info: {
          id: msgId,
          sessionID: sessionId,
          role: 'user',
          time: { created: ts, completed: ts },
          path: { cwd: directory, root: directory },
        } as any,
        parts: text ? [{ id: `${msgId}_txt`, sessionID: sessionId, messageID: msgId, type: 'text', text } as any] : [],
      });
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      pendingTools.length = 0;
      const parts: any[] = [];
      if (step.thinking) {
        parts.push({ id: `${msgId}_think`, sessionID: sessionId, messageID: msgId, type: 'reasoning', text: step.thinking });
      }
      if (Array.isArray(step.tool_calls)) {
        step.tool_calls.forEach((tc, idx) => {
          const parsedInput = parseToolArgs(tc.args);
          const filediff = computeAntigravityToolFileDiff(tc.name || '', parsedInput);
          const state: any = {
            status: step.status === 'DONE' ? 'completed' : 'running',
            input: parsedInput,
            time: { start: ts, end: ts },
          };
          if (filediff) {
            state.metadata = { filediff };
          }
          const toolPart = {
            id: `${msgId}_tool_${idx}`,
            sessionID: sessionId,
            messageID: msgId,
            type: 'tool',
            tool: tc.name || 'unknown',
            state,
          };
          parts.push(toolPart);
          pendingTools.push(toolPart);
        });
      }
      if (step.content) {
        parts.push({ id: `${msgId}_txt`, sessionID: sessionId, messageID: msgId, type: 'text', text: step.content });
      }

      const input = step.input_tokens || 0;
      const cacheRead = step.cache_read_tokens || 0;
      const output = step.output_tokens || 0;
      const hasUsage = input > 0 || cacheRead > 0 || output > 0;
      const { modelID, thinkingEffort } = splitAntigravityModelEffort(step.model);
      const providerID = inferProviderFromModel(modelID);

      const info: any = {
        id: msgId,
        sessionID: sessionId,
        role: 'assistant',
        time: { created: ts, completed: step.status === 'DONE' ? ts : undefined },
        path: { cwd: directory, root: directory },
        finish: pendingTools.length > 0 ? 'tool-calls' : 'stop',
      };
      if (modelID) {
        info.model = { providerID, modelID };
        info.providerID = providerID;
        info.modelID = modelID;
      }
      if (thinkingEffort) {
        info.thinkingEffort = thinkingEffort;
      }
      if (hasUsage) {
        info.tokens = {
          total: input + cacheRead + output,
          input,
          output,
          reasoning: 0,
          cache: { read: cacheRead, write: 0 },
          context: { total: input + cacheRead, input, cacheRead },
        };
      }
      const msg: UnifiedMessage = { info, parts };
      messages.push(msg);
      lastAssistant = msg;
      continue;
    }

    if (step.type === 'GENERIC') {
      if (pendingTools.length === 0) {
        // 无主 tool 结果：不再静默丢弃，合成消息保留原文
        if (step.content) {
          pushSynthetic(msgId, 'assistant', step.content, ts, { syntheticKind: 'orphan-tool-result' });
        }
        continue;
      }
      const toolPart = pendingTools.shift()!;
      const timing = parseGenericTiming(step.content, ts);
      if (step.status === 'RUNNING') {
        // 后台任务：此刻只有启动提示，结果在后续 SYSTEM_MESSAGE 里
        toolPart.state.status = 'running';
        if (step.content) toolPart.state.output = step.content;
        toolPart.state.time = { start: timing.start ?? toolPart.state.time.start, end: undefined };
        const bgTaskId = step.content?.match(BG_TASK_ID_RE)?.[1];
        if (bgTaskId) backgroundTasks.set(bgTaskId, toolPart);
        continue;
      }
      const isErr = step.status === 'ERROR' || !!step.error;
      toolPart.state.status = isErr ? 'error' : 'completed';
      if (isErr && toolPart.state.metadata?.filediff) {
        delete toolPart.state.metadata.filediff;
      }
      if (step.content) toolPart.state.output = step.content;
      if (step.error) toolPart.state.error = step.error;
      toolPart.state.time = { start: timing.start ?? toolPart.state.time.start, end: timing.end ?? ts };
      continue;
    }

    if (step.type === 'ERROR_MESSAGE' && lastAssistant) {
      (lastAssistant.info as any).error = {
        name: 'MessageError',
        data: { message: step.error || step.content || 'error' },
      };
    }
  }

  return messages;
}

const ANTIGRAVITY_EDIT_TOOLS = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

function countLines(text: string): number {
  if (!text) return 0;
  const lines = text.split('\n');
  return text.endsWith('\n') ? lines.length - 1 : lines.length;
}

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

/** 从 Antigravity 编辑类 tool 的入参计算单次调用的 filediff（不依赖本地文件） */
export function computeAntigravityToolFileDiff(
  toolName: string,
  input: Record<string, any>,
): { path: string; additions: number; deletions: number } | null {
  const name = String(toolName || '').toLowerCase();
  if (!ANTIGRAVITY_EDIT_TOOLS.has(name)) return null;

  const fp = String(input.Path || input.TargetFile || input.path || input.filePath || input.file_path || '');
  let additions = 0;
  let deletions = 0;

  if (name === 'write_file' || name === 'write_to_file') {
    const content = input.Content ?? input.CodeContent ?? input.content;
    if (content != null && String(content) !== '') {
      additions = countLines(String(content));
    }
  } else if (name === 'edit_file') {
    if (Array.isArray(input.Edits)) {
      for (const e of input.Edits) {
        const oldStr = String(e?.Target ?? e?.target ?? '');
        const newStr = String(e?.Replacement ?? e?.replacement ?? '');
        if (oldStr || newStr) {
          const d = calculateLineDiff(oldStr, newStr);
          additions += d.additions;
          deletions += d.deletions;
        }
      }
    } else if (
      input.Target !== undefined
      || input.Replacement !== undefined
      || input.old_string !== undefined
      || input.new_string !== undefined
    ) {
      const oldStr = String(input.Target ?? input.old_string ?? '');
      const newStr = String(input.Replacement ?? input.new_string ?? '');
      if (oldStr || newStr) {
        const d = calculateLineDiff(oldStr, newStr);
        additions = d.additions;
        deletions = d.deletions;
      }
    } else if (input.Content !== undefined || input.content !== undefined) {
      const content = input.Content ?? input.content ?? '';
      additions = countLines(String(content));
    }
  } else if (name === 'replace_file_content') {
    const oldStr = String(input.TargetContent ?? input.Target ?? '');
    const newStr = String(input.ReplacementContent ?? input.Replacement ?? '');
    if (oldStr || newStr) {
      const d = calculateLineDiff(oldStr, newStr);
      additions = d.additions;
      deletions = d.deletions;
    }
  } else if (name === 'multi_replace_file_content') {
    const chunks = Array.isArray(input.ReplacementChunks) ? input.ReplacementChunks : [];
    for (const c of chunks) {
      const oldStr = String(c?.TargetContent ?? c?.Target ?? '');
      const newStr = String(c?.ReplacementContent ?? c?.Replacement ?? '');
      if (oldStr || newStr) {
        const d = calculateLineDiff(oldStr, newStr);
        additions += d.additions;
        deletions += d.deletions;
      }
    }
  }

  return { path: fp, additions, deletions };
}

/** 统计 Antigravity 会话消息中的文件修改行数（失败调用不计入） */
export function calculateEditDiffsFromAntigravityMessages(messages: UnifiedMessage[]): {
  additions: number;
  deletions: number;
  filesChanged: number;
  files: string[];
} {
  const files = new Set<string>();
  let additions = 0;
  let deletions = 0;
  for (const m of messages) {
    for (const p of (m.parts || []) as any[]) {
      if (p.type !== 'tool') continue;
      if (p.state?.status === 'error') continue;
      const diff = computeAntigravityToolFileDiff(p.tool, p.state?.input || {});
      if (!diff) continue;
      if (diff.path) files.add(diff.path);
      additions += diff.additions;
      deletions += diff.deletions;
    }
  }
  return { additions, deletions, filesChanged: files.size, files: Array.from(files) };
}

export async function convertAntigravitySession(
  item: AntigravitySessionItem,
  preloadedSteps?: AntigravityTranscriptStep[],
): Promise<UnifiedSessionInfo> {
  const steps = preloadedSteps ?? readAntigravityTranscript(item.transcriptPath);
  const unifiedMessages = convertAntigravityStepsToMessages(
    item.sessionId,
    steps,
    item.directory,
    item.parentId,
  );

  let totalInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let totalToolCalls = 0;
  let totalToolSuccess = 0;
  let totalToolFailed = 0;
  const models = new Set<string>();
  const textParts: any[] = [];

  for (const m of unifiedMessages) {
    const info: any = m.info;
    if (info.modelID) models.add(info.modelID);
    if (info.tokens) {
      totalInput += info.tokens.input || 0;
      totalOutput += info.tokens.output || 0;
      totalCacheRead += info.tokens.cache?.read || 0;
    }
    const textBody = (m.parts as any[])
      .filter((p) => p.type === 'text' && p.text)
      .map((p) => p.text)
      .join('\n');
    if (textBody) {
      textParts.push({
        role: info.role,
        text: textBody,
        startTime: info.time?.created,
        endTime: info.time?.completed || info.time?.created,
        ...(info.synthetic ? { synthetic: true, syntheticKind: info.syntheticKind } : {}),
      });
    }
    for (const p of (m.parts || []) as any[]) {
      if (p.type !== 'tool') continue;
      totalToolCalls++;
      if (p.state?.status === 'error') totalToolFailed++;
      else totalToolSuccess++;
    }
  }

  const userParts = sanitizeUserTextParts(textParts.filter((p) => p.role === 'user'));
  const editDiffs = calculateEditDiffsFromAntigravityMessages(unifiedMessages);
  const bashSignals = classifyBashCommands(extractBashCommands(unifiedMessages));
  const pricing = calculateSessionPricingFromUnifiedMessages(unifiedMessages);
  const activity = buildActivitySpanFromUnifiedMessages(unifiedMessages, item.updatedAt, item.createdAt);
  const lastWithTokens = [...unifiedMessages].reverse().find((m) => (m.info as any).tokens?.total);

  const time_updated = activity.last_active_at_iso
    ? new Date(activity.last_active_at_iso).getTime()
    : item.updatedAt;
  const time_created = activity.first_active_at_iso
    ? new Date(activity.first_active_at_iso).getTime()
    : item.createdAt;
  // subagent 会话 DB title/preview 为空且无 USER_INPUT：退到父会话指令 / 首条合成消息
  const firstUserTitle = userParts[0]?.text?.slice(0, 80)
    || textParts.find((p: any) => p.synthetic)?.text?.slice(0, 80);

  return {
    id: item.sessionId,
    project_id: item.projectId || item.directory || 'antigravity',
    parent_id: item.parentId,
    slug: item.sessionId,
    directory: item.directory,
    title: item.title !== item.sessionId ? item.title : (firstUserTitle || item.sessionId),
    version: 'antigravity',
    time_created,
    time_updated,
    project_name: item.directory ? path.basename(item.directory) : item.projectId,
    project_worktree: item.directory,
    summary_additions: editDiffs.additions,
    summary_deletions: editDiffs.deletions,
    summary_files: editDiffs.filesChanged,
    total_messages: unifiedMessages.length,
    total_user_messages: userParts.length,
    total_tool_calls: totalToolCalls,
    total_tool_calls_success: totalToolSuccess,
    total_tool_calls_failed: totalToolFailed,
    total_tokens: totalInput + totalCacheRead + totalOutput,
    total_input: totalInput,
    total_output: totalOutput,
    total_reasoning: 0,
    total_cache_read: totalCacheRead,
    total_cache_write: 0,
    last_active_at_iso: activity.last_active_at_iso,
    last_active_at: activity.last_active_at_iso,
    first_active_at_iso: activity.first_active_at_iso,
    span_days: activity.span_days,
    usage_by_day: activity.usage_by_day,
    models_used: Array.from(models).join(','),
    ...thinkingEffortFields(unifiedMessages),
    session_status: checkSessionStatus(unifiedMessages),
    last_message_tokens: (lastWithTokens?.info as any)?.tokens?.total,
    max_context_tokens: maxContextFromUnifiedMessages(unifiedMessages) || undefined,
    last_message: lastWithTokens?.info,
    lastTokenInfo: buildLastTokenInfo(unifiedMessages),
    textParts: textParts.length > 0 ? textParts : undefined,
    userParts: userParts.length > 0 ? userParts : undefined,
    editDiffs,
    bashSignals,
    deliverableSignals: inferDeliverableSignals({ messages: unifiedMessages }),
    pricing,
    usage_source: 'real',
    source: 'antigravity',
  };
}

export async function getAntigravitySessionDetail(
  sessionId: string,
): Promise<UnifiedSessionDetail | null> {
  const sessions = await listAntigravitySessions();
  const item = sessions.find((s) => s.sessionId === sessionId);
  if (!item) return null;

  const steps = readAntigravityTranscript(item.transcriptPath);
  const messages = convertAntigravityStepsToMessages(
    item.sessionId,
    steps,
    item.directory,
    item.parentId,
  );
  const editDiffs = calculateEditDiffsFromAntigravityMessages(messages);
  const pricing = calculateSessionPricingFromUnifiedMessages(messages);
  const info = await convertAntigravitySession(item, steps);

  return { info: { ...info, pricing }, messages, editDiffs, pricing };
}
