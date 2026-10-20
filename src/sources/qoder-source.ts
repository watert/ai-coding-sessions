/**
 * Qoder CLI → OpenCode 统一协议转换
 *
 * 数据要点:
 * - jsonl 记录与 claude 同构（user/assistant + uuid/parentUuid 链）→ 主链重建复用
 *   claude-main-chain，但叶子必须由 active-leaf.leafUuid 定（见 selectQoderMainPath）
 * - 一条 assistant message 被按 content block 拆成多条记录（同 message.id 连续出现，
 *   仅其中一条带 usage）→ 按 message.id 合并回一条 UnifiedMessage，避免消息数虚高
 * - token 侧：usage 的 input/output/cache 恒为 0（客户端被置 0），
 *   但 usage.context_usage_ratio × 该次请求的 contextWindow = 该轮上下文 token
 *   （实测本机 85/85 为整数）→ 只出输入侧估算，usage_source='estimate'，输出侧无从得知
 * - 计费侧：真实数字在 usage.credits（+original_credits/billable/request_id）→ 对齐 workbuddy
 *   的 credits 模式：session total_credits + meta.qoder.creditsByModel + 每条消息 qoderCredit
 * - 模型名：message.model 是内部别名（dfmodel/efficient）→ 映射成展示名出，别名留档在 meta
 * - tool_result 是 user 记录里的 content block：配对进前序 assistant 的 tool part
 *   （state.output / status），该 user 记录本身不产出消息
 * - subagent transcript 整文件 isSidechain=true → 单文件内清掉再重建主链
 */

import path from 'path';
import {
  findQoderSubagentJsonlPath,
  getQoderSession,
  listQoderSubagents,
  parseQoderVirtualSessionId,
  readQoderJsonl,
  type QoderSessionItem,
  type QoderSubagentMeta,
} from './qoder-code';
import { reconstructClaudeMainChain } from './claude-main-chain';
import { checkSessionStatus } from './opencode';
import { calculateSessionPricingFromUnifiedMessages, type SessionPricing } from '../pricing';
import type { UnifiedSessionInfo, UnifiedSessionDetail, UnifiedMessage } from './types';
import { normalizeThinkingEffort, type BashSignals } from '../core';
import { classifyBashCommands, extractBashCommands, EMPTY_BASH_SIGNALS } from './bash-signals';
import { inferDeliverableSignals } from './deliverable-signals';
import { sanitizeUserTextParts, buildLastTokenInfo, maxContextFromUnifiedMessages } from './utils';
import { buildActivitySpanFromUnifiedMessages } from './usage-by-day';
import {
  createTimingLists,
  pushAssistantTimingSample,
  summarizeTimingLists,
} from '../lib/timing-stats';

// ==================== 标题 ====================

const TITLE_MAX = 50;

export function deriveQoderTitle(firstUserText: string | undefined, sessionId: string): string {
  const t = (firstUserText || '').trim();
  if (!t) return sessionId.slice(0, 8);
  const oneLine = t.replace(/\s+/g, ' ');
  if (oneLine.length <= TITLE_MAX) return oneLine;
  return `${oneLine.slice(0, TITLE_MAX - 1)}…`;
}

function deriveProjectName(cwd: string): string {
  if (!cwd) return '';
  return path.basename(cwd) || cwd;
}

// ==================== 模型别名 ↔ 真名 ====================

/**
 * jsonl 的 message.model 是 qoder 内部别名，真名只在 run 日志 `model_config.display_name`
 * 与 hook 事件里。映射来自本机实测（每个都有一条 model_config 佐证）：
 *   dfmodel→DeepSeek-Flash / qfmodel→Qwen3.8-Flash / qmodel_38max→Qwen3.8-Max
 *   efficient→Efficient（经济档）、auto→Auto 是「选型档位」而非具体模型：
 *   源侧 model_config 的 model/url 均为空、路由在服务端，具体后端模型本地不可见。
 * 未收录的别名原样返回（别名是转录里的事实，宁可显示别名也不要显示错的名字）。
 */
const QODER_MODEL_LABELS: Record<string, string> = {
  dfmodel: 'DeepSeek-Flash',
  qfmodel: 'Qwen3.8-Flash',
  qmodel_38max: 'Qwen3.8-Max',
  efficient: 'Efficient',
  auto: 'Auto',
};

export function qoderModelLabel(alias: string | undefined | null): string | undefined {
  if (!alias) return undefined;
  return QODER_MODEL_LABELS[alias] || alias;
}

/** 会话用到的别名 → 展示名（meta 里留档，便于回溯转录原文的别名） */
function collectModelAliases(records: any[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of records) {
    if (r?.type !== 'assistant') continue;
    const alias = typeof r.message?.model === 'string' ? r.message.model : '';
    if (alias) out[alias] = QODER_MODEL_LABELS[alias] || alias;
  }
  return out;
}

// ==================== 上下文 token 估算 ====================

type QoderWindowPoint = { ts: number; window: number };

