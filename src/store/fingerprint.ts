/**
 * 内容指纹：convert 后与缓存比对，避免无意义写库
 */

import { createHash } from 'node:crypto';
import { activeDurationFromSession } from '../core/active-duration';
import type { UnifiedSessionInfo } from '../sources/types';
import type { UsageByModelEntry } from './schema';

/** 从 UnifiedSessionInfo 提取 usage_by_model（不依赖 pricing 固化）
 *
 * 取值优先级（勿再改）：source 自算 usage_by_model > usage_by_day.byModel > pricing.details
 *
 * 背景：pi/dsh/mmx 等 source 会自己从 messages 聚合出权威的 usage_by_model（字段同 UsageByModelEntry）。
 * 旧实现把 pricing.details 当第一来源，但 pricing 是「计价副产品」：pi 的
 * rescalePiPricingToReported 在 baselineUsd<=0 时会把 details 的 token 清零当纯 cost 载体，
 * 于是 token 全 0 的 pricing 反把 source 自算的真实用量挡在门外 —— 缓存里 usage_by_model 落成 0，
 * API 层再按 0 计价，表现为「模型 cost 忽 0 忽有数」。
 * pricing.details 降为末位兜底：它只在 source 不产出 usage_by_model、且也无 day 明细时顶一下。
 */
export function extractUsageByModel(session: UnifiedSessionInfo): UsageByModelEntry[] {
  // 1) source 自算的权威用量（pi / dsh / mmx 等）
  const fromSource = (session.usage_by_model || [])
    .filter((m) => m && (m.input || m.output || m.cache_read || m.cacheRead || m.cache_write || m.cacheWrite || m.tokens))
    .map((m) => {
      const cacheRead = m.cache_read ?? m.cacheRead ?? 0;
      const cacheWrite = m.cache_write ?? m.cacheWrite ?? 0;
      return {
        provider: m.provider || 'unknown',
        model: m.model || 'unknown',
        modelKey: m.modelKey,
        input: m.input || 0,
        output: m.output || 0,
        cache_read: cacheRead,
        cache_write: cacheWrite,
        reasoning: m.reasoning,
        tokens: m.tokens ?? (m.input || 0) + (m.output || 0) + cacheRead + cacheWrite,
        ...(m.offpeak ? { offpeak: m.offpeak } : {}),
      };
    });
  if (fromSource.length) return fromSource;

  // 2) 日表 byModel 聚合
  const map = new Map<string, UsageByModelEntry>();
  for (const day of session.usage_by_day || []) {
    for (const m of day.byModel || []) {
      const key = m.modelKey || 'unknown';
      const parts = key.split('/');
      const provider = parts.length > 1 ? parts[0] : 'unknown';
      const model = parts.length > 1 ? parts.slice(1).join('/') : key;
      const cur = map.get(key) || {
        provider,
        model,
        modelKey: key,
        input: 0,
        output: 0,
        cache_read: 0,
        cache_write: 0,
        tokens: 0,
      };
      cur.input += m.input || 0;
      cur.output += m.output || 0;
      cur.cache_read += m.cacheRead || 0;
      cur.cache_write += m.cacheWrite || 0;
      cur.tokens = (cur.tokens || 0) + (m.tokens || 0);
      if (m.offpeak) {
        if (!cur.offpeak) {
          cur.offpeak = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        }
        cur.offpeak.input += m.offpeak.input || 0;
        cur.offpeak.output += m.offpeak.output || 0;
        cur.offpeak.cacheRead += m.offpeak.cacheRead || 0;
        cur.offpeak.cacheWrite += m.offpeak.cacheWrite || 0;
      }
      map.set(key, cur);
    }
  }
  if (map.size) return Array.from(map.values());

  // 3) pricing.details 兜底（token 可能已被 rescale 清零，仅当别处都没有时用）
  const fromPricing = session.pricing?.details;
  if (fromPricing?.length) {
    return fromPricing.map((d) => {
      const parts = (d.modelKey || '').split('/');
      const provider = parts.length > 1 ? parts[0] : 'unknown';
      const model = parts.length > 1 ? parts.slice(1).join('/') : d.modelKey || 'unknown';
      return {
        provider,
        model,
        modelKey: d.modelKey,
        input: d.input || 0,
        output: d.output || 0,
        cache_read: d.cacheRead || 0,
        cache_write: d.cacheWrite || 0,
        tokens: (d.input || 0) + (d.output || 0) + (d.cacheRead || 0) + (d.cacheWrite || 0),
      };
    });
  }

  return [];
}

