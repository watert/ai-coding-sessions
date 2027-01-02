/**
 * Antigravity → OpenCode 统一协议转换
 * 索引来自 conversation_summaries.db，消息与 token 来自 transcript_full.jsonl
 */

import fs from 'fs';
import path from 'path';
import { diffLines } from 'diff';
import {
  listAntigravitySessions,
  readAntigravityTranscript,
  resolveAntigravityRoots,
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

  /** 新一轮开始时收口残留的 running tool（排除已转后台任务、结果走 SYSTEM_MESSAGE 的） */
  const clearPendingTools = () => {
    const bgParts = new Set(backgroundTasks.values());
    for (const part of pendingTools) {
      if (part.state?.status === 'running' && !bgParts.has(part)) {
        part.state.status = 'error';
        part.state.error = part.state.error || 'interrupted: tool call has no result';
      }
    }
    pendingTools.length = 0;
  };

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
      clearPendingTools();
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
      clearPendingTools();
      const parts: any[] = [];
      if (step.thinking) {
        parts.push({ id: `${msgId}_think`, sessionID: sessionId, messageID: msgId, type: 'reasoning', text: step.thinking });
      }
      if (Array.isArray(step.tool_calls)) {
        step.tool_calls.forEach((tc, idx) => {
          const parsedInput = parseToolArgs(tc.args);
          const filediff = computeAntigravityToolFileDiff(tc.name || '', parsedInput);
          // ERROR/CANCELED 的 PLANNER_RESPONSE 后不会再产出 GENERIC 结果，不能留 running 卡死状态
          const stepFailed = step.status === 'ERROR' || step.status === 'CANCELED';
          const state: any = {
            status: step.status === 'DONE' ? 'completed' : stepFailed ? 'error' : 'running',
            input: parsedInput,
            time: { start: ts, end: ts },
          };
          if (stepFailed) {
            state.error = step.error || `planner response ${step.status}`;
          }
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

/** 反推父会话 brain 目录（<root>/brain/<parentId>），只读用于查 subagent / swarm 运行态 */
function resolveParentBrainDir(item: AntigravitySessionItem): string | undefined {
  if (!item.parentId) return undefined;
  if (item.transcriptPath) {
    const childBrainDir = path.resolve(path.dirname(item.transcriptPath), '..', '..');
    const candidate = path.join(path.dirname(childBrainDir), item.parentId);
    if (fs.existsSync(candidate)) return candidate;
  }
  for (const root of resolveAntigravityRoots()) {
    const dir = path.join(root, 'brain', item.parentId);
    if (fs.existsSync(dir)) return dir;
  }
  return undefined;
}

function readJsonFileSafe(filePath: string): any {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

interface AntigravitySwarmParentInfo {
  subagentState?: string;
  subagentRole?: string;
  memberName?: string;
  memberKilled?: boolean;
  hasGlobalDone?: boolean;
}

/** 读父 brain 下的 subagents/<child>.json、swarm/members.json、swarm/board.jsonl（只读） */
function readParentSwarmInfo(parentBrainDir: string | undefined, sessionId: string): AntigravitySwarmParentInfo {
  if (!parentBrainDir) return {};
  const genDir = path.join(parentBrainDir, '.system_generated');
  const subMeta = readJsonFileSafe(path.join(genDir, 'subagents', `${sessionId}.json`));
  const members = readJsonFileSafe(path.join(genDir, 'swarm', 'members.json'));
  let memberName: string | undefined;
  let memberKilled = false;
  if (members?.members && typeof members.members === 'object') {
    for (const [name, m] of Object.entries<any>(members.members)) {
      if (m?.conversation_id === sessionId) {
        memberName = name;
        memberKilled = m.killed === true || m.phase === 'KILLED';
        break;
      }
    }
  }
  let hasGlobalDone = false;
  try {
    const boardPath = path.join(genDir, 'swarm', 'board.jsonl');
    if (fs.existsSync(boardPath)) {
      for (const line of fs.readFileSync(boardPath, 'utf-8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg?.agent === 'coordinator' && /^\[done\]/i.test(String(msg.text || '').trim())) {
            hasGlobalDone = true;
            break;
          }
        } catch {
          // 忽略损坏行
        }
      }
    }
  } catch {
    // 忽略读取失败
  }
  return {
    subagentState: subMeta?.state,
    subagentRole: subMeta?.subagentDescriptor?.role,
    memberName,
    memberKilled,
    hasGlobalDone,
  };
}

interface AntigravityToolCallEntry {
  name: string;
  args: Record<string, any>;
}

/** 按 transcript 顺序展开所有 tool_calls（步骤内保持调用顺序） */
function collectAntigravityToolCalls(steps: AntigravityTranscriptStep[]): AntigravityToolCallEntry[] {
  const calls: AntigravityToolCallEntry[] = [];
  for (const step of steps) {
    if (!Array.isArray(step.tool_calls)) continue;
    for (const tc of step.tool_calls) {
      calls.push({ name: String(tc.name || '').toLowerCase(), args: parseToolArgs(tc.args) });
    }
  }
  return calls;
}

/** 看板协议：自己的完成标记位于消息开头（可带 @提及），正文里顺带提到的 [done] 不算 */
const OWN_DONE_MARKER_RE = /^(?:@\S+\s+)*\[done\]/i;

/**
 * 当前末尾是「自己 [done] 后 swarm_wait」序列 → 任务已完成
 * 只认最后一条 post_message 之后全部是 swarm_wait 尾部（含最后一条 tool call 必须是 swarm_wait），
 * 持久 worker 被重新派活后即使历史里留着旧 [done] 也不能沿用。
 */
function postedDoneThenWaited(calls: AntigravityToolCallEntry[]): boolean {
  if (calls.length === 0 || calls[calls.length - 1].name !== 'swarm_wait') return false;
  let lastPostIdx = -1;
  for (let i = 0; i < calls.length; i++) {
    if (calls[i].name === 'post_message') lastPostIdx = i;
  }
  if (lastPostIdx < 0) return false;
  if (!OWN_DONE_MARKER_RE.test(String(calls[lastPostIdx].args.text || '').trim())) return false;
  // [done] 之后只允许等待，出现任何新工具（重新派活 / 干活）即交回通用状态
  return calls.slice(lastPostIdx + 1).every((c) => c.name === 'swarm_wait');
}

/**
 * monitor 收到全局 [done] 后停 cron 并休眠 → 监视任务已结束
 * 以最近一次 schedule 为基准：必须在其后 kill 掉 cron 任务，且末尾只剩 swarm_wait；
 * 重新 schedule 后视为正在监视新一轮，不得沿用过期的全局 [done]。
 */
function monitorStoppedAndSlept(calls: AntigravityToolCallEntry[]): boolean {
  if (calls.length === 0 || calls[calls.length - 1].name !== 'swarm_wait') return false;
  let lastScheduleIdx = -1;
  let lastKillIdx = -1;
  for (let i = 0; i < calls.length; i++) {
    const c = calls[i];
    if (c.name === 'schedule') {
      lastScheduleIdx = i;
    } else if (c.name === 'manage_task' && String(c.args.Action || '').toLowerCase() === 'kill') {
      lastKillIdx = i;
    }
  }
  if (lastKillIdx < 0 || lastKillIdx < lastScheduleIdx) return false;
  return calls.slice(lastKillIdx + 1).every((c) => c.name === 'swarm_wait');
}

/**
 * 解析 Antigravity subagent ↔ swarm 生命周期对应的完成态
 * - subagents/<child>.json 为 SUBAGENT_STATE_KILLED（或 members.json killed）→ done
 * - 已发自己的 [done] 后进入 swarm_wait → done
 * - 全局 [done] 后 monitor 停 cron 并 swarm_wait 休眠 → done
 * 其余（含任务未完成、仅在 swarm_wait 等别人的活跃 worker）返回 undefined，交回通用 checkSessionStatus
 */
const isMonitorName = (name?: string) => /^monitor(?:-\d+)?$/i.test(name || '');

export function resolveAntigravitySubagentStatus(
  item: AntigravitySessionItem,
  steps: AntigravityTranscriptStep[],
  preloadedSwarm?: AntigravitySwarmParentInfo,
): 'done' | undefined {
  const parentBrainDir = resolveParentBrainDir(item);
  const swarm = preloadedSwarm ?? readParentSwarmInfo(parentBrainDir, item.sessionId);
  if (swarm.subagentState === 'SUBAGENT_STATE_KILLED' || swarm.memberKilled) return 'done';

  const calls = collectAntigravityToolCalls(steps);
  if (postedDoneThenWaited(calls)) return 'done';

  // 普通 subagent：最后一次工具调用是 send_message（向父会话回报成果），之后只剩最终文本 →
  // 会话已收尾。尾部可能残留未触发的 schedule 定时器（会话结束即取消），不能因此卡 in-progress。
  if (calls.length > 0 && calls[calls.length - 1].name === 'send_message') return 'done';

  const isMonitor = isMonitorName(item.agentName)
    || isMonitorName(swarm.memberName)
    || /\(monitor(?:-\d+)?\)/i.test(String(swarm.subagentRole || ''));
  if (isMonitor && swarm.hasGlobalDone && monitorStoppedAndSlept(calls)) return 'done';
  return undefined;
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
  // 父会话 invoke_subagent 的 Role（subagents/<child>.json）语义更像标题，优先于长指令截断；
  // 同时复用给状态判定，避免重复读父 brain 元数据
  const parentSwarm = readParentSwarmInfo(resolveParentBrainDir(item), item.sessionId);
  const subagentRole = parentSwarm.subagentRole?.trim();
  const dbTitle = item.title !== item.sessionId ? item.title : '';

  return {
    id: item.sessionId,
    project_id: item.projectId || item.directory || 'antigravity',
    parent_id: item.parentId,
    slug: item.sessionId,
    directory: item.directory,
    title: subagentRole || dbTitle || firstUserTitle || item.sessionId,
    version: 'antigravity',
    time_created,
    time_updated,
    project_name: item.directory ? path.basename(item.directory) : item.projectId,
    project_worktree: item.directory,
    summary_additions: editDiffs.additions,
    summary_deletions: editDiffs.deletions,
    summary_files: editDiffs.filesChanged,
    total_messages: unifiedMessages.length,
    total_user_messages: userParts.filter((p: any) => !p.synthetic).length,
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
    session_status: resolveAntigravitySubagentStatus(item, steps, parentSwarm) ?? checkSessionStatus(unifiedMessages),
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
