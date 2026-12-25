/**
 * kimi wire 的 tool.call / tool.result 外层 time(ms) → tool part state.time，
 * 供 extractToolCalls 算 dur_ms；配对不上就留空，不用 message 时间估算。
 */

import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { listKimiCodeSessions } from './kimi-code';
import { getKimiSessionDetail } from './kimi-source';
import { extractToolCalls } from '../store/session-tool-calls';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-tool-time-'));
const prevEnv = process.env.KIMI_DATA_DIR;
const SID = 'session_tool_time';
let sessionDir = '';

function loop(event: Record<string, unknown>, time: number): string {
  return JSON.stringify({ type: 'context.append_loop_event', agentId: 'main', event, time });
}

beforeAll(() => {
  process.env.KIMI_DATA_DIR = tmpRoot;
  sessionDir = path.join(tmpRoot, 'sessions', 'wd_test', SID);
  fs.mkdirSync(path.join(sessionDir, 'agents', 'main'), { recursive: true });
  fs.writeFileSync(
    path.join(sessionDir, 'state.json'),
    JSON.stringify({
      id: SID,
      version: 2,
      cwd: '/tmp',
      createdAt: 1000,
      updatedAt: 4000,
      archived: false,
      title: 'tool time',
      isCustomTitle: true,
    }),
  );
  fs.writeFileSync(
    path.join(tmpRoot, 'session_index.jsonl'),
    JSON.stringify({ sessionId: SID, sessionDir, workDir: '/tmp' }) + '\n',
  );

  const su = { turnId: '0', step: 1, stepUuid: 'step-1' };
  const wire = [
    loop({ type: 'step.begin', uuid: 'b1', ...su }, 1000),
    // call_1：正常配对 → 500ms
    loop({ type: 'tool.call', uuid: 'u-call-1', toolCallId: 'call_1', name: 'Bash', args: { command: 'ls' }, ...su }, 2000),
    loop({ type: 'tool.result', uuid: 'u-res-1', parentUuid: 'u-call-1', toolCallId: 'call_1', result: { output: 'ok' }, ...su }, 2500),
    // call_2：正常配对 → 400ms
    loop({ type: 'tool.call', uuid: 'u-call-2', toolCallId: 'call_2', name: 'Read', args: { file_path: '/a' }, ...su }, 2600),
    loop({ type: 'tool.result', uuid: 'u-res-2', parentUuid: 'u-call-2', toolCallId: 'call_2', result: { output: 'file' }, ...su }, 3000),
    // 孤儿 result：没有对应 tool.call
    loop({ type: 'tool.result', uuid: 'u-res-orphan', parentUuid: 'u-call-ghost', toolCallId: 'call_ghost', result: { output: 'x' }, ...su }, 3050),
    // call_3：时间倒序 → 不给 state.time
    loop({ type: 'tool.call', uuid: 'u-call-3', toolCallId: 'call_3', name: 'Grep', args: { pattern: 'x' }, ...su }, 3200),
    loop({ type: 'tool.result', uuid: 'u-res-3', parentUuid: 'u-call-3', toolCallId: 'call_3', result: { output: 'y' }, ...su }, 3100),
    // call_4：只有 tool.call 没有 result（进行中）→ 只带起点，供前端读秒
    loop({ type: 'tool.call', uuid: 'u-call-4', toolCallId: 'call_4', name: 'Write', args: { file_path: '/b' }, ...su }, 3300),
    loop({ type: 'step.end', uuid: 'e1', ...su, finishReason: 'tool_use', llmFirstTokenLatencyMs: 100, llmStreamDurationMs: 200 }, 4000),
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(sessionDir, 'agents', 'main', 'wire.jsonl'), wire);
});

afterAll(() => {
  if (prevEnv === undefined) delete process.env.KIMI_DATA_DIR;
  else process.env.KIMI_DATA_DIR = prevEnv;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('kimi tool.call/tool.result 耗时', () => {
  test('按 toolCallId 配对成 state.time；孤儿 result 不产生 part；倒序留空', async () => {
    const sessions = await listKimiCodeSessions({ fresh: true });
    expect(sessions.some(s => s.sessionId === SID)).toBe(true);

    const detail = await getKimiSessionDetail(SID, sessionDir);
    expect(detail).not.toBeNull();
    const toolParts = detail!.messages
      .flatMap(m => m.parts || [])
      .filter((p: any) => p.type === 'tool');
    expect(toolParts).toHaveLength(4);
    expect(toolParts.map((p: any) => p.callID)).toEqual(['call_1', 'call_2', 'call_3', 'call_4']);

    const byCall = new Map(toolParts.map((p: any) => [p.callID, p]));
    expect((byCall.get('call_1') as any).state.time).toEqual({ start: 2000, end: 2500 });
    expect((byCall.get('call_2') as any).state.time).toEqual({ start: 2600, end: 3000 });
    // 时间倒序 → 不给 state.time
    expect((byCall.get('call_3') as any).state.time).toBeUndefined();
    // 进行中 (无 result) → status calling + 只有起点
    expect((byCall.get('call_4') as any).state.status).toBe('calling');
    expect((byCall.get('call_4') as any).state.time).toEqual({ start: 3300 });
    // 既有字段不受影响；耗时只进 state.time，不进 part 顶层 time
    expect((byCall.get('call_1') as any).state.status).toBe('completed');
    expect((byCall.get('call_1') as any).state.input).toEqual({ command: 'ls' });
    expect((byCall.get('call_1') as any).state.output).toEqual({ output: 'ok' });
    expect((byCall.get('call_1') as any).time).toBeUndefined();

    const rows = extractToolCalls(detail!.messages);
    const durByTool = new Map(rows.map(r => [`${r.tool}`, r.dur_ms]));
    expect(durByTool.get('Bash')).toBe(500);
    expect(durByTool.get('Read')).toBe(400);
    expect(durByTool.get('Grep')).toBeNull();
  });
});
