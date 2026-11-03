/**
 * 豆包 Desktop coding agent → OpenCode 统一协议转换
 *
 * 数据源 (doubao-code.ts):
 * - assignment.md: 每个 turn 的需求 + ISO 时间戳 → 消息时间锚点 / 标题
 * - trajectory.jsonl: OpenAI 格式 role/content/tool_calls/tool_call_id → user/assistant/tool part
 * - coding/snapshot/*.json: execution 起止 + 文件变更 → editDiffs
 *
 * 已知缺失: token / 模型 / 逐条消息时间 (豆包不上报), 故 tokens 全 0、models_used 留空
 */

import {
  getDoubaoSessionRef,
  listDoubaoSessionRefs,
  readDoubaoSnapshots,
  readDoubaoTrajectory,
  type DoubaoSessionRef,
  type DoubaoTrajectoryLine,
  type DoubaoAgentRef,
} from './doubao-code';
import { checkSessionStatus } from './opencode';
import { calculateSessionPricingFromUnifiedMessages, type SessionPricing } from '../pricing';
import type { UnifiedSessionInfo, UnifiedSessionDetail, UnifiedMessage } from './types';
import { classifyBashCommands, extractBashCommands } from './bash-signals';
import { inferDeliverableSignals } from './deliverable-signals';
import { withConcurrencyLimit } from './utils';

const PROJECT_NAME = 'doubao-agent-mode';

/** 首条需求 → 标题 (压缩空白, 截 80 字) */
function titleFromTurns(ref: DoubaoSessionRef): string {
  const first = ref.turns.find((t) => t.text.trim());
  const text = (first?.text || '').replace(/\s+/g, ' ').trim();
  return text.slice(0, 80) || `doubao ${ref.sessionId}`;
}

/** 把 trajectory 的 user 消息与 assignment turn 对齐时间 (从末尾尽量对齐, 再内容校验) */
function alignTurnTimes(lines: DoubaoTurnLine[], ref: DoubaoSessionRef): number[] {
  const turnTimes = ref.turns.map((t) => t.at).filter((t) => t > 0);
  const userIdxs = lines.map((l, i) => (l.role === 'user' ? i : -1)).filter((i) => i >= 0);
  const times: number[] = Array.from({ length: lines.length }, () => 0);

  // 从后往前: 最后一个 user 消息对应最后一个 turn (尾部对齐最稳)
  let turnPtr = turnTimes.length - 1;
  for (let k = userIdxs.length - 1; k >= 0 && turnPtr >= 0; k--) {
    const content = (lines[userIdxs[k]].content || '').replace(/\s+/g, '');
    const matched = ref.turns.findIndex((t) => {
      const probe = t.text.replace(/\s+/g, '').slice(0, 20);
      return probe.length >= 4 && content.includes(probe);
    });
    if (matched >= 0) {
      times[userIdxs[k]] = ref.turns[matched].at;
      turnPtr = Math.min(turnPtr, matched) - 1;
    } else {
      times[userIdxs[k]] = turnTimes[turnPtr];
      turnPtr--;
    }
  }
  // 未匹配到的 user 消息: 用最早 turn 时间兜底
  const fallback = turnTimes[0] || ref.createdAt;
  for (const i of userIdxs) if (!times[i]) times[i] = fallback;

  // 轮内消息在 [当前 user 时间, 下一个 user 时间) 均分, 保证 tool start < end
  const userIdx = userIdxs;
  for (let k = 0; k < userIdx.length; k++) {
    const i0 = userIdx[k];
    const i1 = userIdx[k + 1] ?? lines.length;
    const t0 = times[i0];
    const nextStart = userIdx[k + 1] != null ? times[userIdx[k + 1]] : 0;
    const t1 = nextStart > t0 ? nextStart : t0 + (i1 - i0) * 2000;
    for (let i = i0; i < i1; i++) {
      times[i] = t0 + Math.floor(((t1 - t0) * (i - i0)) / Math.max(1, i1 - i0));
    }
  }
  for (let i = 0; i < lines.length; i++) {
    if (times[i]) continue;
    times[i] = fallback;
  }
  return times;
}