/** runtime-config 的 timestamp 是 epoch ms（数字），消息记录里是 ISO 字符串 → 两种都要认 */
function recordTs(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  if (typeof v === 'string' && v.trim()) {
    const d = Date.parse(v);
    if (Number.isFinite(d)) return d;
  }
  return 0;
}

/** runtime-config.reasoningEffort 序列（qoder 记录档位变化；null 视为未设置） */
function collectThinkingEffortsFromRecords(records: any[]): string[] {
  const out: string[] = [];
  for (const r of records) {
    if (r?.type !== 'runtime-config') continue;
    const effort = normalizeThinkingEffort(r.reasoningEffort);
    if (effort && !out.includes(effort)) out.push(effort);
  }
  return out;
}

/** runtime-config.contextWindow 时间线（随会话/档位变化：实测 dfmodel 200000、经济档 128000） */
function collectContextWindows(records: any[]): { points: QoderWindowPoint[]; fallback?: number } {
  const points: QoderWindowPoint[] = [];
  for (const r of records) {
    if (r?.type !== 'runtime-config') continue;
    const window = typeof r.contextWindow === 'number' && r.contextWindow > 0 ? r.contextWindow : 0;
    if (!window) continue;
    const ts = recordTs(r.timestamp);
    if (!ts) continue;
    points.push({ ts, window });
  }
  points.sort((a, b) => a.ts - b.ts);
  return { points, fallback: points.length ? points[points.length - 1].window : undefined };
}

/** 取该时刻生效的 contextWindow（窗口可能中途变过），无则回退会话最后一个已知值 */
function windowAt(
  points: QoderWindowPoint[],
  fallback: number | undefined,
  ts: number,
): number | undefined {
  if (!points.length) return fallback;
  let cur = fallback;
  for (const p of points) {
    if (ts && p.ts > ts) break;
    cur = p.window;
  }
  return cur;
}

// ==================== 记录归一化 ====================

/**
 * qoder 把「上一轮仍在跑时用户发出的消息」记为 attachment.queued_command（不是 user 记录），
 * 正文在 attachment.prompt[].text。还原成 user 记录才能进主链。
 * attachment.source_uuid 在本机数据里没有对应记录（实测），不会造成重复。
 */
function queuedCommandUserRecord(r: any): any | null {
  const a = r?.attachment;
  if (!a || a.type !== 'queued_command') return null;
  const prompt = Array.isArray(a.prompt) ? a.prompt : [];
  const text = prompt
    .map((b: any) => (typeof b === 'string' ? b : (typeof b?.text === 'string' ? b.text : '')))
    .filter(Boolean)
    .join('\n')
    .trim();
  if (!text) return null;
  return {
    ...r,
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] },
    qoderQueueOrigin: 'queued',
  };
}

const QODER_MESSAGE_TYPES = new Set(['user', 'assistant', 'system']);

/** 带 tool_result 的 user 记录（工具结果） */
function isToolResultRecord(r: any): boolean {
  return r?.type === 'user'
    && Array.isArray(r.message?.content)
    && r.message.content.some((b: any) => b?.type === 'tool_result');
}

/**
 * qoder 每个步骤都刷一条 active-leaf 记录，其 leafUuid 就是「当前叶子」——
 * 这是源侧对主链的权威声明。共享的 reconstructClaudeMainChain 只能按时间戳猜叶子，
 * 在 qoder 的分支转录上会选错分支（实测本机会话：335 条消息只剩 20 条）。
 *
 * 沿最后一条 active-leaf 的 leafUuid 上溯（穿过 attachment / active-leaf 等非消息记录）
 * 取回主链；上溯只走一条父链，会漏掉并行工具调用的兄弟分支（一条 assistant 同时发多个
 * tool_use 时，各 tool_result 是同挂在它下面的兄弟记录，只有最后一个在父链上）→
 * 按时间序把「挂在主链记录下、带 tool_result 的直接子记录」补回原位。
 * 实测补回后 tool_result 配对 91/124 → 123/124。
 *
 * 无法定位（无 active-leaf / leafUuid 残缺）时返回 null，交回共享算法自己挑叶子。
 */
function selectQoderMainPath(records: any[]): any[] | null {
  const byUuid = new Map<string, any>();
  const childrenOf = new Map<string, any[]>();
  for (const r of records) {
    if (!r || typeof r !== 'object') continue;
    if (typeof r.uuid === 'string' && r.uuid) byUuid.set(r.uuid, r);
    if (typeof r.parentUuid === 'string' && r.parentUuid) {
      const list = childrenOf.get(r.parentUuid);
      if (list) list.push(r);
      else childrenOf.set(r.parentUuid, [r]);
    }
  }
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i];
    if (rec?.type !== 'active-leaf') continue;
    const leafUuid = typeof rec.leafUuid === 'string' ? rec.leafUuid : '';
    const leaf = leafUuid ? byUuid.get(leafUuid) : undefined;
    if (!leaf) continue;
    const path: any[] = [];
    const seen = new Set<string>();
    let cur: any = leaf;
    while (cur) {
      const uuid = cur.uuid;
      if (typeof uuid !== 'string' || seen.has(uuid)) break;
      seen.add(uuid);
      path.push(cur);
      cur = typeof cur.parentUuid === 'string' && cur.parentUuid ? byUuid.get(cur.parentUuid) : undefined;
    }
    if (!path.length) continue;
    path.reverse();
    const scoped: any[] = [];
    for (const p of path) {
      scoped.push(p);
      for (const child of childrenOf.get(p.uuid) || []) {
        if (isToolResultRecord(child)) scoped.push(child);
      }
    }
    return scoped;
  }
  return null;
}

