/**
 * core/model-pricing 单元测试：DeepSeek V4.1 Flash 峰谷时段判定与分时计价
 */
import { describe, expect, test } from 'bun:test';
import {
  AI_MODEL_PRICING_TABLE,
  calculateCost,
  calculateCostWithOffPeakSplit,
  isDeepSeekPeakTime,
  isOffPeakTime,
} from './model-pricing';

const cst = (isoLocal: string) => Date.parse(`${isoLocal}+08:00`);
const dsv41f = AI_MODEL_PRICING_TABLE.find((p) => p.id === 'deepseek-v4.1-flash')!;
const dsv4f = AI_MODEL_PRICING_TABLE.find((p) => p.id === 'deepseek-v4-flash')!;
const goFast = AI_MODEL_PRICING_TABLE.find((p) => p.id === 'deepseek-v4.1-flash-fast-go')!;

describe('model-pricing peak/off-peak', () => {
  test('北京时间峰谷时段边界（工作日 09-12 / 14-18 高峰，其余含周末低谷）', () => {
    // 2026-12-14 周一
    expect(isDeepSeekPeakTime(cst('2026-12-14T00:00:00'))).toBe(false);
    expect(isDeepSeekPeakTime(cst('2026-12-14T08:59:59'))).toBe(false);
    expect(isDeepSeekPeakTime(cst('2026-12-14T09:00:00'))).toBe(true);
    expect(isDeepSeekPeakTime(cst('2026-12-14T11:59:59'))).toBe(true);
    expect(isDeepSeekPeakTime(cst('2026-12-14T12:00:00'))).toBe(false);
    expect(isDeepSeekPeakTime(cst('2026-12-14T13:59:59'))).toBe(false);
    expect(isDeepSeekPeakTime(cst('2026-12-14T14:00:00'))).toBe(true);
    expect(isDeepSeekPeakTime(cst('2026-12-14T17:59:59'))).toBe(true);
    expect(isDeepSeekPeakTime(cst('2026-12-14T18:00:00'))).toBe(false);
    expect(isDeepSeekPeakTime(cst('2026-12-14T23:30:00'))).toBe(false);

    // 2026-12-18 周五
    expect(isDeepSeekPeakTime(cst('2026-12-18T17:30:00'))).toBe(true);
    expect(isDeepSeekPeakTime(cst('2026-12-18T18:00:00'))).toBe(false);

    // 2026-12-19 周六 / 2026-12-20 周日全天低谷
    expect(isOffPeakTime(cst('2026-12-19T10:30:00'))).toBe(true);
    expect(isOffPeakTime(cst('2026-12-19T15:00:00'))).toBe(true);
    expect(isOffPeakTime(cst('2026-12-20T09:30:00'))).toBe(true);
    expect(isOffPeakTime(cst('2026-12-20T16:00:00'))).toBe(true);
  });

  test('dsv4.1f 按时间戳分峰谷计价（高峰 2/8/0.04，低谷 1/4/0.02 CNY）；老 v4 与 Go fast 不受影响', () => {
    const rate = 7.0;
    const peakTs = cst('2026-12-15T10:00:00');
    const offTs = cst('2026-12-15T22:00:00');

    // 1M input + 1M output + 10M cacheRead → 高峰 2 + 8 + 0.4 = 10.4 CNY；低谷 5.2 CNY
    const peak = calculateCost(dsv41f, 1_000_000, 1_000_000, 10_000_000, 0, undefined, rate, peakTs);
    const off = calculateCost(dsv41f, 1_000_000, 1_000_000, 10_000_000, 0, undefined, rate, offTs);
    const noTs = calculateCost(dsv41f, 1_000_000, 1_000_000, 10_000_000, 0, undefined, rate);

    expect(peak.totalCost * rate).toBeCloseTo(10.4, 6);
    expect(off.totalCost * rate).toBeCloseTo(5.2, 6);
    expect(off.inputCost * rate).toBeCloseTo(1.0, 6);
    expect(off.outputCost * rate).toBeCloseTo(4.0, 6);
    expect(off.cacheReadCost * rate).toBeCloseTo(0.2, 6);
    expect(noTs.totalCost * rate).toBeCloseTo(10.4, 6);

    // 老 deepseek-v4-flash 与 Go fast 固定价不受峰谷影响
    const v4Peak = calculateCost(dsv4f, 1_000_000, 1_000_000, 10_000_000, 0, undefined, rate, peakTs);
    const v4Off = calculateCost(dsv4f, 1_000_000, 1_000_000, 10_000_000, 0, undefined, rate, offTs);
    expect(v4Peak.totalCost).toBeCloseTo(v4Off.totalCost, 8);

    const goPeak = calculateCost(goFast, 1_000_000, 1_000_000, 10_000_000, 0, undefined, rate, peakTs);
    const goOff = calculateCost(goFast, 1_000_000, 1_000_000, 10_000_000, 0, undefined, rate, offTs);
    expect(goPeak.totalCost).toBeCloseTo(goOff.totalCost, 8);
  });

  test('calculateCostWithOffPeakSplit 按峰谷分量精确拆分，缺失 offpeak 时退回兜底时间戳', () => {
    const rate = 7.0;
    // 总量 1M in / 500K out / 10M cacheRead，其中 400K in / 200K out / 8M cacheRead 落在低谷
    // 高峰：0.6*2 + 0.3*8 + 2*0.04 = 1.2 + 2.4 + 0.08 = 3.68 CNY
    // 低谷：0.4*1 + 0.2*4 + 8*0.02 = 0.4 + 0.8 + 0.16 = 1.36 CNY
    // 合计：5.04 CNY
    const split = calculateCostWithOffPeakSplit(
      dsv41f,
      { input: 1_000_000, output: 500_000, cacheRead: 10_000_000, cacheWrite: 0 },
      { input: 400_000, output: 200_000, cacheRead: 8_000_000, cacheWrite: 0 },
      1,
      rate,
    );
    expect(split.totalCost * rate).toBeCloseTo(5.04, 6);
    expect(split.inputCost * rate).toBeCloseTo(1.6, 6);
    expect(split.outputCost * rate).toBeCloseTo(3.2, 6);
    expect(split.cacheReadCost * rate).toBeCloseTo(0.24, 6);

    // 纯高峰（offpeak 全 0）不得触发 fallbackTimestampMs（哪怕 fallback 在低谷）
    const purePeak = calculateCostWithOffPeakSplit(
      dsv41f,
      { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
      { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      1,
      rate,
      cst('2026-12-19T15:00:00'),
    );
    expect(purePeak.totalCost * rate).toBeCloseTo(2.0, 6);

    // 未回填 offpeak 时退回 fallbackTimestampMs
    const fallbackOff = calculateCostWithOffPeakSplit(
      dsv41f,
      { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
      undefined,
      1,
      rate,
      cst('2026-12-19T15:00:00'),
    );
    expect(fallbackOff.totalCost * rate).toBeCloseTo(1.0, 6);

    // 脏数据保护：offpeak 超出 total 时 clamp 到 total
    const clamped = calculateCostWithOffPeakSplit(
      dsv41f,
      { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
      { input: 5_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
      1,
      rate,
    );
    expect(clamped.totalCost * rate).toBeCloseTo(1.0, 6);
  });
});
