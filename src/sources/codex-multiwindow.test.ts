import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { getCodexSessionUsageSummary, listCodexMessages } from './codex-code';

const tempRoots: string[] = [];

function writeLines(filePath: string, lines: any[]) {
  writeFileSync(filePath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

function makeRolloutRoot(sessionId: string) {
  const root = mkdtempSync(join(tmpdir(), 'acs-codex-multi-'));
  tempRoots.push(root);
  const dir = join(root, 'sessions', '2026', '12', '24');
  mkdirSync(dir, { recursive: true });
  return { root, dir, sessionId };
}

const t = (ms: number) => new Date(Date.UTC(2026, 11, 24, 4, 0, 0, ms)).toISOString();

async function withCodexHome<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.CODEX_HOME;
  process.env.CODEX_HOME = root;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prev;
  }
}

afterAll(() => {
  for (const root of tempRoots) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  tempRoots.length = 0;
});

describe('Codex 多窗口 rollout 合并 + compact 保留完整历史', () => {
  test('续写/分叉窗口文件（同一 sessionId）合并读取，不只看 sqlite 指向的最后一个文件', async () => {
    const sessionId = '01a2a64c-850f-7741-9b61-46551ecbf8f3';
    const { root, dir } = makeRolloutRoot(sessionId);
    const window1 = join(dir, `rollout-2026-12-24T12-26-02-${sessionId}.jsonl`);
    const window2 = join(dir, `rollout-2026-12-24T12-30-00-${sessionId}_01a2a700-0000-7000-8000-000000000001.jsonl`);

    writeLines(window1, [
      { timestamp: t(0), type: 'session_meta', payload: { id: sessionId, session_id: sessionId, cwd: '/p' } },
      { timestamp: t(1000), type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn1' } },
      { timestamp: t(2000), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first window ask' }] } },
      { timestamp: t(3000), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'first window ans' }] } },
      {
        timestamp: t(4000),
        type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 10, total_tokens: 110 } } },
      },
      { timestamp: t(5000), type: 'event_msg', payload: { type: 'task_complete' } },
    ]);
    writeLines(window2, [
      { timestamp: t(60000), type: 'session_meta', payload: { id: sessionId, session_id: sessionId, cwd: '/p' } },
      { timestamp: t(61000), type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn2' } },
      { timestamp: t(62000), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'second window ask' }] } },
      { timestamp: t(63000), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'second window ans' }] } },
      {
        timestamp: t(64000),
        type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 200, cached_input_tokens: 50, output_tokens: 20, total_tokens: 220 } } },
      },
      { timestamp: t(65000), type: 'event_msg', payload: { type: 'task_complete' } },
    ]);

    await withCodexHome(root, async () => {
      // 模拟 threads.rollout_path 只指向最后一个窗口文件
      const msgs = await listCodexMessages({ sessionId, rolloutPath: window2 });
      expect(msgs.map((m) => [m.role, m.text])).toEqual([
        ['user', 'first window ask'],
        ['assistant', 'first window ans'],
        ['user', 'second window ask'],
        ['assistant', 'second window ans'],
      ]);
      expect(msgs.reduce((s, m) => s + (m.usage?.total || 0), 0)).toBe(330);

      const summary = await getCodexSessionUsageSummary(sessionId);
      expect(summary.total).toBe(330);
    });
  });

  test('compacted 事件不截断历史，compact 前后 token 都计入', async () => {
    const sessionId = '01a2a64d-850f-7741-9b61-46551ecbf8f3';
    const { root, dir } = makeRolloutRoot(sessionId);
    const rolloutPath = join(dir, `rollout-2026-12-24T12-26-02-${sessionId}.jsonl`);

    writeLines(rolloutPath, [
      { timestamp: t(0), type: 'session_meta', payload: { id: sessionId, session_id: sessionId, cwd: '/p' } },
      { timestamp: t(1000), type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn1' } },
      { timestamp: t(2000), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'before compact' }] } },
      { timestamp: t(3000), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'pre-compact answer' }] } },
      {
        timestamp: t(4000),
        type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 } } },
      },
      { timestamp: t(5000), type: 'event_msg', payload: { type: 'task_complete' } },
      {
        timestamp: t(6000),
        type: 'compacted',
        payload: {
          replacement_history: [
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'before compact' }] },
            { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'summary' }] },
          ],
        },
      },
      { timestamp: t(6100), type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 0, output_tokens: 0, total_tokens: 7259 } } } },
      { timestamp: t(7000), type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn2' } },
      { timestamp: t(8000), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'after compact' }] } },
      { timestamp: t(9000), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'post-compact answer' }] } },
      {
        timestamp: t(10000),
        type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 2000, output_tokens: 200, total_tokens: 2200 } } },
      },
      { timestamp: t(11000), type: 'event_msg', payload: { type: 'task_complete' } },
    ]);

    await withCodexHome(root, async () => {
      const msgs = await listCodexMessages({ sessionId, rolloutPath });
      expect(msgs.map((m) => [m.role, m.text])).toEqual([
        ['user', 'before compact'],
        ['assistant', 'pre-compact answer'],
        ['user', 'after compact'],
        ['assistant', 'post-compact answer'],
      ]);
      expect(msgs.reduce((s, m) => s + (m.usage?.total || 0), 0)).toBe(3300);
    });
  });

  test('custom_tool_call / custom_tool_call_output 也计入工具调用', async () => {
    const sessionId = '01a2a64e-850f-7741-9b61-46551ecbf8f3';
    const { root, dir } = makeRolloutRoot(sessionId);
    const rolloutPath = join(dir, `rollout-2026-12-24T12-26-02-${sessionId}.jsonl`);

    writeLines(rolloutPath, [
      { timestamp: t(0), type: 'session_meta', payload: { id: sessionId, session_id: sessionId, cwd: '/p' } },
      { timestamp: t(1000), type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn1' } },
      { timestamp: t(2000), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'patch it' }] } },
      {
        timestamp: t(3000),
        type: 'response_item',
        payload: { type: 'custom_tool_call', call_id: 'c1', name: 'apply_patch', input: '*** Begin Patch\n*** End Patch' },
      },
      { timestamp: t(3500), type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c1', output: 'ok' } },
      {
        timestamp: t(4000),
        type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 50, output_tokens: 5, total_tokens: 55 } } },
      },
      { timestamp: t(5000), type: 'event_msg', payload: { type: 'task_complete' } },
    ]);

    await withCodexHome(root, async () => {
      const msgs = await listCodexMessages({ sessionId, rolloutPath });
      const asst = msgs.find((m) => m.role === 'assistant')!;
      expect(asst.toolCalls.map((tc) => tc.name)).toEqual(['apply_patch']);
      expect(asst.parts?.find((p: any) => p.type === 'tool')?.state.status).toBe('completed');
    });
  });
});