/**
 * 只在本源内做记录整形，不改其它 source 行为：
 * 0. **主链定位**：按 active-leaf.leafUuid 取回真实主链（见 selectQoderMainPath）。
 * 1. **父链重连**：qoder 的 parentUuid 会指向 attachment / active-leaf / runtime-config 等
 *    非消息记录，而主链重建的索引只收 user/assistant/system → 链条在这些点断掉。
 *    这里沿 parentUuid 上溯跳过非消息记录，把 parentUuid 重指到最近的消息记录。
 * 2. queued_command attachment 还原成 user 记录（见 queuedCommandUserRecord）。
 * 3. subagent 文件里所有记录都带 isSidechain: true（文件级隔离），主链重建会整文件跳过 → 先清掉。
 * 4. 部分 subagent 首条 user prompt 无 promptId，会被 isClaudeConvertibleMessage 剔除 →
 *    对真实输入补齐合成 promptId。
 */
function normalizeQoderRecords(records: any[]): any[] {
  // 先把 queued_command 物化成 user 记录：父链重连与主链定位都按记录 type 判断「是否消息」，
  // 漏掉这步会把它们的子消息直接接到上一级、把用户消息整条挤掉（顺序不能反）。
  const materialized = records.map((r) => queuedCommandUserRecord(r) || r);

  const byUuid = new Map<string, any>();
  for (const r of materialized) {
    if (r && typeof r === 'object' && typeof r.uuid === 'string' && r.uuid) byUuid.set(r.uuid, r);
  }
  const relinkCache = new Map<string, string | null>();

  /** 沿 parentUuid 上溯到最近的消息记录（跳过 attachment/active-leaf/... ），无则 null */
  const relinkParent = (parentUuid: unknown): string | null => {
    if (typeof parentUuid !== 'string' || !parentUuid) return null;
    const cached = relinkCache.get(parentUuid);
    if (cached !== undefined) return cached;
    let cur = byUuid.get(parentUuid);
    const seen = new Set<string>(); // 上溯路径防环（记录级，避免 Graph 异常时死循环）
    let result: string | null = null;
    while (cur) {
      const uuid = cur.uuid;
      if (typeof uuid !== 'string' || seen.has(uuid)) break;
      seen.add(uuid);
      if (QODER_MESSAGE_TYPES.has(cur.type)) {
        result = uuid;
        break;
      }
      cur = typeof cur.parentUuid === 'string' && cur.parentUuid
        ? byUuid.get(cur.parentUuid)
        : undefined;
    }
    relinkCache.set(parentUuid, result);
    return result;
  };

  const scoped = selectQoderMainPath(materialized) ?? materialized;
  return scoped.map((r) => {
    if (!r || typeof r !== 'object') return r;
    let out = r;
    if (out.isSidechain) out = { ...out, isSidechain: false };
    const relinked = relinkParent(out.parentUuid);
    if (relinked !== (typeof out.parentUuid === 'string' && out.parentUuid ? out.parentUuid : null)) {
      out = { ...out, parentUuid: relinked };
    }
    if (out.type === 'user' && !out.promptId && !out.isMeta) {
      const content = out.message?.content;
      const hasToolResult =
        Array.isArray(content) && content.some((b: any) => b?.type === 'tool_result');
      const hasText = typeof content === 'string'
        ? !!content.trim()
        : Array.isArray(content)
          && content.some((b: any) => b?.type === 'text' && String(b.text || '').trim());
      const hasHuman = typeof out.humanInput?.text === 'string' && !!out.humanInput.text.trim();
      if ((hasHuman || hasText) && !hasToolResult) {
        out = { ...out, promptId: out.requestSetId || out.uuid || 'qoder-prompt' };
      }
    }
    return out;
  });
}

// ==================== JSONL → UnifiedMessages ====================

type QoderAgentLink = {
  virtualSessionId: string;
  agentId: string;
  description?: string;
  outcome: 'completed' | 'failed' | 'aborted' | 'started';
};

function numOrUndef(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function blockText(b: any): string {
  if (!b) return '';
  if (typeof b === 'string') return b;
  if (typeof b.text === 'string') return b.text;
  const content = b.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c: any) => (typeof c === 'string' ? c : (typeof c?.text === 'string' ? c.text : '')))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/**
 * 主链重建 → 合并同 message.id 的 assistant 记录 → UnifiedMessage[]
 * - tool_result user 记录不进消息流，配对到对应 tool part（callID = tool_use.id）
 * - assistant parentID 一律挂到最后一条真实 user 消息（tool_result 消息被丢弃后仍能回链）
 */
