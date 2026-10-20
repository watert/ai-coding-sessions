/**
 * thinking / reasoning effort 归一与聚合
 * - 各 source 字段命名不一：variant / reasoning_effort / reasoningEffort / thinkingLevel
 * - 值为 default / off 时视为未显式设置，不展示
 */

/** 归一 effort 值：小写、trim；default/off/none 等占位值返回 undefined */
export function normalizeThinkingEffort(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.trim().toLowerCase();
  if (!v) return undefined;
  if (v === 'default' || v === 'off' || v === 'none' || v === 'disabled') return undefined;
  return v;
}

export interface ThinkingEffortSummary {
  /** 最后一条带 effort 的消息值（列表主展示） */
  last?: string;
  /** 去重后的 effort 序列（按首次出现顺序） */
  all: string[];
}

type MessageLike = { info?: { thinkingEffort?: unknown; effort?: unknown } | null } | null | undefined;

/** 从消息序列聚合 session 级 effort；无任何值时 all 为空 */
export function collectThinkingEfforts(messages: MessageLike[] | undefined | null): ThinkingEffortSummary {
  const all: string[] = [];
  let last: string | undefined;
  for (const msg of messages || []) {
    const info = msg?.info;
    const effort = normalizeThinkingEffort(info?.thinkingEffort ?? info?.effort);
    if (!effort) continue;
    last = effort;
    if (!all.includes(effort)) all.push(effort);
  }
  return { last, all };
}

/** 列表缓存字段：逗号分隔的去重 effort 序列 */
export function joinThinkingEfforts(summary: ThinkingEffortSummary): string | undefined {
  return summary.all.length ? summary.all.join(',') : undefined;
}

/** 解析列表缓存字段 */
export function splitThinkingEfforts(value: string | null | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((s) => normalizeThinkingEffort(s))
    .filter((s): s is string => !!s);
}
