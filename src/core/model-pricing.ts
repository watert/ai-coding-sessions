/** AI 模型单价表与 token 成本换算(USD 基准) */

/** 兜底汇率（宿主可注入动态汇率；静态展示估算用） */
export const USD_TO_CNY_RATE = 7.2;

export interface ModelPriceTier {
  currency: 'USD' | 'CNY'; maxContext: number;
  inputPrice: number; outputPrice: number;
  cacheReadPrice?: number; cacheWritePrice?: number;
  inputAudioPrice?: number; audioCachePrice?: number;
}

export interface ModelPricing {
  id: string; name: string; totalContext: string; maxOutput: string;
  inputPrice: number; outputPrice: number;
  cacheReadPrice?: number; cacheWritePrice?: number;
  inputAudioPrice?: number; audioCachePrice?: number;
  priceCurrency?: 'USD' | 'CNY';
  prices?: ModelPriceTier[];
}

export interface CostResult {
  totalCost: number; inputCost: number; outputCost: number;
  cacheReadCost: number; cacheWriteCost: number;
  tier: Partial<ModelPriceTier>;
}

/** 价格表首项 = 各端模型选择器与成本估算的默认模型 */
export const DEFAULT_AI_MODEL_PRICING_ID = 'kimi-k2.6';

export const AI_MODEL_PRICING_TABLE: ModelPricing[] = [
  {
    id: "k3", name: "Kimi K3", totalContext: "1M", maxOutput: "128K",
    priceCurrency: 'CNY', inputPrice: 20, outputPrice: 100, cacheReadPrice: 2, cacheWritePrice: 20,
  },
  // K3.1 Pro 官方人民币价(platform.kimi.com): 13/68, cache 读 1.3, cache 写(5min) 13; highspeed 翻倍
  {
    id: "k3.1-pro", name: "Kimi K3.1 Pro", totalContext: "1M", maxOutput: "1M",
    priceCurrency: 'CNY', inputPrice: 13, outputPrice: 68, cacheReadPrice: 1.3, cacheWritePrice: 13,
  },
  {
    id: "k3.1-pro-highspeed", name: "Kimi K3.1 Pro Highspeed", totalContext: "1M", maxOutput: "1M",
    priceCurrency: 'CNY', inputPrice: 26, outputPrice: 136, cacheReadPrice: 1.3, cacheWritePrice: 26,
  },
  {
    id: "kimi-k2.6", name: "Kimi K2.6", totalContext: "262K", maxOutput: "32K",
    priceCurrency: 'CNY', inputPrice: 6.5, outputPrice: 27.0, cacheReadPrice: 1.1,
  },
  {
    id: "kimi-for-coding-highspeed", name: "Kimi for Coding Highspeed", totalContext: "262K", maxOutput: "32K",
    priceCurrency: 'CNY', inputPrice: 6.5, outputPrice: 27.0, cacheReadPrice: 1.1,
    // priceCurrency: 'CNY', inputPrice: 19.5, outputPrice: 81.0, cacheReadPrice: 3.3, // 3x
  },
  {
    id: "kimi-for-coding", name: "Kimi for Coding", totalContext: "262K", maxOutput: "32K",
    priceCurrency: 'CNY', inputPrice: 6.5, outputPrice: 27.0, cacheReadPrice: 1.1,
    // priceCurrency: 'CNY', inputPrice: 19.5, outputPrice: 81.0, cacheReadPrice: 3.3, // 3x
  },
  {
    // 官方 docs.x.ai：prompt ≥200k 时整请求用高档（input/cache/output 均 ×2）
    id: "grok-4.5", name: "xAI Grok 4.5", totalContext: "500K", maxOutput: "64K",
    priceCurrency: 'USD', inputPrice: 2.0, outputPrice: 6.0, cacheReadPrice: 0.3,
    prices: [
      { currency: 'USD', maxContext: 199_999, inputPrice: 2.0, outputPrice: 6.0, cacheReadPrice: 0.3 },
      { currency: 'USD', maxContext: Infinity, inputPrice: 4.0, outputPrice: 12.0, cacheReadPrice: 0.6 },
    ],
  },
  {
    // grok-4.7-build-fast：models.dev 未收录（CLI wire id）；官方定价 = 2× grok-4.7
    // 而 grok-4.7 与 grok-4.6 同价（2/6/0.5，≥200k 档 4/12/1）→ build-fast 为 4/12/1 / 8/24/2
    id: "grok-4.7-build-fast", name: "xAI Grok 4.7 Build Fast", totalContext: "500K", maxOutput: "64K",
    priceCurrency: 'USD', inputPrice: 4.0, outputPrice: 12.0, cacheReadPrice: 1.0,
    prices: [
      { currency: 'USD', maxContext: 199_999, inputPrice: 4.0, outputPrice: 12.0, cacheReadPrice: 1.0 },
      { currency: 'USD', maxContext: Infinity, inputPrice: 8.0, outputPrice: 24.0, cacheReadPrice: 2.0 },
    ],
  },
  {
    id: "grok-composer-2.5-fast", name: "xAI Grok Composer 2.5 Fast", totalContext: "256K", maxOutput: "128K",
    priceCurrency: 'USD', inputPrice: 0.5, outputPrice: 2.5, cacheReadPrice: 0.2,
    // priceCurrency: 'USD', inputPrice: 3, outputPrice: 15, cacheReadPrice: 0.5,
  },
  {
    id: "grok-composer-2.5", name: "xAI Grok Composer 2.5", totalContext: "256K", maxOutput: "128K",
    priceCurrency: 'USD', inputPrice: 0.5, outputPrice: 2.5, cacheReadPrice: 0.2,
  },
  {
    id: "minimax-m3", name: "MiniMax M3", totalContext: "512K", maxOutput: "128K",
    priceCurrency: 'CNY', inputPrice: 2.1, outputPrice: 8.4, cacheReadPrice: 0.42,
  },
  // MiniMax M3.1 Flash 官方人民币站价: 输入 1 / 输出 4 / 缓存读 0.1(每百万 Token)
  // 与 M3 不同价, 勿再别名到 minimax-m3(2.1/8.4/0.42)
  {
    id: "minimax-m3.1-flash", name: "MiniMax M3.1 Flash", totalContext: "512K", maxOutput: "128K",
    priceCurrency: 'CNY', inputPrice: 1, outputPrice: 4, cacheReadPrice: 0.1,
  },
  // MiniMax M4 官方人民币站价(2026-12-03 发布): 输入 5 / 输出 20 / 缓存读 0.3(每百万 Token, CNY);
  // 与 2026-12-05 M4 周额度 63 跳点实测权重 1:4:0.06 及 ¥60/周吻合(国际站为 USD 0.80/3.10/0.05)
  // 与 M3(2.1/8.4/0.42)、M3.1 Flash(1/4/0.1)均不同价, 勿别名过去
  {
    id: "minimax-m4", name: "MiniMax M4", totalContext: "1M", maxOutput: "unknown",
    priceCurrency: 'CNY', inputPrice: 5, outputPrice: 20, cacheReadPrice: 0.3,
  },
  {
    id: "minimax-m2.7", name: "MiniMax M2.7", totalContext: "204.8K", maxOutput: "131.1K",
    inputPrice: 0.30, outputPrice: 1.20, cacheReadPrice: 0.06, cacheWritePrice: 0.375,
  },
  {
    id: "minimax-m2.5", name: "MiniMax M2.5", totalContext: "204.8K", maxOutput: "131.1K",
    inputPrice: 0.30, outputPrice: 1.20, cacheReadPrice: 0.03, cacheWritePrice: 0.375,
  },
  {
    id: "minimax-m2.1", name: "MiniMax M2.1", totalContext: "204.8K", maxOutput: "131.1K",
    inputPrice: 0.30, outputPrice: 1.20,
  },
  {
    id: "doubao-seed-2.0-code", name: "doubao-seed-2.0-code", totalContext: "256K", maxOutput: "4096",
    cacheReadPrice: 0.64, inputPrice: 3.2, outputPrice: 16, priceCurrency: 'CNY',
    prices: [
      { currency: 'CNY', maxContext: 32e3, cacheReadPrice: 0.05, inputPrice: 0.47, outputPrice: 2.37 },
      { currency: 'CNY', maxContext: 128e3, cacheReadPrice: 0.96, inputPrice: 4.8, outputPrice: 24.0 },
      { currency: 'CNY', maxContext: 256e3, cacheReadPrice: 1.92, inputPrice: 9.6, outputPrice: 48.0 },
    ],
  },
  {
    id: "glm-5.1", name: "GLM-5.1（官方）", totalContext: "200K", maxOutput: "65.5K",
    priceCurrency: 'CNY', inputPrice: 6.00, outputPrice: 24.00, cacheReadPrice: 1.3,
  },
  {
    id: "glm-5.2", name: "GLM-5.2（官方）", totalContext: "200K", maxOutput: "65.5K",
    priceCurrency: 'CNY', inputPrice: 8.00, outputPrice: 28.00, cacheReadPrice: 2,
  },
  {
    id: "claude-opus-4.6", name: "Claude Opus 4.6", totalContext: "1M", maxOutput: "128K",
    inputPrice: 5.0, outputPrice: 25.0, cacheReadPrice: 0.50, cacheWritePrice: 6.25,
  },
  {
    id: "deepseek-v3.2", name: "DeepSeek v3.2", totalContext: "163.8K", maxOutput: "163.8K",
    priceCurrency: 'CNY', inputPrice: 2, outputPrice: 3, cacheReadPrice: 0.2,
  },
  {
    // DeepSeek flash 家族统一价：官方低峰 0.15/0.6/0.003 USD ×2(高峰)、抹零头 → 2/8/0.04 CNY
    // 该条目同时承接 deepseek-flash 新 id / v4-flash / v4.1-flash / vision-exp 等变体
    id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", totalContext: "1M", maxOutput: "384K",
    priceCurrency: 'CNY', inputPrice: 2, outputPrice: 8, cacheReadPrice: 0.04,
  },
  {
    // OpenCode Go fast 档 list 价是官方原价 2 倍（$0.60/$2.40/$0.012），
    // 再乘 Go 该模型 payRatio 0.5 后 ≈ 官方原价；勿套 deepseek-v4-flash，否则折后只剩官方 5 折。
    id: "deepseek-v4.1-flash-fast-go", name: "DeepSeek V4.1 Flash Fast (Go)", totalContext: "1M", maxOutput: "384K",
    priceCurrency: 'USD', inputPrice: 0.60, outputPrice: 2.40, cacheReadPrice: 0.012,
  },
  {
    id: "deepseek-v4-pro", name: "DeepSeek V4 Pro（原价）", totalContext: "1M", maxOutput: "384K",
    // 高峰时段价（输入未命中 9.0 / 输出 27.0 / 缓存命中 0.30）
    priceCurrency: 'CNY', inputPrice: 9, outputPrice: 27, cacheReadPrice: 0.30,
  },
  {
    id: "deepseek-v4-pro-discount", name: "DeepSeek V4 Pro（2.5折）", totalContext: "1M", maxOutput: "384K",
    priceCurrency: 'CNY', inputPrice: 3, outputPrice: 6, cacheReadPrice: 0.025,
  },
  {
    // 腾讯混元 Hy4 flash 官方人民币价(每百万 tokens)：缓存命中 0.02 / 输入 0.5 / 输出 2
    // 免费档（opencode*/workbuddy 的 hy4-flash-free）也按此 list 价计，渠道折扣由 token-stats payRatio 处理
    id: "hy4-flash", name: "Hy4 Flash", totalContext: "1M", maxOutput: "64K",
    priceCurrency: 'CNY', inputPrice: 0.5, outputPrice: 2, cacheReadPrice: 0.02,
  },
  {
    // 腾讯混元 Hy4 官方人民币价：缓存命中 0.3 / 输入 6 / 输出 18
    // models.dev 的 USD 0.834/2.501/0.042 是按 7.2 折算，现汇率 6.67 会低估 → 静态 CNY 优先
    id: "hy4", name: "Hy4", totalContext: "1M", maxOutput: "64K",
    priceCurrency: 'CNY', inputPrice: 6, outputPrice: 18, cacheReadPrice: 0.3,
  },
  {
    // mimo-v2.5 自身 CNY 价：cache:input:output = 0.02:1:2
    id: "mimo-v2.5", name: "MiMo V2.5", totalContext: "1M", maxOutput: "65.5K",
    priceCurrency: 'CNY', inputPrice: 1, outputPrice: 2, cacheReadPrice: 0.02, cacheWritePrice: 0,
  },
  {
    id: "mimo-v2.5-pro", name: "MiMo V2.5 Pro", totalContext: "1M", maxOutput: "65.5K",
    priceCurrency: 'CNY', inputPrice: 7, outputPrice: 21, cacheReadPrice: 1.4, cacheWritePrice: 0,
  },
  {
    id: "mimo-v2-flash", name: "Mimo V2 Flash", totalContext: "262.1K", maxOutput: "65.5K",
    inputPrice: 0.1, outputPrice: 0.3, cacheReadPrice: 0.01,
  },
  {
    // Google Gemini 4 Hydrogen 官方 API 定价 (USD / 1M tokens)
    id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", totalContext: "1M", maxOutput: "1M",
    inputPrice: 1.5, outputPrice: 7.5, cacheReadPrice: 0.075, cacheWritePrice: 1.875,
  },
];

