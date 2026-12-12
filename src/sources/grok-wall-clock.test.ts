/**
 * readGrokWallClockEvents 边界：thought→tools 同 step、多 turn、user multi-chunk
 */
import { describe, expect, it, afterAll } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  readGrokWallClockEvents,
  attachGrokWallClockTimestamps,
  listGrokCodeMessages,
  type GrokMessageItem,
  type GrokWallClockEvents,
} from './grok-code';
import { convertGrokMessage } from './grok-source';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-wall-'));

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function writeUpdates(name: string, rows: unknown[]): string {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'updates.jsonl'),
    rows.map((x) => JSON.stringify(x)).join('\n') + (rows.length ? '\n' : ''),
  );
  return dir;
}

function row(
  sessionUpdate: string,
  agentTimestampMs: number,
  extra: Record<string, unknown> = {},
  metaExtra: Record<string, unknown> = {},
) {
  return {
    timestamp: Math.floor(agentTimestampMs / 1000),
    method: 'session/update',
    params: {
      update: { sessionUpdate, ...extra },
      _meta: { agentTimestampMs, ...metaExtra },
    },
  };
}

describe('readGrokWallClockEvents', () => {
  const t0 = 1_700_000_000_000;

  it('thought → tools 同 step 不拆', () => {
    const dir = writeUpdates('same-step', [
      row('user_message_chunk', t0),
      row('agent_thought_chunk', t0 + 100),
      row('agent_message_chunk', t0 + 200),
      row('tool_call', t0 + 300, { toolCallId: 'c1' }),
      row('tool_call', t0 + 301, { toolCallId: 'c2' }),
      row('tool_call_update', t0 + 500, { toolCallId: 'c1', status: 'completed' }),
      row('tool_call_update', t0 + 510, { toolCallId: 'c2', status: 'completed' }),
      row('turn_completed', t0 + 600),
    ]);
    const w = readGrokWallClockEvents(dir);
    expect(w.userStarts).toEqual([t0]);
    expect(w.assistantStarts).toEqual([t0 + 100]); // thought 开步，tools 不新开
    expect(w.turnEnds).toEqual([t0 + 600]);
    expect(w.toolTimes.get('c1')).toEqual({ start: t0 + 300, end: t0 + 500 });
    expect(w.toolTimes.get('c2')).toEqual({ start: t0 + 301, end: t0 + 510 });
    expect(w.toolSpans.get('c1')).toEqual({ start: t0 + 300, end: t0 + 500 });
  });

  it('tools 完成后下一批 tool_call 新 step', () => {
    const dir = writeUpdates('next-batch', [
      row('user_message_chunk', t0),
      row('tool_call', t0 + 100, { toolCallId: 'a1' }),
      row('tool_call_update', t0 + 200, { toolCallId: 'a1', status: 'completed' }),
      row('tool_call', t0 + 1000, { toolCallId: 'b1' }),
      row('tool_call_update', t0 + 1100, { toolCallId: 'b1', status: 'completed' }),
      row('agent_message_chunk', t0 + 1200),
      row('turn_completed', t0 + 1300),
    ]);
    const w = readGrokWallClockEvents(dir);
    expect(w.assistantStarts).toEqual([t0 + 100, t0 + 1000]);
  });

  it('多 user turn / 多 turn_completed', () => {
    const dir = writeUpdates('multi-turn', [
      row('user_message_chunk', t0),
      row('agent_message_chunk', t0 + 50),
      row('turn_completed', t0 + 100),
      row('user_message_chunk', t0 + 5000),
      row('tool_call', t0 + 5100, { toolCallId: 'x' }),
      row('tool_call_update', t0 + 5200, { toolCallId: 'x', status: 'completed' }),
      row('turn_completed', t0 + 5300),
    ]);
    const w = readGrokWallClockEvents(dir);
    expect(w.userStarts).toEqual([t0, t0 + 5000]);
    expect(w.turnEnds).toEqual([t0 + 100, t0 + 5300]);
    expect(w.assistantStarts).toEqual([t0 + 50, t0 + 5100]);
  });

  it('同 user 多 chunk 只记一个 start（间隔 ≤50ms）', () => {
    const dir = writeUpdates('user-chunks', [
      row('user_message_chunk', t0),
      row('user_message_chunk', t0 + 10),
      row('user_message_chunk', t0 + 40),
      row('agent_message_chunk', t0 + 100),
    ]);
    const w = readGrokWallClockEvents(dir);
    expect(w.userStarts).toEqual([t0]);
  });

  it('同 user chunk 间隔 >50ms 记为新 user start', () => {
    const dir = writeUpdates('user-gap', [
      row('user_message_chunk', t0),
      row('user_message_chunk', t0 + 100),
    ]);
    const w = readGrokWallClockEvents(dir);
    expect(w.userStarts).toEqual([t0, t0 + 100]);
  });

  it('空 updates → 空结果', () => {
    const dir = writeUpdates('empty', []);
    const w = readGrokWallClockEvents(dir);
    expect(w.userStarts).toEqual([]);
    expect(w.assistantStarts).toEqual([]);
    expect(w.turnEnds).toEqual([]);
    expect(w.toolTimes.size).toBe(0);
    expect(w.toolSpans.size).toBe(0);
  });

  it('toolSpans 的 end 取最后一次 update（任意 status），与 toolTimes 终态 end 区分', () => {
    const dir = writeUpdates('span-last-update', [
      row('tool_call', t0, { toolCallId: 's1' }),
      row('tool_call_update', t0 + 200, { toolCallId: 's1' }),
      row('tool_call_update', t0 + 900, { toolCallId: 's1', status: 'completed' }),
      row('tool_call', t0 + 1000, { toolCallId: 's2' }),
      row('tool_call_update', t0 + 1200, { toolCallId: 's2' }),
    ]);
    const w = readGrokWallClockEvents(dir);
    expect(w.toolSpans.get('s1')).toEqual({ start: t0, end: t0 + 900 });
    // s2 无终态 update：toolTimes 无 end，toolSpans 有最后 update 时刻
    expect(w.toolTimes.get('s2')?.end).toBeUndefined();
    expect(w.toolSpans.get('s2')).toEqual({ start: t0 + 1000, end: t0 + 1200 });
  });
});

