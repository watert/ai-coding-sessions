/**
 * kimi usage 归步 + decode TPS 分子。
 * 长工具把 step.end 拖出匹配窗时，用量不能贴到上一步；
 * responses API 的 output 含未流式 reasoning，不能拿去除短 stream。
 */
import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { listKimiCodeMessages } from './kimi-code';
import { kimiDecodeOutputTokens } from './kimi-source';
import type { KimiMessageItem } from './kimi-code';

describe('kimi usage 归步与 decode TPS', () => {
  test('工具超过 10s 时 usage.record 仍归到本步，不累加到上一步', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-usage-'));
    const dir = path.join(root, 'sessions', 'wd_t', 'session_long_tool');
    fs.mkdirSync(path.join(dir, 'agents', 'main'), { recursive: true });
    const loop = (event: Record<string, unknown>, time: number) =>
      JSON.stringify({ type: 'context.append_loop_event', agentId: 'main', event, time });
    const usage = (output: number, time: number) =>
      JSON.stringify({
        type: 'usage.record', model: 'commandcode/dsv41f', time,
        usage: { inputOther: 10, output, inputCacheRead: 0, inputCacheCreation: 0 },
      });
    const wire = [
      loop({ type: 'step.begin', uuid: 's1', turnId: '0', step: 1 }, 1_000),
      loop({ type: 'tool.call', uuid: 'c1', turnId: '0', step: 1, stepUuid: 's1', toolCallId: 'c1', name: 'Bash', args: { command: 'ls' } }, 1_900),
      loop({ type: 'step.end', uuid: 's1', turnId: '0', step: 1, finishReason: 'tool_use', llmFirstTokenLatencyMs: 500, llmStreamDurationMs: 200 }, 2_000),
      usage(100, 1_950),
      loop({ type: 'step.begin', uuid: 's2', turnId: '0', step: 2 }, 2_100),
      loop({ type: 'tool.call', uuid: 'c2', turnId: '0', step: 2, stepUuid: 's2', toolCallId: 'c2', name: 'Agent', args: { prompt: 'x' } }, 5_000),
      // 模型在 5s 返回，工具跑到 25s 才 step.end。旧逻辑会把 2000 token 贴到 s1 的 200ms 窗口上
      usage(2_000, 5_000),
      loop({ type: 'tool.result', uuid: 'r2', parentUuid: 'c2', result: { ok: true } }, 25_000),
      loop({ type: 'step.end', uuid: 's2', turnId: '0', step: 2, finishReason: 'tool_use', llmFirstTokenLatencyMs: 800, llmStreamDurationMs: 4_000 }, 25_000),
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(dir, 'agents', 'main', 'wire.jsonl'), wire);

    const msgs = await listKimiCodeMessages({ sessionId: 'session_long_tool', sessionDir: dir });
    const asst = msgs.filter(m => m.role === 'assistant');
    expect(asst.map(m => m.usage?.output)).toEqual([100, 2_000]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('output 装不进可见文本时，decode 分子改用可见内容粗估', () => {
    const msg: KimiMessageItem = {
      uuid: 'u1',
      sessionId: 'session_decode',
      role: 'assistant',
      timestamp: 1_000,
      usage: { inputOther: 1, output: 1269, inputCacheRead: 0, inputCacheCreation: 0 },
      streamDurationMs: 268,
      parts: [
        { type: 'reasoning', text: '' },
        { type: 'tool', state: { input: { command: 'rg -n foo notes.md' } } },
      ],
      toolCalls: [],
      text: '',
    };
    const tokens = kimiDecodeOutputTokens(msg);
    expect(tokens).toBeGreaterThan(0);
    expect(tokens).toBeLessThan(100);
    // 短窗口直接不算
    expect(kimiDecodeOutputTokens({ ...msg, streamDurationMs: 28 })).toBe(0);
    // 可见文本装得下就信 provider（output <= 字符数）
    const prose = {
      ...msg,
      usage: { inputOther: 1, output: 1993, inputCacheRead: 0, inputCacheCreation: 0 },
      streamDurationMs: 6179,
      parts: [{ type: 'text', text: '读完了这段点评正文'.repeat(250) }],
    };
    expect(kimiDecodeOutputTokens(prose)).toBe(1993);
  });
});
