/**
 * Session trajectory helpers（Agent 友好 skeleton / detail 裁剪）
 * P1: turn 分组 · soft-fail 暴露
 * P2: tool-errors · export md/jsonl · 稳定 prefill/lag
 */

import { classifySoftToolError } from '../sources/tool-error-soft';
import {
  extractToolDetailsFromPart,
  formatAdvisorModel,
  resolveToolDurationMs,
  type AdvisorCallDetails,
} from '../sources/advisor-details';
import {
  createTimingLists,
  pushAssistantTimingSample,
  summarizeTimingLists,
  type TimingSummary,
} from '../lib/timing-stats';

export interface TraceBuildOptions {
  /** include tool name rows (default true) */
  includeTools?: boolean;
  /** include tool input/output previews (default false) */
  includeIo?: boolean;
  /** include reasoning preview (default false) */
  includeReasoning?: boolean;
  /** user/assistant text preview length (default 120) */
  textPreview?: number;
  /** max chars per tool input/output when includeIo (default 400) */
  maxOutputChars?: number;
  /** filter tool name (case-insensitive substring) */
  tool?: string;
  /** filter tool status (e.g. error, completed, soft) */
  status?: string;
  /** message index range [from, to) */
  from?: number;
  to?: number;
  /** cap number of steps returned */
  maxSteps?: number;
}

export interface TraceToolRow {
  name: string;
  status: string;
  callID?: string;
  /** tool 执行耗时 ms（优先取 details.durationMs，其次 state.time 差值） */
  dur_ms?: number | null;
  /** advisor 等工具的自报明细（模型/outcome/token/durationMs） */
  details?: AdvisorCallDetails;
  input_len?: number;
  output_len?: number;
  input_preview?: string;
  output_preview?: string;
  error_preview?: string;
  /** soft fail（用户中断 / rg 过大 / grok FileTooLarge 等） */
  soft?: boolean;
  soft_kind?: string;
}

/** 包级 tool-error 行（单 session 过滤） */
export interface ToolErrorRow {
  i: number;
  turn: number;
  msg_id: string;
  role: string;
  name: string;
  status: string;
  callID?: string;
  soft: boolean;
  soft_kind?: string;
  input_len?: number;
  output_len?: number;
  error_preview?: string | null;
  output_preview?: string | null;
}

export interface StepTiming {
  /** TTFT / wait before decode：decodeStart - created */
  lag_ms: number | null;
  /** decode 时长：completed - decodeStart（无 decodeStart 则为 duration） */
  decode_ms: number | null;
  prefill_tps: number | null;
  decode_tps: number | null;
}

export interface TraceStep {
  i: number;
  /** 0-based user turn（user boundary / parentID 链） */
  turn: number;
  /** 本 turn 内序号（含 user 步 = 0） */
  step_in_turn: number;
  role: string;
  id: string;
  parent_id?: string | null;
  t: number | null;
  done: number | null;
  duration_ms: number | null;
  /** 时间戳来源（仅来源显式携带时透传，用于剔除 synthetic 假耗时） */
  time_source?: 'wall' | 'synthetic';
  /** 稳定字段：TTFT / prefill / decode（跨 source 统一口径） */
  lag_ms: number | null;
  prefill_tps: number | null;
  decode_tps: number | null;
  model: string | null;
  /** thinking / reasoning effort（该 step 生效档位） */
  thinking_effort?: string | null;
  tokens: {
    input: number;
    output: number;
    /** 推理 token（独立计费/独立流式段；TPS 分子需含它） */
    reasoning: number;
    cache_read: number;
    total: number;
  } | null;
  /** 兼容：= decode_tps */
  tps: number | null;
  cost: number | null;
  parts: string[];
  text_preview: string | null;
  tools: TraceToolRow[];
  reasoning_preview?: string | null;
}

/** turn 聚合摘要 */
export interface TraceTurn {
  turn: number;
  user_i: number | null;
  user_id: string | null;
  /** 本 turn 覆盖的 message index 区间 [i_start, i_end)，可直接喂 detail --from/--to */
  i_start: number | null;
  i_end: number | null;
  step_count: number;
  tool_count: number;
  soft_tool_count: number;
  t_start: number | null;
  t_end: number | null;
  duration_ms: number | null;
  text_preview: string | null;
  tools: Record<string, number>;
}