export function convertQoderRecordsToMessages(
  sessionId: string,
  records: any[],
  opts?: { fallbackCwd?: string; agentLinks?: Map<string, QoderAgentLink> },
): UnifiedMessage[] {
  const chain = reconstructClaudeMainChain(normalizeQoderRecords(records)).messages;
  // runtime-config 记录不在消息父链上（无 uuid/parentUuid），窗口时间线必须从全量记录里取
  const { points: windowPoints, fallback: fallbackWindow } = collectContextWindows(records);

  type Group = {
    messageId: string;
    uuid: string;
    createdAt: number;
    cwd?: string;
    version?: string;
    model?: string;
    stopReason?: string;
    credit?: number;
    /** 该轮上下文 token 估算（ratio × contextWindow，取组内最大） */
    contextTokens?: number;
    blocks: any[];
  };
  type UserEntry = { text: string; ts: number; cwd?: string; queued?: boolean };
  type Ordered =
    | { kind: 'user'; uuid: string }
    | { kind: 'asst'; messageId: string };

  const groups = new Map<string, Group>();
  const userEntries = new Map<string, UserEntry>();
  const ordered: Ordered[] = [];
  const toolResults = new Map<string, { content: string; ts?: number }>();

  for (const r of chain) {
    const ts = Date.parse(r.timestamp || '') || 0;
    const cwd = typeof r.cwd === 'string' && r.cwd ? r.cwd : undefined;

    if (r.type === 'user') {
      const content = r.message?.content;
      const blocks: any[] = Array.isArray(content)
        ? content
        : (typeof content === 'string' ? [{ type: 'text', text: content }] : []);
      const results = blocks.filter((b) => b?.type === 'tool_result');
      if (results.length) {
        for (const b of results) {
          if (typeof b.tool_use_id === 'string' && b.tool_use_id) {
            toolResults.set(b.tool_use_id, { content: blockText(b), ts: ts || undefined });
          }
        }
        continue; // 结果并入 tool part，不产出独立消息
      }
      const human = typeof r.humanInput?.text === 'string' ? r.humanInput.text.trim() : '';
      const text = human
        || blocks.filter((b) => b?.type === 'text').map((b) => String(b.text || '')).join('\n').trim();
      if (!text) continue; // 纯注入（无真实输入）不产出
      const uid = String(r.uuid);
      userEntries.set(uid, { text, ts, cwd, queued: r.qoderQueueOrigin === 'queued' });
      ordered.push({ kind: 'user', uuid: uid });
      continue;
    }

    if (r.type !== 'assistant') continue;
    const m = r.message || {};
    const mid = typeof m.id === 'string' && m.id ? m.id : '';
    if (!mid) continue;

    let g = groups.get(mid);
    if (!g) {
      g = {
        messageId: mid,
        uuid: String(r.uuid || mid),
        createdAt: ts,
        cwd,
        version: typeof r.version === 'string' ? r.version : undefined,
        model: typeof m.model === 'string' ? m.model : undefined,
        stopReason: m.stop_reason != null ? String(m.stop_reason) : undefined,
        credit: numOrUndef(m.usage?.credits),
        blocks: [],
      };
      groups.set(mid, g);
      ordered.push({ kind: 'asst', messageId: mid });
    } else {
      if (!g.cwd && cwd) g.cwd = cwd;
      if (!g.version && typeof r.version === 'string' && r.version) g.version = r.version;
      if (!g.model && typeof m.model === 'string' && m.model) g.model = m.model;
      if (!g.stopReason && m.stop_reason != null) g.stopReason = String(m.stop_reason);
      const credit = numOrUndef(m.usage?.credits);
      if (credit != null) g.credit = credit;
    }
    const ratio = numOrUndef(m.usage?.context_usage_ratio);
    if (ratio != null) {
      const win = windowAt(windowPoints, fallbackWindow, ts);
      if (win) {
        const ctx = Math.round(ratio * win);
        if (g.contextTokens == null || ctx > g.contextTokens) g.contextTokens = ctx;
      }
    }
    if (Array.isArray(m.content)) g.blocks.push(...m.content);
  }

  const out: UnifiedMessage[] = [];
  let lastUserId: string | undefined;

  for (const o of ordered) {
    if (o.kind === 'user') {
      const e = userEntries.get(o.uuid);
      if (!e) continue;
      out.push({
        info: {
          id: o.uuid,
          sessionID: sessionId,
          role: 'user',
          time: { created: e.ts },
          path: { cwd: e.cwd || opts?.fallbackCwd || '', root: '' },
          ...(e.queued ? { user_origin: 'queued' as const } : {}),
        } as any,
        parts: [{
          id: `${o.uuid}-p0`,
          type: 'text',
          text: e.text,
          sessionID: sessionId,
          messageID: o.uuid,
        } as any],
      });
      lastUserId = o.uuid;
      continue;
    }

    const g = groups.get(o.messageId);
    if (!g) continue;
    const parts: any[] = [];
    let idx = 0;
    for (const b of g.blocks) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) {
        // reasoning part（不是 claude 的 <thinking> text 包裹）：texts 导出/统计不应混入思考
        parts.push({
          id: `${g.uuid}-p${idx++}`,
          type: 'reasoning',
          text: b.thinking,
          sessionID: sessionId,
          messageID: g.messageId,
        });
      } else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        parts.push({
          id: `${g.uuid}-p${idx++}`,
          type: 'text',
          text: b.text,
          sessionID: sessionId,
          messageID: g.messageId,
        });
      } else if (b.type === 'tool_use' && typeof b.id === 'string' && b.id) {
        const res = toolResults.get(b.id);
        const link = opts?.agentLinks?.get(b.id);
        const toolName = String(b.name || 'unknown');
        const input = b.input && typeof b.input === 'object' ? b.input : {};
        const metadata = link
          ? {
              kind: 'agent',
              sessionId: link.virtualSessionId,
              agents: [{
                agentDir: link.agentId,
                item: link.description || undefined,
                outcome: link.outcome,
                virtualSessionId: link.virtualSessionId,
              }],
              summary: {
                completed: link.outcome === 'completed' ? 1 : 0,
                failed: link.outcome === 'failed' ? 1 : 0,
                aborted: link.outcome === 'aborted' ? 1 : 0,
                started: link.outcome === 'started' ? 1 : 0,
                total: 1,
              },
            }
          : undefined;
        parts.push({
          id: b.id,
          type: 'tool',
          tool: toolName,
          callID: b.id,
          sessionID: sessionId,
          messageID: g.messageId,
          state: {
            // 无 tool_result 视为仍在执行（进行中 session 的末条 tool_use）
            status: res ? 'completed' : 'calling',
            input,
            ...(res ? { output: res.content } : {}),
            title: (typeof input.description === 'string' && input.description) || toolName,
            time: { start: g.createdAt, ...(res?.ts ? { end: res.ts } : {}) },
            ...(metadata ? { metadata } : {}),
          },
        });
      }
    }

    const info: any = {
      id: g.uuid,
      sessionID: sessionId,
      role: 'assistant',
      parentID: lastUserId,
      time: { created: g.createdAt },
      path: { cwd: g.cwd || opts?.fallbackCwd || '', root: '' },
    };
    // 模型名是 qoder 内部别名（dfmodel / efficient）→ 映射成展示名，别名留档在会话 meta
    if (g.model) info.model = { providerID: 'qoder', modelID: qoderModelLabel(g.model) };
    if (g.stopReason) info.finish = g.stopReason;
    // 真实计费：token 恒 0，credit 是唯一有值口径（对齐 workbuddy 的 workbuddyCredit）
    if (g.credit != null) info.qoderCredit = g.credit;
    // 输入侧上下文 token 估算：usage.context_usage_ratio × 该次请求的 contextWindow
    // （源侧 input/output token 恒被置 0，ratio 是本机唯一能复原的 token 口径；输出侧无从得知）
    if (g.contextTokens != null) {
      info.tokens = {
        input: g.contextTokens,
        output: 0,
        total: g.contextTokens,
        context: { total: g.contextTokens, input: g.contextTokens, cacheRead: 0 },
      };
    }
    out.push({ info, parts });
  }

  return out;
}

