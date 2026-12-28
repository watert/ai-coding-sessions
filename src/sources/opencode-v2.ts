/**
 * OpenCode v2 存储读取层（session_v2 / session_message 单表形态）
 *
 * v2 把 v1 的 message+part 两表合并为 session_message 一行 + data.content[] 数组，
 * 且 session_v2 带 tokens/cost 预聚合列。本模块把 v2 行**归一化回 v1 形状**
 * (OpenCodeMessage / SessionListItem)，从而复用 opencode.ts 里的状态判定、
 * 信号提取、pricing、timing 全套逻辑 —— 下游与前端完全无感。
 *
 * 版本路由见 opencode.ts 的 getOpencodeSchemaVersion()。
 */

import {
  type OpenCodeMessage,
  type OpenCodeMessageInfo,
  type OpenCodePart,
  type OpenCodeSessionExport,
  type OpenCodeSessionInfo,
  type SessionListItem,
  type MessageTimingStat,
  type MessageOutputWindow,
  getOpencodeDb,
  getOpencodeDbPath,
  checkSessionStatus,
  calculateEditDiffs,
  isOpencodeCompactionMessage,
  determineSessionStatusFromLastMessage,
  buildOpencodeWhereClause,
  buildOpencodeModelFilterSql,
  buildOpencodeListPost,
  buildUserPartsPayload,
  computeChildSessionSpawnGroups,
  computeOpencodeMessageTps,
  deriveOpencodeTimeCompacting,
  enrichOpencodeCompactionUserParts,
  enrichOpencodeCompactionAssistantParts,
} from './opencode';
import { classifySoftToolError } from './tool-error-soft';
import { syncDur } from '../lib/sync-logger';
import { calculateSessionPricing } from '../pricing';
import { normalizeThinkingEffort, punchWaitHoles, stripOpencodeUserPromptInjection, sumUserPromptActiveMs, type ActiveSpanEvent, type WaitHole } from '../core';
import { hasSqliteDb, toReadonlyUri } from '../lib/sqlite';
import { inferDeliverableSignals } from './deliverable-signals';

// ==================== v2 原始行类型 ====================

/** tool 输出条目：v2 是 Content 数组，v1 是 output 字符串 */
interface V2ToolOutputContent {
  type: string;
  text?: string;
  uri?: string;
}

/** v2 assistant content 元素（text / reasoning / tool 三种 tagged union） */
interface V2Content {
  type: 'text' | 'reasoning' | 'tool' | string;
  text?: string;
  /** tool 专属：工具名（v1 叫 part.tool） */
  name?: string;
  /** tool 专属：调用 id（v1 叫 callID） */
  id?: string;
  executed?: boolean;
  state?: {
    status?: 'streaming' | 'running' | 'completed' | 'error' | string;
    input?: Record<string, unknown>;
    /** tool 输出：v2 是 Content 数组，v1 是 output 字符串 */
    content?: V2ToolOutputContent[];
    error?: unknown;
    metadata?: Record<string, any>;
  };
  /** tool / reasoning 的时序（v2 在 content 项顶层，v1 tool 在 state.time） */
  time?: { created?: number; ran?: number; completed?: number };
}

/** v2 session_message.data 的判别联合（按 type 字段） */
interface V2MessageData {
  type?: string;
  time?: { created?: number; streamed?: number; completed?: number };
  agent?: string;
  model?: { id?: string; providerID?: string; modelID?: string; variant?: string };
  content?: V2Content[];
  finish?: string;
  rawFinish?: string;
  cost?: number;
  tokens?: {
    input?: number;
    output?: number;
    reasoning?: number;
    cache?: { read?: number; write?: number };
    total?: number;
  };
  error?: unknown;
  retry?: unknown;
  summary?: string;
  recent?: string;
  status?: string;
  reason?: string;
  /** synthetic 专属：metadata.source = shell / subagent（空 = 系统注入） */
  metadata?: { source?: string; state?: string; exit?: number; [key: string]: unknown };
  /** user / synthetic 专属 */
  text?: string;
  files?: unknown[];
  agents?: unknown[];
  skills?: unknown[];
  /** idle / compaction 专属 */
  outcome?: string;
  description?: string;
}

export interface V2MessageRow {
  id: string;
  session_id: string;
  type: string;
  seq: number;
  time_created: number;
  time_updated: number;
  data: string;
  /** 新版 opencode (v2.3+) 把 content[] 拆进 session_part 表，加载时回填到这里 */
  raw_parts?: V2Content[];
}

/** 不进入消息时间线的 v2 类型（shell 会话记录 / 元事件），v1 里本就不存在 */
const SKIP_TYPES = new Set([
  'shell',
  'skill',
  'system',
  'agent-switched',
  'model-switched',
  'location-switched',
]);

// ==================== 工具函数 ====================

/** v2 tokens 无 total 字段，按 v1 口径补全（实测 42427/44320 条吻合此公式） */
function withTotal(tokens: V2MessageData['tokens']): OpenCodeMessageInfo['tokens'] | undefined {
  if (!tokens) return undefined;
  const input = tokens.input || 0;
  const output = tokens.output || 0;
  const reasoning = tokens.reasoning || 0;
  const read = tokens.cache?.read || 0;
  const write = tokens.cache?.write || 0;
  return {
    total: tokens.total ?? input + output + reasoning + read + write,
    input,
    output,
    reasoning,
    cache: { read, write },
  };
}

/**
 * 解析 unified diff 文本 → 结构化 additions/deletions（v1 由 opencode 直接给 filediff）。
 * 只数 +/- 行，跳过 ---/+++/@@ 头。
 */
export function parseUnifiedDiff(diff: string | undefined): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  if (!diff) return { additions, deletions };
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) continue;
    if (line.startsWith('+')) additions++;
    else if (line.startsWith('-')) deletions++;
  }
  return { additions, deletions };
}

/** v2 error 对象 → v1 形状字符串（soft-error / abort 判定读字符串或 name/data.message） */
function errorText(error: unknown): string {
  if (!error) return '';
  if (typeof error === 'string') return error;
  const e = error as any;
  // v2 用户中断的 tool 错误：{ type:'aborted', message:'Tool execution interrupted' }
  // → 归一到 v1 文案，命中 soft 规则（用户中断不计 tool 失败）
  if (e?.type === 'aborted') return 'Tool execution aborted';
  return String(e?.data?.message ?? e?.message ?? e?.name ?? JSON.stringify(error));
}

/**
 * v2 error 对象 → v1 形状（isMessageAbortedError 认 name / data.message；
 * v2 的判别字段是 type='aborted' | 'provider.error'，直接透传会被判成 error）
 */
function mapV2Error(error: unknown): unknown {
  if (error == null) return error;
  if (typeof error !== 'object') return error;
  const e = error as any;
  const message = String(e.message ?? e.data?.message ?? '');
  const kind = String(e.type ?? e.name ?? '');
  if (kind === 'aborted' || /abort/i.test(kind) || /^(aborted|interrupted)$/i.test(message)) {
    return { name: 'MessageAbortedError', data: { message: message || 'Aborted' } };
  }
  return { name: kind || 'ProviderError', data: { message } };
}

