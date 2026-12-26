/**
 * 轻量同构 Token 预估与消息 Part 账单校准模块（无外部依赖，浏览器 / Node / Bun 通用）
 *
 * 两层能力：
 * 1. estimateTextTokens: 分脚本启发式 + 模型族系数（支持注入自定义 tokenizer）
 * 2. estimateMessagePartTokens: 结合消息级 info.tokens（或 metadata.totalUsage）对
 *    reasoning / text / tool part 做真值分摊与摘要残差推算
 */

export type TokenModelFamily = 'default' | 'gemini' | 'claude' | 'openai' | 'cjk-large';

export interface EstimateTextTokensOptions {
  /** 模型名（用于推断词表家族，调整 CJK / 英文权重） */
  modelID?: string;
  /** 显式指定模型族，优先级高于 modelID */
  family?: TokenModelFamily;
  /** 可选自定义精确 tokenizer（覆盖默认启发式） */
  tokenizer?: (text: string) => number;
}

export type PartTokenBasis = 'actual' | 'residual' | 'estimated';

export interface PartTokenEstimate {
  partIndex: number;
  type: 'reasoning' | 'text' | 'tool';
  /** 可见字符长度 */
  chars: number;
  /** 仅基于可见文本估算的 token 数 */
  textTokens: number;
  /** 校准后的有效 token 数（优先对齐账单真值或残差推算） */
  effectiveTokens: number;
  /** 口径来源：actual=账单独立 reasoning 真值；residual=从总 output 扣除非思考部分反推；estimated=纯文本估算 */
  basis: PartTokenBasis;
  /** reasoning 可见文本显著小于账单推算（如 Thought Summary） */
  isSummarized: boolean;
  /** 占本条消息真实总输出 (output + reasoning) 的比例（0~1） */
  outputShare?: number;
}

export interface MessagePartTokenSummary {
  modelFamily: TokenModelFamily;
  parts: PartTokenEstimate[];
  byIndex: Record<number, PartTokenEstimate>;
  totalTextTokens: number;
  totalReasoningTextTokens: number;
  totalReasoningEffectiveTokens: number;
  totalToolInputTokens: number;
  billedOutputTokens: number;
  billedReasoningTokens: number;
  hasUsage: boolean;
  hasSummarizedReasoning: boolean;
}

export interface TokenEstimatePartLike {
  type?: string;
  text?: string;
  tool?: string;
  input?: unknown;
  state?: { input?: unknown };
}

export interface TokenEstimateMessageLike {
  parts?: TokenEstimatePartLike[];
  info?: {
    modelID?: string;
    model?: { modelID?: string };
    tokens?: {
      output?: number;
      reasoning?: number;
    };
  };
  metadata?: {
    model?: string;
    totalUsage?: {
      outputTokens?: number;
      reasoningTokens?: number;
    };
  };
}

interface FamilyWeights {
  cjk: number;
  cjkPunct: number;
  asciiWord: number;
  digit: number;
  symbol: number;
  newline: number;
  space: number;
  other: number;
}

const FAMILY_WEIGHTS: Record<TokenModelFamily, FamilyWeights> = {
  // 默认均衡系数（偏现代大词表）
  default: { cjk: 0.8, cjkPunct: 0.8, asciiWord: 0.26, digit: 0.42, symbol: 0.52, newline: 0.55, space: 0.22, other: 0.5 },
  // Gemini SentencePiece 256k 词表
  gemini: { cjk: 0.72, cjkPunct: 0.75, asciiWord: 0.255, digit: 0.4, symbol: 0.5, newline: 0.55, space: 0.22, other: 0.48 },
  // Claude 词表中文单字成本偏高
  claude: { cjk: 1.15, cjkPunct: 0.9, asciiWord: 0.265, digit: 0.42, symbol: 0.55, newline: 0.55, space: 0.22, other: 0.55 },
  // OpenAI o200k / cl100k 折中
  openai: { cjk: 0.85, cjkPunct: 0.8, asciiWord: 0.25, digit: 0.38, symbol: 0.5, newline: 0.5, space: 0.2, other: 0.48 },
  // 中文优化大词表（DeepSeek / Qwen / Kimi / GLM / MiniMax / Doubao）
  'cjk-large': { cjk: 0.65, cjkPunct: 0.7, asciiWord: 0.26, digit: 0.4, symbol: 0.5, newline: 0.55, space: 0.22, other: 0.48 },
};