/** 从 chain records 派生 session 级字段：cwd（众数）与 version（首见） */
function deriveQoderSessionFields(records: any[]): { cwd?: string; version?: string } {
  const counts = new Map<string, number>();
  let version: string | undefined;
  for (const r of records) {
    if (r?.type !== 'user' && r?.type !== 'assistant') continue;
    if (typeof r.cwd === 'string' && r.cwd) counts.set(r.cwd, (counts.get(r.cwd) || 0) + 1);
    if (!version && typeof r.version === 'string' && r.version) version = r.version;
  }
  if (counts.size === 0) return { version };
  const cwd = Array.from(counts.entries()).sort((a, b) => b[1] - a[1])[0][0];
  return { cwd, version };
}

// ==================== Edit diffs ====================

function calculateEditDiffs(messages: UnifiedMessage[]): {
  additions: number;
  deletions: number;
  filesChanged: number;
  files: string[];
} {
  let totalAdditions = 0;
  let totalDeletions = 0;
  const filesChanged = new Set<string>();

  for (const message of messages) {
    for (const part of message.parts || []) {
      if (part.type !== 'tool') continue;
      const name = (part.tool || '').toLowerCase();
      if (!['edit', 'write', 'multiedit', 'multi_edit', 'strreplace', 'applypatch'].includes(name)) continue;
      const state = typeof part.state === 'object' && part.state ? part.state : {};
      const input = (state as any).input || {};
      const metadata = (state as any).metadata || {};
      const filediff = metadata.filediff || {};

      let additions = filediff.additions || 0;
      let deletions = filediff.deletions || 0;
      const filePath =
        filediff.path
        || input.path
        || input.file_path
        || input.filePath
        || (state as any).title
        || '';

      if ((name === 'write' || name === 'edit') && !additions) {
        const content = input.content || input.new_string || input.newString;
        if (content) additions = String(content).split('\n').length;
      }
      if ((name === 'edit' || name === 'strreplace') && !deletions) {
        const old = input.old_string || input.oldString;
        if (old) deletions = String(old).split('\n').length;
      }

      totalAdditions += additions;
      totalDeletions += deletions;
      if (filePath) filesChanged.add(String(filePath));
    }
  }

  return {
    additions: totalAdditions,
    deletions: totalDeletions,
    filesChanged: filesChanged.size,
    files: Array.from(filesChanged),
  };
}

