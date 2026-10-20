import { describe, expect, it } from 'bun:test';
import { normalizeV2Message } from './opencode-v2';
import { convertPiEventsToMessages } from './pi-source';
import { convertDshEventsToMessages } from './dsh-source';
import { convertZcodeMessage } from './zcode-source';
import { convertWorkbuddyEventsToMessages } from './workbuddy-source';

describe('各 source thinking effort 提取', () => {
  it('opencode v2: model.variant → thinkingEffort', () => {
    const msg = normalizeV2Message({
      id: 'a1',
      session_id: 's1',
      type: 'assistant',
      seq: 1,
      time_created: 1000,
      time_updated: 2000,
      data: JSON.stringify({
        time: { created: 1000, completed: 2000 },
        model: { id: 'm', providerID: 'p', variant: 'high' },
        content: [{ type: 'text', text: 'hi' }],
      }),
    });
    expect(msg?.info.thinkingEffort).toBe('high');

    const fallback = normalizeV2Message({
      id: 'a2',
      session_id: 's1',
      type: 'assistant',
      seq: 2,
      time_created: 1000,
      time_updated: 2000,
      data: JSON.stringify({ model: { id: 'm', variant: 'default' }, content: [] }),
    });
    expect(fallback?.info.thinkingEffort).toBe('default');
  });

  it('pi: thinking_level_change 回放到后续 assistant', () => {
    const { messages } = convertPiEventsToMessages('s1', [
      { type: 'thinking_level_change', thinkingLevel: 'high', timestamp: '2026-10-01T00:00:00.000Z' },
      {
        type: 'message',
        id: 'm1',
        timestamp: '2026-10-01T00:00:01.000Z',
        message: {
          role: 'assistant',
          timestamp: 1000,
          provider: 'p',
          model: 'm',
          content: [{ type: 'text', text: 'hi' }],
        },
      },
    ] as any);
    expect(messages[0]?.info.thinkingEffort).toBe('high');
  });

  it('dsh: request/header.config.reasoningEffort 落到 assistant', () => {
    const { messages } = convertDshEventsToMessages('s1', [
      { type: 'request/header', data: { header: { config: { reasoningEffort: 'low' } } } },
      {
        type: 'assistant/message',
        time: 2000,
        data: {
          message: { id: 'a1', source: { provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'hi' }] },
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
      },
    ]);
    expect(messages[0]?.info.thinkingEffort).toBe('low');
  });

  it('zcode: model_usage.variant → thinkingEffort', () => {
    const msg = convertZcodeMessage({
      id: 'a1',
      sessionId: 's1',
      role: 'assistant',
      timeCreated: 1000,
      timeUpdated: 2000,
      data: {},
      parts: [],
      modelUsage: {
        id: 'u1',
        sessionId: 's1',
        providerId: 'p',
        modelId: 'm',
        variant: 'max',
        status: 'completed',
        startedAt: 1000,
        inputTokens: 1,
        outputTokens: 1,
        reasoningTokens: 0,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        computedTotalTokens: 2,
      },
    } as any);
    expect(msg.info.thinkingEffort).toBe('max');
  });

  it('workbuddy: session thought_level 落到 assistant', () => {
    const messages = convertWorkbuddyEventsToMessages('s1', [{
      id: 'a1',
      type: 'message',
      role: 'assistant',
      timestamp: 1000,
      content: 'hi',
      providerData: { messageId: 'a1', model: 'm' },
    } as any], '', 'm', 'high');
    expect(messages[0]?.info.thinkingEffort).toBe('high');
  });
});