export function findPriceTier(pricing: ModelPricing, cumulativeContext: number): ModelPriceTier {
  if (!pricing.prices?.length) {
    return {
      currency: pricing.priceCurrency || 'USD', maxContext: Infinity,
      inputPrice: pricing.inputPrice, outputPrice: pricing.outputPrice,
      cacheReadPrice: pricing.cacheReadPrice, cacheWritePrice: pricing.cacheWritePrice,
    };
  }
  const sorted = [...pricing.prices].sort((a, b) => a.maxContext - b.maxContext);
  for (const tier of sorted) {
    if (cumulativeContext <= tier.maxContext) return tier;
  }
  return sorted[sorted.length - 1];
}

/** 将标价货币金额换算为 USD；usdToCnyRate 须与回算 CNY 时一致 */
function toUSD(amount: number, currency: 'USD' | 'CNY', usdToCnyRate: number): number {
  return currency === 'CNY' ? amount / usdToCnyRate : amount;
}

export function calculateCost(
  pricing: ModelPricing, inputTokens: number, outputTokens: number,
  cacheReadTokens: number = 0, cacheWriteTokens: number = 0, cumulativeContext?: number,
  usdToCnyRate: number = USD_TO_CNY_RATE,
): CostResult {
  if (!pricing) {
    return { totalCost: 0, inputCost: 0, outputCost: 0, cacheReadCost: 0, cacheWriteCost: 0, tier: {} };
  }
  const tier = cumulativeContext !== undefined
    ? findPriceTier(pricing, cumulativeContext)
    : {
        currency: pricing.priceCurrency || 'USD', maxContext: Infinity,
        inputPrice: pricing.inputPrice, outputPrice: pricing.outputPrice,
        cacheReadPrice: pricing.cacheReadPrice, cacheWritePrice: pricing.cacheWritePrice,
      };
  const inputCost = toUSD((inputTokens * tier.inputPrice) / 1_000_000, tier.currency, usdToCnyRate);
  const outputCost = toUSD((outputTokens * tier.outputPrice) / 1_000_000, tier.currency, usdToCnyRate);
  const cacheReadCost = tier.cacheReadPrice ? toUSD((cacheReadTokens * tier.cacheReadPrice) / 1_000_000, tier.currency, usdToCnyRate) : 0;
  const cacheWriteCost = tier.cacheWritePrice ? toUSD((cacheWriteTokens * tier.cacheWritePrice) / 1_000_000, tier.currency, usdToCnyRate) : 0;
  return {
    totalCost: inputCost + outputCost + cacheReadCost + cacheWriteCost,
    inputCost, outputCost, cacheReadCost, cacheWriteCost,
    tier: { currency: tier.currency, maxContext: tier.maxContext, inputPrice: tier.inputPrice, outputPrice: tier.outputPrice, cacheReadPrice: tier.cacheReadPrice, cacheWritePrice: tier.cacheWritePrice },
  };
}

