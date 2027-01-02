/**
 * 业务层可配置的 user prompt 过滤与会话分类。
 *
 * 包内不内置任何具体业务文案或固定分类枚举；宿主通过 `configureUserPromptFilter({ rules, sessionRules })`
 * 注入正则规则（消息级噪声过滤 + 宿主自定义会话分类标签）。配置后，list / detail / 缓存读取
 * 会把命中的 user prompt 从统计口径中剔除，并按 sessionRules 标记 `session_kind` /
 * `session_kind_rule`，不触碰 token / 成本与原始存储。
 */

import { partLocalDay } from './user-part-list-preview';

/** 包内置结构分类：有 parent_id 固定为 subagent，未命中自定义规则的根会话为 human */
export type BuiltinSessionKind = 'human' | 'subagent';
/** 会话分类：内置 'human' | 'subagent'，或宿主通过 sessionRules 注入的任意自定义标签 */
export type SessionKind = BuiltinSessionKind | (string & {});

export interface SessionKindRule {
  /** 规则标识（同一会话命中首个匹配规则） */
  id: string;
  /** 命中后写入 session_kind 的宿主自定义标签（不可为内置保留字 human / subagent）；缺省等于 id */
  kind?: string;
  pattern: string;
  flags?: string;
  sources?: string[];
  /** 默认 'first'（只查首条非 synthetic prompt）；'any' 查任意非 synthetic prompt */
  match?: 'first' | 'any';
}

export interface UserPromptFilterRule {
  /** 规则标识（同一条 prompt 命中首个匹配规则） */
  id: string;
  /** 命中后写入 syntheticKind 的标签；缺省等于 id */
  kind?: string;
  /** 正则源码（对完整 prompt 文本 test） */
  pattern: string;
  /** 正则 flags；g / y 会被忽略（仅用于匹配，避免 lastIndex 有状态） */
  flags?: string;
  /** 可选：仅对指定 source 生效；缺省全部 source */
  sources?: string[];
}

export interface UserPromptFilterConfig {
  rules: UserPromptFilterRule[];
  sessionRules?: SessionKindRule[];
}

export interface UserPromptFilterHit {
  id: string;
  kind: string;
}

interface CompiledRule {
  id: string;
  kind: string;
  regex: RegExp;
  sources?: Set<string>;
}

interface CompiledSessionKindRule {
  id: string;
  kind: string;
  regex: RegExp;
  sources?: Set<string>;
  match: 'first' | 'any';
}

let compiledRules: CompiledRule[] = [];
let compiledSessionRules: CompiledSessionKindRule[] = [];

/** 宿主注入过滤与会话分类规则；传 null / 空规则清空。同 id 重复配置以最后一次为准。 */
export function configureUserPromptFilter(
  config: UserPromptFilterConfig | null | undefined,
): void {
  const rules = config?.rules || [];
  const next: CompiledRule[] = [];
  for (const r of rules) {
    if (!r || !r.id || !r.pattern) continue;
    try {
      const flags = (r.flags || '').replace(/[gy]/g, '');
      next.push({
        id: r.id,
        kind: r.kind || r.id,
        regex: new RegExp(r.pattern, flags),
        sources: r.sources?.length ? new Set(r.sources) : undefined,
      });
    } catch (e) {
      console.warn(`[user-prompt-filter] 规则 ${r.id} 正则无效，已跳过:`, e);
    }
  }
  compiledRules = next;

  const sessionRules = config?.sessionRules || [];
  const nextSessionRules: CompiledSessionKindRule[] = [];
  for (const r of sessionRules) {
    if (!r || !r.id || !r.pattern) continue;
    const kind = (r.kind || r.id).trim();
    if (!kind || kind === 'human' || kind === 'subagent') {
      console.warn(`[user-prompt-filter] 会话规则 ${r.id} 的 kind="${kind}" 为内置保留值或空串，已跳过`);
      continue;
    }
    try {
      const flags = (r.flags || '').replace(/[gy]/g, '');
      nextSessionRules.push({
        id: r.id,
        kind,
        regex: new RegExp(r.pattern, flags),
        sources: r.sources?.length ? new Set(r.sources) : undefined,
        match: r.match === 'any' ? 'any' : 'first',
      });
    } catch (e) {
      console.warn(`[user-prompt-filter] 会话规则 ${r.id} 正则无效，已跳过:`, e);
    }
  }
  compiledSessionRules = nextSessionRules;
}

