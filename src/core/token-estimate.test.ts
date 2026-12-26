import { describe, expect, it } from 'bun:test';
import {
  estimateMessagePartTokens,
  estimateTextTokens,
  formatEstimatedTokens,
  inferTokenModelFamily,
} from './token-estimate';

describe('token-estimate', () => {
  it('按模型名推断词表家族', () => {
    expect(inferTokenModelFamily('gemini-4-neon')).toBe('gemini');
    expect(inferTokenModelFamily('anthropic/claude-sonnet-4-5')).toBe('claude');
    expect(inferTokenModelFamily('deepseek-r1')).toBe('cjk-large');
    expect(inferTokenModelFamily('kimi-k3')).toBe('cjk-large');
    expect(inferTokenModelFamily('openai/gpt-5-codex')).toBe('openai');
    expect(inferTokenModelFamily('unknown-model')).toBe('default');
  });

  it('区分英文、中文、代码、Emoji 并遵循模型族差异', () => {
    expect(estimateTextTokens('')).toBe(0);
    expect(estimateTextTokens(undefined)).toBe(0);

    // 400 字符英文约 ~100 tokens
    const en = 'The quick brown fox jumps over the lazy dog. '.repeat(9);
    const enTok = estimateTextTokens(en, { modelID: 'gemini-4-neon' });
    expect(enTok).toBeGreaterThan(80);
    expect(enTok).toBeLessThan(140);

    // 同样 200 字符，中文 token 明显高于纯英文；Claude 中文高于 DeepSeek
    const zh = '今天下午排查了看板里推理链字数与账单消耗偏差过大的问题。'.repeat(7);
    const zhClaude = estimateTextTokens(zh, { modelID: 'claude-opus-4' });
    const zhGemini = estimateTextTokens(zh, { modelID: 'gemini-4-neon' });
    const zhDeepseek = estimateTextTokens(zh, { modelID: 'deepseek-v4' });
    expect(zhClaude).toBeGreaterThan(zhGemini);
    expect(zhGemini).toBeGreaterThan(zhDeepseek);

    // Emoji 代理对正确计费
    expect(estimateTextTokens('🔥🔥🔥')).toBeGreaterThanOrEqual(6);

    // 支持自定义 tokenizer 覆盖
    expect(estimateTextTokens('hello world', { tokenizer: () => 42 })).toBe(42);
  });

  it('Antigravity/Claude 摘要思考场景：通过 output 残差反推隐式思考 token', () => {
    const summary = estimateMessagePartTokens({
      info: {
        modelID: 'gemini-4-neon',
        tokens: { output: 5578, reasoning: 0 },
      },
      parts: [
        { type: 'reasoning', text: 'Analyze radar warnings and verify root causes. '.repeat(26) },
        { type: 'text', text: '处理完毕，下面是详细核查结果：'.repeat(80) + 'a'.repeat(3000) },
      ],
    });

    expect(summary.modelFamily).toBe('gemini');
    expect(summary.hasSummarizedReasoning).toBe(true);
    const r = summary.byIndex[0];
    const t = summary.byIndex[1];
    expect(r.basis).toBe('residual');
    expect(r.isSummarized).toBe(true);
    expect(r.textTokens).toBeLessThan(450);
    expect(r.effectiveTokens).toBeGreaterThan(2500);
    expect(r.effectiveTokens + t.effectiveTokens).toBe(5578);
    expect(t.basis).toBe('estimated');
    expect(t.outputShare).toBeGreaterThan(0.25);
  });

  it('上游独立提供 reasoning token 时直接按权重无损分摊真值', () => {
    const summary = estimateMessagePartTokens({
      info: {
        modelID: 'openai/gpt-5',
        tokens: { output: 400, reasoning: 1200 },
      },
      parts: [
        { type: 'reasoning', text: 'a'.repeat(100) },
        { type: 'reasoning', text: 'b'.repeat(300) },
        { type: 'text', text: 'final answer here' },
      ],
    });

    expect(summary.byIndex[0].basis).toBe('actual');
    expect(summary.byIndex[1].basis).toBe('actual');
    expect(summary.byIndex[0].effectiveTokens + summary.byIndex[1].effectiveTokens).toBe(1200);
    expect(summary.byIndex[1].effectiveTokens).toBeGreaterThan(summary.byIndex[0].effectiveTokens * 2);
    expect(summary.hasSummarizedReasoning).toBe(true);
  });

  it('无 usage 或残差未超阈值时退化为纯文本估算，兼容 metadata.totalUsage', () => {
    const noUsage = estimateMessagePartTokens({
      parts: [
        { type: 'reasoning', text: 'short thought' },
        { type: 'text', text: 'short reply' },
      ],
    });
    expect(noUsage.hasUsage).toBe(false);
    expect(noUsage.byIndex[0].basis).toBe('estimated');
    expect(noUsage.byIndex[1].basis).toBe('estimated');

    const aiChat = estimateMessagePartTokens({
      metadata: {
        model: 'claude-sonnet-4',
        totalUsage: { outputTokens: 200, reasoningTokens: 800 },
      },
      parts: [
        { type: 'reasoning', text: 'thinking' },
        { type: 'text', text: 'done' },
      ],
    });
    expect(aiChat.modelFamily).toBe('claude');
    expect(aiChat.byIndex[0].effectiveTokens).toBe(800);
    expect(aiChat.byIndex[0].basis).toBe('actual');
  });

  it('格式化紧凑 token 文案', () => {
    expect(formatEstimatedTokens(310)).toBe('~310');
    expect(formatEstimatedTokens(310, { exact: true })).toBe('310');
    expect(formatEstimatedTokens(3278)).toBe('~3.3K');
    expect(formatEstimatedTokens(1_250_000, { exact: true })).toBe('1.3M');
  });
});
