import { describe, expect, it } from 'bun:test';
import { countGrokToolCallStats, foldGrokBackendToolStats } from './grok-source';
import { grokBackendToolRoundKey } from './grok-code';

const WS = 'ws_75177b30-0e9b-9178-b968-ea9669850b14_call-3771cc70-f958-4234-87cb-6a4ace16aa36';

describe('grok tool 统计：子动作计数 + backend 搜索按轮折叠', () => {
  it('roundKey：ws_/ctc_ 解析出 (类型,响应id,call组)，普通 id 返回 null', () => {
    expect(grokBackendToolRoundKey(`${WS}-2`)).toBe(
      'ws|75177b30-0e9b-9178-b968-ea9669850b14|call-3771cc70-f958-4234-87cb-6a4ace16aa36',
    );
    expect(grokBackendToolRoundKey('ctc_aaa_call-bbb-19')).toBe('ctc|aaa|call-bbb');
    expect(grokBackendToolRoundKey('call-4e20bcd2-d0f7-4fa8-8496-897f221dc64f-146')).toBeNull();
    expect(grokBackendToolRoundKey('')).toBeNull();
  });

  it('同一轮（同类型+响应+call组）的 N 个子动作折成 1 次', () => {
    const parts = [
      { callID: `${WS}-2`, status: 'completed' },
      { callID: `${WS}-3`, status: 'completed' },
      { callID: `${WS}-17`, status: 'completed' },
    ];
    expect(foldGrokBackendToolStats(parts)).toEqual({ total: 1, success: 1, failed: 0 });
  });

  it('不同轮分别计数；ws 与 ctc 即使同 call 组也是两轮', () => {
    const parts = [
      { callID: 'ws_r1_call-g1-1', status: 'completed' },
      { callID: 'ws_r1_call-g1-2', status: 'completed' },
      { callID: 'ctc_r1_call-g1-3', status: 'completed' },
      { callID: 'ws_r2_call-g2-1', status: 'completed' },
    ];
    expect(foldGrokBackendToolStats(parts)).toEqual({ total: 3, success: 3, failed: 0 });
  });

  it('轮内任一子动作失败则整轮 failed；普通工具不受影响', () => {
    const parts = [
      { callID: `${WS}-2`, status: 'completed' },
      { callID: `${WS}-3`, status: 'failed' },
      { callID: 'call-normal-1', status: 'completed' },
      { callID: 'call-normal-2', status: 'failed' },
    ];
    expect(foldGrokBackendToolStats(parts)).toEqual({ total: 3, success: 1, failed: 2 });
  });

  it('无终态（calling）的轮只计入 total，不算 success/failed', () => {
    const parts = [
      { callID: `${WS}-2`, status: 'calling' },
      { callID: `${WS}-3`, status: 'calling' },
    ];
    expect(foldGrokBackendToolStats(parts)).toEqual({ total: 1, success: 0, failed: 0 });
  });

  it('子动作计数：每个 tool part 各计 1，不折叠（total_tool_calls 口径）', () => {
    const parts = [
      { callID: `${WS}-2`, status: 'completed' },
      { callID: `${WS}-3`, status: 'completed' },
      { callID: `${WS}-17`, status: 'completed' },
      { callID: 'call-normal-1', status: 'failed' },
      { callID: 'call-normal-2', status: 'calling' },
    ];
    expect(countGrokToolCallStats(parts)).toEqual({ total: 5, success: 3, failed: 1 });
    // 与轮口径对照：backend 3 子动作折 1 轮 + 2 个非 backend = 3 轮
    expect(foldGrokBackendToolStats(parts).total).toBe(3);
  });
});