export function hasSessionKindRules(): boolean {
  return compiledSessionRules.length > 0;
}

export function hasUserPromptFilter(): boolean {
  return compiledRules.length > 0 || compiledSessionRules.length > 0;
}

/** 单条 prompt 文本匹配当前消息级规则；未命中返回 null */
export function matchUserPromptFilter(
  text: string | null | undefined,
  ctx?: { source?: string },
): UserPromptFilterHit | null {
  if (!text || compiledRules.length === 0) return null;
  for (const r of compiledRules) {
    if (r.sources && (!ctx?.source || !r.sources.has(ctx.source))) continue;
    if (r.regex.test(text)) return { id: r.id, kind: r.kind };
  }
  return null;
}

/** 单条 prompt 文本匹配会话分类规则；未命中返回 null */
export function matchSessionKindRule(
  text: string | null | undefined,
  ctx?: { source?: string },
): { id: string; kind: string } | null {
  if (!text || compiledSessionRules.length === 0) return null;
  for (const r of compiledSessionRules) {
    if (r.sources && (!ctx?.source || !r.sources.has(ctx.source))) continue;
    if (r.regex.test(text)) return { id: r.id, kind: r.kind };
  }
  return null;
}

/** 判断是否为人类根会话（未分类时按 parent_id 回落） */
export function isHumanRootSession(
  session: { parent_id?: string | null; session_kind?: SessionKind },
): boolean {
  return (session.session_kind ?? (session.parent_id ? 'subagent' : 'human')) === 'human';
}

export interface PromptFilterableUserPart {
  text?: string;
  startTime?: number;
  synthetic?: boolean;
  syntheticKind?: string;
  origin?: string;
}

export interface PromptFilterableSession {
  source?: string;
  parent_id?: string | null;
  session_kind?: SessionKind;
  session_kind_rule?: string;
  total_user_messages?: number;
  total_messages?: number;
  userParts?: PromptFilterableUserPart[];
  user_messages_by_day?: Record<string, number>;
  insert_count?: number;
  queued_count?: number;
  interrupt_count?: number;
}

/** 完整 user prompt 行（来自缓存 prompts 表，用于补齐被列表采样截断的命中项） */
export interface FilterPromptRow {
  text: string;
  created_at?: number | null;
}

/**
 * 基于 parent_id 与候选非 synthetic prompt 文本计算会话分类。
 * parent_id 非空固定返回 subagent；否则按 sessionRules 顺序匹配（优先 fullPrompts）。
 */
export function classifySessionKind(
  session: PromptFilterableSession & { parent_id?: string | null },
  fullPrompts?: FilterPromptRow[],
): { kind: SessionKind; ruleId?: string } {
  if (session.parent_id) return { kind: 'subagent' };
  if (compiledSessionRules.length === 0) return { kind: 'human' };

  const candidates =
    Array.isArray(fullPrompts) && fullPrompts.length > 0
      ? fullPrompts.map((row) => String(row.text ?? ''))
      : (Array.isArray(session.userParts) ? session.userParts : [])
          .filter((p) => p && !p.synthetic)
          .map((p) => String(p.text ?? ''));

  if (candidates.length === 0) return { kind: 'human' };

  for (const r of compiledSessionRules) {
    if (r.sources && (!session.source || !r.sources.has(session.source))) continue;
    if (r.match === 'any') {
      if (candidates.some((text) => text && r.regex.test(text))) {
        return { kind: r.kind, ruleId: r.id };
      }
    } else {
      const first = candidates[0];
      if (first && r.regex.test(first)) {
        return { kind: r.kind, ruleId: r.id };
      }
    }
  }
  return { kind: 'human' };
}

/**
 * 过滤 session 上的 user prompts 并分类 session_kind（返回新对象，不改原对象；无变化直接返回原对象）。
 * 命中项从 `userParts` 移除，并从 user 统计与总消息数中扣减（保持 assistant 数不变）；
 * 源侧原生 `synthetic` 项保持原样，不重复扣减。
 * 传入 fullPrompts（缓存 prompts 表的完整行）时用它补齐被列表采样截断的命中项。
 */