// ==================== Stats ====================

type QoderStats = {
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
  total_credits: number;
  creditsByModel: Record<string, number>;
  /** 上一轮仍在跑时发出的 user 条数（attachment.queued_command 还原） */
  queued_count?: number;
  /** 会话内最大上下文 token（ratio 估算口径，compact 前峰值） */
  max_context_tokens?: number;
  last_message_tokens?: number;
  models_used: string;
  editDiffs: { additions: number; deletions: number; filesChanged: number; files?: string[] };
  bashSignals?: BashSignals;
  textParts?: any[];
  userParts?: any[];
  avg_tps?: number;
  avg_latency_ms?: number;
  avg_prefill_tps?: number;
  assistant_tps_list?: number[];
  latency_list?: number[];
  prefill_tps_list?: number[];
};

/**
 * 统计。token 是估算口径，计费是 credits：
 * - total_input / total_tokens 来自每条消息的上下文估算（ratio × contextWindow）
 * - total_output 恒 0（源侧不记录输出 token）→ latency 有值但 tps 自动跳过
 * - max_context_tokens = 会话内最大上下文（compact 前峰值）
 * - credits 汇总进 total_credits / creditsByModel（按展示模型名归集）
 */
function getQoderSessionStats(
  messages: UnifiedMessage[],
  fallbackModel?: string,
): { stats: QoderStats; pricing: SessionPricing } {
  const stats: QoderStats = {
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
    total_credits: 0,
    creditsByModel: {},
    models_used: '',
    editDiffs: { additions: 0, deletions: 0, filesChanged: 0 },
    bashSignals: EMPTY_BASH_SIGNALS,
  };

  try {
    stats.total_messages = messages.length;
    const models = new Set<string>();
    const textParts: any[] = [];
    const timingLists = createTimingLists();
    let lastUserTime: number | null = null;
    let hasAssistantForUser = false;

    for (const um of messages) {
      const role = um.info.role;
      const created = um.info.time?.created || 0;

      if (role === 'user') {
        stats.total_user_messages++;
        lastUserTime = created || lastUserTime;
        hasAssistantForUser = false;
      } else if (role === 'assistant' && lastUserTime && !hasAssistantForUser) {
        pushAssistantTimingSample(timingLists, {
          latencyMs: created - lastUserTime,
          // token 恒 0：只留 latency；tps 需 output>0，这里天然没有
          outputTokens: 0,
        });
        hasAssistantForUser = true;
      }

      for (const part of um.parts || []) {
        if (part.type === 'tool') {
          stats.total_tool_calls++;
          const st = (part.state as any)?.status;
          if (st === 'completed') stats.total_tool_calls_success++;
          else if (st === 'failed' || st === 'error') stats.total_tool_calls_failed++;
        }
      }

      if (um.info.tokens) {
        stats.total_input += um.info.tokens.input || 0;
        stats.total_output += um.info.tokens.output || 0;
        stats.total_reasoning += um.info.tokens.reasoning || 0;
        stats.total_cache_read += um.info.tokens.cache?.read || 0;
        stats.total_cache_write += um.info.tokens.cache?.write || 0;
      }
      const credit = (um.info as any).qoderCredit;
      if (typeof credit === 'number') {
        stats.total_credits += credit;
        const creditModel = um.info.modelID || um.info.model?.modelID || 'unknown';
        stats.creditsByModel[creditModel] = (stats.creditsByModel[creditModel] || 0) + credit;
      }

      const modelKey = um.info.modelID || um.info.model?.modelID;
      if (modelKey && modelKey !== 'unknown') models.add(modelKey);

      const texts = (um.parts || [])
        .filter((p) => p.type === 'text' || p.type === 'reasoning')
        .map((p) => (p as any).text)
        .filter(Boolean);
      if (texts.length) {
        textParts.push({
          role,
          text: texts.join('\n'),
          tool: '',
          duration: 0,
          startTime: created,
          endTime: created,
          ...(role === 'user' && (um.info as any).user_origin
            ? { origin: (um.info as any).user_origin }
            : {}),
        });
      }
    }

    stats.total_tokens = stats.total_input + stats.total_cache_read + stats.total_output;
    stats.models_used = Array.from(models).join(',') || (fallbackModel || '');
    stats.editDiffs = calculateEditDiffs(messages);
    stats.bashSignals = classifyBashCommands(extractBashCommands(messages));
    const pricing = calculateSessionPricingFromUnifiedMessages(messages);
    const timingSummary = summarizeTimingLists(timingLists);

    let userParts = sanitizeUserTextParts(textParts.filter((p) => p.role === 'user'));
    userParts = userParts.filter((r, i) => {
      const { text = '' } = r;
      if (text === '[Request interrupted by user]') return false;
      if (text.startsWith('<task-notification>')) return false;
      const prevText = i > 0 ? userParts[i - 1].text : '';
      return prevText !== r.text;
    });

    return {
      stats: {
        ...stats,
        total_user_messages: userParts.length || stats.total_user_messages,
        textParts: textParts.length > 0 ? textParts : undefined,
        userParts: userParts.length > 0 ? userParts : undefined,
        queued_count: userParts.filter((p: any) => p.origin === 'queued').length || undefined,
        max_context_tokens: maxContextFromUnifiedMessages(messages) || undefined,
        last_message_tokens: buildLastTokenInfo(messages)?.total || undefined,
        ...timingSummary,
      },
      pricing,
    };
  } catch (e) {
    console.warn('[ai-coding-stats] 获取 Qoder session 统计失败:', e);
    return { stats, pricing: { usd: 0, cny: 0 } };
  }
}

