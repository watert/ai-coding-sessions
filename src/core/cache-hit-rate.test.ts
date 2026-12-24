import { describe, expect, it } from 'bun:test';
import { cacheHitRate, getOverallStats, mergeTokenStats, type OpenCodeMessage } from './opencode';

describe('cacheHitRate', () => {
  it('分母是 prompt 侧，不含 output', () => {
    // 100 uncached + 900 read + 100 write；output 400 不进分母
    expect(cacheHitRate(100, 900, 100)).toBeCloseTo(900 / 1100, 6);
    expect(cacheHitRate(100, 900, 100)).not.toBeCloseTo(900 / 1500, 6);
  });

  it('全命中 / 全 miss / 空', () => {
    expect(cacheHitRate(0, 1000, 0)).toBe(1);
    expect(cacheHitRate(100, 0, 20)).toBe(0);
    expect(cacheHitRate(0, 0, 0)).toBe(0);
    expect(cacheHitRate(0, 0, 50)).toBe(0);
  });
});

describe('TokenStats.cacheRate', () => {
  it('mergeTokenStats 不把 output 算进命中率', () => {
    const stats = mergeTokenStats([{
      totalTokens: 1500,
      inputTokens: 100,
      outputTokens: 400,
      reasoningTokens: 0,
      cacheReadTokens: 900,
      cacheWriteTokens: 100,
      modelKey: 'x/y',
      tools: [],
    }]);
    expect(stats.cacheRate).toBeCloseTo(900 / 1100, 6);
  });

  it('getOverallStats 同口径', () => {
    const messages: OpenCodeMessage[] = [
      {
        id: 'u1',
        info: { id: 'u1', role: 'user', sessionID: 's1', time: { created: 1 } },
        parts: [{ type: 'text', text: 'hi' }],
      } as any,
      {
        id: 'a1',
        info: {
          id: 'a1', role: 'assistant', parentID: 'u1', sessionID: 's1',
          modelID: 'm', providerID: 'p',
          time: { created: 2, completed: 3 },
          tokens: { total: 1500, input: 100, output: 400, cache: { read: 900, write: 100 } },
        },
        parts: [{ type: 'text', text: 'ok' }],
      } as any,
    ];
    const stats = getOverallStats(messages);
    expect(stats.cacheRate).toBeCloseTo(900 / 1100, 6);
  });

  it('mergeTokenStats 在 output < reasoning 时保持原始值且不为负数', () => {
    const stats = mergeTokenStats([{
      totalTokens: 21566,
      inputTokens: 19444,
      outputTokens: 114,
      reasoningTokens: 216,
      cacheReadTokens: 1792,
      cacheWriteTokens: 0,
      modelKey: 'kimi-code-plan-cn/k3.2-flash',
      tools: [],
    }]);
    expect(stats.outputTokens).toBe(114);
    expect(stats.reasoningTokens).toBe(216);
  });
});