/** 按模型名推断分词器家族 */
export function inferTokenModelFamily(modelID?: string): TokenModelFamily {
  if (!modelID) return 'default';
  const low = modelID.toLowerCase();
  if (low.includes('claude') || low.includes('anthropic')) return 'claude';
  if (low.includes('gemini')) return 'gemini';
  if (/(deepseek|qwen|kimi|moonshot|glm|minimax|doubao|seed)/.test(low)) return 'cjk-large';
  if (/(^|\/)(gpt|o[134]\b|codex|chatgpt)|openai/.test(low)) return 'openai';
  return 'default';
}

/** 估算纯文本 token 数（单遍线性扫描，零正则分配） */
export function estimateTextTokens(text?: string | null, opts: EstimateTextTokensOptions = {}): number {
  if (!text) return 0;
  if (opts.tokenizer) return Math.max(0, Math.round(opts.tokenizer(text)));

  const family = opts.family ?? inferTokenModelFamily(opts.modelID);
  const w = FAMILY_WEIGHTS[family];

  let score = 0;
  let consecutiveSpaces = 0;

  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);

    // 高代理项（Emoji / 增补平面）：整对计为 ~2.2 token
    if (code >= 0xd800 && code <= 0xdbff) {
      consecutiveSpaces = 0;
      score += 2.2;
      if (i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) {
        i++;
      }
      continue;
    }

    // ASCII 快速路径
    if (code < 0x80) {
      if (code === 0x20 || code === 0x09) {
        // 连续缩进空格常被 BPE 合并，衰减计费
        consecutiveSpaces++;
        score += consecutiveSpaces <= 2 ? w.space : w.space * 0.45;
      } else if (code === 0x0a || code === 0x0d) {
        consecutiveSpaces = 0;
        if (code === 0x0a) score += w.newline;
      } else if (code >= 0x30 && code <= 0x39) {
        consecutiveSpaces = 0;
        score += w.digit;
      } else if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f) {
        consecutiveSpaces = 0;
        score += w.asciiWord;
      } else {
        consecutiveSpaces = 0;
        score += w.symbol;
      }
      continue;
    }

    consecutiveSpaces = 0;
    // CJK 统一表意文字 + 日韩假名/谚文
    if (
      (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0x3400 && code <= 0x4dbf)
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0x3040 && code <= 0x30ff)
      || (code >= 0xac00 && code <= 0xd7af)
    ) {
      score += w.cjk;
    } else if ((code >= 0x3000 && code <= 0x303f) || (code >= 0xff00 && code <= 0xffef)) {
      score += w.cjkPunct;
    } else {
      score += w.other;
    }
  }

  return Math.max(1, Math.round(score));
}

function isToolPart(part?: TokenEstimatePartLike): boolean {
  return !!part && (part.type === 'tool' || (typeof part.type === 'string' && part.type.startsWith('tool-')));
}

function serializeToolInput(part: TokenEstimatePartLike): string {
  const raw = part.state?.input ?? part.input;
  if (raw == null) return '';
  if (typeof raw === 'string') return raw;
  try {
    return JSON.stringify(raw);
  } catch {
    return '';
  }
}

/** 按权重将整数总量无损分配到各项 */
function distributeByWeight(total: number, weights: number[]): number[] {
  if (weights.length === 0) return [];
  if (total <= 0) return weights.map(() => 0);
  const weightSum = weights.reduce((s, v) => s + v, 0);
  const raw = weights.map((w) => (weightSum > 0 ? (total * w) / weightSum : total / weights.length));
  const floored = raw.map((v) => Math.floor(v));
  let remainder = total - floored.reduce((s, v) => s + v, 0);
  const order = raw
    .map((v, idx) => ({ idx, frac: v - floored[idx] }))
    .sort((a, b) => b.frac - a.frac);
  for (let i = 0; i < remainder && i < order.length; i++) {
    floored[order[i].idx] += 1;
  }
  return floored;
}