// ==================== 导出 ====================

function subagentOutcome(meta: QoderSubagentMeta): QoderAgentLink['outcome'] {
  const st = (meta.status || '').toLowerCase();
  if (st === 'failed' || st === 'error') return 'failed';
  if (st === 'aborted' || st === 'cancelled' || st === 'canceled') return 'aborted';
  if (st === 'running' || st === 'started' || st === 'in_progress' || st === 'pending') return 'started';
  return 'completed';
}

/** 父 session 的 Agent tool_use id → 虚拟子 session 链接（转换时挂到 tool part metadata） */
function buildQoderAgentLinks(item: QoderSessionItem): Map<string, QoderAgentLink> {
  const map = new Map<string, QoderAgentLink>();
  for (const meta of listQoderSubagents(item)) {
    if (!meta.toolUseId) continue;
    map.set(meta.toolUseId, {
      virtualSessionId: meta.virtualSessionId,
      agentId: meta.agentId,
      description: meta.description,
      outcome: subagentOutcome(meta),
    });
  }
  return map;
}

export async function convertQoderSession(
  item: QoderSessionItem,
  preloaded?: UnifiedMessage[],
): Promise<UnifiedSessionInfo> {
  const records = readQoderJsonl(item.jsonlPath); // LRU 缓存：与预载/子 agent 索引共用
  const messages = preloaded
    || convertQoderRecordsToMessages(item.sessionId, records, {
      agentLinks: buildQoderAgentLinks(item),
    });
  const { cwd, version } = deriveQoderSessionFields(records);
  const { stats, pricing } = getQoderSessionStats(messages);
  const efforts = collectThinkingEffortsFromRecords(records);

  const session_status = checkSessionStatus(messages);
  const firstUserText = messages.find((m) => m.info.role === 'user')
    ?.parts.find((p) => p.type === 'text')?.text;
  const title = deriveQoderTitle(firstUserText, item.sessionId);

  const activity = buildActivitySpanFromUnifiedMessages(
    messages,
    item.updatedAt,
    item.createdAt,
  );

  return {
    id: item.sessionId,
    project_id: cwd || item.projectDir,
    parent_id: undefined,
    slug: item.sessionId,
    directory: cwd || '',
    title,
    source_title: title,
    version: version || 'unknown',
    time_created: new Date(activity.first_active_at_iso).getTime(),
    time_updated: new Date(activity.last_active_at_iso).getTime(),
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
    queued_count: stats.queued_count,
    last_active_at_iso: activity.last_active_at_iso,
    last_active_at: activity.last_active_at_iso,
    first_active_at_iso: activity.first_active_at_iso,
    span_days: activity.span_days,
    usage_by_day: activity.usage_by_day,
    models_used: stats.models_used,
    ...(efforts.length ? { thinking_effort: efforts.join(',') } : {}),
    session_status,
    last_message_tokens: stats.last_message_tokens,
    max_context_tokens: stats.max_context_tokens,
    lastTokenInfo: buildLastTokenInfo(messages),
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
    deliverableSignals: inferDeliverableSignals({ messages }),
    pricing,
    // token 是 ratio 估算口径（见 convertQoderRecordsToMessages）；credits 是源侧真实计费
    usage_source: 'estimate',
    // token 全 0（真实计费在 credits）→ token 侧 cost 必然不完整
    cost_is_partial: !pricing.details?.some((d) => (d.usd || 0) > 0) || undefined,
    total_credits: stats.total_credits || undefined,
    meta: {
      qoder: {
        totalCredits: stats.total_credits || 0,
        creditsByModel: stats.creditsByModel,
        modelAliases: collectModelAliases(records),
      },
    },

    source: 'qoder',
  };
}

