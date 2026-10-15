/**
 * grok user_cancel：用户/harness 取消工具执行时 chat_history 落一条
 * `Tool execution was halted by the harness (user_cancel)` 的 tool_result。
 * 缺此判定时最后一步停在 finish=tool-calls，会被 checkSessionStatus 误判 in-progress。
 */
import { describe, it, expect, afterAll } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { listGrokCodeMessages } from './grok-code';
import { convertGrokSession } from './grok-source';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-user-cancel-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

const CANCEL_TEXT =
  'Tool execution was halted by the harness (user_cancel); the tool `web_search` was not executed.';

/** 最简 session：user → assistant(tool_calls) → tool_result */
function writeSession(name: string, toolResult: string): string {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  const iso = new Date(Date.now() - 60_000).toISOString();
  fs.writeFileSync(
    path.join(dir, 'summary.json'),
    JSON.stringify({
      info: { id: name },
      current_model_id: 'grok-4.6',
      created_at: iso,
      updated_at: iso,
      last_active_at: iso,
    }),
  );
  fs.writeFileSync(
    path.join(dir, 'chat_history.jsonl'),
    [
      { type: 'user', content: '<user_query>search acp</user_query>' },
      {
        type: 'assistant',
        content: '',
        model_id: 'grok-4.6',
        tool_calls: [{ id: 'call-1', name: 'web_search', arguments: '{"query":"acp"}' }],
      },
      { type: 'tool_result', tool_call_id: 'call-1', content: toolResult },
    ].map((x) => JSON.stringify(x)).join('\n') + '\n',
  );
  return dir;
}

const sessionOf = (name: string, dir: string) =>
  convertGrokSession({
    sessionId: name,
    sessionDir: dir,
    workDir: '/tmp',
    title: name,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

describe('grok user_cancel 终态判定', () => {
  it('user_cancel 的 tool_result → 补 MessageAbortedError，session aborted', async () => {
    const dir = writeSession('cancelled', CANCEL_TEXT);
    const msgs = await listGrokCodeMessages({ sessionId: 'cancelled', sessionDir: dir });
    expect(msgs.at(-1)?.error?.name).toBe('MessageAbortedError');
    expect((await sessionOf('cancelled', dir)).session_status).toBe('aborted');
  });

  it('普通 tool_result → 不误伤，仍为 in-progress', async () => {
    const dir = writeSession('normal', 'Search results: ...');
    const msgs = await listGrokCodeMessages({ sessionId: 'normal', sessionDir: dir });
    expect(msgs.at(-1)?.error).toBeUndefined();
    expect((await sessionOf('normal', dir)).session_status).toBe('in-progress');
  });
});