type DoubaoTurnLine = DoubaoTrajectoryLine & { role: 'user' | 'assistant' | 'tool' };

/** trajectory → 统一 messages */
export function convertDoubaoTrajectoryToMessages(
  sessionId: string,
  lines: DoubaoTrajectoryLine[],
  ref: DoubaoSessionRef,
): UnifiedMessage[] {
  const rows = lines as DoubaoTurnLine[];
  const times = alignTurnTimes(rows, ref);
  const out: UnifiedMessage[] = [];
  const pending = new Map<string, { msgIdx: number; partIdx: number; start: number }>();
  let lastUserId: string | undefined;
  let seq = 0;

  for (let i = 0; i < rows.length; i++) {
    const line = rows[i];
    const t = times[i] || ref.createdAt;
    const mid = `doubao-${line.role}-${seq++}`;

    if (line.role === 'user') {
      const text = String(line.content ?? '').trim();
      const parts: any[] = text
        ? [{ id: `${mid}-t0`, type: 'text', text, sessionID: sessionId, messageID: mid }]
        : [];
      out.push({
        info: {
          id: mid,
          sessionID: sessionId,
          role: 'user',
          time: { created: t },
          path: { cwd: ref.sessionDir, root: '' },
        } as any,
        parts,
      });
      lastUserId = mid;
      continue;
    }

    if (line.role === 'assistant') {
      const text = String(line.content ?? '').trim();
      const parts: any[] = [];
      if (text) parts.push({ id: `${mid}-t0`, type: 'text', text, sessionID: sessionId, messageID: mid });
      for (const tc of line.tool_calls || []) {
        const callId = String(tc?.id || '');
        const name = String(tc?.function?.name || 'tool');
        const args = tc?.function?.arguments;
        const part = {
          id: `${mid}-p${parts.length}`,
          type: 'tool',
          sessionID: sessionId,
          messageID: mid,
          callID: callId,
          tool: name,
          state: {
            status: 'running',
            input: typeof args === 'string' ? safeJson(args) : (args || {}),
            time: { start: t },
          },
        };
        parts.push(part);
        if (callId) pending.set(callId, { msgIdx: out.length, partIdx: parts.length - 1, start: t });
      }
      out.push({
        info: {
          id: mid,
          sessionID: sessionId,
          role: 'assistant',
          parentID: lastUserId,
          time: { created: t, completed: t },
          path: { cwd: ref.sessionDir, root: '' },
          finish: 'stop',
        } as any,
        parts,
      });
      continue;
    }

    // tool 结果回填到对应 tool part
    const callId = String(line.tool_call_id || '');
    const target = callId ? pending.get(callId) : undefined;
    if (target) {
      const msg = out[target.msgIdx] as any;
      const part = msg?.parts?.[target.partIdx];
      if (part) {
        const output = String(line.content ?? '');
        part.state.status = /exited with code (?!0)/.test(output) || /^\s*Error/.test(output) ? 'error' : 'completed';
        part.state.output = output;
        part.state.time = { start: target.start, end: t };
      }
      pending.delete(callId);
    }
  }
  // 悬空 tool → 仍在执行
  for (const p of pending.values()) {
    const part = (out[p.msgIdx] as any)?.parts?.[p.partIdx];
    if (part) part.state.status = 'running';
  }
  return out;
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return { raw: s };
  }
}

/** 从 messages 汇总计数 (豆包无 usage, token 恒 0) */
function collectStats(messages: UnifiedMessage[]) {
  let userCount = 0;
  let toolCalls = 0;
  let toolOk = 0;
  let toolFail = 0;
  let lastText = '';
  const textParts: any[] = [];
  const userParts: any[] = [];
  for (const m of messages) {
    const role = m.info.role;
    if (role === 'user') userCount++;
    for (const p of (m.parts || []) as any[]) {
      if (p?.type === 'text' && p.text) {
        if (role === 'assistant') textParts.push({ messageID: m.info.id, text: p.text, time: m.info.time?.created });
        if (role === 'user') userParts.push({ messageID: m.info.id, text: p.text, time: m.info.time?.created });
        lastText = p.text;
      }
      if (p?.type === 'tool') {
        toolCalls++;
        const st = typeof p.state === 'object' ? p.state?.status : p.state;
        if (st === 'completed') toolOk++;
        else if (st === 'error' || st === 'failed') toolFail++;
      }
    }
  }
  return { userCount, toolCalls, toolOk, toolFail, lastText, textParts, userParts };
}

