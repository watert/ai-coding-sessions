/**
 * grok tool part state.time：按 toolCallId 取「首次 tool_call → 最后一次 tool_call_update」的 updates 墙钟。
 *
 * 数据源 updates.jsonl 的 timestamp 是秒级（同秒多次 update 只能得到 dur=0），
 * 故优先用 _meta.agentTimestampMs（ms）。end 缺失或倒挂 → 不写 state.time（不估算）。
 * part 顶层 time（模型解码窗口口径）不受影响。
 */
import { describe, it, expect, afterAll } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { listGrokCodeMessages } from './grok-code';
import { convertGrokMessage } from './grok-source';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-tool-time-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

type UpdateRow = {
  sessionUpdate: string;
  toolCallId: string;
  status?: string;
  agentTimestampMs?: number;
};

function writeSession(name: string, opts: {
  baseMs: number;
  callId: string;
  updates: UpdateRow[];
}): string {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  const iso = new Date(opts.baseMs).toISOString();
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({
    info: { id: name },
    current_model_id: 'grok-4.6',
    created_at: iso,
    updated_at: iso,
    last_active_at: iso,
  }));
  fs.writeFileSync(
    path.join(dir, 'chat_history.jsonl'),
    [
      { type: 'user', content: '<user_query>read the file</user_query>' },
      {
        type: 'assistant',
        content: '',
        model_id: 'grok-4.6',
        tool_calls: [{ id: opts.callId, name: 'read_file', arguments: '{"path":"a.ts"}' }],
      },
    ].map((x) => JSON.stringify(x)).join('\n') + '\n',
  );
  fs.writeFileSync(
    path.join(dir, 'updates.jsonl'),
    opts.updates.map((u) => JSON.stringify({
      // timestamp 秒级；agentTimestampMs 才是 ms 精度
      timestamp: Math.floor((u.agentTimestampMs ?? opts.baseMs) / 1000),
      method: 'session/update',
      params: {
        sessionId: name,
        update: {
          sessionUpdate: u.sessionUpdate,
          toolCallId: u.toolCallId,
          ...(u.sessionUpdate === 'tool_call' ? { title: 'read_file' } : {}),
          ...(u.status ? { status: u.status } : {}),
        },
        ...(u.agentTimestampMs != null ? { _meta: { agentTimestampMs: u.agentTimestampMs } } : {}),
      },
    })).join('\n') + '\n',
  );
  return dir;
}

async function toolPartOf(name: string, dir: string) {
  const messages = await listGrokCodeMessages({ sessionId: name, sessionDir: dir });
  const unified = messages.map((m) => convertGrokMessage(m, name));
  const parts = unified.flatMap((m: any) => m.parts || []);
  const part = parts.find((p: any) => p.type === 'tool');
  expect(part).toBeDefined();
  return part as any;
}

describe('grok tool part state.time', () => {
  const base = Date.now() - 120_000;

  it('tool_call + 两次 tool_call_update（不同秒）→ state.time 取首次 tool_call 与最后一次 update', async () => {
    const callId = 'call-span-1';
    const dir = writeSession('span-basic', {
      baseMs: base,
      callId,
      updates: [
        { sessionUpdate: 'tool_call', toolCallId: callId, agentTimestampMs: base },
        { sessionUpdate: 'tool_call_update', toolCallId: callId, status: 'in_progress', agentTimestampMs: base + 3000 },
        { sessionUpdate: 'tool_call_update', toolCallId: callId, status: 'completed', agentTimestampMs: base + 7000 },
      ],
    });
    const part = await toolPartOf('span-basic', dir);
    expect(part.state.time).toEqual({ start: base, end: base + 7000 });
    expect(part.state.status).toBe('completed');
  });

  it('同秒多次 update → end == start（dur=0，秒级精度现实）', async () => {
    const callId = 'call-span-same-second';
    const dir = writeSession('span-same-second', {
      baseMs: base,
      callId,
      updates: [
        // 无 agentTimestampMs 时只靠秒级 timestamp
        { sessionUpdate: 'tool_call', toolCallId: callId },
        { sessionUpdate: 'tool_call_update', toolCallId: callId, status: 'completed' },
      ],
    });
    const part = await toolPartOf('span-same-second', dir);
    expect(part.state.time).toEqual({
      start: Math.floor(base / 1000) * 1000,
      end: Math.floor(base / 1000) * 1000,
    });
  });

  it('只有 tool_call 没有 update → 不写 state.time（无结束时刻，不估算）', async () => {
    const callId = 'call-span-no-update';
    const dir = writeSession('span-no-update', {
      baseMs: base,
      callId,
      updates: [{ sessionUpdate: 'tool_call', toolCallId: callId, agentTimestampMs: base }],
    });
    const part = await toolPartOf('span-no-update', dir);
    expect(part.state.time).toBeUndefined();
    // 顶层 time 口径不变（仍为解码窗口内的 tool 墙钟）
    expect(part.time).toEqual({ start: base, end: base });
  });

  it('update 的 toolCallId 不匹配 → 不写 state.time', async () => {
    const callId = 'call-span-mismatch';
    const dir = writeSession('span-mismatch', {
      baseMs: base,
      callId,
      updates: [
        { sessionUpdate: 'tool_call', toolCallId: callId, agentTimestampMs: base },
        { sessionUpdate: 'tool_call_update', toolCallId: 'call-other', agentTimestampMs: base + 4000 },
      ],
    });
    const part = await toolPartOf('span-mismatch', dir);
    expect(part.state.time).toBeUndefined();
  });
});