export interface DetailShapeOptions {
  toolsOnly?: boolean;
  noReasoning?: boolean;
  maxOutputChars?: number;
  from?: number;
  to?: number;
  /** 按 message id 筛选（精确或唯一前缀；设置后忽略 from/to） */
  msgIds?: string[];
  tool?: string;
  status?: string;
}

function previewText(s: string | undefined | null, max: number): string | null {
  if (s == null || s === '') return null;
  const t = String(s).replace(/\s+/g, ' ').trim();
  if (!t) return null;
  if (t.length <= max) return t;
  return `${t.slice(0, max)}…`;
}

function lenOf(v: unknown): number {
  if (v == null) return 0;
  if (typeof v === 'string') return v.length;
  try {
    return JSON.stringify(v).length;
  } catch {
    return String(v).length;
  }
}

function asPreview(v: unknown, max: number): string | null {
  if (v == null) return null;
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return previewText(s, max);
}

function msgInfo(m: any): any {
  return m?.info || m || {};
}

function numOrNull(v: unknown): number | null {
  if (v == null) return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function msgTime(info: any): { t: number | null; done: number | null; decodeStart: number | null; decodeEnd: number | null } {
  const time = info.time || {};
  const t = time.created ?? time.start ?? info.created_at ?? null;
  const done = time.completed ?? time.end ?? null;
  const decodeStart = time.decodeStart ?? time.decode_start ?? null;
  // decode 精确终点（可选）：剔除消息尾部工具执行/等待，仅统计纯解码时段
  const decodeEnd = time.decodeEnd ?? time.decode_end ?? null;
  return {
    t: numOrNull(t),
    done: numOrNull(done),
    decodeStart: numOrNull(decodeStart),
    decodeEnd: numOrNull(decodeEnd),
  };
}

function msgTokens(info: any): TraceStep['tokens'] {
  const tok = info.tokens;
  if (!tok || typeof tok !== 'object') return null;
  const cacheRead = tok.cacheRead ?? tok.cache?.read ?? 0;
  return {
    input: tok.input ?? 0,
    output: tok.output ?? 0,
    reasoning: tok.reasoning ?? 0,
    cache_read: cacheRead ?? 0,
    total: tok.total ?? (tok.input || 0) + (tok.output || 0) + (cacheRead || 0),
  };
}

/**
 * 跨 source 统一 prefill/lag/decode 口径：
 * - lag_ms = decodeStart - created（TTFT）
 * - decode_ms = completed - decodeStart；无 decodeStart 则用 duration
 * - prefill/decode tps：优先 info.tps 对象/数字，否则 tokens/时长推算
 */
export function extractStepTiming(info: any): StepTiming & { tps: number | null } {
  // 合成时间戳无真实耗时，禁止计算 lag/decode/tps 产出假指标
  if (info?.timeSource === 'synthetic') {
    return {
      lag_ms: null,
      decode_ms: null,
      prefill_tps: null,
      decode_tps: null,
      tps: null,
    };
  }

  const { t, done, decodeStart, decodeEnd } = msgTime(info);
  const tokens = msgTokens(info);
  const input = tokens?.input ?? 0;
  // 分子含 reasoning：decode 窗口即模型输出段，reasoning 与 output 同段产出
  const outputTotal = (tokens?.output ?? 0) + (tokens?.reasoning ?? 0);

  let lag_ms: number | null = null;
  if (t != null && decodeStart != null && decodeStart >= t) {
    lag_ms = decodeStart - t;
  }

  let decode_ms: number | null = null;
  if (decodeStart != null && decodeEnd != null && decodeEnd > decodeStart) {
    // 有显式 decode 终点：decodeEnd - decodeStart（尾部工具执行等非解码耗时不计入）
    decode_ms = decodeEnd - decodeStart;
  } else if (decodeStart != null && done != null && done >= decodeStart) {
    decode_ms = done - decodeStart;
  } else if (t != null && done != null && done >= t && decodeStart == null) {
    // 无 TTFT 拆分时，整段当 decode（Grok 等）
    decode_ms = done - t;
  }

  const rawTps = info?.tps ?? info?.meta?.tps ?? null;
  let prefill_tps: number | null = null;
  let decode_tps: number | null = null;

  if (typeof rawTps === 'number' && Number.isFinite(rawTps) && rawTps > 0) {
    decode_tps = rawTps;
  } else if (rawTps && typeof rawTps === 'object') {
    const p = numOrNull((rawTps as any).prefill);
    const d = numOrNull((rawTps as any).decode);
    if (p != null && p > 0) prefill_tps = p;
    if (d != null && d > 0) decode_tps = d;
  }

  if (prefill_tps == null && lag_ms != null && lag_ms > 0 && input > 0) {
    prefill_tps = Number((input / (lag_ms / 1000)).toFixed(2));
  }
  // 整轮均分 token 不能在无显式 rawTps 时反算 decode_tps
  const isProrated = info?.tokens?.prorated === true;
  if (decode_tps == null && !isProrated && decode_ms != null && decode_ms > 0 && outputTotal > 0) {
    decode_tps = Number((outputTotal / (decode_ms / 1000)).toFixed(2));
  }

  return {
    lag_ms,
    decode_ms,
    prefill_tps,
    decode_tps,
    tps: decode_tps,
  };
}

/** 从 messages 聚合 session 级 timing（与 list 字段口径一致） */
export function summarizeSessionTimingFromMessages(
  messages: any[] | undefined | null,
): TimingSummary {
  const lists = createTimingLists();
  for (const m of Array.isArray(messages) ? messages : []) {
    const info = msgInfo(m);
    if (String(info.role || '') !== 'assistant') continue;
    const timing = extractStepTiming(info);
    const tokens = msgTokens(info);
    const { t, done } = msgTime(info);
    // 有 TTFT 时 latency=lag；无则用整段 duration（只填 decode，不造 prefill）
    const hasLag = timing.lag_ms != null && timing.lag_ms > 0;
    const fullDur = t != null && done != null && done >= t ? done - t : 0;
    const latencyMs = hasLag ? timing.lag_ms! : fullDur;
    pushAssistantTimingSample(lists, {
      latencyMs,
      // 分子与 decode 窗口同源：必须含 reasoning（opencode source 的 info.tps.decode 也是此口径）
      outputTokens: (tokens?.output ?? 0) + (tokens?.reasoning ?? 0),
      decodeDurationMs: timing.decode_ms ?? undefined,
      inputTokens: hasLag ? (tokens?.input ?? 0) : 0,
    });
  }
  return summarizeTimingLists(lists);
}

export function toolStatus(p: any): string {
  const st = p.state?.status ?? p.status ?? (typeof p.state === 'string' ? p.state : null);
  return st != null ? String(st) : '?';
}

export function toolName(p: any): string {
  return p.tool || p.name || p.toolName || p.call?.name || '?';
}

/** soft 分类：metadata 优先，否则从 error/短 output 文本推断（避免大 I/O 全量 stringify） */
export function classifyToolPartSoft(p: any): { soft: boolean; kind?: string } {
  const meta = p?.state?.metadata || p?.metadata || {};
  if (meta.errorSeverity === 'soft' || meta.soft === true) {
    return { soft: true, kind: meta.errorKind ? String(meta.errorKind) : undefined };
  }
  if (p?.errorSeverity === 'soft') {
    return { soft: true, kind: p.errorKind ? String(p.errorKind) : undefined };
  }
  const status = toolStatus(p).toLowerCase();
  const error = p.state?.error ?? p.error;
  const output = p.state?.output ?? p.output ?? p.result;
  const probeSoft = (raw: unknown) => {
    if (raw == null) return { soft: false as const };
    if (typeof raw === 'string') {
      if (raw.length > 4000) return { soft: false as const };
      return classifySoftToolError({ error: raw });
    }
    // 对象仅扫常见字段，避免 JSON.stringify 大 payload
    if (typeof raw === 'object') {
      const o = raw as Record<string, unknown>;
      return classifySoftToolError({
        error: o.error ?? o.Error ?? o.message ?? o.output,
      });
    }
    return classifySoftToolError({ error: raw });
  };

  if (status === 'error' || status === 'failed' || error != null) {
    const cls = probeSoft(error ?? output);
    if (cls.soft) return { soft: true, kind: cls.kind };
  }
  // soft demote 为 completed 时，部分 source 只在短 output 留文案
  if (status === 'completed' || status === 'success') {
    const cls = probeSoft(output);
    if (cls.soft) return { soft: true, kind: cls.kind };
  }
  return { soft: false };
}

export function matchToolFilter(
  name: string,
  status: string,
  soft: boolean,
  tool?: string,
  statusFilter?: string,
): boolean {
  if (tool && !name.toLowerCase().includes(tool.toLowerCase())) return false;
  if (!statusFilter) return true;
  const f = statusFilter.toLowerCase();
  const st = status.toLowerCase();
  if (f === 'soft') return soft;
  if (f === 'hard' || f === 'hard_error') {
    return !soft && (st.includes('error') || st.includes('fail'));
  }
  // soft demote 不当 error 命中
  if ((f === 'error' || f === 'failed' || f === 'fail') && soft) return false;
  return st.includes(f);
}

function extractTools(parts: any[], opts: TraceBuildOptions): TraceToolRow[] {
  const maxOut = opts.maxOutputChars ?? 400;
  const includeIo = !!opts.includeIo;
  const rows: TraceToolRow[] = [];
  for (const p of parts || []) {
    if (p.type !== 'tool' && !p.tool) continue;
    const name = toolName(p);
    const status = toolStatus(p);
    const softInfo = classifyToolPartSoft(p);
    if (!matchToolFilter(name, status, softInfo.soft, opts.tool, opts.status)) continue;
    const input = p.state?.input ?? p.input ?? p.args;
    const output = p.state?.output ?? p.output ?? p.result;
    const error = p.state?.error ?? p.error;
    const details = extractToolDetailsFromPart(p);
    const durMs = resolveToolDurationMs(p, details);
    const row: TraceToolRow = {
      name,
      status,
      callID: p.callID || p.callId || p.toolCallId || undefined,
      ...(durMs != null ? { dur_ms: durMs } : {}),
      ...(details ? { details } : {}),
      input_len: lenOf(input),
      output_len: lenOf(output),
    };
    if (softInfo.soft) {
      row.soft = true;
      if (softInfo.kind) row.soft_kind = softInfo.kind;
    }
    if (includeIo) {
      row.input_preview = asPreview(input, maxOut) ?? undefined;
      row.output_preview = asPreview(output, maxOut) ?? undefined;
      if (error != null) row.error_preview = asPreview(error, maxOut) ?? undefined;
    }
    rows.push(row);
  }
  return rows;
}

/**
 * 给消息序列分配 turn：
 * 1. user → 新 turn
 * 2. assistant 带 parentID → 挂到对应用户 turn（否则当前 turn）
 * 3. 无 user 时 turn=0
 */
export function buildTurnIndex(messages: any[]): {
  turnOf: number[];
  stepInTurnOf: number[];
  parentOf: Array<string | null>;
} {
  const turnOf: number[] = [];
  const stepInTurnOf: number[] = [];
  const parentOf: Array<string | null> = [];
  const idToTurn = new Map<string, number>();
  let turn = -1;
  let stepInTurn = 0;

  for (let i = 0; i < messages.length; i++) {
    const info = msgInfo(messages[i]);
    const role = String(info.role || '?');
    const id = info.id != null ? String(info.id) : '';
    const parentID = info.parentID ?? info.parent_id ?? null;
    const parentStr = parentID != null ? String(parentID) : null;

    if (role === 'user') {
      turn += 1;
      stepInTurn = 0;
      if (id) idToTurn.set(id, turn);
    } else if (parentStr && idToTurn.has(parentStr)) {
      turn = idToTurn.get(parentStr)!;
      // 同 turn 内序号递增：找本 turn 已有最大 step
      let maxStep = -1;
      for (let j = 0; j < i; j++) {
        if (turnOf[j] === turn) maxStep = Math.max(maxStep, stepInTurnOf[j]);
      }
      stepInTurn = maxStep + 1;
    } else {
      if (turn < 0) {
        turn = 0;
        stepInTurn = 0; // 无 user 时首条 assistant 也是 step 0
      } else {
        stepInTurn += 1;
      }
    }

    if (id && role === 'user') idToTurn.set(id, turn);
    // assistant 也可作后续 parent（少见），登记便于链式
    if (id && !idToTurn.has(id)) idToTurn.set(id, turn);

    turnOf.push(turn);
    stepInTurnOf.push(stepInTurn);
    parentOf.push(parentStr);
  }

  return { turnOf, stepInTurnOf, parentOf };
}

/**
 * Build compact trajectory steps from unified detail messages.
 */
export function buildTraceSteps(messages: any[] | undefined | null, opts: TraceBuildOptions = {}): TraceStep[] {
  const list = Array.isArray(messages) ? messages : [];
  const from = opts.from ?? 0;
  const to = opts.to ?? list.length;
  const textPreview = opts.textPreview ?? 120;
  const includeTools = opts.includeTools !== false;
  const includeReasoning = !!opts.includeReasoning;
  const sliced = list.slice(from, to);
  const { turnOf, stepInTurnOf, parentOf } = buildTurnIndex(list);
  const steps: TraceStep[] = [];

  for (let idx = 0; idx < sliced.length; idx++) {
    const absIdx = from + idx;
    const m = sliced[idx];
    const info = msgInfo(m);
    const parts: any[] = m.parts || [];
    const tools = includeTools ? extractTools(parts, opts) : [];

    // if tool/status filter set, drop messages with no matching tools (unless user msg)
    const role = info.role || '?';
    if ((opts.tool || opts.status) && role !== 'user' && tools.length === 0) {
      const anyTool = parts.some((p) => p.type === 'tool' || p.tool);
      if (anyTool) continue;
      if (opts.tool || opts.status) continue;
    }

    const { t, done } = msgTime(info);
    const timing = extractStepTiming(info);
    const textParts = parts.filter((p) => p.type === 'text').map((p) => p.text || '').join('\n');
    const reasoningParts = parts
      .filter((p) => p.type === 'reasoning' || p.type === 'thinking')
      .map((p) => p.text || '')
      .join('\n');

    const step: TraceStep = {
      i: absIdx,
      turn: turnOf[absIdx] ?? 0,
      step_in_turn: stepInTurnOf[absIdx] ?? 0,
      role,
      id: String(info.id || ''),
      parent_id: parentOf[absIdx] ?? null,
      t,
      done,
      duration_ms: info.timeSource === 'synthetic'
        ? null
        : (t != null && done != null && done >= t ? done - t : null),
      ...(info.timeSource === 'synthetic' || info.timeSource === 'wall'
        ? { time_source: info.timeSource }
        : {}),
      lag_ms: timing.lag_ms,
      prefill_tps: timing.prefill_tps,
      decode_tps: timing.decode_tps,
      model: info.model?.modelID || info.modelID || null,
      ...(info.thinkingEffort ? { thinking_effort: info.thinkingEffort } : {}),
      tokens: msgTokens(info),
      tps: timing.tps,
      cost: info.cost ?? info.costUSD ?? null,
      parts: parts.map((p) => p.type || '?'),
      text_preview: previewText(textParts, textPreview),
      tools,
    };
    if (includeReasoning) {
      step.reasoning_preview = previewText(reasoningParts, textPreview);
    }
    steps.push(step);
    if (opts.maxSteps != null && steps.length >= opts.maxSteps) break;
  }

  return steps;
}

/** Summarize tools across steps */
export function summarizeTraceTools(steps: TraceStep[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of steps) {
    for (const t of s.tools) {
      out[t.name] = (out[t.name] || 0) + 1;
    }
  }
  return out;
}

/** 按 turn 聚合 skeleton */
export function summarizeTraceTurns(steps: TraceStep[]): TraceTurn[] {
  const byTurn = new Map<number, TraceStep[]>();
  for (const s of steps) {
    const list = byTurn.get(s.turn) || [];
    list.push(s);
    byTurn.set(s.turn, list);
  }
  const turns: TraceTurn[] = [];
  for (const turn of Array.from(byTurn.keys()).sort((a, b) => a - b)) {
    const list = byTurn.get(turn)!;
    const user = list.find((s) => s.role === 'user');
    const tools: Record<string, number> = {};
    let tool_count = 0;
    let soft_tool_count = 0;
    let t_start: number | null = null;
    let t_end: number | null = null;
    const assistants = list.filter((s) => s.role !== 'user');
    const realAssistants = assistants.filter((s) => s.time_source !== 'synthetic');
    // 除 user 外存在真实时间步时，优先只用非 synthetic 步的时间戳；否则不拿 +1ms 合成出假时长
    if (realAssistants.length > 0) {
      for (const s of list) {
        if (s.time_source === 'synthetic') continue;
        if (s.t != null) t_start = t_start == null ? s.t : Math.min(t_start, s.t);
        const endCand = s.done ?? s.t;
        if (endCand != null) t_end = t_end == null ? endCand : Math.max(t_end, endCand);
      }
    } else if (user) {
      t_start = user.t;
      t_end = user.done ?? user.t;
    }

    for (const s of list) {
      for (const t of s.tools) {
        tools[t.name] = (tools[t.name] || 0) + 1;
        tool_count += 1;
        if (t.soft) soft_tool_count += 1;
      }
    }
    const allSyntheticTurn =
      (assistants.length > 0 && realAssistants.length === 0)
      || (assistants.length === 0 && user?.time_source === 'synthetic');
    turns.push({
      turn,
      user_i: user?.i ?? null,
      user_id: user?.id ?? null,
      i_start: list.length ? list[0].i : null,
      i_end: list.length ? list[list.length - 1].i + 1 : null,
      step_count: list.length,
      tool_count,
      soft_tool_count,
      t_start,
      t_end,
      duration_ms: !allSyntheticTurn && t_start != null && t_end != null && t_end >= t_start
        ? t_end - t_start
        : null,
      text_preview: user?.text_preview ?? list[0]?.text_preview ?? null,
      tools,
    });
  }
  return turns;
}

function truncateDeep(v: unknown, max: number): unknown {
  if (v == null) return v;
  if (typeof v === 'string') {
    return v.length <= max ? v : `${v.slice(0, max)}…`;
  }
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  if (Array.isArray(v)) return v.map((x) => truncateDeep(x, max));
  if (typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      o[k] = truncateDeep(val, max);
    }
    return o;
  }
  return v;
}

