/**
 * 会话执行时长: 按 user prompt 切轮, 每轮从该条 prompt 到本轮最后一条活动.
 * 两轮之间「已经做完、等下一条指令」的空档不算.
 * insert / queued 不另起一轮 (还在上一轮里).
 * idle 把本轮封口: 之后的 compaction / 活动另起一段, 不再把空等补进来.
 */

export interface ActiveSpanEvent {
  role: string;
  start: number;
  end?: number;
  origin?: string;
}

export interface ActiveDurationOpts {
  /** 进行中: 最后一条活动还新鲜时, 把当前轮补到 now */
  inProgress?: boolean;
  now?: number;
}

/** 超过这个间隔还没新活动, 视为已在等用户, 不再把空等补进当前轮 */
const ACTIVE_TAIL_MS = 15 * 60 * 1000;

function eventEnd(start: number, end?: number): number {
  if (typeof end === 'number' && Number.isFinite(end) && end > start) return end;
  return start;
}

function isPromptBoundary(ev: ActiveSpanEvent): boolean {
  return ev.role === 'user' && ev.origin !== 'insert' && ev.origin !== 'queued';
}

export interface WaitHole {
  /** 等待开始 (subagent / question 工具发起) */
  start: number;
  /** 等待结束; <= start 表示还没返回, 挖到本段末尾 */
  end: number;
}

/**
 * 从一段 assistant 活动里挖掉等待洞.
 * 洞的起点用 idle 封口, 后面的活动另起一段, 避免 turn 的 [start,end] 把洞补平.
 */
export function punchWaitHoles(start: number, end: number, holes: WaitHole[]): ActiveSpanEvent[] {
  const merged: WaitHole[] = [];
  const sorted = holes
    .filter((h) => Number.isFinite(h.start) && h.start >= start && h.start < end)
    .map((h) => ({ start: h.start, end: h.end > h.start ? Math.min(h.end, end) : end }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  for (const h of sorted) {
    const last = merged[merged.length - 1];
    if (last && h.start <= last.end) last.end = Math.max(last.end, h.end);
    else merged.push({ ...h });
  }

  const events: ActiveSpanEvent[] = [];
  let cursor = start;
  for (const h of merged) {
    if (h.start > cursor) events.push({ role: 'assistant', start: cursor, end: h.start });
    events.push({ role: 'idle', start: h.start, end: h.start });
    cursor = h.end;
  }
  if (end > cursor) events.push({ role: 'assistant', start: cursor, end });
  if (!events.length) events.push({ role: 'assistant', start, end });
  return events;
}

/**
 * 各轮执行时长之和. 没有任何非 user 活动 (无法判断轮次何时结束) 时返回 null.
 */
export function sumUserPromptActiveMs(
  events: ActiveSpanEvent[],
  opts: ActiveDurationOpts = {},
): number | null {
  const usable = events.filter((e) => Number.isFinite(e.start) && e.start > 0);
  if (!usable.some((e) => e.role !== 'user')) return null;

  usable.sort((a, b) => a.start - b.start || eventEnd(a.start, a.end) - eventEnd(b.start, b.end));

  const turns: Array<{ start: number; end: number }> = [];
  let turn: { start: number; end: number } | null = null;
  let closed = false;
  for (const ev of usable) {
    const end = eventEnd(ev.start, ev.end);
    if (isPromptBoundary(ev) || !turn || closed) {
      if (turn) turns.push(turn);
      turn = { start: ev.start, end };
      closed = false;
    } else {
      turn.end = Math.max(turn.end, end);
    }
    if (ev.role === 'idle') closed = true;
  }
  if (!turn) return null;

  const now = opts.now ?? Date.now();
  const last = usable[usable.length - 1];
  const fresh = opts.inProgress && last?.role !== 'idle' && now > turn.end && now - turn.end < ACTIVE_TAIL_MS;
  if (fresh) turn.end = now;
  turns.push(turn);

  let total = 0;
  for (const t of turns) total += Math.max(0, t.end - t.start);
  return total;
}

interface TimedPart {
  role?: string;
  startTime?: number;
  endTime?: number;
  origin?: string;
}

/** 列表 payload 上的 textParts + userParts → 执行时长. 凑不齐活动点则退回 active_duration_ms. */
export function activeDurationFromSession(session: {
  active_duration_ms?: number;
  session_status?: string;
  textParts?: TimedPart[];
  userParts?: TimedPart[];
}, opts: ActiveDurationOpts = {}): number | null {
  const events: ActiveSpanEvent[] = [];
  const userStarts = new Set<number>();
  for (const p of session.userParts || []) {
    const start = p.startTime || 0;
    if (!start) continue;
    userStarts.add(start);
    events.push({ role: 'user', start, end: p.endTime, origin: p.origin });
  }
  for (const p of session.textParts || []) {
    const start = p.startTime || 0;
    if (!start) continue;
    if (p.role === 'user') {
      if (userStarts.has(start)) continue;
      events.push({ role: 'user', start, end: p.endTime, origin: p.origin });
      continue;
    }
    events.push({ role: p.role || 'assistant', start, end: p.endTime });
  }

  const inProgress = opts.inProgress ?? session.session_status === 'in-progress';
  const fromEvents = sumUserPromptActiveMs(events, { ...opts, inProgress });
  if (fromEvents != null) return fromEvents;
  if (!inProgress && typeof session.active_duration_ms === 'number' && Number.isFinite(session.active_duration_ms)) {
    return session.active_duration_ms;
  }
  return null;
}