export function applyUserPromptFilterToSession<T extends PromptFilterableSession>(
  session: T,
  fullPrompts?: FilterPromptRow[],
): T {
  if (!hasUserPromptFilter()) return session;
  const parts = Array.isArray(session.userParts) ? session.userParts : [];

  const kept: PromptFilterableUserPart[] = [];
  const matchedByDay: Record<string, number> = {};
  let matched = 0;
  let matchedInsert = 0;
  let matchedQueued = 0;
  let matchedInterrupt = 0;

  for (const part of parts) {
    if (!part) continue;
    if (part.synthetic) {
      kept.push(part);
      continue;
    }
    const hit = matchUserPromptFilter(String(part.text ?? ''), { source: session.source });
    if (!hit) {
      kept.push(part);
      continue;
    }
    matched++;
    const day =
      partLocalDay(typeof part.startTime === 'number' ? part.startTime : undefined) ?? '_unknown';
    matchedByDay[day] = (matchedByDay[day] || 0) + 1;
    if (part.origin === 'insert') matchedInsert++;
    else if (part.origin === 'queued') matchedQueued++;
    else if (part.origin === 'interrupt') matchedInterrupt++;
  }

  // 用完整 prompts 行校正被采样/去重隐藏的命中；行数与 total_user_messages 对齐时可直接重算按日统计
  let fullMatched = 0;
  const fullRemainingByDay: Record<string, number> = {};
  const filteredFullPrompts: FilterPromptRow[] | undefined =
    Array.isArray(fullPrompts) && fullPrompts.length > 0 ? [] : undefined;
  const totalUserCount = session.total_user_messages;
  const fullComplete =
    Array.isArray(fullPrompts) &&
    fullPrompts.length > 0 &&
    typeof totalUserCount === 'number' &&
    fullPrompts.length >= totalUserCount;
  if (fullPrompts && fullPrompts.length > 0) {
    for (const row of fullPrompts) {
      const day =
        partLocalDay(typeof row.created_at === 'number' ? row.created_at : undefined) ?? '_unknown';
      if (matchUserPromptFilter(row.text, { source: session.source })) {
        fullMatched++;
        continue;
      }
      fullRemainingByDay[day] = (fullRemainingByDay[day] || 0) + 1;
      filteredFullPrompts!.push(row);
    }
  }
  const totalMatched = fullComplete ? fullMatched : Math.max(fullMatched, matched);

  // 用排除 rules 命中项与源侧 synthetic 后的剩余候选做会话分类，避免前置噪声掩盖真实首条任务
  const kindRes = classifySessionKind(
    { ...session, userParts: kept },
    filteredFullPrompts,
  );
  const kindChanged =
    session.session_kind !== kindRes.kind ||
    session.session_kind_rule !== kindRes.ruleId;

  if (totalMatched === 0 && !kindChanged) return session;

  const next: Record<string, unknown> = { ...(session as Record<string, unknown>) };
  if (totalMatched > 0) {
    if (session.userParts || kept.length > 0) next.userParts = kept;
    if (typeof totalUserCount === 'number') {
      next.total_user_messages = Math.max(0, totalUserCount - totalMatched);
    }
    if (typeof session.total_messages === 'number') {
      next.total_messages = Math.max(0, session.total_messages - totalMatched);
    }
    if (session.user_messages_by_day) {
      if (fullComplete) {
        next.user_messages_by_day = fullRemainingByDay;
      } else {
        const byDay = { ...session.user_messages_by_day };
        for (const [day, n] of Object.entries(matchedByDay)) {
          if (byDay[day] != null) {
            const left = byDay[day] - n;
            if (left > 0) byDay[day] = left;
            else delete byDay[day];
          }
        }
        next.user_messages_by_day = byDay;
      }
    }
    if (matchedInsert && typeof session.insert_count === 'number') {
      next.insert_count = Math.max(0, session.insert_count - matchedInsert);
    }
    if (matchedQueued && typeof session.queued_count === 'number') {
      next.queued_count = Math.max(0, session.queued_count - matchedQueued);
    }
    if (matchedInterrupt && typeof session.interrupt_count === 'number') {
      next.interrupt_count = Math.max(0, session.interrupt_count - matchedInterrupt);
    }
  }
  next.session_kind = kindRes.kind;
  if (kindRes.ruleId) next.session_kind_rule = kindRes.ruleId;
  else delete next.session_kind_rule;
  return next as unknown as T;
}

