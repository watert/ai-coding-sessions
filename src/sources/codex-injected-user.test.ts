import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { listCodexMessages, stripCodexInjectedUserText } from './codex-code';

describe('stripCodexInjectedUserText', () => {
  test('drops AGENTS.md instructions block', () => {
    const text = [
      '# AGENTS.md instructions for /Users/waterwu/docs',
      '',
      '<INSTRUCTIONS>',
      '规则内容……',
      '</INSTRUCTIONS>',
    ].join('\n');
    expect(stripCodexInjectedUserText(text)).toBe('');
  });

  test('keeps real prompt appended after AGENTS.md block', () => {
    const text = [
      '# AGENTS.md instructions for /Users/waterwu/docs',
      '',
      '<INSTRUCTIONS>',
      '规则内容……',
      '</INSTRUCTIONS>',
      '回复 OK 两个字',
    ].join('\n');
    expect(stripCodexInjectedUserText(text)).toBe('回复 OK 两个字');
  });

  test('drops environment_context and user_instructions blocks', () => {
    expect(
      stripCodexInjectedUserText('<environment_context>\n  <current_date>2026-12-24</current_date>\n</environment_context>'),
    ).toBe('');
    expect(stripCodexInjectedUserText('<user_instructions>\nfoo\n</user_instructions>')).toBe('');
  });

  test('keeps normal user prompt unchanged', () => {
    expect(stripCodexInjectedUserText('  帮我修一下 codex 配置\n')).toBe('帮我修一下 codex 配置');
  });
});

describe('listCodexMessages: injected user-role messages', () => {
  test('skips rules/env injected as user messages, keeps real prompt', async () => {
    const root = mkdtempSync(join(tmpdir(), 'acs-codex-injected-'));
    const dir = join(root, 'sessions', '2026', '12', '24');
    mkdirSync(dir, { recursive: true });
    const rolloutPath = join(dir, 'rollout-2026-12-24T12-18-45-sess.jsonl');
    const t = (ms: number) => new Date(Date.UTC(2026, 11, 24, 4, 18, 45, ms)).toISOString();
    const lines = [
      { timestamp: t(0), type: 'session_meta', payload: { id: 'sess', cwd: '/p' } },
      {
        timestamp: t(10),
        type: 'response_item',
        payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<skills_instructions>…</skills_instructions>' }] },
      },
      {
        timestamp: t(20),
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '# AGENTS.md instructions for /p\n\n<INSTRUCTIONS>\nrules\n</INSTRUCTIONS>' }],
        },
      },
      {
        timestamp: t(30),
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '<environment_context>\n  <current_date>2026-12-24</current_date>\n</environment_context>' }],
        },
      },
      {
        timestamp: t(40),
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '回复 OK 两个字' }] },
      },
      {
        timestamp: t(50),
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] },
      },
    ];
    writeFileSync(rolloutPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

    const msgs = await listCodexMessages({ sessionId: 'sess', rolloutPath });
    expect(msgs.map((m) => [m.role, m.text])).toEqual([
      ['user', '回复 OK 两个字'],
      ['assistant', 'OK'],
    ]);
  });
});
