/**
 * grok 用户取消（turn 级）：grok 只在 updates.jsonl 落
 * turn_completed(stop_reason='cancelled')，chat_history 里既没有 abort 记录、
 * 也没有 assistant 收尾消息（最后一条常是 tool_result）。
 * 缺此判定时 session 会被 checkSessionStatus 误判 in-progress（页面显示「进行中」）。
 */
import { describe, it, expect, afterAll } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { convertGrokSession } from './grok-source';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-turn-cancel-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

/** 最小 session：user → assistant(tool_calls) → tool_result（正常返回） */
function writeSession(name: string, updateRows: any[]): string {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  const iso = new Date(Date.now() - 60_000).toISOString();
  fs.writeFileSync(
    path.join(dir, 'summary.json'),
    JSON.stringify({
      info: { id: name },
      current_model_id: 'grok-4.7',
      created_at: iso,
      updated_at: iso,
      last_active_at: iso,
    }),
  );
  fs.writeFileSync(
    path.join(dir, 'chat_history.jsonl'),
    [
      { type: 'user', content: '<user_query>hi</user_query>' },
      {
        type: 'assistant',
        content: '',
        model_id: 'grok-4.7',
        tool_calls: [{ id: 'call-1', name: 'read_file', arguments: '{"target_file":"/tmp/x"}' }],
      },
      { type: 'tool_result', tool_call_id: 'call-1', content: 'file body' },
    ].map((x) => JSON.stringify(x)).join('\n') + '\n',
  );
  fs.writeFileSync(
    path.join(dir, 'updates.jsonl'),
    updateRows.map((x) => JSON.stringify(x)).join('\n') + '\n',
  );
  return dir;
}

const turnCompleted = (stopReason: string) => ({
  timestamp: 1_700_000_000,
  method: '_x.ai/session/update',
  params: {
    sessionId: 'x',
    update: {
      sessionUpdate: 'turn_completed',
      prompt_id: 'p1',
      stop_reason: stopReason,
      usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
    },
  },
});

const toolCall = () => ({
  timestamp: 1_700_000_001,
  method: 'session/update',
  params: {
    sessionId: 'x',
    update: { sessionUpdate: 'tool_call', toolCallId: 'call-2', title: 'read_file' },
  },
});

/** 非活动尾行：grok 在取消后还会补一条会话摘要 */
const sessionRecap = () => ({
  timestamp: 1_700_000_100,
  method: '_x.ai/session/update',
  params: {
    sessionId: 'x',
    update: { sessionUpdate: 'session_recap', summary: '上一轮回顾' },
  },
});

const sessionOf = (name: string, dir: string) =>
  convertGrokSession({
    sessionId: name,
    sessionDir: dir,
    workDir: '/tmp',
    title: name,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

describe('grok turn 级用户取消终态判定', () => {
  it('最后一条 turn_completed stop_reason=cancelled → aborted', async () => {
    const dir = writeSession('cancelled', [turnCompleted('cancelled')]);
    expect((await sessionOf('cancelled', dir)).session_status).toBe('aborted');
  });

  it('取消后补写的 session_recap 尾行 → 仍是 aborted', async () => {
    const dir = writeSession('recap', [turnCompleted('cancelled'), sessionRecap()]);
    expect((await sessionOf('recap', dir)).session_status).toBe('aborted');
  });

  it('turn_completed 后又有新 tool_call（新一轮在跑）→ 仍 in-progress', async () => {
    const dir = writeSession('resumed', [turnCompleted('cancelled'), toolCall()]);
    expect((await sessionOf('resumed', dir)).session_status).toBe('in-progress');
  });

  it('正常收尾 stop_reason=end_turn → 不受影响', async () => {
    const dir = writeSession('normal', [turnCompleted('end_turn')]);
    expect((await sessionOf('normal', dir)).session_status).toBe('in-progress');
  });
});