export interface PromptFilterableMessage {
  info?: {
    role?: string;
    synthetic?: boolean;
    syntheticKind?: string;
    time?: { created?: number };
  };
  parts?: Array<{ type?: string; text?: string }>;
}

/** 是否已被标记为 synthetic 的 user 消息（源侧 harness 注入或规则过滤） */
export function isSyntheticUserMessage(message: unknown): boolean {
  const info = (message as { info?: { role?: string; synthetic?: boolean } } | null)?.info;
  return info?.role === 'user' && info.synthetic === true;
}

function messageText(message: PromptFilterableMessage): string {
  return (message.parts || [])
    .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text as string)
    .join('\n');
}

/**
 * 过滤 detail 的 messages 并分类 info.session_kind（返回新对象）：
 * 命中规则的 user 消息标记为 synthetic，并把 detail.info 的 user 统计扣减；
 * detail 页可显示「注」徽标，分析侧按 synthetic 跳过。
 */
export function applyUserPromptFilterToDetail<
  T extends { info?: any; messages?: any[] },
>(detail: T): T {
  if (!hasUserPromptFilter()) return detail;
  const messages = (detail.messages as PromptFilterableMessage[] | undefined) || [];
  const source: string | undefined = detail.info?.source;

  let matched = 0;
  const matchedByDay: Record<string, number> = {};
  const nextMessages =
    Array.isArray(messages) && messages.length > 0
      ? messages.map((m) => {
          const info: any = m?.info;
          if (!info || info.role !== 'user' || info.synthetic) return m;
          const text = messageText(m);
          if (!text) return m;
          const hit = matchUserPromptFilter(text, { source });
          if (!hit) return m;
          matched++;
          const day =
            partLocalDay(typeof info.time?.created === 'number' ? info.time.created : undefined) ??
            '_unknown';
          matchedByDay[day] = (matchedByDay[day] || 0) + 1;
          return {
            ...m,
            info: { ...info, synthetic: true, syntheticKind: hit.kind },
          };
        })
      : messages;

  const candidateParts = Array.isArray(nextMessages)
    ? nextMessages
        .filter((m) => m?.info?.role === 'user' && m.info.synthetic !== true)
        .map((m) => ({ text: messageText(m) }))
    : [];
  const kindRes = classifySessionKind({
    source,
    parent_id: detail.info?.parent_id,
    userParts: candidateParts,
  });
  const kindChanged =
    Boolean(detail.info) &&
    (detail.info.session_kind !== kindRes.kind ||
      detail.info.session_kind_rule !== kindRes.ruleId);

  if (matched === 0 && !kindChanged) return detail;

  const next: Record<string, any> = {
    ...detail,
    messages: matched > 0 ? nextMessages : detail.messages,
  };
  if (detail.info) {
    const info: Record<string, any> = { ...detail.info };
    if (matched > 0) {
      if (typeof info.total_user_messages === 'number') {
        // detail 的 user 统计以消息流实际剩余的非 synthetic user 消息为准（源侧可能有相邻去重口径差异）
        info.total_user_messages = nextMessages.filter(
          (m) => m?.info?.role === 'user' && m.info.synthetic !== true,
        ).length;
      }
      if (typeof info.total_messages === 'number') {
        info.total_messages = Math.max(0, info.total_messages - matched);
      }
      if (info.user_messages_by_day) {
        const byDay: Record<string, number> = { ...info.user_messages_by_day };
        for (const [day, n] of Object.entries(matchedByDay)) {
          if (byDay[day] != null) {
            const left = byDay[day] - n;
            if (left > 0) byDay[day] = left;
            else delete byDay[day];
          }
        }
        info.user_messages_by_day = byDay;
      }
    }
    info.session_kind = kindRes.kind;
    if (kindRes.ruleId) info.session_kind_rule = kindRes.ruleId;
    else delete info.session_kind_rule;
    next.info = info;
  }
  return next as T;
}