/** v2 tool status → v1 status（v1 认 calling/pending/running/completed/failed/error） */
function mapToolStatus(status?: string): string {
  switch (status) {
    case 'streaming': return 'calling';
    case 'running': return 'running';
    case 'completed': return 'completed';
    case 'error': return 'error';
    default: return status || 'completed';
  }
}

/** tool state.content 数组 → v1 output 字符串 */
function contentToOutput(content: V2ToolOutputContent[] | undefined): string {
  if (!Array.isArray(content)) return '';
  return content
    .map(c => (c?.type === 'file' ? String(c.uri || '') : String(c.text || '')))
    .filter(Boolean)
    .join('\n');
}

// ==================== 核心归一化 ====================

/**
 * v2 content[] → v1 parts[]。
 * 关键：tool 的 time 放 state.time **不放 part.time** —— v1 口径里"带 part.time 的即模型解码段"，
 * tool 若带 part.time 会污染 TTFT/decode 窗口（v1 里 tool part 本就无 data.time）。
 */
/** v1 part 表兜底 map：callID → 执行窗口（只含 v1 有权威 state.time 的工具） */
type V1ToolTimes = Map<string, { start: number; end?: number }>;

/**
 * 从 v1 `part` 表捞同会话的 tool 执行窗口。
 * 2026-08 及更早的会话已整批迁进 session_message，v2 content 只有 created/completed、**无 ran**，
 * 但同一份 tool call 在 v1 part 里留着权威 state.time（真机校验迁移数据的 created 恒等于 v1 的 start）。
 * 故只在 v2 缺 ran 时兜底，v2 原生的中断记录（v1 无对应行）继续不给耗时，不臆测。
 */
function lookupV1ToolTimes(sessionId: string): V1ToolTimes {
  const out: V1ToolTimes = new Map();
  try {
    const rows = getOpencodeDb().prepare(`
      SELECT json_extract(data, '$.callID') AS callID,
             json_extract(data, '$.state.time.start') AS start,
             json_extract(data, '$.state.time.end') AS end
      FROM part
      WHERE session_id = ?
        AND json_extract(data, '$.type') = 'tool'
        AND json_extract(data, '$.state.time.start') IS NOT NULL
    `).all(sessionId) as any[];
    for (const r of rows) {
      if (!r.callID || typeof r.start !== 'number') continue;
      out.set(String(r.callID), { start: r.start, ...(typeof r.end === 'number' ? { end: r.end } : {}) });
    }
  } catch {
    // 纯 v2 安装没有 part 表 / 查询异常 → 无兜底
  }
  return out;
}

/**
 * v2 edit/write 的 diff 载荷有三种形态（按 opencode 版本先后）：
 *   1. metadata.filediff 结构化（v1 迁移进 v2 的数据）
 *   2. metadata.diff unified diff 文本（2026-09 之前）
 *   3. metadata.files[].patch unified diff 文本（2026-09-22 起，opencode 不再写 diff）
 * 统一成 filediff，供 calculateEditDiffs 计数；都没有时返回 null（write 走 input.content 兜底）。
 */
function resolveV2Filediff(
  st: V2Content['state'],
  filePath: string,
): { path: string; additions: number; deletions: number } | null {
  const meta = st?.metadata;
  const structured = meta?.filediff as { path?: string; additions?: number; deletions?: number } | undefined;
  if (structured && (typeof structured.additions === 'number' || typeof structured.deletions === 'number')) {
    return { path: String(structured.path || filePath), additions: structured.additions || 0, deletions: structured.deletions || 0 };
  }
  const diff = meta?.diff as string | undefined;
  if (diff) return { path: filePath, ...parseUnifiedDiff(diff) };
  const files = meta?.files as Array<{ file?: string; patch?: string }> | undefined;
  if (Array.isArray(files) && files.length) {
    let additions = 0;
    let deletions = 0;
    for (const f of files) {
      const p = parseUnifiedDiff(f?.patch);
      additions += p.additions;
      deletions += p.deletions;
    }
    // 路径以 patch 自报的文件为准（input 偶尔只带 path 别名）
    const path = String(files[0]?.file || filePath);
    if (path || additions || deletions) return { path, additions, deletions };
  }
  return null;
}

function normalizeContent(content: V2Content[] | undefined, base: { sessionID: string; messageID: string }, v1Times?: V1ToolTimes): OpenCodePart[] {
  if (!Array.isArray(content)) return [];
  const parts: OpenCodePart[] = [];
  content.forEach((c, idx) => {
    const id = String(c.id || `${base.messageID}_c${idx}`);
    const common = { id, sessionID: base.sessionID, messageID: base.messageID };
    if (c.type === 'text') {
      parts.push({ ...common, type: 'text', text: String(c.text || '') } as OpenCodePart);
      return;
    }
    if (c.type === 'reasoning') {
      const t = c.time;
      parts.push({
        ...common,
        type: 'reasoning',
        text: String(c.text || ''),
        ...(t?.created != null
          ? { time: { start: t.created, end: t.completed ?? t.created } }
          : {}),
      } as OpenCodePart);
      return;
    }
    if (c.type === 'tool') {
      const st = c.state || {};
      const t = c.time;
      const filePath = String((st.input as any)?.filePath || (st.input as any)?.path || '');
      const filediff = resolveV2Filediff(st, filePath);
      parts.push({
        ...common,
        type: 'tool',
        tool: String(c.name || ''),
        callID: id,
        state: {
          status: mapToolStatus(st.status),
          input: (st.input || {}) as Record<string, unknown>,
          ...(st.status === 'completed' || st.status === 'error'
            ? { output: contentToOutput(st.content) }
            : {}),
          ...(st.status === 'error' && st.error != null ? { error: errorText(st.error) } : {}),
          metadata: {
            ...st.metadata,
            // calculateEditDiffs / deliverable 读结构化 filediff
            // （write 无 diff 时只给 path，行数由 calculateEditDiffs 用 input.content 兜底）
            ...(filediff ? { filediff } : {}),
          },
          // v1 ToolState time 在 state.time（start/end），非 part.time。
          // start 只认 ran（真正开跑时刻）：v2 原生的中断/未执行 tool 只有 created + completed、无 ran，
          // 拿 created 顶会把整轮模型生成与其它并行调用算进耗时（实测把 read 虚报成 2900s）。
          // 迁移数据（无 ran）走 v1 part 表兜底，那里的 start/end 才是执行窗口。
          ...(t?.ran != null
            ? { time: { start: t.ran, ...(t.completed != null ? { end: t.completed } : {}) } }
            : v1Times?.has(id)
              ? { time: { ...v1Times.get(id)! } as { start: number; end?: number } }
              : {}),
        },
      } as OpenCodePart);
      return;
    }
    // 未知 content 类型（snapshot/patch/step-* 等）：v1 中多为无文本辅助 part，跳过保干净
  });
  return parts;
}

/**
 * 单行 session_message → v1 OpenCodeMessage；返回 null 表示不进时间线。
 * @param idleOutcome 输出参数：命中 idle 类型时写入 outcome（供状态覆盖）
 */
