/**
 * Grok 新版 compact 落盘（compaction/segment_NNN.md，CLI ≥ 2026-09-30）还原。
 * 覆盖：markdown 解析 + wire entries 合成 + updates.jsonl 真 id/参数回填 + 与 chat_history 缝合。
 */
import { describe, it, expect, afterAll } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { parseGrokSegmentMarkdown, type GrokSegmentTurn } from './grok-compact-segment';
import { listGrokCodeMessages, getGrokCompactionMeta, isGrokCompactionText } from './grok-code';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-segment-'));

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

/** 一份最小的 segment markdown（结构照抄真实文件的头部 + Verbatim turns） */
const SEGMENT_MD = `# HISTORICAL -- DO NOT EDIT
# Record of compaction segment 000 (detail=verbose) from this same task.

## Segment metadata
- Index: 000
- Turn count: 6
- Timestamp: 2026-10-06T04:24:39Z

## Summary (curated by compaction step)

Summary:
1. Primary Request and Intent: 看一下 json-analyze。
2. Done: 加了 stringify 子命令。

## Verbatim turns

### Turn 0 (System)
You are Grok 4.7 released by xAI.

### Turn 1 (Human)
<user_info>
OS Version: macos
</user_info>

<user_query>
先看这篇 bear note
</user_query>

### Turn 2 (Assistant)
先读 SKILL.md 和源码。
[tool_request: read_file]
- target_file: /repo/SKILL.md
[tool_request: run_terminal_command]
- command: echo hi

### Turn 3 (Function)
[tool_response]
1→# SKILL

### Turn 4 (Function)
[tool_response]
hi

### Turn 5 (Assistant)
做完了。

### Turn 6 (Human)
<user_query>
commit &amp; pub
</user_query>

`;

/**
 * 落一份新版格式 session：compaction/segment_000.md + chat_history（compact 后）+ updates/events。
 * `toolCalls` 给出 compact 前的工具真值（顺序必须与 segment 的 [tool_request:] 一致）。
 */
function writeSegmentSession(
  name: string,
  opts: {
    segments?: string[];
    postChat: unknown[];
    /** 顺序化的工具真值：{ id, name, rawInput, outcome?, result? }（顺序须与 segment 的 [tool_request:] 一致） */
    toolCalls?: Array<{ id: string; name: string; rawInput: string; outcome?: string; result?: string }>;
    signals?: Record<string, unknown>;
  } = { postChat: [] },
): string {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(path.join(dir, 'compaction'), { recursive: true });
  (opts.segments ?? [SEGMENT_MD]).forEach((md, i) => {
    fs.writeFileSync(path.join(dir, `compaction/segment_${String(i).padStart(3, '0')}.md`), md);
  });
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({
    info: { id: name },
    current_model_id: 'grok-4.7',
    created_at: '2026-10-06T03:58:00.000Z',
    last_active_at: '2026-10-06T04:30:00.000Z',
    updated_at: '2026-10-06T04:30:00.000Z',
  }));
  const cont = 'This session is being continued from a previous conversation that ran out of context.';
  fs.writeFileSync(
    path.join(dir, 'chat_history.jsonl'),
    [
      { type: 'system', content: 'You are Grok 4.7' },
      // compact 后 chat_history 会保留 compact 前的最后一条 query（与 segment 尾部重复）
      { type: 'user', content: '<user_query>\ncommit &amp; pub\n</user_query>' },
      { type: 'user', content: cont, synthetic_reason: 'compaction_meta' },
      ...opts.postChat,
    ].map((x) => JSON.stringify(x)).join('\n') + '\n',
  );

  const updates: string[] = [];
  const events: string[] = [];
  (opts.toolCalls ?? []).forEach((tc, i) => {
    updates.push(JSON.stringify({
      method: 'session/update',
      timestamp: 1788000000000 + i,
      params: {
        _meta: { agentTimestampMs: 1788000000000 + i, turnStartMs: 1787999000000 },
        update: { sessionUpdate: 'tool_call', toolCallId: tc.id, title: tc.name, rawInput: tc.rawInput },
      },
    }));
    updates.push(JSON.stringify({
      method: 'session/update',
      timestamp: 1788000000001 + i,
      params: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: tc.id,
          status: 'completed',
          ...(tc.result ? { content: tc.result } : {}),
        },
      },
    }));
    events.push(JSON.stringify({
      type: 'tool_completed',
      ts: `2026-10-06T03:59:${String(10 + i).padStart(2, '0')}.000Z`,
      tool_name: tc.name,
      tool_call_id: tc.id,
      outcome: tc.outcome ?? 'success',
    }));
  });
  // 1 个 user turn 起点，供 userAnchors 贴墙钟
  events.push(JSON.stringify({
    type: 'turn_started', ts: '2026-10-06T03:58:36.340Z', turn_number: 0, model_id: 'grok-4.7',
  }));
  fs.writeFileSync(path.join(dir, 'updates.jsonl'), updates.join('\n') + (updates.length ? '\n' : ''));
  fs.writeFileSync(path.join(dir, 'events.jsonl'), events.join('\n') + '\n');
  if (opts.signals) fs.writeFileSync(path.join(dir, 'signals.json'), JSON.stringify(opts.signals));
  return dir;
}