function loadQoderSubagentMessages(
  parent: QoderSessionItem,
  meta: QoderSubagentMeta,
): UnifiedMessage[] {
  const records = readQoderJsonl(meta.jsonlPath);
  return convertQoderRecordsToMessages(
    meta.virtualSessionId,
    records,
    { fallbackCwd: undefined, agentLinks: undefined },
  );
}

export async function convertQoderSubagentSession(
  parent: QoderSessionItem,
  meta: QoderSubagentMeta,
  preloaded?: UnifiedMessage[],
): Promise<UnifiedSessionInfo> {
  const messages = preloaded || loadQoderSubagentMessages(parent, meta);
  const records = readQoderJsonl(meta.jsonlPath);
  const { cwd, version } = deriveQoderSessionFields(records);
  const efforts = collectThinkingEffortsFromRecords(records);
  const { stats, pricing } = getQoderSessionStats(messages, meta.resolvedModel);

  const outcome = subagentOutcome(meta);
  let session_status = checkSessionStatus(messages);
  if (outcome === 'failed') session_status = 'error';
  else if (outcome === 'aborted') session_status = 'aborted';
  else if (outcome === 'started') session_status = 'in-progress';

  const activity = buildActivitySpanFromUnifiedMessages(messages, meta.updatedAt, meta.createdAt);
  const title = meta.description
    ? `${meta.subagentType || 'agent'}: ${meta.description}`
    : `${meta.subagentType || 'agent'} (${meta.agentId})`;

  const parentCwd = parent.projectDir;
  return {
    id: meta.virtualSessionId,
    project_id: cwd || parentCwd,
    parent_id: meta.parentSessionId,
    spawn_group_id: meta.spawnGroupId || meta.toolUseId || undefined,
    slug: meta.virtualSessionId,
    directory: cwd || '',
    title,
    source_title: title,
    version: version || 'unknown',
    time_created: new Date(activity.first_active_at_iso).getTime(),
    time_updated: new Date(activity.last_active_at_iso).getTime(),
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
    queued_count: stats.queued_count,
    last_active_at_iso: activity.last_active_at_iso,
    last_active_at: activity.last_active_at_iso,
    first_active_at_iso: activity.first_active_at_iso,
    span_days: activity.span_days,
    usage_by_day: activity.usage_by_day,
    models_used: stats.models_used,
    ...(efforts.length ? { thinking_effort: efforts.join(',') } : {}),
    session_status,
    last_message_tokens: stats.last_message_tokens,
    max_context_tokens: stats.max_context_tokens,
    lastTokenInfo: buildLastTokenInfo(messages),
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
    deliverableSignals: inferDeliverableSignals({ messages }),
    pricing,
    // token 是 ratio 估算口径（见 convertQoderRecordsToMessages）；credits 是源侧真实计费
    usage_source: 'estimate',
    cost_is_partial: !pricing.details?.some((d) => (d.usd || 0) > 0) || undefined,
    total_credits: stats.total_credits || undefined,
    meta: {
      qoder: {
        totalCredits: stats.total_credits || 0,
        creditsByModel: stats.creditsByModel,
        modelAliases: collectModelAliases(records),
      },
    },

    source: 'qoder',
  };
}

export async function getQoderSessionDetail(
  sessionId: string,
): Promise<UnifiedSessionDetail | null> {
  const parsed = parseQoderVirtualSessionId(sessionId);

  if (parsed.agentId) {
    const parent = await getQoderSession(parsed.rootSessionId);
    if (!parent) return null;
    let meta = listQoderSubagents(parent).find((m) => m.agentId === parsed.agentId);
    if (!meta) {
      // 磁盘有 jsonl 但 meta/task 缺失：兜底
      const jsonlPath = findQoderSubagentJsonlPath(parent, parsed.agentId);
      if (!jsonlPath) return null;
      meta = {
        virtualSessionId: sessionId,
        parentSessionId: parent.sessionId,
        agentId: parsed.agentId,
        jsonlPath,
        createdAt: 0,
        updatedAt: 0,
      };
    }
    const messages = loadQoderSubagentMessages(parent, meta);
    const editDiffs = calculateEditDiffs(messages);
    const pricing = calculateSessionPricingFromUnifiedMessages(messages);
    const info = await convertQoderSubagentSession(parent, meta, messages);
    return {
      info: { ...info, pricing },
      messages,
      editDiffs,
      pricing,
    };
  }

  const item = await getQoderSession(parsed.rootSessionId);
  if (!item) return null;
  const records = readQoderJsonl(item.jsonlPath);
  const messages = convertQoderRecordsToMessages(item.sessionId, records, {
    agentLinks: buildQoderAgentLinks(item),
  });
  const editDiffs = calculateEditDiffs(messages);
  const pricing = calculateSessionPricingFromUnifiedMessages(messages);
  const info = await convertQoderSession(item, messages);

  return {
    info: { ...info, pricing },
    messages,
    editDiffs,
    pricing,
  };
}