export function normalizeV2Message(
  row: V2MessageRow,
  idleOutcome?: { value?: string },
  v1Times?: V1ToolTimes,
): OpenCodeMessage | null {
  if (SKIP_TYPES.has(row.type)) return null;
  let data: V2MessageData;
  try {
    data = JSON.parse(row.data);
  } catch {
    return null;
  }
  const base = { sessionID: row.session_id, messageID: row.id };

  // idle 是轮次结束标记，不进消息流（避免干扰 lastMessage 状态判定），单独供状态覆盖
  if (row.type === 'idle') {
    if (idleOutcome) idleOutcome.value = data.outcome;
    return null;
  }

  // ---- user / synthetic：v2 text 在 data 顶层，无 content[] ----
  if (row.type === 'user' || row.type === 'synthetic') {
    const info: OpenCodeMessageInfo = {
      id: row.id,
      sessionID: row.session_id,
      role: 'user',
      time: { created: data.time?.created ?? row.time_created },
      ...(row.type === 'synthetic' ? {
        synthetic: true,
        // metadata.source 区分后台 shell 回调 / 子会话回报；空值归为系统注入
        syntheticKind: data.metadata?.source === 'shell' || data.metadata?.source === 'subagent'
          ? data.metadata.source
          : 'system',
      } : {}),
    } as OpenCodeMessageInfo;
    return {
      info,
      parts: [{
        id: `${row.id}_t`,
        sessionID: row.session_id,
        messageID: row.id,
        type: 'text',
        text: stripOpencodeUserPromptInjection(String(data.text || '')),
        time: { start: row.time_created, end: row.time_updated },
      } as OpenCodePart],
    };
  }

  // ---- compaction：v1 是 assistant agent=compaction(user 侧为触发 part) ----
  if (row.type === 'compaction') {
    const done = data.status === 'completed';
    if (done) {
      const modelRef = data.model || {};
      return {
        info: {
          id: row.id,
          sessionID: row.session_id,
          role: 'assistant',
          agent: 'compaction',
          compaction: true,
          time: { created: data.time?.created ?? row.time_created, completed: data.time?.completed ?? row.time_updated },
          // compaction 轮次同样耗 token：漏了会让会话 token 汇总比 v1 少一整轮
          ...(modelRef.id || modelRef.modelID
            ? {
              model: {
                providerID: String(modelRef.providerID || ''),
                modelID: String(modelRef.id || modelRef.modelID || ''),
              },
              modelID: String(modelRef.id || modelRef.modelID || ''),
              providerID: String(modelRef.providerID || ''),
            }
            : {}),
          ...(data.cost != null ? { cost: data.cost } : {}),
          ...(withTotal(data.tokens) ? { tokens: withTotal(data.tokens)! } : {}),
          ...(normalizeThinkingEffort(modelRef.variant) ? { thinkingEffort: normalizeThinkingEffort(modelRef.variant)! } : {}),
        } as OpenCodeMessageInfo,
        parts: [{
          id: `${row.id}_s`,
          sessionID: row.session_id,
          messageID: row.id,
          type: 'text',
          text: `[Context Compacted]\n${String(data.summary || '')}`,
        } as OpenCodePart],
      };
    }
    if (data.status === 'failed') {
      // 失败是终态：不打 compaction 标（否则 checkSessionStatus 判 done），走 error 分支
      return {
        info: {
          id: row.id,
          sessionID: row.session_id,
          role: 'assistant',
          time: { created: data.time?.created ?? row.time_created, completed: row.time_updated },
          error: { name: 'CompactionError', data: { message: String((data as any).error?.message || data.status) } },
        } as OpenCodeMessageInfo,
        parts: [{
          id: `${row.id}_s`,
          sessionID: row.session_id,
          messageID: row.id,
          type: 'text',
          text: `[Compaction Failed] ${String((data as any).error?.message || '')}`,
        } as OpenCodePart],
      };
    }
    // running：v1 对应 user 侧 compaction 触发 part → 判 in-progress
    return {
      info: {
        id: row.id,
        sessionID: row.session_id,
        role: 'user',
        time: { created: data.time?.created ?? row.time_created },
      } as OpenCodeMessageInfo,
      parts: [{
        id: `${row.id}_c`,
        sessionID: row.session_id,
        messageID: row.id,
        type: 'compaction',
        auto: data.reason === 'auto',
      } as unknown as OpenCodePart],
    };
  }

  // ---- assistant ----
  if (row.type !== 'assistant') return null;
  // 新版 opencode 行内 content 恒为 []，内容在 session_part 表（已由 loadV2PartsByMessage 回填）
  const inlineContent = Array.isArray(data.content) ? data.content : [];
  const content = inlineContent.length > 0 ? inlineContent : (row.raw_parts || []);
  const parts = normalizeContent(content, base, v1Times);

  // 解码窗口：v2 text 无 time、tool 有 time（但 tool 不算解码）；reasoning.time + time.streamed 是可靠来源
  const reasoningTimes = (content || [])
    .filter(c => c.type === 'reasoning' && c.time?.created != null)
    .map(c => ({ start: c.time!.created!, end: c.time!.completed ?? c.time!.created! }));
  const decodeStart = reasoningTimes.length ? Math.min(...reasoningTimes.map(t => t.start)) : undefined;
  const decodeEnd =
    data.time?.streamed ??
    (reasoningTimes.length ? Math.max(...reasoningTimes.map(t => t.end)) : undefined);

  const modelRef = data.model || {};
  const info: OpenCodeMessageInfo = {
    id: row.id,
    sessionID: row.session_id,
    role: 'assistant',
    time: {
      created: data.time?.created ?? row.time_created,
      ...(data.time?.completed != null ? { completed: data.time.completed } : {}),
      ...(decodeStart != null ? { decodeStart } : {}),
      ...(decodeEnd != null ? { decodeEnd } : {}),
    },
    ...(data.agent ? { agent: data.agent } : {}),
    ...(modelRef.id || modelRef.modelID
      ? {
        model: {
          providerID: String(modelRef.providerID || ''),
          modelID: String(modelRef.id || modelRef.modelID || ''),
        },
        modelID: String(modelRef.id || modelRef.modelID || ''),
        providerID: String(modelRef.providerID || ''),
      }
      : {}),
    ...(data.finish ? { finish: data.finish } : {}),
    ...(data.cost != null ? { cost: data.cost } : {}),
    ...(withTotal(data.tokens) ? { tokens: withTotal(data.tokens)! } : {}),
    ...(normalizeThinkingEffort(modelRef.variant) ? { thinkingEffort: normalizeThinkingEffort(modelRef.variant)! } : {}),
    ...(data.error != null ? { error: mapV2Error(data.error) } : {}),
    ...(isOpencodeCompactionMessage({ ...data, role: 'assistant' }, parts) ? { compaction: true } : {}),
  } as OpenCodeMessageInfo;

  return { info, parts };
}

/** 批量归一化：解析行 + 收集 idle outcome（idle 后出现新消息 = 新一轮已开始，旧 idle 作废） */
export function normalizeV2Messages(rows: V2MessageRow[], v1Times?: V1ToolTimes): {
  messages: OpenCodeMessage[];
  idleOutcome?: string;
} {
  const idle: { value?: string } = {};
  const messages: OpenCodeMessage[] = [];
  for (const row of rows) {
    const m = normalizeV2Message(row, idle, v1Times);
    if (m) {
      messages.push(m);
      idle.value = undefined;
    }
  }
  return { messages, idleOutcome: idle.value };
}

// ==================== 状态判定（v2 增强） ====================