describe('parseGrokSegmentMarkdown', () => {
  it('抽 turn 序列：System/Human/Assistant(工具名)/Function', () => {
    const seg = parseGrokSegmentMarkdown(SEGMENT_MD, 'segment_000.md');
    expect(seg).not.toBeNull();
    expect(seg!.index).toBe(0);
    expect(seg!.createdAt).toBe('2026-10-06T04:24:39Z');
    expect(seg!.summary).toContain('Primary Request and Intent');
    expect(seg!.summary!.startsWith('1.')).toBe(true);
    expect(seg!.turns.map((t) => t.kind)).toEqual([
      'system', 'human', 'assistant', 'function', 'function', 'assistant', 'human',
    ]);
    // Assistant 文本在首个 [tool_request:] 之前，工具名按序抽出（`- key: value` 不进工具名）
    const a = seg!.turns[2] as Extract<GrokSegmentTurn, { kind: 'assistant' }>;
    expect(a.text).toBe('先读 SKILL.md 和源码。');
    expect(a.tools).toEqual(['read_file', 'run_terminal_command']);
    // Function 去掉 [tool_response] 标记行
    expect((seg!.turns[3] as any).text).toBe('1→# SKILL');
  });

  it('无 Verbatim turns 的文件返回 null（不硬解）', () => {
    expect(parseGrokSegmentMarkdown('# Compaction Segment Index\n\n| Segment | File |\n')).toBeNull();
  });
});