/** 列表 payload：剔除 pricing 与 textParts（缓存链路不固化价；剔除前若缺 active_duration_ms 则预存） */
export function stripPricingForPayload(session: UnifiedSessionInfo): Record<string, unknown> {
  const computedDuration =
    session.active_duration_ms == null
      ? activeDurationFromSession(session, { inProgress: false })
      : null;
  const { pricing: _p, textParts: _t, allUserParts: _a, ...rest } = session as UnifiedSessionInfo & {
    pricing?: unknown;
    textParts?: unknown;
    allUserParts?: unknown;
  };
  const usage_by_model = extractUsageByModel(session);
  return {
    ...rest,
    ...(computedDuration != null ? { active_duration_ms: computedDuration } : {}),
    usage_by_model,
  };
}

/**
 * 内容指纹：活动边界 + 用量 + 标题 + 状态 + 项目/目录
 * （非密码学用途，稳定短 hash）
 */
export function contentFingerprint(session: UnifiedSessionInfo): string {
  const usage = extractUsageByModel(session);
  const material = [
    session.id,
    session.source,
    session.title || '',
    session.time_updated || 0,
    session.time_created || 0,
    session.last_active_at_iso || session.last_active_at || '',
    session.first_active_at_iso || '',
    session.session_status || '',
    session.models_used || '',
    session.thinking_effort || '',
    session.total_tokens || 0,
    session.total_input || 0,
    session.total_output || 0,
    session.total_messages || 0,
    session.total_user_messages || 0,
    session.total_tool_calls || 0,
    session.insert_count || 0,
    session.queued_count || 0,
    session.interrupt_count || 0,
    // 时序口径变化（如 mmx 接入 sqlite timing / 补充 TTFT）必须触发重写
    session.avg_tps ?? '',
    session.avg_latency_ms ?? '',
    session.avg_prefill_tps ?? '',
    session.usage_is_incomplete ? 1 : 0,
    session.parent_id || '',
    // 项目 / 目录是投影列：来源元数据变化（如 mmx 补齐 sqlite cwd）必须触发重写
    session.project_id || '',
    session.project_name || '',
    session.directory || '',
    session.total_credits || 0,
    JSON.stringify(session.meta || {}),
    JSON.stringify(usage),
    // diff 统计也是 convert 产物：解析口径变化（如 opencode metadata.files）必须触发重写
    session.editDiffs
      ? `${session.editDiffs.filesChanged}/${session.editDiffs.additions}/${session.editDiffs.deletions}`
      : '',
    // prompts 长度指纹（全文太大，取条数+总长+首尾 hash）
    promptSketch(session),
    // 按日真实条数（列表 hidden 计数依赖；旧缓存缺此字段需触发重写）
    JSON.stringify(session.user_messages_by_day || {}),
  ].join('|');
  return createHash('sha1').update(material).digest('hex').slice(0, 16);
}

function promptSketch(session: UnifiedSessionInfo): string {
  const parts = session.allUserParts || session.userParts || [];
  let totalLen = 0;
  let first = '';
  let last = '';
  for (let i = 0; i < parts.length; i++) {
    const t = String((parts[i] as any)?.text || '');
    totalLen += t.length;
    if (i === 0) first = t.slice(0, 64);
    if (i === parts.length - 1) last = t.slice(-64);
  }
  return `${parts.length}:${totalLen}:${first}:${last}`;
}

/** 从 userParts（优先 sync 内部的 allUserParts 完整列表）提取完整 prompts */
export function extractPrompts(
  session: UnifiedSessionInfo,
): Array<{
  idx: number;
  created_at: number | null;
  text: string;
  origin?: 'insert' | 'queued' | 'interrupt';
  synthetic?: number;
  synthetic_kind?: string;
}> {
  const parts = session.allUserParts || session.userParts || [];
  const out: Array<{
    idx: number;
    created_at: number | null;
    text: string;
    origin?: 'insert' | 'queued' | 'interrupt';
    synthetic?: number;
    synthetic_kind?: string;
  }> = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i] as any;
    const text = String(p?.text ?? '');
    if (!text) continue;
    const created =
      typeof p.startTime === 'number' && Number.isFinite(p.startTime)
        ? p.startTime
        : typeof p.endTime === 'number' && Number.isFinite(p.endTime)
          ? p.endTime
          : null;
    const origin = p?.origin === 'insert' || p?.origin === 'queued' || p?.origin === 'interrupt'
      ? p.origin as 'insert' | 'queued' | 'interrupt'
      : undefined;
    // harness 注入标记（Antigravity 父指令等）：落盘供 UI / SQL 过滤
    const synthetic = p?.synthetic ? 1 : undefined;
    const synthetic_kind = p?.synthetic ? (p.syntheticKind ? String(p.syntheticKind) : 'synthetic') : undefined;
    out.push({
      idx: out.length,
      created_at: created,
      text,
      ...(origin ? { origin } : {}),
      ...(synthetic ? { synthetic, synthetic_kind } : {}),
    });
  }
  return out;
}