function shapePart(p: any, opts: DetailShapeOptions): any | null {
  const type = p.type || '?';
  if (opts.noReasoning && (type === 'reasoning' || type === 'thinking')) return null;
  if (opts.toolsOnly && type !== 'tool' && !p.tool) {
    // keep step markers lightly for opencode structure
    if (type === 'step-start' || type === 'step-finish') return { type, id: p.id };
    return null;
  }
  if (type === 'tool' || p.tool) {
    const name = toolName(p);
    const status = toolStatus(p);
    const softInfo = classifyToolPartSoft(p);
    if (!matchToolFilter(name, status, softInfo.soft, opts.tool, opts.status)) return null;
    const max = opts.maxOutputChars;
    let next = p;
    if (max != null) {
      next = { ...p };
      if (next.state && typeof next.state === 'object') {
        next.state = { ...next.state };
        if (next.state.input != null) next.state.input = truncateDeep(next.state.input, max);
        if (next.state.output != null) next.state.output = truncateDeep(next.state.output, max);
        if (next.state.error != null) next.state.error = truncateDeep(next.state.error, max);
      }
      if (next.input != null) next.input = truncateDeep(next.input, max);
      if (next.output != null) next.output = truncateDeep(next.output, max);
      if (next.args != null) next.args = truncateDeep(next.args, max);
      if (typeof next.text === 'string' && next.text.length > max) {
        next.text = `${next.text.slice(0, max)}…`;
      }
    }
    // 保证 soft 分类在 part 上可见（即使 source 未写 metadata）
    if (softInfo.soft) {
      next = { ...next };
      const state = next.state && typeof next.state === 'object' ? { ...next.state } : {};
      const metadata = { ...(state.metadata || {}), errorSeverity: 'soft', errorKind: softInfo.kind };
      next.state = { ...state, metadata };
    }
    return next;
  }
  if (opts.maxOutputChars != null && typeof p.text === 'string' && p.text.length > opts.maxOutputChars) {
    return { ...p, text: `${p.text.slice(0, opts.maxOutputChars)}…` };
  }
  return p;
}