/** 由 tool 调用或 execution 快照算文件变更 */
function collectEditDiffs(
  messages: UnifiedMessage[],
  snapshotFiles: Array<{ absolutePath: string; addedLines?: number; deletedLines?: number }>,
) {
  if (snapshotFiles.length) {
    const files = [...new Set(snapshotFiles.map((f) => f.absolutePath).filter(Boolean))];
    return {
      additions: snapshotFiles.reduce((s, f) => s + (f.addedLines || 0), 0),
      deletions: snapshotFiles.reduce((s, f) => s + (f.deletedLines || 0), 0),
      filesChanged: files.length,
      files,
    };
  }
  const files = new Set<string>();
  let additions = 0;
  let deletions = 0;
  for (const m of messages) {
    for (const p of (m.parts || []) as any[]) {
      if (p?.type !== 'tool') continue;
      const name = String(p.tool || '');
      if (!/^(Write|Edit|MultiEdit|NotebookEdit)$/i.test(name)) continue;
      const fp = p.state?.input?.file_path || p.state?.input?.path || p.state?.input?.absolute_path;
      if (typeof fp === 'string' && fp) files.add(fp);
      additions += Number(p.state?.input?.addedLines) || 0;
    }
  }
  return { additions, deletions, filesChanged: files.size, files: [...files] };
}

/** session ref → 列表项 */
export async function convertDoubaoSession(ref: DoubaoSessionRef): Promise<UnifiedSessionInfo> {
  const main = ref.agents.find((a) => a.role === 'main') || ref.agents[0];
  const lines = main ? readDoubaoTrajectory(main.trajectoryPath) : [];
  const messages = convertDoubaoTrajectoryToMessages(ref.sessionId, lines, ref);
  const stats = collectStats(messages);
  const snapshots = readDoubaoSnapshots(ref.sessionId);
  const snapFiles = snapshots.flatMap((s) => s.files);
  const editDiffs = collectEditDiffs(messages, snapFiles);
  const pricing: SessionPricing = calculateSessionPricingFromUnifiedMessages(messages);
  const title = titleFromTurns(ref);

  const firstMs = messages.length ? Number(messages[0].info.time?.created) || ref.createdAt : ref.createdAt;
  const lastMsg = messages.length ? messages[messages.length - 1] : undefined;
  const lastMs = lastMsg ? Number(lastMsg.info.time?.created) || ref.updatedAt : ref.updatedAt;
  const spanDays = Math.floor((lastMs - firstMs) / 86_400_000) + 1;

  return {
    id: ref.sessionId,
    project_id: PROJECT_NAME,
    slug: ref.sessionId,
    directory: ref.sessionDir,
    title,
    source_title: title,
    version: 'doubao-agent',
    time_created: ref.createdAt,
    time_updated: ref.updatedAt,
    project_name: PROJECT_NAME,
    project_worktree: ref.sessionDir,
    total_messages: messages.length,
    total_user_messages: stats.userCount,
    total_tool_calls: stats.toolCalls,
    total_tool_calls_success: stats.toolOk,
    total_tool_calls_failed: stats.toolFail,
    total_tokens: 0,
    total_input: 0,
    total_output: 0,
    first_active_at_iso: new Date(firstMs).toISOString(),
    last_active_at_iso: new Date(lastMs).toISOString(),
    last_active_at: new Date(lastMs).toISOString(),
    span_days: Math.max(1, spanDays),
    models_used: '',
    session_status: mapStatus(messages),
    textParts: stats.textParts,
    userParts: stats.userParts,
    last_message: stats.lastText,
    editDiffs,
    bashSignals: classifyBashCommands(extractBashCommands(messages)),
    deliverableSignals: inferDeliverableSignals({ messages }),
    pricing,
    // 豆包不提供 usage: 成本恒 0, 标记为 partial 避免被当成真实 0 成本
    cost_is_partial: true,
    usage_source: 'real',
    source: 'doubao',
    meta: { agents: ref.agents.map((a: DoubaoAgentRef) => ({ agentId: a.agentId, role: a.role })) },
  };
}