function mkMsg(
  role: 'user' | 'assistant',
  uuid: string,
  extra: Partial<GrokMessageItem> = {},
): GrokMessageItem {
  return {
    uuid,
    sessionId: 's-wall',
    role,
    timestamp: 0,
    text: role === 'user' ? `<user_query>${uuid}</user_query>` : uuid,
    toolCalls: [],
    ...extra,
  };
}

describe('attachGrokWallClockTimestamps turn 分桶与兜底', () => {
  const t0 = 1_700_000_000_000;
  const t1 = t0 + 10_000;

  it('Turn 0 溢出 assistant 步不跨轮吃掉 Turn 1 的 assistantStarts 与 turnEnds', () => {
    const msgs: GrokMessageItem[] = [
      mkMsg('user', 'u0'),
      mkMsg('assistant', 'a0-0'),
      mkMsg('assistant', 'a0-1'), // 溢出步：Turn 0 桶里只有 1 个 assistantStart
      mkMsg('user', 'u1'),
      mkMsg('assistant', 'a1-0'),
    ];
    const wall: GrokWallClockEvents = {
      userStarts: [t0, t1],
      assistantStarts: [t0 + 100, t1 + 100],
      turnEnds: [t0 + 500, t1 + 500],
      toolTimes: new Map(),
      toolSpans: new Map(),
    };
    attachGrokWallClockTimestamps(msgs, { wall });

    expect(msgs[0].timestamp).toBe(t0);
    expect(msgs[0].timeSource).toBe('wall');

    expect(msgs[1].timestamp).toBe(t0 + 100);
    expect(msgs[1].completedAt).toBe(t0 + 500);
    expect(msgs[1].timeSource).toBe('wall');

    // a0-1 回落到 Turn 0 末条墙钟之后 +1ms，不能越过 t1 或吃掉 t1 + 100
    expect(msgs[2].timestamp).toBe(t0 + 501);
    expect(msgs[2].completedAt).toBe(t0 + 501);
    expect(msgs[2].timeSource).toBe('synthetic');
    expect(msgs[2].timestamp).toBeLessThan(t1);

    // Turn 1 完整保留自己的墙钟
    expect(msgs[3].timestamp).toBe(t1);
    expect(msgs[3].timeSource).toBe('wall');
    expect(msgs[4].timestamp).toBe(t1 + 100);
    expect(msgs[4].completedAt).toBe(t1 + 500);
    expect(msgs[4].timeSource).toBe('wall');
  });

  it('Turn 0 多余 assistantStarts 与错位 turnEnds 不污染 Turn 1', () => {
    const msgs: GrokMessageItem[] = [
      mkMsg('user', 'u0'),
      mkMsg('assistant', 'a0-0'),
      mkMsg('user', 'u1'),
      mkMsg('assistant', 'a1-0'),
    ];
    const wall: GrokWallClockEvents = {
      userStarts: [t0, t1],
      // 首条早于 t0 归桶 0；t0+300 在桶 0 多余；Turn 1 自己有一个 t1+200
      assistantStarts: [t0 - 20, t0 + 300, t1 + 200],
      // 首条早于 t0 应丢弃；Turn 0 无 turn_completed；只有 Turn 1 有 t1+600
      turnEnds: [t0 - 10, t1 + 600],
      toolTimes: new Map(),
      toolSpans: new Map(),
    };
    attachGrokWallClockTimestamps(msgs, { wall });

    expect(msgs[1].timestamp).toBe(t0 - 20);
    // a0-0 用桶内下一条 assistantStart - 1 做 done，不跨吃 t1 + 600
    expect(msgs[1].completedAt).toBe(t0 + 299);
    expect(msgs[3].timestamp).toBe(t1 + 200);
    expect(msgs[3].completedAt).toBe(t1 + 600);
  });

  it('assistantStarts 耗尽时用 wall.toolTimes 兜底真实墙钟并按 turn 窗口钳制', () => {
    const msgs: GrokMessageItem[] = [
      mkMsg('user', 'u0'),
      mkMsg('assistant', 'a0-0'),
      mkMsg('assistant', 'a0-tool', {
        toolCalls: [
          { toolCallId: 'tc1', name: 'read_file', args: {} },
          { toolCallId: 'tc2', name: 'bash', args: {} },
        ],
      }),
      mkMsg('assistant', 'a0-no-end', {
        toolCalls: [{ toolCallId: 'tc3', name: 'bash', args: {} }],
      }),
      mkMsg('user', 'u1'),
      mkMsg('assistant', 'a1-0'),
    ];
    const wall: GrokWallClockEvents = {
      userStarts: [t0, t1],
      assistantStarts: [t0 + 100, t1 + 50],
      turnEnds: [t0 + 200, t1 + 300],
      toolTimes: new Map([
        ['tc1', { start: t0 + 1000, end: t0 + 1500 }],
        // end 越界超过 t1，应被钳制到 < t1
        ['tc2', { start: t0 + 1200, end: t1 + 500 }],
        // 缺失 end，completedAt 应回落 m.timestamp
        ['tc3', { start: t0 + 2000 }],
      ]),
      toolSpans: new Map(),
    };
    attachGrokWallClockTimestamps(msgs, { wall });

    expect(msgs[2].timestamp).toBe(t0 + 1000);
    expect(msgs[2].completedAt).toBe(t1 - 1);
    expect(msgs[2].timeSource).toBe('wall');

    expect(msgs[3].timestamp).toBe(t0 + 2000);
    expect(msgs[3].completedAt).toBe(t0 + 2000);
    expect(msgs[3].timeSource).toBe('wall');

    // Turn 1 仍拿自己的墙钟
    expect(msgs[5].timestamp).toBe(t1 + 50);
    expect(msgs[5].completedAt).toBe(t1 + 300);
  });

  it('无真实时间回落 synthetic：若前一条未带墙钟则从 userAnchors[turnIdx] 起算，且不超过下一轮 userStart', () => {
    const msgs: GrokMessageItem[] = [
      mkMsg('user', 'u0'),
      mkMsg('assistant', 'a0-0', { timestamp: 999_999_999_999 }), // 脏占位，非 wall
      mkMsg('assistant', 'a0-1'),
      mkMsg('assistant', 'a0-2'),
      mkMsg('user', 'u1'),
    ];
    const wall: GrokWallClockEvents = {
      userStarts: [t0, t0 + 2],
      assistantStarts: [],
      turnEnds: [],
      toolTimes: new Map(),
      toolSpans: new Map(),
    };
    attachGrokWallClockTimestamps(msgs, { wall });

    expect(msgs[1].timestamp).toBe(t0 + 1);
    expect(msgs[1].completedAt).toBe(t0 + 1);
    expect(msgs[1].timeSource).toBe('synthetic');
    // 紧邻下一轮 t0+2，均被钳制在 <= t0 + 1
    expect(msgs[2].timestamp).toBeLessThan(t0 + 2);
    expect(msgs[3].timestamp).toBeLessThan(t0 + 2);
    expect(msgs[4].timestamp).toBe(t0 + 2);
  });
});