/** 估算单条消息内各 reasoning / text / tool part 的 token，并结合消息真实账单校准 */
export function estimateMessagePartTokens(
  message?: TokenEstimateMessageLike | null,
  opts: EstimateTextTokensOptions = {},
): MessagePartTokenSummary {
  const modelID = opts.modelID ?? message?.info?.modelID ?? message?.info?.model?.modelID ?? message?.metadata?.model;
  const modelFamily = opts.family ?? inferTokenModelFamily(modelID);
  const textOpts: EstimateTextTokensOptions = { ...opts, modelID, family: modelFamily };

  const billedOutputTokens = Math.max(
    0,
    Math.round(message?.info?.tokens?.output ?? message?.metadata?.totalUsage?.outputTokens ?? 0),
  );
  const billedReasoningTokens = Math.max(
    0,
    Math.round(message?.info?.tokens?.reasoning ?? message?.metadata?.totalUsage?.reasoningTokens ?? 0),
  );
  const hasUsage = billedOutputTokens > 0 || billedReasoningTokens > 0;
  const totalBilledOutput = billedOutputTokens + billedReasoningTokens;

  const parts: PartTokenEstimate[] = [];
  const rawParts = message?.parts ?? [];

  for (let i = 0; i < rawParts.length; i++) {
    const p = rawParts[i];
    if (!p) continue;
    if (p.type === 'reasoning' || p.type === 'text') {
      const text = typeof p.text === 'string' ? p.text : '';
      const est = estimateTextTokens(text, textOpts);
      parts.push({
        partIndex: i,
        type: p.type,
        chars: text.length,
        textTokens: est,
        effectiveTokens: est,
        basis: 'estimated',
        isSummarized: false,
      });
    } else if (isToolPart(p)) {
      const serialized = serializeToolInput(p);
      // tool 调用包含工具名与 JSON 包装 token 开销
      const est = serialized ? estimateTextTokens(serialized, textOpts) + 12 : 12;
      parts.push({
        partIndex: i,
        type: 'tool',
        chars: serialized.length,
        textTokens: est,
        effectiveTokens: est,
        basis: 'estimated',
        isSummarized: false,
      });
    }
  }

  const reasoningItems = parts.filter((p) => p.type === 'reasoning');
  const totalReasoningTextTokens = reasoningItems.reduce((s, p) => s + p.textTokens, 0);
  const totalTextTokens = parts.filter((p) => p.type === 'text').reduce((s, p) => s + p.textTokens, 0);
  const totalToolInputTokens = parts.filter((p) => p.type === 'tool').reduce((s, p) => s + p.textTokens, 0);

  let hasSummarizedReasoning = false;

  if (reasoningItems.length > 0 && hasUsage) {
    if (billedReasoningTokens > 0) {
      // 上游单独上报了 reasoning token：按可见长度权重分摊真值
      const shares = distributeByWeight(billedReasoningTokens, reasoningItems.map((p) => p.textTokens));
      const summarized = totalReasoningTextTokens > 0
        && billedReasoningTokens > totalReasoningTextTokens * 1.5
        && (billedReasoningTokens - totalReasoningTextTokens) >= 120;
      hasSummarizedReasoning = summarized;
      reasoningItems.forEach((item, idx) => {
        item.effectiveTokens = shares[idx];
        item.basis = 'actual';
        item.isSummarized = summarized;
      });
    } else if (billedOutputTokens > 0) {
      // 上游将 reasoning 混在 output 中（如 Antigravity / Claude）：用残差反推隐式思考量
      const residual = Math.max(0, billedOutputTokens - totalTextTokens - totalToolInputTokens);
      if (residual > totalReasoningTextTokens * 1.5 && (residual - totalReasoningTextTokens) >= 120) {
        const shares = distributeByWeight(residual, reasoningItems.map((p) => p.textTokens));
        hasSummarizedReasoning = true;
        reasoningItems.forEach((item, idx) => {
          item.effectiveTokens = shares[idx];
          item.basis = 'residual';
          item.isSummarized = true;
        });
      }
    }
  }

  const byIndex: Record<number, PartTokenEstimate> = {};
  for (const item of parts) {
    if (totalBilledOutput > 0 && item.effectiveTokens > 0) {
      item.outputShare = Math.min(1, item.effectiveTokens / totalBilledOutput);
    }
    byIndex[item.partIndex] = item;
  }

  return {
    modelFamily,
    parts,
    byIndex,
    totalTextTokens,
    totalReasoningTextTokens,
    totalReasoningEffectiveTokens: reasoningItems.reduce((s, p) => s + p.effectiveTokens, 0),
    totalToolInputTokens,
    billedOutputTokens,
    billedReasoningTokens,
    hasUsage,
    hasSummarizedReasoning,
  };
}

/** 紧凑格式化 token 数（默认带 ~ 前缀表示估算；exact=true 省略 ~） */
export function formatEstimatedTokens(tokens: number, opts?: { exact?: boolean }): string {
  const n = Math.max(0, Math.round(tokens));
  const prefix = opts?.exact ? '' : '~';
  if (n >= 1_000_000) return `${prefix}${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${prefix}${(n / 1_000).toFixed(1)}K`;
  return `${prefix}${n}`;
}