function mapStatus(messages: UnifiedMessage[]): UnifiedSessionInfo['session_status'] {
  if (!messages.length) return 'unknown';
  const last = messages[messages.length - 1] as any;
  if (last.info?.role === 'user') return 'in-progress';
  const pendingTool = (last.parts || []).some((p: any) => p?.type === 'tool' && p.state?.status === 'running');
  if (pendingTool) return 'in-progress';
  const st = checkSessionStatus(messages as any);
  return (st as UnifiedSessionInfo['session_status']) ?? 'done';
}

/** 列表 (含 subagent 展开: 非 main agent 作为虚拟子 session) */
export async function listDoubaoSessionsForListing(): Promise<UnifiedSessionInfo[]> {
  const refs = listDoubaoSessionRefs();
  const expanded = await withConcurrencyLimit(refs, expandDoubaoRef, 3);
  return expanded.flat();
}

/** 按 id 取 ref (兼容 <sessionId>:<agentId> 的子 session id) */
export function getDoubaoSessionRefsByIds(ids: string[]): DoubaoSessionRef[] {
  const out: DoubaoSessionRef[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    const convId = id.split(':')[0];
    if (seen.has(convId)) continue;
    seen.add(convId);
    const ref = getDoubaoSessionRef(convId);
    if (ref) out.push(ref);
  }
  return out;
}

/** 主 session + subagent 虚拟 session 展平 (全量与增量路径共用) */
async function expandDoubaoRef(ref: DoubaoSessionRef): Promise<UnifiedSessionInfo[]> {
  const items = [await convertDoubaoSession(ref)];
  for (const agent of ref.agents.filter((a) => a.role === 'sub')) {
    items.push(await convertDoubaoSubagentSession(ref, agent));
  }
  return items;
}

/** subagent 虚拟 session (AGENTS 风格: parent_id 指向主 session) */
export async function convertDoubaoSubagentSession(
  ref: DoubaoSessionRef,
  agent: DoubaoAgentRef,
): Promise<UnifiedSessionInfo> {
  const pseudo: DoubaoSessionRef = { ...ref, agents: [agent] };
  const info = await convertDoubaoSession(pseudo);
  const id = `${ref.sessionId}:${agent.agentId}`;
  return {
    ...info,
    id,
    slug: id,
    parent_id: ref.sessionId,
    title: `${info.title} · ${agent.agentId}`,
    source_title: info.title,
    meta: { ...info.meta, subagent: agent.agentId },
  };
}

/** session 详情 (live 读取) */
export async function getDoubaoSessionDetail(sessionId: string): Promise<UnifiedSessionDetail | null> {
  // 子 session id 形如 <conversationId>:<agentId>
  const [convId, agentId] = sessionId.split(':');
  const ref = getDoubaoSessionRef(convId);
  if (!ref) return null;
  const agent = agentId ? ref.agents.find((a) => a.agentId === agentId) : ref.agents.find((a) => a.role === 'main') || ref.agents[0];
  if (!agent) return null;
  const lines = readDoubaoTrajectory(agent.trajectoryPath);
  const messages = convertDoubaoTrajectoryToMessages(sessionId, lines, ref);
  const info = agentId ? await convertDoubaoSubagentSession(ref, agent) : await convertDoubaoSession(ref);
  const pricing = info.pricing || calculateSessionPricingFromUnifiedMessages(messages);
  return {
    info: { ...info, id: sessionId, pricing },
    messages,
    editDiffs: info.editDiffs || { additions: 0, deletions: 0, filesChanged: 0 },
    pricing,
  };
}