/**
 * Shape detail messages for agent context limits.
 * msgIds（精确或前缀）优先于 from/to：命中指定消息单独展开。
 */
export function shapeDetailMessages(messages: any[] | undefined | null, opts: DetailShapeOptions = {}): any[] {
  const list = Array.isArray(messages) ? messages : [];
  let pool: any[];
  if (opts.msgIds?.length) {
    const tokens = opts.msgIds.filter(Boolean);
    pool = list.filter((m) => {
      const id = String(msgInfo(m).id || '');
      return id && tokens.some((t) => id === t || id.startsWith(t));
    });
  } else {
    const from = opts.from ?? 0;
    const to = opts.to ?? list.length;
    pool = list.slice(from, to);
  }
  const out: any[] = [];
  for (const m of pool) {
    const parts = (m.parts || [])
      .map((p: any) => shapePart(p, opts))
      .filter((p: any) => p != null);
    if (opts.toolsOnly && parts.every((p: any) => p.type !== 'tool' && !p.tool)) {
      const role = msgInfo(m).role;
      if (role !== 'user') continue;
    }
    if ((opts.tool || opts.status) && !parts.some((p: any) => p.type === 'tool' || p.tool)) {
      const role = msgInfo(m).role;
      if (role !== 'user') continue;
    }
    out.push({ ...m, parts });
  }
  return out;
}

