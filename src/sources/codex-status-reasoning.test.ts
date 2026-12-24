import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { inferCodexStatusFromEvents, listCodexMessages } from './codex-code';
import { getCodexSessionDetail } from './codex-source';

/** 所有临时 CODEX_HOME，测试结束后统一清理 */
const tempRoots: string[] = [];

/** 同时返回 root 与 rolloutPath，避免按正斜杠 split 在 Windows 上切不动 */
function writeRollout(lines: any[]): { root: string; rolloutPath: string } {
  const root = mkdtempSync(join(tmpdir(), 'acs-codex-status-'));
  tempRoots.push(root);
  const dir = join(root, 'sessions', '2026', '12', '24');
  mkdirSync(dir, { recursive: true });
  const rolloutPath = join(dir, 'rollout-test.jsonl');
  writeFileSync(rolloutPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return { root, rolloutPath };
}

afterAll(() => {
  for (const root of tempRoots) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // Windows 上临时句柄释放可能滞后，清理失败不影响断言结果
    }
  }
  tempRoots.length = 0;
});

const t = (ms: number) => new Date(Date.UTC(2026, 11, 24, 4, 0, 0, ms)).toISOString();

describe('inferCodexStatusFromEvents', () => {
  const ev = (type: string, extra: Record<string, unknown> = {}) => ({
    type: 'event_msg',
    payload: { type, ...extra },
  });

  test('task_started without task_complete → in-progress', () => {
    expect(inferCodexStatusFromEvents([ev('task_started')] as any)).toBe('in-progress');
  });

  test('task_complete without error → done', () => {
    expect(inferCodexStatusFromEvents([ev('task_started'), ev('task_complete')] as any)).toBe('done');
  });

  test('task_complete with error → error', () => {
    const events = [
      ev('task_started'),
      ev('task_complete', { error: { message: 'Model X is not included' } }),
    ];
    expect(inferCodexStatusFromEvents(events as any)).toBe('error');
  });

  test('abort-like error / turn_aborted → aborted', () => {
    expect(
      inferCodexStatusFromEvents([
        ev('task_started'),
        ev('task_complete', { error: { message: 'request cancelled by user' } }),
      ] as any),
    ).toBe('aborted');
    expect(inferCodexStatusFromEvents([ev('task_started'), ev('turn_aborted')] as any)).toBe('aborted');
  });

  test('no lifecycle events → unknown', () => {
    expect(inferCodexStatusFromEvents([] as any)).toBe('unknown');
  });
});

