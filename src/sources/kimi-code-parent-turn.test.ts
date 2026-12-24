import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { listKimiCodeMessages } from './kimi-code';
import { groupMessagesByUser, type OpenCodeMessage } from '../core/opencode';

describe('kimi turnId 与 user 父级映射', () => {
  test('存在 kind=task 后台 turn 时不错位、不越界丢 parentID，压缩后 trend context 取末条', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-parent-turn-'));
    try {
      const dir = path.join(root, 'session_test_parent');
      fs.mkdirSync(path.join(dir, 'agents', 'main'), { recursive: true });
      const base = 1_000_000;
      const prompt = (turnId: number, kind: string, text: string, t: number) => ({
        type: 'turn.prompt', turnId, origin: { kind }, input: [{ type: 'text', text }], time: t,
      });
      const appendUser = (kind: string, text: string, t: number) => ({
        type: 'context.append_message', time: t,
        message: { role: 'user', content: [{ type: 'text', text }], origin: { kind } },
      });
      const step = (turnId: number, uuid: string, begin: number, ctxIn: number, out: number, text: string) => {
        const ev = (event: Record<string, unknown>, time: number) => ({ type: 'context.append_loop_event', time, event });
        return [
          ev({ type: 'step.begin', uuid: `b-${uuid}`, turnId, step: 1, stepUuid: uuid }, begin),
          ev({ type: 'content.part', uuid: `p-${uuid}`, turnId, step: 1, stepUuid: uuid, part: { type: 'text', text } }, begin + 5),
          ev({ type: 'step.end', uuid: `e-${uuid}`, turnId, step: 1, stepUuid: uuid, finishReason: 'end_turn' }, begin + 20),
          { type: 'usage.record', time: begin + 10, usage: { inputOther: ctxIn, output: out, inputCacheRead: 0, inputCacheCreation: 0 } },
        ];
      };

      const wire = [
        prompt(0, 'user', '第一条', base),
        appendUser('user', '第一条', base + 2),
        ...step(0, 's0', base + 10, 10_000, 100, 'r0'),

        prompt(1, 'task', '后台任务 1 完成', base + 1000),
        appendUser('task', '后台任务 1 完成', base + 1001),
        ...step(1, 's1', base + 1010, 200_000, 100, 'task-r1'),

        prompt(2, 'user', '第二条', base + 2000),
        appendUser('user', '第二条', base + 2002),
        ...step(2, 's2', base + 2010, 210_000, 100, 'r2'),

        { type: 'full_compaction.begin', source: 'manual', time: base + 3000 },
        { type: 'context.apply_compaction', time: base + 3500, summary: 'sum', tokensBefore: 210000, tokensAfter: 40000, compactedCount: 20, keptUserMessageCount: 2 },
        { type: 'full_compaction.complete', time: base + 3500 },

        prompt(3, 'user', '第三条（压缩后）', base + 5000),
        appendUser('user', '第三条（压缩后）', base + 5002),
        ...step(3, 's3a', base + 5010, 40_000, 100, 'r3a'),
        ...step(3, 's3b', base + 5100, 56_000, 100, 'r3b'),
      ].map(e => JSON.stringify(e)).join('\n') + '\n';

      fs.writeFileSync(path.join(dir, 'agents', 'main', 'wire.jsonl'), wire);
      const items = await listKimiCodeMessages({ sessionId: 'session_test_parent', sessionDir: dir });
      const users = items.filter(m => m.role === 'user');
      expect(users.map(u => u.text)).toEqual(['第一条', '第二条', '第三条（压缩后）']);

      const byId = new Map(items.map(m => [m.uuid, m]));
      const assistants = items.filter(m => m.role === 'assistant' && m.uuid.startsWith('kimi-step-'));
      // 压缩后那轮（turn 3）原先 turnIdx=3 越界 → parentID=undefined；这里必须精确指向第三条 user
      const s3b = assistants.find(a => a.text === 'r3b')!;
      expect(s3b.parentID).toBe(users[2].uuid);
      // turn 2 原先会错指到第三条 user（03:52 穿越）；这里应指向第二条
      const s2 = assistants.find(a => a.text === 'r2')!;
      expect(s2.parentID).toBe(users[1].uuid);
      // task turn 1 没有独立 userMessage，应挂到其之前最近的「第一条」
      const taskS1 = assistants.find(a => a.text === 'task-r1')!;
      expect(taskS1.parentID).toBe(users[0].uuid);

      // 用 OpenCodeMessage 形状跑 groupMessagesByUser，确认压缩后桶里只有本轮 step
      const ocMsgs: OpenCodeMessage[] = items.map(m => ({
        info: { id: m.uuid, role: m.role, parentID: m.parentID, time: { created: m.timestamp, completed: m.timestamp }, tokens: m.lastStepUsage ? { input: m.lastStepUsage.inputOther, cache: { read: m.lastStepUsage.inputCacheRead } } : undefined } as any,
        parts: m.parts as any,
      } as any));
      const groups = groupMessagesByUser(ocMsgs);
      const g3 = groups[users[2].uuid].msgs;
      expect(g3).toHaveLength(2);
      expect(byId.size).toBe(items.length);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