export interface CollectToolErrorsOptions {
  tool?: string;
  /** soft | hard | error | failed | completed… 默认：soft 或 error/fail */
  status?: string;
  includeIo?: boolean;
  maxOutputChars?: number;
  from?: number;
  to?: number;
}

/**
 * 包级 tool-error 过滤：单 session 内错误/soft 工具行（默认仅异常态）
 */
export function collectToolErrors(
  messages: any[] | undefined | null,
  opts: CollectToolErrorsOptions = {},
): ToolErrorRow[] {
  const list = Array.isArray(messages) ? messages : [];
  const from = opts.from ?? 0;
  const to = opts.to ?? list.length;
  const maxOut = opts.maxOutputChars ?? 400;
  const includeIo = !!opts.includeIo;
  const statusFilter = opts.status;
  const { turnOf } = buildTurnIndex(list);
  const rows: ToolErrorRow[] = [];

  for (let absIdx = from; absIdx < Math.min(to, list.length); absIdx++) {
    const m = list[absIdx];
    const info = msgInfo(m);
    const parts: any[] = m.parts || [];
    for (const p of parts) {
      if (p.type !== 'tool' && !p.tool) continue;
      const name = toolName(p);
      const status = toolStatus(p);
      const softInfo = classifyToolPartSoft(p);
      const st = status.toLowerCase();
      const isErrorish = softInfo.soft
        || st.includes('error')
        || st.includes('fail')
        || p.state?.error != null
        || p.error != null;

      // 默认：只收异常；显式 status 时走 matchToolFilter
      if (statusFilter) {
        if (!matchToolFilter(name, status, softInfo.soft, opts.tool, statusFilter)) continue;
      } else {
        if (opts.tool && !name.toLowerCase().includes(opts.tool.toLowerCase())) continue;
        if (!isErrorish) continue;
      }

      const input = p.state?.input ?? p.input ?? p.args;
      const output = p.state?.output ?? p.output ?? p.result;
      const error = p.state?.error ?? p.error;
      const row: ToolErrorRow = {
        i: absIdx,
        turn: turnOf[absIdx] ?? 0,
        msg_id: String(info.id || ''),
        role: String(info.role || '?'),
        name,
        status,
        callID: p.callID || p.callId || p.toolCallId || undefined,
        soft: !!softInfo.soft,
        soft_kind: softInfo.kind,
        input_len: lenOf(input),
        output_len: lenOf(output),
      };
      if (includeIo) {
        row.error_preview = asPreview(error, maxOut);
        row.output_preview = asPreview(output, maxOut);
      } else if (error != null) {
        row.error_preview = asPreview(error, Math.min(maxOut, 200));
      }
      rows.push(row);
    }
  }
  return rows;
}