/**
 * v1 判定 + v2 idle outcome 覆盖：idle 是 opencode 权威的轮次结束信号
 * （succeeded=正常 / failed=失败 / interrupted=用户打断）。
 */
/**
 * idle outcome → 状态（v2 权威轮次结束信号）：succeeded=正常 / failed=失败 / interrupted=用户打断；
 * 无 idle 返回 undefined，交回 v1 口径兜底。
 */
export function statusFromIdleOutcome(
  idleOutcome?: string,
): 'in-progress' | 'done' | 'error' | 'aborted' | 'unknown' | undefined {
  switch (idleOutcome) {
    case 'succeeded': return 'done';
    case 'failed': return 'error';
    case 'interrupted': return 'aborted';
    default: return undefined;
  }
}

/** 状态判定（full 口径，同 v1 full 分支）：idle 优先，否则看全量消息 */
export function determineV2SessionStatus(messages: OpenCodeMessage[], idleOutcome?: string):
  'in-progress' | 'done' | 'error' | 'aborted' | 'unknown' {
  return statusFromIdleOutcome(idleOutcome) ?? checkSessionStatus(messages);
}

/** 状态判定（compact 口径，同 v1 compact 分支）：idle 优先，否则看「最后一条带 token 的消息」 */
export function determineV2SessionStatusFromLastMessage(lastMessage: any, idleOutcome?: string):
  'in-progress' | 'done' | 'error' | 'aborted' | 'unknown' {
  return statusFromIdleOutcome(idleOutcome) ?? determineSessionStatusFromLastMessage(lastMessage);
}

// ==================== v2 查询层：list / detail / stats ====================

/** 归一化后的单 session 数据包（list/detail/stats 共用） */
interface V2Bundle {
  sessionId: string;
  messages: OpenCodeMessage[];
  idleOutcome?: string;
  /** 全部 tool parts（tool 统计 / diff / bash / 交付物来源） */
  toolParts: OpenCodePart[];
  /** text + tool parts（对齐 v1 getMsgParts(ids, ['text','tool']) 口径） */
  textToolParts: OpenCodePart[];
  /** 用户输入文本 parts（排除 synthetic 注入） */
  userTextParts: OpenCodePart[];
}

const isSynthetic = (m: OpenCodeMessage) => (m.info as any).synthetic === true;
const isCompactionMsg = (m: OpenCodeMessage) =>
  Boolean((m.info as any).compaction || m.parts?.some((p) => p.type === 'compaction'));

/** 分片迭代（避开 SQLite 变量数上限） */
function* chunked<T>(items: T[], size: number): Generator<T[]> {
  for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size);
}

/**
 * 新版 opencode (v2.3+) 把 assistant content[] 拆成 session_part 行（message_id + ordinal），
 * session_message.data.content 恒为空数组。老库没有该表 → 返回空 map。
 */
function loadV2PartsByMessage(sessionIds: string[]): Map<string, V2Content[]> {
  const out = new Map<string, V2Content[]>();
  const db = getOpencodeDb();
  if (!tableExists(db, 'session_part') || sessionIds.length === 0) return out;
  for (const chunk of chunked(sessionIds, 400)) {
    const ph = chunk.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT message_id, data
      FROM session_part
      WHERE session_id IN (${ph})
      ORDER BY message_id ASC, ordinal ASC
    `).all(...chunk) as Array<{ message_id: string; data: string }>;
    for (const r of rows) {
      let part: V2Content;
      try {
        part = JSON.parse(r.data) as V2Content;
      } catch {
        continue;
      }
      if (!part || typeof part !== 'object') continue;
      const list = out.get(r.message_id);
      if (list) list.push(part);
      else out.set(r.message_id, [part]);
    }
  }
  return out;
}

/** 批量加载 session_message 并按 session 归一化（一次查库，避免 N+1）
 *  @param withV1ToolTimes 补 v1 part 兜底的 tool 耗时（只给 detail / tool-calls 用；list 不需要，省一次全表扫） */
function loadV2Bundles(sessionIds: string[], withV1ToolTimes = false): Map<string, V2Bundle> {
  const out = new Map<string, V2Bundle>();
  if (sessionIds.length === 0) return out;
  const db = getOpencodeDb();
  const bySession = new Map<string, V2MessageRow[]>();
  const partsByMsg = loadV2PartsByMessage(sessionIds);
  for (const chunk of chunked(sessionIds, 400)) {
    const ph = chunk.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT id, session_id, type, seq, time_created, time_updated, data
      FROM session_message
      WHERE session_id IN (${ph})
      ORDER BY session_id ASC, seq ASC
    `).all(...chunk) as V2MessageRow[];
    for (const r of rows) {
      const rawParts = partsByMsg.get(r.id);
      if (rawParts?.length) r.raw_parts = rawParts;
      const list = bySession.get(r.session_id);
      if (list) list.push(r);
      else bySession.set(r.session_id, [r]);
    }
  }
  for (const sid of sessionIds) {
    const { messages, idleOutcome } = normalizeV2Messages(
      bySession.get(sid) || [],
      withV1ToolTimes ? lookupV1ToolTimes(sid) : undefined,
    );
    out.set(sid, makeBundle(sid, messages, idleOutcome));
  }
  return out;
}

function makeBundle(sessionId: string, messages: OpenCodeMessage[], idleOutcome?: string): V2Bundle {
  const toolParts: OpenCodePart[] = [];
  const textToolParts: OpenCodePart[] = [];
  const userTextParts: OpenCodePart[] = [];
  for (const m of messages) {
    const synthetic = isSynthetic(m);
    for (const p of m.parts || []) {
      if (p.type === 'tool') toolParts.push(p);
      if (p.type === 'text' || p.type === 'tool') textToolParts.push(p);
      if (p.type === 'text' && m.info.role === 'user' && !synthetic) userTextParts.push(p);
    }
  }
  return { sessionId, messages, idleOutcome, toolParts, textToolParts, userTextParts };
}

/** 会话级汇总（字段口径对齐 v1 list SQL） */
interface V2Aggregate {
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
  max_context_tokens: number;
  compact_count: number;
  time_compacting: number | null;
  models_used: string;
  /** model.variant 归一后的 effort 序列（逗号分隔） */
  thinking_effort?: string;
  last_message?: Record<string, unknown>;
  last_message_tokens?: number;
  lastTokenInfo?: { input: number; cacheRead: number; output: number; reasoning: number; total: number };
}

