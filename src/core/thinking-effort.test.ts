import { describe, expect, it } from 'bun:test';
import {
  collectThinkingEfforts,
  joinThinkingEfforts,
  normalizeThinkingEffort,
  splitThinkingEfforts,
} from './thinking-effort';

describe('thinking effort 归一与聚合', () => {
  it('归一化与占位值过滤', () => {
    expect(normalizeThinkingEffort(' High ')).toBe('high');
    expect(normalizeThinkingEffort('default')).toBe('default');
    expect(normalizeThinkingEffort('off')).toBeUndefined();
    expect(normalizeThinkingEffort(123)).toBeUndefined();
  });

  it('按消息顺序去重，last 取最后一个', () => {
    const s = collectThinkingEfforts([
      { info: { thinkingEffort: 'medium' } },
      { info: {} },
      { info: { effort: 'high' } },
      { info: { thinkingEffort: 'medium' } },
    ]);
    expect(s).toEqual({ last: 'medium', all: ['medium', 'high'] });
    expect(joinThinkingEfforts(s)).toBe('medium,high');
  });

  it('无 effort 时返回空', () => {
    expect(collectThinkingEfforts([{ info: {} }, null])).toEqual({ all: [] });
    expect(splitThinkingEfforts('')).toEqual([]);
    expect(splitThinkingEfforts('high, default, max')).toEqual(['high', 'default', 'max']);
  });
});