describe('prorated token 标记（grok-code → grok-source）', () => {
  it('单轮多 assistant 均分 usage 时置 prorated=true，单步不置 prorated', async () => {
    const base = 1_700_000_000_000;
    const makeSess = (name: string, assistantCount: number) => {
      const dir = path.join(tmpRoot, name);
      fs.mkdirSync(dir, { recursive: true });
      const iso = new Date(base).toISOString();
      fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({
        info: { id: name },
        current_model_id: 'grok-4.6',
        created_at: iso,
        updated_at: iso,
        last_active_at: iso,
      }));
      const chatRows: unknown[] = [{ type: 'user', content: '<user_query>hi</user_query>' }];
      for (let i = 0; i < assistantCount; i++) {
        chatRows.push({
          type: 'assistant',
          content: `step-${i}`,
          model_id: 'grok-4.6',
          tool_calls: i + 1 < assistantCount ? [{ id: `c${i}`, name: 'read_file', arguments: '{}' }] : [],
        });
        if (i + 1 < assistantCount) {
          chatRows.push({ type: 'tool_result', tool_call_id: `c${i}`, content: 'ok' });
        }
      }
      fs.writeFileSync(
        path.join(dir, 'chat_history.jsonl'),
        chatRows.map((x) => JSON.stringify(x)).join('\n') + '\n',
      );
      fs.writeFileSync(
        path.join(dir, 'updates.jsonl'),
        [
          row('user_message_chunk', base),
          row('agent_message_chunk', base + 100),
          row('turn_completed', base + 500, {
            usage: { inputTokens: 100, outputTokens: 40, cachedReadTokens: 20, totalTokens: 140 },
          }),
        ].map((x) => JSON.stringify(x)).join('\n') + '\n',
      );
      return dir;
    };

    const multiMsgs = await listGrokCodeMessages({
      sessionId: 'prorated-multi',
      sessionDir: makeSess('prorated-multi', 2),
    });
    const multiAssistants = multiMsgs.filter((m) => m.role === 'assistant');
    expect(multiAssistants).toHaveLength(2);
    expect(multiAssistants[0].realUsage?.prorated).toBe(true);
    expect(multiAssistants[1].realUsage?.prorated).toBe(true);
    const unifiedMulti = convertGrokMessage(multiAssistants[0], 'prorated-multi');
    expect((unifiedMulti.info.tokens as any)?.prorated).toBe(true);

    const singleMsgs = await listGrokCodeMessages({
      sessionId: 'prorated-single',
      sessionDir: makeSess('prorated-single', 1),
    });
    const singleAssistants = singleMsgs.filter((m) => m.role === 'assistant');
    expect(singleAssistants).toHaveLength(1);
    expect(singleAssistants[0].realUsage?.prorated).toBeUndefined();
    const unifiedSingle = convertGrokMessage(singleAssistants[0], 'prorated-single');
    expect((unifiedSingle.info.tokens as any)?.prorated).toBeUndefined();
  });
});
