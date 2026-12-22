/**
 * Kimi Code CLI Context Trend 真机集成测试
 *
 * 默认跳过（依赖本机真实 session）；ACS_LIVE_TESTS=1 时启用。
 */

import { describe, it, expect } from 'bun:test';
import { getOverallStats, OpenCodeMessage } from '../core';

import {
  listKimiCodeSessions,
  listKimiCodeMessages,
  getKimiSessionUsageSummary,
} from './kimi-code';
import { getSessionDetail } from './index';

const LIVE = process.env.ACS_LIVE_TESTS === '1';
const TEST_SESSION_ID = 'session_7dba5c10-3e2d-4517-8725-0cce02c0dc3c';

describe.skipIf(!LIVE)('Kimi Code CLI Context Trend 集成测试 (live, ACS_LIVE_TESTS=1)', () => {
  it('应该能列出 Kimi sessions 并找到目标 session', async () => {
    const sessions = await listKimiCodeSessions();
    const found = sessions.find((s) => s.sessionId === TEST_SESSION_ID);

    expect(found).toBeDefined();
  });

  it('应该能获取目标 session 的原始消息与统一格式消息', async () => {
    const rawMessages = await listKimiCodeMessages({ sessionId: TEST_SESSION_ID });
    const detail = await getSessionDetail({ sessionId: TEST_SESSION_ID, source: 'kimi' });

    expect(rawMessages.length).toBeGreaterThan(0);
    expect(detail).toBeDefined();
    expect(detail!.messages.length).toBeGreaterThan(0);
  });

  it('应该验证 messages 的 token 结构', async () => {
    const detail = await getSessionDetail({ sessionId: TEST_SESSION_ID, source: 'kimi' });
    const messages = detail!.messages as OpenCodeMessage[];

    const assistantMsgs = messages.filter((m) => m.info.role === 'assistant');
    for (const m of assistantMsgs) {
      const t = m.info.tokens;
      expect(t).toBeDefined();
      expect(t!.input).toBeGreaterThanOrEqual(0);
      expect(t!.output).toBeGreaterThanOrEqual(0);
      expect(t!.cache?.read ?? 0).toBeGreaterThanOrEqual(0);
      expect(t!.cache?.write ?? 0).toBeGreaterThanOrEqual(0);
      expect(t!.context).toBeDefined();
      expect(t!.context!.input).toBeGreaterThanOrEqual(0);
      expect(t!.context!.cacheRead).toBeGreaterThanOrEqual(0);
      expect(t!.context!.total).toBe(t!.context!.input + t!.context!.cacheRead);
      expect(t!.context!.total).toBeLessThanOrEqual(t!.total!);
    }
  });

  it('应该验证 trends 的 contextSize 使用单步上下文而非累加', async () => {
    const detail = await getSessionDetail({ sessionId: TEST_SESSION_ID, source: 'kimi' });
    const messages = detail!.messages as OpenCodeMessage[];
    const stats = getOverallStats(messages);

    expect(stats.trends!.length).toBeGreaterThan(0);

    for (const t of stats.trends!) {
      expect(t.contextSize).toBeLessThanOrEqual(t.delta.input + t.delta.cacheRead + 1);
    }
  });

  it('应该对比 session 级用量统计的两种来源', async () => {
    const detail = await getSessionDetail({ sessionId: TEST_SESSION_ID, source: 'kimi' });
    const messages = detail!.messages as OpenCodeMessage[];
    const stats = getOverallStats(messages);

    const fromMessages = {
      input: stats.inputTokens,
      output: stats.outputTokens,
      cacheRead: stats.cacheReadTokens,
      cacheWrite: stats.cacheWriteTokens,
      total: stats.totalTokens,
    };

    const fromWire = await getKimiSessionUsageSummary(TEST_SESSION_ID);

    expect(fromMessages.input).toBeCloseTo(fromWire.inputOther, 0);
    expect(fromMessages.output).toBeCloseTo(fromWire.output, 0);
    expect(fromMessages.cacheRead).toBeCloseTo(fromWire.inputCacheRead, 0);
    expect(fromMessages.cacheWrite).toBeCloseTo(fromWire.inputCacheCreation, 0);
  });
});