describe('listCodexMessages: reasoning content + turn status', () => {
  test('reads reasoning text from content[].reasoning_text (new codex format)', async () => {
    const { rolloutPath } = writeRollout([
      { timestamp: t(0), type: 'session_meta', payload: { id: 's-reason', cwd: '/p' } },
      { timestamp: t(10), type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn1' } },
      {
        timestamp: t(20),
        type: 'response_item',
        payload: {
          type: 'reasoning',
          summary: [],
          content: [{ type: 'reasoning_text', text: '先想想怎么回答' }],
        },
      },
      {
        timestamp: t(30),
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '答案' }] },
      },
      { timestamp: t(40), type: 'event_msg', payload: { type: 'task_complete' } },
    ]);
    const msgs = await listCodexMessages({ sessionId: 's-reason', rolloutPath });
    const asst = msgs.find((m) => m.role === 'assistant')!;
    expect(asst.thinking).toContain('先想想怎么回答');
  });

  test('turn still running → assistant finish=tool-calls (in-progress)', async () => {
    const { rolloutPath } = writeRollout([
      { timestamp: t(0), type: 'session_meta', payload: { id: 's-run', cwd: '/p' } },
      { timestamp: t(10), type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn1' } },
      {
        timestamp: t(20),
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '进行中片段' }] },
      },
    ]);
    const msgs = await listCodexMessages({ sessionId: 's-run', rolloutPath });
    const asst = msgs.find((m) => m.role === 'assistant')!;
    expect(asst.finish).toBe('tool-calls');
  });

  test('splits tool-loop into one assistant message per model step (token_count boundary)', async () => {
    const { rolloutPath } = writeRollout([
      { timestamp: t(0), type: 'session_meta', payload: { id: 's-step', cwd: '/p' } },
      { timestamp: t(5), type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn1' } },
      { timestamp: t(6), type: 'event_msg', payload: { type: 'user_message', message: 'hi' } },
      {
        timestamp: t(10),
        type: 'response_item',
        payload: { type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text: 'step1 think' }] },
      },
      {
        timestamp: t(12),
        type: 'response_item',
        payload: { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: '{"cmd":"ls"}' },
      },
      { timestamp: t(15), type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'ok' } },
      {
        timestamp: t(20),
        type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } },
      },
      {
        timestamp: t(30),
        type: 'response_item',
        payload: { type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text: 'step2 think' }] },
      },
      {
        timestamp: t(32),
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'final' }] },
      },
      {
        timestamp: t(40),
        type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 200, output_tokens: 20, total_tokens: 220 } } },
      },
      {
        timestamp: t(45),
        type: 'event_msg',
        payload: { type: 'task_complete', duration_ms: 5000, time_to_first_token_ms: 1000, completed_at: Date.parse(t(45)) / 1000 },
      },
    ]);
    const msgs = await listCodexMessages({ sessionId: 's-step', rolloutPath });
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant']);
    const [a1, a2] = msgs.filter((m) => m.role === 'assistant');
    expect(a1.thinking).toContain('step1 think');
    expect(a1.toolCalls.length).toBe(1);
    expect(a1.usage?.total).toBe(110);
    expect(a1.finish).toBe('tool-calls');
    expect(a2.thinking).toContain('step2 think');
    expect(a2.text).toBe('final');
    expect(a2.usage?.total).toBe(220);
    expect(a2.finish).toBe('stop');
    expect(a2.streamDurationMs).toBe(4000);
  });

  test('task_complete.error → last assistant carries error', async () => {
    const { rolloutPath } = writeRollout([
      { timestamp: t(0), type: 'session_meta', payload: { id: 's-err', cwd: '/p' } },
      { timestamp: t(10), type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn1' } },
      {
        timestamp: t(20),
        type: 'event_msg',
        payload: { type: 'task_complete', error: { message: 'unknown model' } },
      },
    ]);
    const msgs = await listCodexMessages({ sessionId: 's-err', rolloutPath });
    const asst = msgs.find((m) => m.role === 'assistant')!;
    expect(asst.error).toEqual({ message: 'unknown model' });
    expect(asst.finish).toBe('error');
  });
});

describe('convertCodexSession: provider + status', () => {
  test('bare model uses session.modelProvider; native status wins', async () => {
    const { root } = writeRollout([
      {
        timestamp: t(0),
        type: 'session_meta',
        payload: { id: 's-conv', session_id: 's-conv', cwd: '/p', model_provider: 'minimax-cn' },
      },
      { timestamp: t(10), type: 'turn_context', payload: { model: 'DeepSeek-Flash', turn_id: 'turn1' } },
      { timestamp: t(15), type: 'event_msg', payload: { type: 'user_message', message: '你好' } },
      { timestamp: t(20), type: 'event_msg', payload: { type: 'agent_message', message: 'hi' } },
      {
        timestamp: t(30),
        type: 'event_msg',
        payload: { type: 'task_complete', error: { message: "Model DeepSeek-Flash isn't included in OpenCode Go." } },
      },
    ]);
    const prev = process.env.CODEX_HOME;
    process.env.CODEX_HOME = root;
    try {
      const detail = await getCodexSessionDetail('s-conv');
      expect(detail).not.toBeNull();
      expect(detail!.info.session_status).toBe('error');
      const assistantMsg = detail!.messages.find((m: any) => m.info.role === 'assistant')!;
      expect(assistantMsg.info.model).toEqual({ providerID: 'minimax-cn', modelID: 'DeepSeek-Flash' });
    } finally {
      if (prev === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prev;
    }
  });
});
