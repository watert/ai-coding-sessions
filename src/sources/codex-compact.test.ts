import { describe, expect, test } from 'bun:test';
import {
  applyCodexCompaction,
  dropLastUserTurns,
  resolveExistingRolloutPath,
} from './codex-code';
import { writeFileSync, unlinkSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

describe('applyCodexCompaction', () => {
  test('keeps full raw history when compacted event exists (no truncation)', () => {
    const records = [
      { type: 'session_meta', payload: { id: 's1' } },
      {
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'old' }] },
      },
      {
        type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 999 } } },
      },
      {
        type: 'compacted',
        payload: {
          replacement_history: [
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'summary ask' }] },
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'summary ans' }],
            },
          ],
        },
      },
      {
        type: 'event_msg',
        payload: { type: 'user_message', message: 'continue after compact' },
      },
      {
        type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 10 } } },
      },
    ];

    const out = applyCodexCompaction(records as any);
    expect(out).toEqual(records as any);
    // 原始历史里的 token_count 必须保留，且不能把 replacement_history 当新消息重复插入
    expect(
      out.filter(
        (e) =>
          e.type === 'event_msg' &&
          (e as any).payload?.type === 'token_count' &&
          (e as any).payload?.info?.last_token_usage?.input_tokens === 999,
      ).length,
    ).toBe(1);
  });

  test('falls back to replacement_history only when pre-compact events are missing', () => {
    const records = [
      { type: 'session_meta', payload: { id: 's1' } },
      {
        type: 'compacted',
        payload: {
          replacement_history: [
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'summary ask' }] },
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'summary ans' }],
            },
          ],
        },
      },
      {
        type: 'event_msg',
        payload: { type: 'user_message', message: 'continue after compact' },
      },
    ];

    const out = applyCodexCompaction(records as any);
    // 2 synthetic response_item + 1 post-compact event
    expect(out.length).toBe(3);
    expect(out[0].type).toBe('response_item');
    expect((out[0] as any).payload.role).toBe('user');
    expect((out[2] as any).payload.type).toBe('user_message');
  });

  test('no compacted → identity', () => {
    const records = [{ type: 'session_meta', payload: {} }];
    expect(applyCodexCompaction(records as any)).toEqual(records as any);
  });
});

describe('dropLastUserTurns', () => {
  test('drops last N user turns and trailing assistants', () => {
    const msgs = [
      { role: 'user', id: 'u1' },
      { role: 'assistant', id: 'a1' },
      { role: 'user', id: 'u2' },
      { role: 'assistant', id: 'a2' },
      { role: 'user', id: 'u3' },
      { role: 'assistant', id: 'a3' },
    ];
    const out = dropLastUserTurns(msgs, 2);
    expect(out.map((m) => m.id)).toEqual(['u1', 'a1']);
  });

  test('numTurns 0 keeps all', () => {
    const msgs = [{ role: 'user' as const }];
    expect(dropLastUserTurns(msgs, 0)).toEqual(msgs);
  });
});

describe('resolveExistingRolloutPath', () => {
  test('finds .jsonl.zst sibling', () => {
    const dir = tmpdir();
    const plain = join(dir, `rollout-test-${Date.now()}.jsonl`);
    const zst = `${plain}.zst`;
    // only zst exists
    writeFileSync(zst, 'fake');
    try {
      expect(resolveExistingRolloutPath(plain)).toBe(zst);
      expect(resolveExistingRolloutPath(zst)).toBe(zst);
    } finally {
      if (existsSync(zst)) unlinkSync(zst);
    }
  });
});
