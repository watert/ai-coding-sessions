/**
 * kimi 用户取消 / 末轮报错 的终态判定。
 *
 * 背景：kimi 取消后 wire 尾部只留 turn.cancel(user_cancelled) → turn.ended(cancelled)
 * → prompt.aborted，随后还追加一条 injection 形态的 user 消息（system-reminder）。
 * checkSessionStatus 只看消息，撞上「最后一条是 user」只能判 in-progress，
 * 于是页面永远挂「进行中」，实际这会话早就死了。
 */
import { describe, it, expect, afterAll } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { convertKimiSession } from './kimi-source';
import { readKimiTurnOutcome } from './kimi-code';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-turn-cancel-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

const T0 = 1_700_000_000_000;

const userMsg = (text = 'hello') => ({
  type: 'context.append_message',
  agentId: 'main',
  message: { role: 'user', content: [{ type: 'text', text }], toolCalls: [], origin: { kind: 'user' } },
  time: T0,
});

/** 取消后的 system-reminder（injection，不是真实用户输入） */
const injectionMsg = () => ({
  type: 'context.append_message',
  agentId: 'main',
  message: {
    role: 'user',
    content: [{ type: 'text', text: '<system-reminder>\nThe previous turn was interrupted by the user before completion\n</system-reminder>' }],
    toolCalls: [],
    origin: { kind: 'injection', variant: 'interruption' },
  },
  time: T0 + 5_000,
});

const stepBegin = (i: number) => ({
  type: 'context.append_loop_event',
  agentId: 'main',
  event: { type: 'step.begin', uuid: `s${i}`, turnId: '0', step: i },
  time: T0 + i * 1000,
});

const stepEnd = (i: number, finishReason: string) => ({
  type: 'context.append_loop_event',
  agentId: 'main',
  event: { type: 'step.end', uuid: `s${i}`, turnId: '0', step: i, finishReason },
  time: T0 + i * 1000 + 500,
});

const turnCancel = () => ({
  type: 'turn.cancel',
  agentId: 'main',
  turnId: '0',
  target: 'active',
  reason: 'user_cancelled',
  time: T0 + 9_000,
});

const turnEnded = () => ({
  type: 'turn.ended',
  agentId: 'main',
  turnId: '0',
  reason: 'cancelled',
  durationMs: 9_000,
  time: T0 + 9_100,
});

const promptAborted = () => ({
  type: 'prompt.aborted',
  agentId: 'main',
  promptId: 'msg_1',
  abortedAt: '2026-11-19T08:25:12.822Z',
  time: T0 + 9_200,
});

/** 取消后又开了新一轮 */
const nextTurnPrompt = () => ({
  type: 'turn.prompt',
  agentId: 'main',
  turnId: '1',
  promptId: 'msg_2',
  time: T0 + 20_000,
});

function writeSession(name: string, rows: any[]): string {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(path.join(dir, 'agents', 'main'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'state.json'),
    JSON.stringify({
      id: name,
      version: 2,
      cwd: '/tmp',
      createdAt: T0,
      updatedAt: T0 + 9_200,
      archived: false,
      title: name,
      lastTurnReason: 'cancelled',
    }),
  );
  fs.writeFileSync(
    path.join(dir, 'agents', 'main', 'wire.jsonl'),
    rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
  );
  return dir;
}

const convert = (name: string, dir: string) =>
  convertKimiSession({
    sessionId: name,
    sessionDir: dir,
    workDir: '/tmp',
    title: name,
    createdAt: T0,
    updatedAt: T0 + 9_200,
  });

describe('kimi turn 终态判定', () => {
  it('用户取消（turn.cancel + turn.ended + prompt.aborted）→ aborted', async () => {
    const dir = writeSession('cancelled', [
      userMsg(),
      stepBegin(1),
      stepEnd(1, 'error'),
      turnCancel(),
      turnEnded(),
      promptAborted(),
      injectionMsg(),
    ]);
    expect((await convert('cancelled', dir)).session_status).toBe('aborted');
  });

  it('末轮 step 以 error 收尾（无取消）→ error', async () => {
    const dir = writeSession('failed', [
      userMsg(),
      stepBegin(1),
      stepEnd(1, 'error'),
    ]);
    expect((await convert('failed', dir)).session_status).toBe('error');
  });

  it('取消后又开新一轮 → 仍 in-progress', async () => {
    const dir = writeSession('resumed', [
      userMsg(),
      stepBegin(1),
      stepEnd(1, 'error'),
      turnCancel(),
      turnEnded(),
      promptAborted(),
      injectionMsg(),
      nextTurnPrompt(),
    ]);
    expect((await convert('resumed', dir)).session_status).toBe('in-progress');
  });

  it('正常完成 → done，不受影响', async () => {
    const dir = writeSession('done', [
      userMsg(),
      stepBegin(1),
      stepEnd(1, 'end_turn'),
    ]);
    expect((await convert('done', dir)).session_status).toBe('done');
  });

  it('readKimiTurnOutcome 直接读出取消信号', async () => {
    const dir = writeSession('outcome', [
      userMsg(),
      stepBegin(1),
      stepEnd(1, 'error'),
      turnCancel(),
      turnEnded(),
      promptAborted(),
      injectionMsg(),
    ]);
    const outcome = await readKimiTurnOutcome(dir);
    expect(outcome.cancelled).toBe(true);
    expect(outcome.reason).toBe('cancelled');
  });

  it('turn.ended(reason=failed) → failed（末轮报错收尾）', async () => {
    const dir = writeSession('failed-turn', [
      userMsg(),
      stepBegin(1),
      stepEnd(1, 'error'),
      { type: 'turn.ended', agentId: 'main', turnId: '0', reason: 'failed', time: T0 + 9_000 },
      { type: 'prompt.completed', agentId: 'main', promptId: 'msg_1', reason: 'failed', time: T0 + 9_100 },
    ]);
    const outcome = await readKimiTurnOutcome(dir);
    expect(outcome.failed).toBe(true);
    expect(outcome.cancelled).toBe(false);
  });
});