describe('新版 compact session 还原', () => {
  it('pre-compact 的 user query 与工具调用都回来了，且贴上 updates 的真 id/参数', async () => {
    const dir = writeSegmentSession('seg-1', {
      postChat: [
        { type: 'assistant', content: '发布完成', model_id: 'grok-4.7', tool_calls: [] },
      ],
      toolCalls: [
        {
          id: 'call-a-0',
          name: 'read_file',
          rawInput: "{'target_file': '/repo/SKILL.md'}",
          result: '1→# SKILL',
        },
        { id: 'call-a-1', name: 'run_terminal_command', rawInput: "{'command': 'echo hi'}", result: 'hi' },
      ],
      signals: { compactionCount: 1, totalTokensBeforeCompaction: 413966 },
    });

    const msgs = await listGrokCodeMessages({ sessionId: 'seg-1', sessionDir: dir });
    const users = msgs.filter((m) => m.role === 'user');
    // 两条 pre-compact query；末尾那条在 chat_history 里也有，靠去重只留一次
    expect(users.map((u) => u.text.replace(/\s+/g, ' ').trim())).toEqual([
      '<user_query> 先看这篇 bear note </user_query>',
      '<user_query> commit &amp; pub </user_query>',
    ]);
    // 续写摘要被 merge 剥离
    expect(msgs.some((m) => /This session is being continued/i.test(m.text))).toBe(false);

    // 工具：真 id + Python dict 字面量参数
    const toolCalls = msgs.flatMap((m) => m.toolCalls || []);
    expect(toolCalls.map((t) => t.toolCallId)).toEqual(['call-a-0', 'call-a-1']);
    expect(toolCalls[0].args).toEqual({ target_file: '/repo/SKILL.md' });
    expect(toolCalls[1].args).toEqual({ command: 'echo hi' });
    // 工具结果按 FIFO 配回对应调用
    expect(String(toolCalls[0].result)).toContain('# SKILL');
    expect(String(toolCalls[1].result)).toBe('hi');
    // 正文 assistant 文本也在
    expect(msgs.some((m) => m.text === '先读 SKILL.md 和源码。')).toBe(true);

    // compact 缝合消息 + 摘要
    const compact = msgs.filter((m) => m.compaction || isGrokCompactionText(m.text));
    expect(compact.length).toBe(1);
    expect(compact[0].text).toContain('413,966');
    expect(compact[0].text).toContain('Primary Request and Intent');
    // 顺序：pre → compact → post
    const at = (needle: string) => msgs.findIndex((m) => m.text.includes(needle));
    expect(at('先读 SKILL')).toBeLessThan(at('[Context Compacted]'));
    expect(at('[Context Compacted]')).toBeLessThan(at('发布完成'));
  });

  it('events 的 error outcome 盖过 updates 恒定的 completed', async () => {
    const dir = writeSegmentSession('seg-2', {
      postChat: [],
      toolCalls: [
        { id: 'call-b-0', name: 'read_file', rawInput: "{'target_file': '/nope'}", outcome: 'error' },
        { id: 'call-b-1', name: 'run_terminal_command', rawInput: "{'command': 'ls'}" },
      ],
    });
    const msgs = await listGrokCodeMessages({ sessionId: 'seg-2', sessionDir: dir });
    const toolCalls = msgs.flatMap((m) => m.toolCalls || []);
    expect(toolCalls.map((t) => t.status)).toEqual(['failed', 'completed']);
  });

  it('正文侧没有的 backend_tool 从 updates 补挂，且状态缺失时补 completed（不误判超时）', async () => {
    const dir = writeSegmentSession('seg-backend', {
      postChat: [],
      toolCalls: [
        { id: 'call-c-0', name: 'read_file', rawInput: "{'target_file': '/repo/SKILL.md'}" },
        { id: 'call-c-1', name: 'run_terminal_command', rawInput: "{'command': 'ls'}" },
        // 两次 Web search + 一次 X search：updates 里有（_meta.backend），但转录不渲染、chat_history 也没有
        { id: 'ws_t1_call-m-3', name: 'Web search:', rawInput: "{'variant': 'WebSearch', 'backend': True}" },
        { id: 'ws_t1_call-m-4', name: 'Web search:', rawInput: "{'variant': 'WebSearch', 'backend': True}" },
        { id: 'ws_t2_call-m-7', name: 'X search:', rawInput: "{'variant': 'XSearch', 'backend': True}" },
      ],
    });
    const msgs = await listGrokCodeMessages({ sessionId: 'seg-backend', sessionDir: dir });
    const toolCalls = msgs.flatMap((m) => m.toolCalls || []);
    // 计数以 updates 权威清单为准：转录的 2 次 + 补挂的 3 次
    expect(toolCalls).toHaveLength(5);
    // 展示名从 rawInput.variant 归一（title 是 'Web search:' 这种空搜索词）
    expect(toolCalls.map((t) => t.name)).toEqual([
      'read_file', 'run_terminal_command', 'web_search', 'web_search', 'x_search',
    ]);
    // 补挂的都有真 id；状态缺失补 completed，避免被 applyGrokStaleToolTimeouts 判成超时失败
    expect(toolCalls.slice(2).every((t) => t.toolCallId.startsWith('ws_'))).toBe(true);
    expect(toolCalls.every((t) => t.status === 'completed')).toBe(true);
  });

  it('转录渲染了但 updates 没记的占位被剔除，不留无源数据', async () => {
    // md 转录有 read_file + run_terminal_command，但 updates 只记了 read_file
    const dir = writeSegmentSession('seg-stale', {
      postChat: [],
      toolCalls: [{ id: 'call-d-0', name: 'read_file', rawInput: "{'target_file': '/repo'}" }],
    });
    const msgs = await listGrokCodeMessages({ sessionId: 'seg-stale', sessionDir: dir });
    const toolCalls = msgs.flatMap((m) => m.toolCalls || []);
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].toolCallId).toBe('call-d-0');
  });

  it('多段 segment：每段尾插一条 compact 消息', async () => {
    const second = SEGMENT_MD
      .replace('### Turn 1 (Human)', '### Turn 1 (Human)')
      .replace('先看这篇 bear note', '先看这篇 bear note 第二段');
    const dir = writeSegmentSession('seg-3', {
      segments: [SEGMENT_MD, second],
      postChat: [{ type: 'assistant', content: '收尾', model_id: 'grok-4.7', tool_calls: [] }],
      signals: { compactionCount: 2 },
    });
    const meta = getGrokCompactionMeta(dir);
    expect(meta.records.map((r) => r.source)).toEqual(['segment_md', 'segment_md']);
    expect(meta.records.map((r) => r.index)).toEqual([0, 1]);
    const msgs = await listGrokCodeMessages({ sessionId: 'seg-3', sessionDir: dir });
    expect(msgs.filter((m) => m.compaction).length).toBe(2);
  });

  it('无 compaction 目录时退化为纯 chat_history，不报错', async () => {
    const dir = path.join(tmpRoot, 'seg-none');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ info: { id: 'seg-none' }, current_model_id: 'grok-4.7' }));
    fs.writeFileSync(path.join(dir, 'chat_history.jsonl'), JSON.stringify({
      type: 'user', content: '<user_query>只有一轮</user_query>',
    }) + '\n');
    fs.writeFileSync(path.join(dir, 'updates.jsonl'), '');
    fs.writeFileSync(path.join(dir, 'events.jsonl'), '');
    const meta = getGrokCompactionMeta(dir);
    expect(meta.records).toEqual([]);
    const msgs = await listGrokCodeMessages({ sessionId: 'seg-none', sessionDir: dir });
    expect(msgs.map((m) => m.text)).toEqual(['<user_query>只有一轮</user_query>']);
  });
});