export interface TraceExportMeta {
  source?: string;
  id?: string;
  title?: string | null;
  parent_id?: string | null;
  step_count?: number;
  message_count?: number;
  tool_summary?: Record<string, number>;
  turns?: TraceTurn[];
  editDiffs?: unknown;
  options?: Record<string, unknown>;
  timing?: TimingSummary | null;
}

/** 导出 Markdown 轨迹（可读、适合 Agent / 人审） */
export function formatTraceMarkdown(
  steps: TraceStep[],
  meta: TraceExportMeta = {},
): string {
  const lines: string[] = [];
  const title = meta.title || meta.id || 'session';
  lines.push(`# Trace: ${title}`);
  lines.push('');
  if (meta.source || meta.id) {
    lines.push(`- **source**: \`${meta.source ?? '?'}\` · **id**: \`${meta.id ?? '?'}\``);
  }
  if (meta.parent_id) lines.push(`- **parent_id**: \`${meta.parent_id}\``);
  lines.push(
    `- **steps**: ${meta.step_count ?? steps.length}`
    + (meta.message_count != null ? ` / messages ${meta.message_count}` : ''),
  );
  if (meta.timing) {
    const t = meta.timing;
    const bits = [
      t.avg_latency_ms != null ? `avg_lag=${t.avg_latency_ms}ms` : null,
      t.avg_prefill_tps != null ? `prefill=${t.avg_prefill_tps}` : null,
      t.avg_tps != null ? `decode=${t.avg_tps}` : null,
    ].filter(Boolean);
    if (bits.length) lines.push(`- **timing**: ${bits.join(' · ')}`);
  }
  if (meta.tool_summary && Object.keys(meta.tool_summary).length) {
    const ts = Object.entries(meta.tool_summary)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k}×${v}`)
      .join(', ');
    lines.push(`- **tools**: ${ts}`);
  }
  lines.push('');

  const turns = meta.turns ?? summarizeTraceTurns(steps);
  if (turns.length) {
    lines.push('## Turns');
    lines.push('');
    for (const tr of turns) {
      const dur = tr.duration_ms != null ? ` · ${tr.duration_ms}ms` : '';
      const soft = tr.soft_tool_count ? ` · soft=${tr.soft_tool_count}` : '';
      lines.push(
        `### Turn ${tr.turn} (${tr.step_count} steps · ${tr.tool_count} tools${soft}${dur})`,
      );
      if (tr.text_preview) lines.push(`- user: ${tr.text_preview}`);
      if (Object.keys(tr.tools).length) {
        lines.push(
          `- tools: ${Object.entries(tr.tools).map(([k, v]) => `${k}×${v}`).join(', ')}`,
        );
      }
      lines.push('');
    }
  }

  lines.push('## Steps');
  lines.push('');
  lines.push('| i | turn | role | model | effort | lag_ms | decode_tps | tools | ms | preview |');
  lines.push('|---|------|------|-------|--------|--------|------------|-------|----|---------|');
  for (const s of steps) {
    const tools = s.tools.length
      ? s.tools.map((t) => {
        const mark = t.soft ? '~' : /error|fail/i.test(t.status) ? '!' : '';
        if (t.details) {
          const bits = [
            formatAdvisorModel(t.details),
            t.details.outcome,
            t.dur_ms != null ? `${t.dur_ms}ms` : null,
          ].filter(Boolean);
          return `${mark}${t.name}:${t.status}${bits.length ? `(${bits.join('/')})` : ''}`;
        }
        return `${mark}${t.name}:${t.status}`;
      }).join(', ')
      : '—';
    const preview = (s.text_preview || '').replace(/\|/g, '\\|').slice(0, 80) || '—';
    lines.push(
      `| ${s.i} | ${s.turn} | ${s.role} | ${s.model ?? '—'} | ${s.thinking_effort ?? '—'} | ${s.lag_ms ?? '—'} | ${s.decode_tps ?? s.tps ?? '—'} | ${tools} | ${s.duration_ms ?? '—'} | ${preview} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

/** 逐步 JSONL 字符串（末尾无多余空行） */
export function formatTraceJsonl(steps: TraceStep[]): string {
  return steps.map((s) => JSON.stringify(s)).join('\n') + (steps.length ? '\n' : '');
}

export type TraceExportFormat = 'json' | 'jsonl' | 'md';

/** 从路径扩展名推断格式 */
export function inferTraceFormat(path: string | undefined | null, fallback: TraceExportFormat = 'json'): TraceExportFormat {
  if (!path) return fallback;
  const lower = path.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'md';
  if (lower.endsWith('.jsonl') || lower.endsWith('.ndjson')) return 'jsonl';
  if (lower.endsWith('.json')) return 'json';
  return fallback;
}
