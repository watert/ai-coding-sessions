/**
 * advisor 工具调用明细的解析、耗时计算与 session 级汇总。
 * 统一服务于 mmx-source 转换、tool_calls 抽取、trace 骨架与 detail 汇总，
 * 数据完全独立于主模型 token/usage 口径，不混入 session 主模型统计。
 */

/** advisor 工具单次调用的自报明细（来自 toolResult.details，全字段可选） */
export interface AdvisorCallDetails {
  providerId?: string;
  modelId?: string;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  outcome?: string;
}

/** session 级 advisor 汇总（仅在存在 advisor 调用时生成） */
export interface AdvisorSummary {
  calls: number;
  models: string[];
  outcomes: Record<string, number>;
  duration_ms: number | null;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

function nonEmptyStr(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  return s ? s : undefined;
}

function nonNegFinite(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/** 从原始 toolResult.details 中按白名单提取 advisor 字段，全无效时返回 undefined */
export function parseAdvisorDetails(raw: unknown): AdvisorCallDetails | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const d = raw as Record<string, unknown>;
  const out: AdvisorCallDetails = {};

  const providerId = nonEmptyStr(d.providerId);
  const modelId = nonEmptyStr(d.modelId);
  const durationMs = nonNegFinite(d.durationMs);
  const inputTokens = nonNegFinite(d.inputTokens);
  const outputTokens = nonNegFinite(d.outputTokens);
  const outcome = nonEmptyStr(d.outcome);

  if (providerId !== undefined) out.providerId = providerId;
  if (modelId !== undefined) out.modelId = modelId;
  if (durationMs !== undefined) out.durationMs = durationMs;
  if (inputTokens !== undefined) out.inputTokens = inputTokens;
  if (outputTokens !== undefined) out.outputTokens = outputTokens;
  if (outcome !== undefined) out.outcome = outcome;

  return Object.keys(out).length > 0 ? out : undefined;
}

/** 从统一协议 tool part 读取 advisor 明细（兼容 metadata.advisor 与 state.details/details） */
export function extractToolDetailsFromPart(p: any): AdvisorCallDetails | undefined {
  if (!p || typeof p !== 'object') return undefined;
  const fromMeta = p?.state?.metadata?.advisor;
  if (fromMeta && typeof fromMeta === 'object') {
    return parseAdvisorDetails(fromMeta);
  }
  const toolName = String(p?.tool || p?.name || p?.toolName || p?.call?.name || '').toLowerCase();
  if (toolName !== 'advisor') return undefined;
  return parseAdvisorDetails(p?.state?.details ?? p?.details);
}

/**
 * 计算 tool 执行耗时 (ms)：
 * 优先取自报 details.durationMs（避免主模型思考时间混入），否则回退 state.time{start,end} 差值。
 */
export function resolveToolDurationMs(p: any, details?: AdvisorCallDetails | null): number | null {
  const fromDetails =
    nonNegFinite(details?.durationMs)
    ?? nonNegFinite(p?.state?.metadata?.advisor?.durationMs)
    ?? nonNegFinite(p?.state?.details?.durationMs)
    ?? nonNegFinite(p?.details?.durationMs);
  if (fromDetails != null) return fromDetails;

  const rawTime = p?.state?.time;
  const tStart = typeof rawTime?.start === 'number' && Number.isFinite(rawTime.start) ? rawTime.start : null;
  const tEnd = typeof rawTime?.end === 'number' && Number.isFinite(rawTime.end) ? rawTime.end : null;
  return tStart != null && tEnd != null && tEnd >= tStart ? tEnd - tStart : null;
}

/** 拼装模型显示标识：providerId/modelId */
export function formatAdvisorModel(details?: AdvisorCallDetails | null): string | undefined {
  if (!details) return undefined;
  if (details.providerId && details.modelId) return `${details.providerId}/${details.modelId}`;
  return details.modelId || details.providerId;
}

/**
 * 从统一 messages 汇总 session 的 advisor 调用情况。
 * 无 advisor 调用时返回 undefined；token 不计入 session 主模型统计。
 */
export function summarizeAdvisorFromMessages(
  messages: any[] | undefined | null,
): AdvisorSummary | undefined {
  if (!Array.isArray(messages) || messages.length === 0) return undefined;

  let calls = 0;
  const modelSet = new Set<string>();
  const outcomes: Record<string, number> = {};
  let durationSum = 0;
  let durationCount = 0;
  let inputTokens = 0;
  let outputTokens = 0;

  for (const m of messages) {
    for (const p of m?.parts || []) {
      if (!p || (p.type !== 'tool' && !p.tool)) continue;
      const name = String(p.tool || p.name || p.toolName || p.call?.name || '').toLowerCase();
      if (name !== 'advisor') continue;

      calls += 1;
      const details = extractToolDetailsFromPart(p);
      const model = formatAdvisorModel(details);
      if (model) modelSet.add(model);

      const outcome = details?.outcome ?? String(p.state?.status ?? p.status ?? 'unknown');
      outcomes[outcome] = (outcomes[outcome] || 0) + 1;

      const dur = resolveToolDurationMs(p, details);
      if (dur != null) {
        durationSum += dur;
        durationCount += 1;
      }

      inputTokens += details?.inputTokens ?? 0;
      outputTokens += details?.outputTokens ?? 0;
    }
  }

  if (calls === 0) return undefined;

  return {
    calls,
    models: Array.from(modelSet),
    outcomes,
    duration_ms: durationCount > 0 ? durationSum : null,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: inputTokens + outputTokens,
  };
}
