/**
 * advisor-details 单元测试
 */
import { describe, expect, test } from 'bun:test';
import {
  extractToolDetailsFromPart,
  formatAdvisorModel,
  parseAdvisorDetails,
  resolveToolDurationMs,
  summarizeAdvisorFromMessages,
} from './advisor-details';

describe('advisor-details', () => {
  test('parseAdvisorDetails: 白名单提取可选字段并过滤非法值', () => {
    expect(
      parseAdvisorDetails({
        providerId: 'minimax',
        modelId: 'MiniMax-M4',
        durationMs: 27991,
        inputTokens: 30905,
        outputTokens: 2472,
        outcome: 'advice',
        extraIgnored: 'huge-blob',
      }),
    ).toEqual({
      providerId: 'minimax',
      modelId: 'MiniMax-M4',
      durationMs: 27991,
      inputTokens: 30905,
      outputTokens: 2472,
      outcome: 'advice',
    });

    // 部分字段缺失或非法值时仅保留有效字段
    expect(
      parseAdvisorDetails({
        modelId: '  MiniMax-M4 ',
        durationMs: -1,
        inputTokens: Number.NaN,
        outcome: '  ',
      }),
    ).toEqual({ modelId: 'MiniMax-M4' });

    expect(parseAdvisorDetails({})).toBeUndefined();
    expect(parseAdvisorDetails(null)).toBeUndefined();
    expect(parseAdvisorDetails(['x'])).toBeUndefined();
  });

  test('extractToolDetailsFromPart: 仅 advisor 或显式 metadata.advisor 生效', () => {
    const advisorPart = {
      type: 'tool',
      tool: 'advisor',
      state: {
        metadata: {
          advisor: { providerId: 'minimax', modelId: 'MiniMax-M4', durationMs: 1200, outcome: 'advice' },
        },
      },
    };
    expect(extractToolDetailsFromPart(advisorPart)).toEqual({
      providerId: 'minimax',
      modelId: 'MiniMax-M4',
      durationMs: 1200,
      outcome: 'advice',
    });

    // 非 advisor 工具自带 details 时不误吞
    const readPart = {
      type: 'tool',
      tool: 'read',
      state: { details: { textFile: { content: 'abc' }, durationMs: 50 } },
    };
    expect(extractToolDetailsFromPart(readPart)).toBeUndefined();
  });

  test('resolveToolDurationMs: 优先 details.durationMs, 无则回退 state.time', () => {
    const p = {
      type: 'tool',
      tool: 'advisor',
      state: {
        time: { start: 1000, end: 50000 },
        metadata: { advisor: { durationMs: 27991 } },
      },
    };
    expect(resolveToolDurationMs(p)).toBe(27991);

    const noDetails = {
      type: 'tool',
      tool: 'bash',
      state: { time: { start: 1000, end: 3500 } },
    };
    expect(resolveToolDurationMs(noDetails)).toBe(2500);
    expect(resolveToolDurationMs({ type: 'tool', tool: 'bash', state: { time: { start: 3500, end: 1000 } } })).toBeNull();
  });

  test('formatAdvisorModel + summarizeAdvisorFromMessages', () => {
    expect(formatAdvisorModel({ providerId: 'minimax', modelId: 'MiniMax-M4' })).toBe('minimax/MiniMax-M4');
    expect(formatAdvisorModel({ modelId: 'MiniMax-M4' })).toBe('MiniMax-M4');

    const messages = [
      { info: { role: 'user' }, parts: [{ type: 'text', text: 'hi' }] },
      {
        info: { role: 'assistant' },
        parts: [
          {
            type: 'tool',
            tool: 'advisor',
            state: {
              status: 'completed',
              time: { start: 100, end: 60000 },
              metadata: {
                advisor: {
                  providerId: 'minimax',
                  modelId: 'MiniMax-M4',
                  durationMs: 31263,
                  inputTokens: 228963,
                  outputTokens: 2280,
                  outcome: 'advice',
                },
              },
            },
          },
          { type: 'tool', tool: 'read', state: { status: 'completed' } },
        ],
      },
      {
        info: { role: 'assistant' },
        parts: [
          {
            type: 'tool',
            tool: 'advisor',
            state: {
              status: 'completed',
              time: { start: 70000, end: 120000 },
              metadata: {
                advisor: {
                  providerId: 'minimax',
                  modelId: 'MiniMax-M4',
                  durationMs: 27991,
                  inputTokens: 30905,
                  outputTokens: 2472,
                  outcome: 'advice',
                },
              },
            },
          },
        ],
      },
    ];

    expect(summarizeAdvisorFromMessages(messages)).toEqual({
      calls: 2,
      models: ['minimax/MiniMax-M4'],
      outcomes: { advice: 2 },
      duration_ms: 59254,
      input_tokens: 259868,
      output_tokens: 4752,
      total_tokens: 264620,
    });

    expect(summarizeAdvisorFromMessages([{ info: { role: 'assistant' }, parts: [{ type: 'tool', tool: 'bash' }] }])).toBeUndefined();
  });
});
