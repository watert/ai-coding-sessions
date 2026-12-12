/**
 * session-l1 单元测试：condensed 默认突发折叠 / verbose 参数折叠 / 正文保真 / turn 选择器 / Markdown 渲染
 */

import { describe, expect, test } from 'bun:test';
import {
  buildL1Rounds,
  compactL1ToolInput,
  formatL1RoundsMarkdown,
  parseTurnSelector,
  sanitizeL1Text,
} from './session-l1';

const sampleMessages = [
  {
    info: { id: 'u0', role: 'user', time: { created: 1000 } },
    parts: [{ type: 'text', text: '请帮我排查并修复认证模块里的重复回调问题，保留完整说明。' }],
  },
  {
    info: {
      id: 'a0_1',
      role: 'assistant',
      parentID: 'u0',
      model: { providerID: 'opencode-go', modelID: 'kimi-k3' },
      time: { created: 1100 },
    },
    parts: [
      { type: 'thinking', text: '内部推理：先读文件再检索调用方' },
      {
        type: 'tool',
        tool: 'read_file',
        callID: 'c1',
        state: {
          status: 'completed',
          input: { path: 'src/auth/callback.ts', startLine: 1 },
          output: 'X'.repeat(5000),
        },
      },
      {
        type: 'tool',
        tool: 'grep',
        callID: 'c2',
        state: {
          status: 'completed',
          input: { pattern: 'handleCallback', path: 'src/' },
          output: 'match line 1\nmatch line 2',
        },
      },
    ],
  },
  {
    // 空正文 + thinking + 工具：不应打断工具突发
    info: { id: 'a0_2', role: 'assistant', parentID: 'u0', time: { created: 1500 } },
    parts: [
      { type: 'reasoning', text: '准备修改文件并跑测试' },
      { type: 'text', text: '   ' },
      {
        type: 'tool',
        tool: 'edit_file',
        callID: 'c3',
        state: {
          status: 'completed',
          input: {
            path: 'src/auth/callback.ts',
            old_string: 'const a = 1;\n'.repeat(30),
            new_string: 'const a = 2;\n'.repeat(30),
          },
          output: 'edited ok',
        },
      },
      {
        type: 'tool',
        tool: 'bash',
        callID: 'c4',
        state: {
          status: 'error',
          input: { command: 'bun test src/auth/callback.test.ts' },
          error: 'AssertionError: expected 200 to be 409',
        },
      },
    ],
  },
  {
    info: { id: 'a0_3', role: 'assistant', parentID: 'u0', time: { created: 2000 } },
    parts: [{ type: 'text', text: '已加上幂等键，但测试挂了一项，我先确认原因。'.repeat(20) }],
  },
  // Turn 1: interrupted（结尾停在 tool call）
  {
    info: { id: 'u1', role: 'user', time: { created: 3000 } },
    parts: [{ type: 'text', text: '把那个失败用例顺便修好' }],
  },
  {
    info: { id: 'a1_1', role: 'assistant', parentID: 'u1', time: { created: 3100 } },
    parts: [
      {
        type: 'tool',
        tool: 'write_file',
        callID: 'c5',
        state: {
          status: 'error',
          input: { path: 'src/auth/broken.ts', content: 'bad' },
          error: 'EACCES',
        },
      },
      {
        type: 'tool',
        tool: 'AskUser',
        callID: 'c6',
        state: {
          status: 'completed',
          output: 'Interrupted by user',
          metadata: { errorSeverity: 'soft', errorKind: 'aborted_user' },
        },
      },
    ],
  },
];

