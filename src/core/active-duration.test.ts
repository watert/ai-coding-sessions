import { describe, expect, it } from 'bun:test';
import { activeDurationFromSession, punchWaitHoles, sumUserPromptActiveMs } from './active-duration';

describe('user prompt active duration', () => {
  const t = (m: number) => m * 60_000;

  it('两轮之间的空等不算进执行时长', () => {
    const base = t(10);
    const ms = sumUserPromptActiveMs([
      { role: 'user', start: base },
      { role: 'assistant', start: base + t(1), end: base + t(8) },
      { role: 'user', start: base + t(70) },
      { role: 'assistant', start: base + t(71), end: base + t(75) },
    ]);
    expect(ms).toBe(t(8) + t(5));
  });

  it('insert / queued 不另起一轮, interrupt 会切开', () => {
    expect(sumUserPromptActiveMs([
      { role: 'user', start: 1_000 },
      { role: 'assistant', start: 2_000, end: 5_000 },
      { role: 'user', start: 4_000, origin: 'insert' },
      { role: 'assistant', start: 6_000, end: 9_000 },
    ])).toBe(8_000);

    expect(sumUserPromptActiveMs([
      { role: 'user', start: 1_000 },
      { role: 'assistant', start: 2_000, end: 5_000 },
      { role: 'user', start: 4_000, origin: 'queued' },
      { role: 'assistant', start: 6_000, end: 9_000 },
    ])).toBe(8_000);

    expect(sumUserPromptActiveMs([
      { role: 'user', start: 1_000 },
      { role: 'assistant', start: 2_000, end: 5_000 },
      { role: 'user', start: 20_000, origin: 'interrupt' },
      { role: 'assistant', start: 21_000, end: 24_000 },
    ])).toBe(4_000 + 4_000);
  });

  it('idle 把本轮推到结束标记, 且进行中不再把空等补到 now', () => {
    expect(sumUserPromptActiveMs([
      { role: 'user', start: 1_000 },
      { role: 'assistant', start: 2_000, end: 5_000 },
      { role: 'idle', start: 5_500, end: 5_500 },
    ], { inProgress: true, now: 5_500 + 60 * 60_000 })).toBe(4_500);
  });

  it('idle 之后隔很久的 compaction 另起一段, 中间空等不算', () => {
    expect(sumUserPromptActiveMs([
      { role: 'user', start: 1_000 },
      { role: 'assistant', start: 2_000, end: 5_000 },
      { role: 'idle', start: 5_500 },
      { role: 'assistant', start: 100_000, end: 103_000 },
    ])).toBe(4_500 + 3_000);
  });

  it('subagent / question 的等待从本轮里挖掉, 未完成的也不补到 now', () => {
    const punched = punchWaitHoles(1_000, 9_000, [
      { start: 2_000, end: 8_000 },
      { start: 3_000, end: 6_000 },
    ]);
    expect(sumUserPromptActiveMs([
      { role: 'user', start: 1_000 },
      ...punched,
      { role: 'assistant', start: 8_000, end: 9_500 },
    ])).toBe(1_000 + 1_500);

    const open = punchWaitHoles(1_000, 9_000, [{ start: 2_000, end: 0 }]);
    expect(sumUserPromptActiveMs([
      { role: 'user', start: 1_000 },
      ...open,
    ], { inProgress: true, now: 9_000 + 60 * 60_000 })).toBe(1_000);
  });

  it('进行中且活动还新鲜时, 当前轮补到 now', () => {
    expect(sumUserPromptActiveMs([
      { role: 'user', start: 1_000 },
      { role: 'assistant', start: 2_000, end: 5_000 },
    ], { inProgress: true, now: 8_000 })).toBe(7_000);
  });

  it('只有 user prompt 时无法判断轮次结束', () => {
    expect(sumUserPromptActiveMs([
      { role: 'user', start: 1_000 },
      { role: 'user', start: 9_000 },
    ])).toBeNull();
  });

  it('列表 payload: userParts 与 assistant textParts 拼成各轮', () => {
    expect(activeDurationFromSession({
      session_status: 'done',
      userParts: [
        { role: 'user', startTime: 1_000 },
        { role: 'user', startTime: 50_000 },
      ],
      textParts: [
        { role: 'assistant', startTime: 2_000, endTime: 10_000 },
        { role: 'assistant', startTime: 51_000, endTime: 54_000 },
      ],
    })).toBe(9_000 + 4_000);
  });

  it('无 textParts 且 in-progress 时回退返回预存 active_duration_ms', () => {
    expect(activeDurationFromSession({
      session_status: 'in-progress',
      active_duration_ms: 12_345,
      userParts: [{ role: 'user', startTime: 1_000 }],
    })).toBe(12_345);
  });
});
