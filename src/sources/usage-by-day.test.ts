/**
 * usage-by-day 单元测试：按消息时间戳切日并记录峰谷 offpeak 分量，经 extractUsageByModel 汇总不丢失
 */
import { describe, expect, test } from 'bun:test';
import { buildActivitySpan } from './usage-by-day';
import { extractUsageByModel } from '../store/fingerprint';
import type { UnifiedSessionInfo } from './types';

describe('usage-by-day offpeak split', () => {
  test('buildActivitySpan 按消息时间累加 offpeak 分量，extractUsageByModel 跨天汇总保持一致', () => {
    const peakTs = Date.parse('2026-12-15T10:00:00+08:00'); // 周二高峰
    const offNightTs = Date.parse('2026-12-15T20:00:00+08:00'); // 周二低谷
    const weekendTs = Date.parse('2026-12-19T10:00:00+08:00'); // 周六低谷

    const span = buildActivitySpan([
      {
        created: peakTs,
        providerID: 'opencode-go',
        modelID: 'deepseek-v4.1-flash',
        tokens: { input: 1000, output: 200, cacheRead: 5000, cacheWrite: 0 },
      },
      {
        created: offNightTs,
        providerID: 'opencode-go',
        modelID: 'deepseek-v4.1-flash',
        tokens: { input: 600, output: 100, cacheRead: 3000, cacheWrite: 0 },
      },
      {
        created: weekendTs,
        providerID: 'opencode-go',
        modelID: 'deepseek-v4.1-flash',
        tokens: { input: 400, output: 50, cacheRead: 2000, cacheWrite: 0 },
      },
    ]);

    expect(span.usage_by_day).toHaveLength(2);
    const day1 = span.usage_by_day[0].byModel![0];
    expect(day1.input).toBe(1600);
    expect(day1.offpeak).toEqual({ input: 600, output: 100, cacheRead: 3000, cacheWrite: 0 });

    const day2 = span.usage_by_day[1].byModel![0];
    expect(day2.input).toBe(400);
    expect(day2.offpeak).toEqual({ input: 400, output: 50, cacheRead: 2000, cacheWrite: 0 });

    // extractUsageByModel 从日表汇总时完整累加 offpeak
    const extracted = extractUsageByModel({
      id: 's1',
      source: 'opencode',
      usage_by_day: span.usage_by_day,
    } as unknown as UnifiedSessionInfo);

    expect(extracted).toHaveLength(1);
    expect(extracted[0].input).toBe(2000);
    expect(extracted[0].output).toBe(350);
    expect(extracted[0].cache_read).toBe(10000);
    expect(extracted[0].offpeak).toEqual({ input: 1000, output: 150, cacheRead: 5000, cacheWrite: 0 });
  });
});