describe('session-l1', () => {
  test('默认 condensed 模式：工具突发折成 Grok TUI verb-count，thinking 与空白不打断突发', () => {
    const rounds = buildL1Rounds(sampleMessages);
    expect(rounds).toHaveLength(2);

    const r0 = rounds[0];
    expect(r0.turn).toBe(0);
    expect(r0.status).toBe('completed');
    expect(r0.tool_display).toBe('condensed');
    expect(r0.user_id).toBe('u0');
    expect(r0.i_start).toBe(0);
    expect(r0.i_end).toBe(4);
    expect(r0.tool_count).toBe(4);
    expect(r0.tool_error_hard).toBe(1);
    expect(r0.artifacts).toEqual(['src/auth/callback.ts']);

    // items 顺序应为：u0 text -> 单个合并的 tool_burst (msgs 1..2) -> a0_3 text
    expect(r0.items.map((x) => x.kind)).toEqual(['message', 'tool_burst', 'message']);
    const burst = r0.items[1];
    expect(burst.kind).toBe('tool_burst');
    if (burst.kind === 'tool_burst') {
      expect(burst.i_start).toBe(1);
      expect(burst.i_end).toBe(3);
      expect(burst.tool_count).toBe(4);
      expect(burst.failed_count).toBe(1);
      expect(burst.label).toBe('Read 1 file, Searched 1 pattern, Edited 1 file, Ran 1 command · 1 failed');
      // condensed 不泄露文件名或参数
      expect(burst.label).not.toContain('callback.ts');
    }

    // assistant 正文不被 600 字截断
    const finalMsg = r0.items[2];
    if (finalMsg.kind === 'message') {
      expect(finalMsg.text.length).toBeGreaterThan(400);
      expect(finalMsg.text).toBe('已加上幂等键，但测试挂了一项，我先确认原因。'.repeat(20));
    }

    // Turn 1: interrupted 轮保留尾部 tool_burst，失败的 write_file 不进 artifacts
    const r1 = rounds[1];
    expect(r1.turn).toBe(1);
    expect(r1.status).toBe('interrupted');
    expect(r1.tool_error_hard).toBe(1);
    expect(r1.tool_error_soft).toBe(1);
    expect(r1.artifacts).toEqual([]);
    expect(r1.items.map((x) => x.kind)).toEqual(['message', 'tool_burst']);
    const r1Burst = r1.items[1];
    if (r1Burst.kind === 'tool_burst') {
      expect(r1Burst.failed_count).toBe(2);
      expect(r1Burst.label).toContain('· 2 failed');
    }
  });

  test('verbose 模式：保留只读/命令参数，折叠大写入载荷，正常 output 省略，失败附短报错', () => {
    const rounds = buildL1Rounds(sampleMessages, { toolDisplay: 'verbose', turns: '0' });
    expect(rounds).toHaveLength(1);
    const toolItems = rounds[0].items.filter((x) => x.kind === 'tool');
    expect(toolItems).toHaveLength(4);

    const readItem = toolItems[0];
    if (readItem.kind === 'tool') {
      expect(readItem.tool.input).toEqual({ path: 'src/auth/callback.ts', startLine: 1 });
      expect(readItem.tool.output_omitted).toBe(true);
      expect(readItem.tool.output_len).toBe(5000);
      expect(readItem.tool.error_preview).toBeUndefined();
    }

    const editItem = toolItems[2];
    if (editItem.kind === 'tool') {
      const inp = editItem.tool.input as Record<string, string>;
      expect(inp.path).toBe('src/auth/callback.ts');
      expect(inp.old_string).toContain('[omitted ');
      expect(inp.old_string).toContain('lines); L2 detail --msg=a0_2]');
      expect(inp.new_string).toContain('[omitted ');
    }

    const bashItem = toolItems[3];
    if (bashItem.kind === 'tool') {
      expect(bashItem.tool.input).toEqual({ command: 'bun test src/auth/callback.test.ts' });
      expect(bashItem.tool.error_preview).toContain('AssertionError: expected 200 to be 409');
    }
  });

  test('sanitizeL1Text 与 compactL1ToolInput 折叠 base64 与字符串化 JSON', () => {
    const uri = `如图：data:image/png;base64,${'A'.repeat(600)} 请查看`;
    const cleaned = sanitizeL1Text(uri, '--msg=m1');
    expect(cleaned).toContain('[base64 omitted (image/png): 600 chars; L2 detail --msg=m1]');
    expect(cleaned).toContain('请查看');

    const pureB64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/='.repeat(12);
    expect(sanitizeL1Text(pureB64, '--from=3 --to=4')).toContain('[base64 payload omitted:');

    const jsonStrInput = JSON.stringify({ path: 'a.ts', content: 'line\n'.repeat(100) });
    const compacted = compactL1ToolInput(jsonStrInput, '--msg=m2') as Record<string, string>;
    expect(compacted.path).toBe('a.ts');
    expect(compacted.content).toContain('[omitted ');
  });

  test('parseTurnSelector 支持 -N / 单值 / 闭区间 / 逗号组合及报错', () => {
    const avail = [0, 1, 2, 3, 4];
    expect(parseTurnSelector(undefined, avail)).toBeNull();
    expect(parseTurnSelector('  ', avail)).toBeNull();
    expect([...parseTurnSelector('-2', avail)!]).toEqual([3, 4]);
    expect([...parseTurnSelector('2', avail)!]).toEqual([2]);
    expect([...parseTurnSelector('1..3', avail)!]).toEqual([1, 2, 3]);
    expect([...parseTurnSelector('1-2,4', avail)!]).toEqual([1, 2, 4]);

    expect(() => parseTurnSelector('3..1', avail)).toThrow('range start > end');
    expect(() => parseTurnSelector('-0', avail)).toThrow('must be <= -1');
    expect(() => parseTurnSelector('abc', avail)).toThrow('invalid --turns');
  });

  test('recentTurns=0 返回空，msgIds 按 id 前缀筛选', () => {
    expect(buildL1Rounds(sampleMessages, { recentTurns: 0 })).toEqual([]);
    const byMsg = buildL1Rounds(sampleMessages, { msgIds: ['u1'] });
    expect(byMsg).toHaveLength(1);
    expect(byMsg[0].turn).toBe(1);
    expect(byMsg[0].items).toHaveLength(1);
  });

  test('formatL1RoundsMarkdown 渲染 condensed 与 verbose 视图', () => {
    const condensed = buildL1Rounds(sampleMessages, { turns: '0' });
    const mdCondensed = formatL1RoundsMarkdown(condensed, {
      source: 'pi',
      id: 'ses_1',
      title: '回调修复',
      totalTurns: 2,
    });
    expect(mdCondensed).toContain('# L1 Skeleton: 回调修复');
    expect(mdCondensed).toContain('**rounds**: 1 / 2');
    expect(mdCondensed).toContain('## Turn 0 [completed]');
    expect(mdCondensed).toContain('- artifacts: `src/auth/callback.ts`');
    expect(mdCondensed).toContain('_[msgs 1..2] Read 1 file, Searched 1 pattern, Edited 1 file, Ran 1 command · 1 failed_');

    const verbose = buildL1Rounds(sampleMessages, { turns: '0', toolDisplay: 'verbose' });
    const mdVerbose = formatL1RoundsMarkdown(verbose, { includeHeader: false, headingLevel: 3 });
    expect(mdVerbose).toContain('### Turn 0 [completed]');
    expect(mdVerbose).toContain('`read_file` [completed]');
    expect(mdVerbose).toContain('output omitted: 5000 chars -> detail --msg=a0_1');
    expect(mdVerbose).toContain('error: AssertionError: expected 200 to be 409');
  });
});