export function calculateCostForMessage(
  pricing: ModelPricing,
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number },
  cumulativeContextBeforeMsg: number,
  usdToCnyRate: number = USD_TO_CNY_RATE,
): CostResult {
  const tier = findPriceTier(pricing, cumulativeContextBeforeMsg);
  const inputCost = toUSD((tokens.input * tier.inputPrice) / 1_000_000, tier.currency, usdToCnyRate);
  const outputCost = toUSD((tokens.output * tier.outputPrice) / 1_000_000, tier.currency, usdToCnyRate);
  const cacheReadCost = tier.cacheReadPrice ? toUSD((tokens.cacheRead * tier.cacheReadPrice) / 1_000_000, tier.currency, usdToCnyRate) : 0;
  const cacheWriteCost = tier.cacheWritePrice ? toUSD((tokens.cacheWrite * tier.cacheWritePrice) / 1_000_000, tier.currency, usdToCnyRate) : 0;
  return {
    totalCost: inputCost + outputCost + cacheReadCost + cacheWriteCost,
    inputCost, outputCost, cacheReadCost, cacheWriteCost,
    tier: { currency: tier.currency, maxContext: tier.maxContext, inputPrice: tier.inputPrice, outputPrice: tier.outputPrice, cacheReadPrice: tier.cacheReadPrice, cacheWritePrice: tier.cacheWritePrice },
  };
}

/** 成本分档展示标签(供 token 统计聚合用) */
export function tierLabel(tier: Partial<ModelPriceTier>): string {
  const ctx = tier.maxContext === Infinity ? 'Base' : tier.maxContext ? `≤${tier.maxContext >= 1000 ? (tier.maxContext / 1000) + 'K' : tier.maxContext}` : '?';
  return `${ctx} ${tier.currency || 'USD'}`;
}