/** session_v2 预聚合 token 列（真机口径：含 compaction 轮，逐消息求和会漏） */
interface V2SessionTotals {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

/** 批量取预聚合 token 列（独立小查询，避免污染 list 行字段） */
function loadV2SessionTotals(sessionIds: string[]): Map<string, V2SessionTotals> {
  const out = new Map<string, V2SessionTotals>();
  if (sessionIds.length === 0) return out;
  const db = getOpencodeDb();
  for (const chunk of chunked(sessionIds, 400)) {
    const ph = chunk.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT id, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write
      FROM session_v2
      WHERE id IN (${ph})
    `).all(...chunk) as any[];
    for (const r of rows) {
      out.set(r.id, {
        input: r.tokens_input || 0,
        output: r.tokens_output || 0,
        reasoning: r.tokens_reasoning || 0,
        cacheRead: r.tokens_cache_read || 0,
        cacheWrite: r.tokens_cache_write || 0,
      });
    }
  }
  return out;
}

/**
 * v1/v2 统计口径对齐要点：
 * - `total_messages` = v1 message 行数 → v2 的 user + assistant + compaction（synthetic 在 v1 里不是独立 message）
 * - `total_user_messages` 只算真用户输入（synthetic 是 subagent 注入，不计）
 * - tool 成功/失败沿用 soft-error 规则（abort / rg 截断算成功）
 * - token 汇总优先用 `session_v2` 预聚合列：**compaction 轮的消耗不落在任何 message 行上**
 *   （真机实测预聚合比逐消息求和多 6~8 万/次压缩），v1 的摘要 assistant 消息则带 tokens；
 *   逐消息求和仅在预聚合列为空时兜底
 */
function aggregateV2Bundle(
  b: V2Bundle,
  sessionTimeCompacting?: number | null,
  totals?: V2SessionTotals,
): V2Aggregate {
  let totalMessages = 0;
  let userMessages = 0;
  let compactCount = 0;
  let totalTokens = 0;
  let totalInput = 0;
  let totalOutput = 0;
  let totalReasoning = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let maxContext = 0;
  const models = new Set<string>();
  const efforts: string[] = [];

  for (const m of b.messages) {
    if (isSynthetic(m)) continue;
    totalMessages++;
    const info = m.info;
    if (info.role === 'user') userMessages++;
    if (info.role === 'assistant' && isCompactionMsg(m)) compactCount++;

    const t = info.tokens;
    if (t) {
      totalTokens += t.total || 0;
      totalInput += t.input || 0;
      totalOutput += t.output || 0;
      totalReasoning += t.reasoning || 0;
      totalCacheRead += t.cache?.read || 0;
      totalCacheWrite += t.cache?.write || 0;
    }
    if (info.role === 'assistant') {
      const ctx = (t?.input || 0) + (t?.cache?.read || 0);
      if (ctx > maxContext) maxContext = ctx;
    }
    const modelID = info.modelID || info.model?.modelID;
    if (modelID) models.add(modelID);
    const effort = normalizeThinkingEffort(info.thinkingEffort);
    if (effort && !efforts.includes(effort)) efforts.push(effort);
  }

  const preAggTotal = totals
    ? totals.input + totals.output + totals.reasoning + totals.cacheRead + totals.cacheWrite
    : 0;
  const usePreAgg = preAggTotal > 0;

  let toolTotal = 0;
  let toolSuccess = 0;
  let toolFailed = 0;
  for (const p of b.toolParts) {
    toolTotal++;
    const state = (p.state || {}) as any;
    const status = String(state.status || '');
    if (status === 'completed') { toolSuccess++; continue; }
    if (status === 'failed' || status === 'error') {
      if (classifySoftToolError({ error: state.error, output: state.output }).soft) toolSuccess++;
      else toolFailed++;
    }
  }

  // last_message：v1 取 token>0 的最新一条；全 0 token 的 session 退化为字面最后一条
  const withTokens = b.messages.filter((m) => (m.info.tokens?.total || 0) > 0);
  const pick = withTokens.length
    ? withTokens.reduce((a, c) => ((c.info.time?.created ?? 0) >= (a.info.time?.created ?? 0) ? c : a))
    : b.messages[b.messages.length - 1];
  const lt = pick?.info.tokens;
  const lastTokenInfo = lt && lt.total
    ? {
      input: lt.input || 0,
      cacheRead: lt.cache?.read || 0,
      output: lt.output || 0,
      reasoning: lt.reasoning || 0,
      total: lt.total || 0,
    }
    : undefined;

  return {
    total_messages: totalMessages,
    total_user_messages: userMessages,
    total_tool_calls: toolTotal,
    total_tool_calls_success: toolSuccess,
    total_tool_calls_failed: toolFailed,
    total_tokens: usePreAgg ? preAggTotal : totalTokens,
    total_input: usePreAgg ? totals!.input : totalInput,
    total_output: usePreAgg ? totals!.output : totalOutput,
    total_reasoning: usePreAgg ? totals!.reasoning : totalReasoning,
    total_cache_read: usePreAgg ? totals!.cacheRead : totalCacheRead,
    total_cache_write: usePreAgg ? totals!.cacheWrite : totalCacheWrite,
    max_context_tokens: maxContext,
    compact_count: compactCount,
    time_compacting: sessionTimeCompacting || deriveOpencodeTimeCompacting(b.messages) || null,
    models_used: [...models].join(','),
    ...(efforts.length ? { thinking_effort: efforts.join(',') } : {}),
    ...(pick ? { last_message: { ...pick.info } as Record<string, unknown> } : {}),
    ...(pick?.info.tokens?.total ? { last_message_tokens: pick.info.tokens.total } : {}),
    ...(lastTokenInfo ? { lastTokenInfo } : {}),
  };
}

/** 消息 → timing 输入（v1 getMessageTimingStats 口径） */
function toTimingStats(b: V2Bundle): MessageTimingStat[] {
  return b.messages.map((m) => ({
    messageID: m.info.id,
    sessionID: b.sessionId,
    role: m.info.role,
    created: m.info.time?.created || 0,
    completed: m.info.time?.completed,
    input: m.info.tokens?.input || 0,
    output: m.info.tokens?.output || 0,
    reasoning: m.info.tokens?.reasoning || 0,
    cacheRead: m.info.tokens?.cache?.read || 0,
    cacheWrite: m.info.tokens?.cache?.write || 0,
    providerID: m.info.providerID || m.info.model?.providerID,
    modelID: m.info.modelID || m.info.model?.modelID,
  }));
}

/**
 * 模型输出窗口：v2 的 text content 无 time、tool 的 time 已移到 state.time，
 * 只有 reasoning 带 time → 窗口来自归一化层算好的 decodeStart/decodeEnd（含 time.streamed）。
 * 纯 text 无 reasoning 的消息不给窗口（不造假），resolveStepTiming 会退化为整段判断。
 */
function toWindows(b: V2Bundle): Map<string, MessageOutputWindow> {
  const map = new Map<string, MessageOutputWindow>();
  for (const m of b.messages) {
    const t = m.info.time || {};
    const win: MessageOutputWindow = {};
    if (t.decodeStart !== undefined) win.outStart = t.decodeStart;
    if (t.decodeEnd !== undefined) win.outEnd = t.decodeEnd;
    map.set(m.info.id, win);
  }
  return map;
}

/** v1 full 分支的 textParts（text + tool parts 展开，含 role） */
function toTextParts(b: V2Bundle): Array<{
  role: string; text: string; tool: string; duration: number; startTime: number; endTime: number;
}> {
  const out: Array<{ role: string; text: string; tool: string; duration: number; startTime: number; endTime: number }> = [];
  for (const m of b.messages) {
    for (const p of m.parts || []) {
      if (p.type !== 'text' && p.type !== 'tool') continue;
      out.push({
        role: m.info.role,
        text: p.text || '',
        tool: p.tool || '',
        duration: (p.time?.end || 0) - (p.time?.start || 0),
        startTime: p.time?.start || 0,
        endTime: p.time?.end || 0,
      });
    }
  }
  return out;
}

/** child session → spawn_group_id；父 session 已在结果集内则复用其 tool parts，缺的补查 */
function getV2ChildSessionSpawnGroups(
  parentIds: string[],
  known?: Map<string, V2Bundle>,
): Map<string, string> {
  if (parentIds.length === 0) return new Map();
  const taskParts: OpenCodePart[] = [];
  const missing: string[] = [];
  for (const id of parentIds) {
    const b = known?.get(id);
    if (b) taskParts.push(...b.toolParts.filter((p) => p.tool === 'task'));
    else missing.push(id);
  }
  if (missing.length > 0) {
    for (const b of loadV2Bundles(missing).values()) {
      taskParts.push(...b.toolParts.filter((p) => p.tool === 'task'));
    }
  }
  return computeChildSessionSpawnGroups(taskParts);
}

/** 全局最新写入时间（对齐 checkLastUpdateTime 的 v2 路径） */
function readV2LastUpdatedAt(db: ReturnType<typeof getOpencodeDb>): Date {
  const row = db.prepare(
    'SELECT time_updated FROM session_message ORDER BY time_updated DESC LIMIT 1',
  ).get() as any;
  return row ? new Date(row.time_updated) : new Date(0);
}

const nonEmpty = <T>(arr?: T[]): T[] | undefined => (arr && arr.length > 0 ? arr : undefined);

/**
 * v2 session 列表（session_v2 / session_message）。
 * 字段与分支语义照搬 v1 getSessionList，前端无感。
 */
export function getSessionListV2(
  startDate?: string,
  endDate?: string,
  compact = false,
  models?: string[],
  sessionIds?: string[],
  /** sync 路径只取 list，跳过 session_message 全表 ORDER BY 的 2s 开销（CLI 仍要 lastUpdatedAt） */
  skipLastUpdated = false,
): { list: SessionListItem[]; total: number; lastUpdatedAt: Date } {
  const db = getOpencodeDb();
  const whereClause = buildOpencodeWhereClause(startDate, endDate, sessionIds);
  const modelFilter = buildOpencodeModelFilterSql(
    models,
    'session_message',
    ['$.model.id', '$.model.modelID'],
    "mm.type = 'assistant'",
  );

  const tRows = Date.now();
  const rows = db.prepare(`
    SELECT
      s.id AS session_id,
      COALESCE(s.title, '') AS session_title,
      s.directory AS session_dir,
      s.parent_id,
      p.id AS project_id,
      p.name AS project_name,
      p.worktree AS project_worktree,
      s.time_created AS session_time_created,
      s.time_updated AS session_time_updated,
      s.time_compacting
    FROM session_v2 s
    INNER JOIN project p ON s.project_id = p.id
    WHERE ${whereClause}
    ${modelFilter}
    ORDER BY s.time_updated DESC
  `).all(...(models || [])) as any[];
  syncDur('opencode/v2 rows', Date.now() - tRows, { n: rows.length, ids: sessionIds?.length ?? 0 });

  const tBundle = Date.now();
  const bundles = loadV2Bundles(rows.map((r) => r.session_id));
  syncDur('opencode/v2 bundles', Date.now() - tBundle, { n: bundles.size });
  const tTotals = Date.now();
  const totalsBySession = loadV2SessionTotals(rows.map((r) => r.session_id));
  syncDur('opencode/v2 totals', Date.now() - tTotals, { n: totalsBySession.size });
  const tLast = Date.now();
  const lastUpdatedAt = skipLastUpdated ? new Date(0) : readV2LastUpdatedAt(db);
  if (!skipLastUpdated) syncDur('opencode/v2 lastUpdated', Date.now() - tLast);
  const parentIds = Array.from(new Set(rows.map((r) => r.parent_id).filter(Boolean) as string[]));
  const tSpawn = Date.now();
  const spawnGroupByChild = getV2ChildSessionSpawnGroups(parentIds, bundles);
  syncDur('opencode/v2 spawnGroups', Date.now() - tSpawn, { parents: parentIds.length });

  const tAgg = Date.now();
  const list = rows.map((row) => {
    const b = bundles.get(row.session_id)!;
    const agg = aggregateV2Bundle(b, row.time_compacting, totalsBySession.get(row.session_id));
    const spawnGroupId = spawnGroupByChild.get(row.session_id);

    if (compact) {
      const userPayload = buildUserPartsPayload(b.userTextParts, { cap: true, byDay: true });
      const post = buildOpencodeListPost({
        toolParts: b.toolParts,
        userParts: userPayload.parts,
        timingStats: toTimingStats(b),
        windows: toWindows(b),
        sessionCreated: row.session_time_created,
        sessionUpdated: row.session_time_updated,
        // compact 分支与 v1 同口径：兜底看「最后一条带 token 的消息」，而非全部消息
        resolveStatus: () => determineV2SessionStatusFromLastMessage(agg.last_message, b.idleOutcome),
        deliverable: { parts: b.toolParts, texts: userPayload.parts },
        withBashSignals: true,
        withActivity: true,
        emptyPricing: { usd: 0, cny: 0 },
      });
      return {
        ...row,
        ...agg,
        last_active_at_iso: post.lastActiveIso,
        last_active_at: post.lastActiveIso,
        first_active_at_iso: post.activity?.first_active_at_iso,
        span_days: post.activity?.span_days,
        usage_by_day: post.activity?.usage_by_day,
        userParts: userPayload.parts,
        user_messages_by_day: userPayload.byDay,
        ...(userPayload.allParts ? { allUserParts: userPayload.allParts } : {}),
        avg_tps: post.timing.avg_tps,
        avg_latency_ms: post.timing.avg_latency_ms,
        avg_prefill_tps: post.timing.avg_prefill_tps,
        editDiffs: post.editDiffs,
        bashSignals: post.bashSignals,
        deliverableSignals: post.deliverableSignals,
        session_status: post.sessionStatus,
        pricing: post.pricing,
        active_duration_ms: post.activeDurationMs,
        ...(spawnGroupId ? { spawn_group_id: spawnGroupId } : {}),
      } as SessionListItem;
    }

    const userPayload = buildUserPartsPayload(b.userTextParts);
    const userParts = userPayload.parts;
    const post = buildOpencodeListPost({
      toolParts: b.textToolParts,
      userParts,
      timingStats: toTimingStats(b),
      windows: toWindows(b),
      sessionCreated: row.session_time_created,
      sessionUpdated: row.session_time_updated,
      resolveStatus: () => determineV2SessionStatus(b.messages, b.idleOutcome),
      deliverable: { messages: b.messages },
    });
    return {
      ...row,
      ...agg,
      last_active_at_iso: post.lastActiveIso,
      last_active_at: post.lastActiveIso,
      textParts: toTextParts(b),
      userParts,
      ...(userPayload.allParts ? { allUserParts: userPayload.allParts } : {}),
      avg_tps: post.timing.avg_tps,
      avg_latency_ms: post.timing.avg_latency_ms,
      avg_prefill_tps: post.timing.avg_prefill_tps,
      assistant_tps_list: nonEmpty(post.timing.assistant_tps_list),
      latency_list: nonEmpty(post.timing.latency_list),
      prefill_tps_list: nonEmpty(post.timing.prefill_tps_list),
      editDiffs: post.editDiffs,
      deliverableSignals: post.deliverableSignals,
      session_status: post.sessionStatus,
      pricing: post.pricing,
      active_duration_ms: post.activeDurationMs,
      ...(spawnGroupId ? { spawn_group_id: spawnGroupId } : {}),
    } as SessionListItem;
  });
  syncDur('opencode/v2 aggregate', Date.now() - tAgg, { n: rows.length, compact });

  return { list, total: list.length, lastUpdatedAt };
}

/**
 * v2 session 详情：归一化后与 v1 detail 同流程
 * （compaction enrich → decodeStart/decodeEnd → 逐消息 TPS → 状态 / 信号 / 成本）
 */
export function getSessionDetailV2(sessionId: string): OpenCodeSessionExport | null {
  const db = getOpencodeDb();
  const session = db.prepare(`
    SELECT s.*, p.name AS project_name, p.worktree AS project_worktree
    FROM session_v2 s
    INNER JOIN project p ON s.project_id = p.id
    WHERE s.id = ?
  `).get(sessionId) as any;
  if (!session) return null;

  const bundle = loadV2Bundles([sessionId], true).get(sessionId)!;
  const messages: OpenCodeMessage[] = bundle.messages.map((m) => {
    if (m.parts.some((p) => p.type === 'compaction')) {
      return { ...m, parts: enrichOpencodeCompactionUserParts(m.parts) };
    }
    if ((m.info as any).compaction && m.info.role === 'assistant') {
      return { ...m, parts: enrichOpencodeCompactionAssistantParts(m.parts) };
    }
    return m;
  });

  for (const m of messages) {
    const tps = computeOpencodeMessageTps(m.info);
    if (tps) m.info.tps = tps;
  }

  const sessionInfo: OpenCodeSessionInfo = {
    id: session.id,
    project_id: session.project_id,
    parent_id: session.parent_id,
    slug: session.slug,
    directory: session.directory,
    title: session.title ?? '',
    version: session.version,
    share_url: session.share_url,
    summary_additions: session.summary_additions,
    summary_deletions: session.summary_deletions,
    summary_files: session.summary_files,
    summary_diffs: session.summary_diffs,
    revert: session.revert,
    permission: session.permission,
    time_created: session.time_created,
    time_updated: session.time_updated,
    time_compacting: session.time_compacting || deriveOpencodeTimeCompacting(messages) || null,
    time_archived: session.time_archived,
    workspace_id: session.workspace_id,
    project_name: session.project_name,
    project_worktree: session.project_worktree,
    session_status: determineV2SessionStatus(messages, session.idle_outcome ?? bundle.idleOutcome),
  };

  const pricingInputs = messages
    .filter((m) => m.info.modelID || m.info.model?.modelID)
    .map((m) => ({
      providerID: m.info.providerID || m.info.model?.providerID,
      modelID: (m.info.modelID || m.info.model?.modelID)!,
      tokens: {
        input: m.info.tokens?.input || 0,
        output: (m.info.tokens?.output || 0) + (m.info.tokens?.reasoning || 0),
        cacheRead: m.info.tokens?.cache?.read || 0,
        cacheWrite: m.info.tokens?.cache?.write || 0,
      },
      timestamp: m.info.time?.created || undefined,
    }));

  return {
    info: sessionInfo,
    messages,
    editDiffs: calculateEditDiffs(messages.flatMap((m) => m.parts || [])),
    deliverableSignals: inferDeliverableSignals({ messages }),
    pricing: calculateSessionPricing(pricingInputs),
  };
}

/**
 * v2 每日统计（字段与 v1 一致；日期归属按 session.time_updated 本地日）。
 * 与 v1 的差别：v1 在 SQL 里数消息，这里用归一化后的逐消息聚合（口径同 list）。
 */
export function getSessionStatsV2(days: number = 60): {
  data: Array<{
    date: string;
    totalTokens: number;
    totalMsgs: number;
    totalUserPrompts: number;
    totalFileDiff: { additions: number; deletions: number; filesChanged: number };
    totalCostCNY: number;
  }>;
} {
  const db = getOpencodeDb();
  const startDate = new Date();
  startDate.setDate(startDate.getDate() - (days - 1));
  const startDateStr = startDate.toISOString().split('T')[0];

  const rows = db.prepare(`
    SELECT
      s.id AS session_id,
      date(s.time_updated / 1000, 'unixepoch', 'localtime') AS date
    FROM session_v2 s
    INNER JOIN project p ON s.project_id = p.id
    WHERE date(s.time_updated / 1000, 'unixepoch', 'localtime') >= ?
    ORDER BY date ASC
  `).all(startDateStr) as Array<{ session_id: string; date: string }>;

  const bundles = loadV2Bundles(rows.map((r) => r.session_id));
  const totalsBySession = loadV2SessionTotals(rows.map((r) => r.session_id));
  const byDate = new Map<string, { tokens: number; msgs: number; user: number; parts: OpenCodePart[] }>();
  for (const r of rows) {
    const acc = byDate.get(r.date) || { tokens: 0, msgs: 0, user: 0, parts: [] };
    const b = bundles.get(r.session_id);
    if (b) {
      const agg = aggregateV2Bundle(b, undefined, totalsBySession.get(r.session_id));
      acc.tokens += agg.total_tokens;
      acc.msgs += agg.total_messages;
      acc.user += agg.total_user_messages;
      acc.parts.push(...b.textToolParts);
    }
    byDate.set(r.date, acc);
  }

  const data = [...byDate.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, acc]) => ({
      date,
      totalTokens: acc.tokens,
      totalMsgs: acc.msgs,
      totalUserPrompts: acc.user,
      totalFileDiff: calculateEditDiffs(acc.parts),
      totalCostCNY: 0,
    }));

  return { data };
}

const OC_SKIP_TYPES = new Set([
  'shell', 'skill', 'system',
  'agent-switched', 'model-switched', 'location-switched',
]);
const OC_LOOKUP_CHUNK = 400;

interface OcActiveCacheHit {
  ms: number | null;
  at: number;
  mark: string;
}

const ocActiveCache = new Map<string, OcActiveCacheHit>();

/** 列表请求时共享连接往往还没 initOpencodeDb, 这里单独只读开一份 */
let lookupFallbackDb: any | null | undefined;

function dbForActiveLookup(): any | null {
  if (hasSqliteDb('opencode')) return getOpencodeDb();
  if (lookupFallbackDb !== undefined) return lookupFallbackDb;
  try {
    const { Database } = require('bun:sqlite') as { Database: new (p: string, opts?: object) => any };
    const dbPath = getOpencodeDbPath();
    try {
      const db = new Database(toReadonlyUri(dbPath), { readonly: true });
      db.prepare('SELECT 1').get();
      lookupFallbackDb = db;
    } catch {
      lookupFallbackDb = new Database(dbPath, { readwrite: true, create: false });
    }
  } catch {
    lookupFallbackDb = null;
  }
  return lookupFallbackDb;
}

interface OcMsgRow {
  session_id: string;
  type: string;
  time_created: number;
  time_updated: number;
  created: number | null;
  completed: number | null;
}

function tableExists(db: ReturnType<typeof getOpencodeDb>, name: string): boolean {
  const row = db.prepare(
    "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(name) as { ok: number } | undefined;
  return !!row;
}

function readOcRows(
  db: ReturnType<typeof getOpencodeDb>,
  table: 'session_message' | 'message',
  ids: string[],
): OcMsgRow[] {
  const out: OcMsgRow[] = [];
  for (let i = 0; i < ids.length; i += OC_LOOKUP_CHUNK) {
    const chunk = ids.slice(i, i + OC_LOOKUP_CHUNK);
    const ph = chunk.map(() => '?').join(',');
    const sql = table === 'session_message'
      ? `SELECT session_id, type, time_created, time_updated,
           json_extract(data, '$.time.created') AS created,
           json_extract(data, '$.time.completed') AS completed
         FROM session_message
         WHERE session_id IN (${ph}) AND type NOT IN ('shell', 'skill', 'system', 'agent-switched')`
      : `SELECT session_id, json_extract(data, '$.role') AS type, time_created, time_updated,
           json_extract(data, '$.time.created') AS created,
           json_extract(data, '$.time.completed') AS completed
         FROM message
         WHERE session_id IN (${ph})`;
    out.push(...db.prepare(sql).all(...chunk) as OcMsgRow[]);
  }
  return out;
}

/** 父会话里干等 subagent / 向用户提问的工具, 这段不是父会话自己在执行 */
const OC_WAIT_TOOL_SQL = `('subagent','task','question')`;

interface OcWaitHole extends WaitHole {
  session_id: string;
}

function readOcWaitHoles(
  db: ReturnType<typeof getOpencodeDb>,
  table: 'session_message' | 'session_part' | 'part',
  ids: string[],
): OcWaitHole[] {
  const out: OcWaitHole[] = [];
  for (let i = 0; i < ids.length; i += OC_LOOKUP_CHUNK) {
    const chunk = ids.slice(i, i + OC_LOOKUP_CHUNK);
    const ph = chunk.map(() => '?').join(',');
    const sql = table === 'session_message'
      ? `SELECT m.session_id AS session_id,
           json_extract(j.value, '$.time.created') AS start,
           COALESCE(json_extract(j.value, '$.time.completed'), 0) AS end
         FROM session_message m, json_each(json_extract(m.data, '$.content')) j
         WHERE m.session_id IN (${ph}) AND m.type = 'assistant'
           AND json_extract(j.value, '$.type') = 'tool'
           AND COALESCE(json_extract(j.value, '$.name'), json_extract(j.value, '$.tool')) IN ${OC_WAIT_TOOL_SQL}
           AND json_extract(j.value, '$.time.created') > 0
           AND (
             json_extract(j.value, '$.time.completed') > json_extract(j.value, '$.time.created')
             OR json_extract(j.value, '$.time.completed') IS NULL
           )`
      : table === 'session_part'
        ? `SELECT session_id,
             json_extract(data, '$.time.created') AS start,
             COALESCE(json_extract(data, '$.time.completed'), 0) AS end
           FROM session_part
           WHERE session_id IN (${ph}) AND type = 'tool'
             AND COALESCE(json_extract(data, '$.name'), json_extract(data, '$.tool')) IN ${OC_WAIT_TOOL_SQL}
             AND json_extract(data, '$.time.created') > 0
             AND (
               json_extract(data, '$.time.completed') > json_extract(data, '$.time.created')
               OR json_extract(data, '$.time.completed') IS NULL
             )`
        : `SELECT session_id,
           json_extract(data, '$.state.time.start') AS start,
           COALESCE(json_extract(data, '$.state.time.end'), 0) AS end
         FROM part
         WHERE session_id IN (${ph})
           AND json_extract(data, '$.tool') IN ${OC_WAIT_TOOL_SQL}
           AND json_extract(data, '$.state.time.start') > 0
           AND (
             json_extract(data, '$.state.time.end') > json_extract(data, '$.state.time.start')
             OR json_extract(data, '$.state.time.end') IS NULL
           )`;
    out.push(...db.prepare(sql).all(...chunk) as OcWaitHole[]);
  }
  return out;
}

function rowsToActiveMs(rows: OcMsgRow[], holes: WaitHole[], inProgress: boolean, now: number): number | null {
  const events: ActiveSpanEvent[] = [];
  for (const r of rows) {
    if (OC_SKIP_TYPES.has(r.type)) continue;
    const start = r.created || r.time_created || 0;
    if (!start) continue;
    if (r.type === 'idle') {
      events.push({ role: 'idle', start, end: start });
      continue;
    }
    // synthetic 是 subagent 结果注入: 父会话往往已经 idle, 这条要另起一段执行, 不能把等待补进去
    if (r.type === 'user' || r.type === 'synthetic') {
      events.push({ role: 'user', start, end: start });
      continue;
    }
    const end = r.completed && r.completed > start ? r.completed : (r.time_updated || start);
    events.push(...(holes.length ? punchWaitHoles(start, end, holes) : [{ role: 'assistant', start, end }]));
  }
  return sumUserPromptActiveMs(events, { inProgress, now });
}

/**
 * 缓存列表没有 textParts 时, 用 OpenCode 消息表补执行时长.
 * 已结束的会话按 id + lastActive 记在进程内, 进行中 10s 复用.
 */
export function lookupOpencodeActiveDurations(
  items: Array<{ id: string; mark: string; inProgress?: boolean }>,
  now = Date.now(),
): Map<string, number> {
  const out = new Map<string, number>();
  const need: Array<{ id: string; mark: string; inProgress?: boolean }> = [];
  for (const it of items) {
    const hit = ocActiveCache.get(it.id);
    const fresh = hit && hit.mark === it.mark && (!it.inProgress || now - hit.at < 10_000);
    if (fresh) {
      if (hit.ms != null) out.set(it.id, hit.ms);
      continue;
    }
    need.push(it);
  }
  if (!need.length) return out;

  const db = dbForActiveLookup();
  if (!db) return out;

  const ids = need.map((it) => it.id);
  const byId = new Map<string, OcMsgRow[]>();
  const holesById = new Map<string, WaitHole[]>();
  const v2Ids = new Set<string>();
  const addHole = (h: OcWaitHole) => {
    const list = holesById.get(h.session_id) || [];
    list.push({ start: h.start, end: h.end });
    holesById.set(h.session_id, list);
  };
  if (tableExists(db, 'session_message')) {
    for (const row of readOcRows(db, 'session_message', ids)) {
      v2Ids.add(row.session_id);
      const list = byId.get(row.session_id) || [];
      list.push(row);
      byId.set(row.session_id, list);
    }
    for (const hole of readOcWaitHoles(db, 'session_message', ids)) addHole(hole);
    if (tableExists(db, 'session_part')) {
      for (const hole of readOcWaitHoles(db, 'session_part', ids)) addHole(hole);
    }
  }
  if (tableExists(db, 'message')) {
    const v1Ids = ids.filter((id) => !v2Ids.has(id));
    for (const row of readOcRows(db, 'message', v1Ids)) {
      const list = byId.get(row.session_id) || [];
      list.push(row);
      byId.set(row.session_id, list);
    }
    if (v1Ids.length && tableExists(db, 'part')) {
      for (const hole of readOcWaitHoles(db, 'part', v1Ids)) addHole(hole);
    }
  }

  for (const it of need) {
    const ms = rowsToActiveMs(byId.get(it.id) || [], holesById.get(it.id) || [], !!it.inProgress, now);
    ocActiveCache.set(it.id, { ms, at: now, mark: it.mark });
    if (ms != null) out.set(it.id, ms);
  }
  return out;
}
