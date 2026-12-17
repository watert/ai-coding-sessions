/**
 * Session 计价钩子（M2）
 * 包内 convert 调用这些 API；真正 models.dev / 汇率实现由宿主 `configurePricing` 注入。
 * 缓存链路不固化 session.pricing；API 层可基于 usage_by_model 现算。
 */

import type { TokenUsageBreakdown } from './core/model-pricing';

export interface SessionPricing {
  usd: number;
  cny: number;
  details?: SessionPricingDetail[];
}

/** 峰谷分时模型的低谷分量明细（仅 offPeakMultiplier 生效的模型产出；高峰 = 总量 − offpeak） */
export interface OffPeakPricingSplit {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  usd: number;
  cny: number;
  inputCost?: number;
  outputCost?: number;
  cacheReadCost?: number;
  cacheWriteCost?: number;
}

export interface SessionPricingDetail {
  modelKey: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  usd: number;
  cny: number;
  /** 各 token 类型对应成本(USD), 用于前端精确拆分 input/output/cache 花费 */
  inputCost?: number;
  outputCost?: number;
  cacheReadCost?: number;
  cacheWriteCost?: number;
  /** 仅峰谷分时定价模型存在：低谷分量 token 与成本，供 token-stats 拆 peak / off-peak 两行 */
  offpeak?: OffPeakPricingSplit;
}

export interface MessagePricingInput {
  providerID?: string;
  modelID?: string;
  tokens: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    total?: number;
  };
  /**
   * 分档用 prompt/context 大小（如 xAI ≥200k 涨价）。
   * 缺省 = input + cacheRead。多 call 聚合时应传「平均单 call prompt」，
   * 勿把 turn 累加 token 当单次 prompt。
   */
  contextTokens?: number;
  /** 消息时间戳（ms），供峰谷分时定价模型判定高峰/低谷 */
  timestamp?: number;
  /** 聚合用量的低谷分量（缓存现算路径按峰/谷精确拆分） */
  offpeak?: Partial<TokenUsageBreakdown> | null;
}

export type MessageCostResult = {
  totalCost: number;
  cny: number;
  inputCost?: number;
  outputCost?: number;
  cacheReadCost?: number;
  cacheWriteCost?: number;
};

export interface PricingHooks {
  ensureModelsDevData?: () => Promise<unknown>;
  calculateSessionPricing?: (messages: MessagePricingInput[]) => SessionPricing;
  calculateSessionPricingFromUnifiedMessages?: (messages: any[]) => SessionPricing;
  calculateMessageCost?: (input: MessagePricingInput) => MessageCostResult;
  extractMessagePricingInput?: (msg: any) => MessagePricingInput | null;
  getUsdToCnyRate?: () => number;
}

const hooks: PricingHooks = {};

/** 宿主启动时注入真实计价实现（models.dev / 汇率等） */
export function configurePricing(partial: PricingHooks): void {
  Object.assign(hooks, partial);
}

export async function ensureModelsDevData(): Promise<unknown> {
  if (hooks.ensureModelsDevData) return hooks.ensureModelsDevData();
  return null;
}

export function calculateSessionPricing(messages: MessagePricingInput[]): SessionPricing {
  if (hooks.calculateSessionPricing) return hooks.calculateSessionPricing(messages);
  return { usd: 0, cny: 0, details: [] };
}

export function calculateSessionPricingFromUnifiedMessages(messages: any[]): SessionPricing {
  if (hooks.calculateSessionPricingFromUnifiedMessages) {
    return hooks.calculateSessionPricingFromUnifiedMessages(messages);
  }
  return { usd: 0, cny: 0, details: [] };
}

export function calculateMessageCost(input: MessagePricingInput): MessageCostResult {
  if (hooks.calculateMessageCost) return hooks.calculateMessageCost(input);
  return { totalCost: 0, cny: 0 };
}

/** 默认：只抽 token 结构（不依赖宿主 hook）；有 hook 时优先 hook */
export function extractMessagePricingInput(msg: any): MessagePricingInput | null {
  if (hooks.extractMessagePricingInput) return hooks.extractMessagePricingInput(msg);
  const info = msg?.info || msg || {};
  const tokens = info.tokens || {};
  const providerID = info.model?.providerID || info.providerID;
  const modelID = info.model?.modelID || info.modelID;
  if (!modelID) return null;
  const timestamp = info.time?.created ?? info.time?.start;
  return {
    providerID,
    modelID,
    tokens: {
      input: tokens.input || 0,
      output: tokens.output || 0,
      cacheRead: tokens.cache?.read || tokens.cacheRead || 0,
      cacheWrite: tokens.cache?.write || tokens.cacheWrite || 0,
      total: tokens.total,
    },
    contextTokens: info.tokens?.context?.total,
    ...(typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0 ? { timestamp } : {}),
  };
}

export function getUsdToCnyRate(): number {
  if (hooks.getUsdToCnyRate) return hooks.getUsdToCnyRate();
  // 与 core 静态兜底一致
  return 7.2;
}
