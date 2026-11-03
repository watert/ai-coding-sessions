/**
 * 豆包 Desktop source: assignment 解析 / trajectory 转换 / 目录扫描
 */
import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseAssignmentTurns,
  readDoubaoSessionRef,
  listDoubaoSessionRefs,
  readDoubaoSnapshots,
  type DoubaoSessionRef,
} from './doubao-code';
import { convertDoubaoTrajectoryToMessages, convertDoubaoSession } from './doubao-source';

const baseRef = (over: Partial<DoubaoSessionRef> = {}): DoubaoSessionRef => ({
  sessionId: 'conv-1',
  sessionDir: '/tmp/conv-1',
  agents: [],
  turns: [
    { at: 1_700_000_000_000, text: '第一个需求' },
    { at: 1_700_000_060_000, text: '第二个需求' },
  ],
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_120_000,
  dirtyMark: 'x',
  ...over,
});

describe('doubao source', () => {
  test('assignment.md: 剥掉「需求」标签, 保留正文与时间', () => {
    const md = [
      '# Assignment',
      '- Agent ID: m_x',
      '- Role: main',
      '',
      '## [2026-11-03T02:22:00.887923038Z] 需求',
      '你有图片搜索能力么',
      '## [2026-11-03T02:30:22.051209943Z] 需求',
      'novels 下找找韩娱类的小说',
    ].join('\n');
    const turns = parseAssignmentTurns(md);
    expect(turns).toHaveLength(2);
    expect(turns[0].text).toBe('你有图片搜索能力么');
    expect(turns[1].text).toBe('novels 下找找韩娱类的小说');
    expect(new Date(turns[0].at).toISOString()).toBe('2026-11-03T02:22:00.887Z');
  });

  test('trajectory: tool 结果回填到对应 part, 时间单调', () => {
    const lines: any[] = [
      { role: 'user', content: '第一个需求' },
      { role: 'assistant', content: '我来看看', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Bash', arguments: { command: 'ls' } } }] },
      { role: 'tool', content: "Command 'ls' exited with code 0. stdout: a.txt", tool_call_id: 'c1' },
      { role: 'assistant', content: '看完了' },
      { role: 'user', content: '第二个需求' },
      { role: 'assistant', content: '好的' },
    ];
    const messages = convertDoubaoTrajectoryToMessages('conv-1', lines, baseRef());
    // tool 行不单独成 message
    expect(messages.map((m) => m.info.role)).toEqual(['user', 'assistant', 'assistant', 'user', 'assistant']);
    const toolPart = (messages[1].parts as any[]).find((p) => p.type === 'tool');
    expect(toolPart.tool).toBe('Bash');
    expect(toolPart.state.status).toBe('completed');
    expect(toolPart.state.input).toEqual({ command: 'ls' });
    expect(String(toolPart.state.output)).toContain('a.txt');
    expect(toolPart.state.time.end).toBeGreaterThanOrEqual(toolPart.state.time.start);

    // 第一个 user 落在首个 turn 时间; 第二个 user 落在第二个 turn 时间
    expect(messages[0].info.time.created).toBe(1_700_000_000_000);
    expect(messages[3].info.time.created).toBe(1_700_000_060_000);

    // 失败信号 → error 状态
    const failLines: any[] = [
      { role: 'user', content: '第一个需求' },
      { role: 'assistant', tool_calls: [{ id: 'c9', function: { name: 'Bash', arguments: '{}' } }] },
      { role: 'tool', content: "Command 'x' exited with code 2. stderr: boom", tool_call_id: 'c9' },
    ];
    const failed = convertDoubaoTrajectoryToMessages('conv-1', failLines, baseRef());
    const p2 = (failed[1].parts as any[]).find((p) => p.type === 'tool');
    expect(p2.state.status).toBe('error');
  });

  test('目录扫描: 只认 agents/*/system, 主 agent 的 turn 决定时间与标题', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-doubao-'));
    const sys = path.join(root, 'conv-9', 'agents', 'm_a', 'system');
    fs.mkdirSync(sys, { recursive: true });
    fs.writeFileSync(
      path.join(sys, 'assignment.md'),
      '# Assignment\n- Role: main\n\n## [2026-11-01T00:00:00.000Z] 需求\n帮我跑个脚本\n',
    );
    fs.writeFileSync(
      path.join(sys, 'trajectory.jsonl'),
      '{"role":"user","content":"帮我跑个脚本"}\n{"role":"assistant","content":"好"}\n',
    );
    const ref = readDoubaoSessionRef(path.join(root, 'conv-9'));
    expect(ref?.agents[0].role).toBe('main');
    expect(ref?.turns[0].text).toBe('帮我跑个脚本');
    expect(ref?.dirtyMark).toContain('m_a=');

    // env 注入根目录后 list 能扫到
    const list = listDoubaoSessionRefs({ DOUBAO_SESSIONS_DIR: root } as any);
    expect(list.map((r) => r.sessionId)).toEqual(['conv-9']);

    // 空目录 / 无 agents 目录返回 null
    fs.mkdirSync(path.join(root, 'empty-conv'));
    expect(readDoubaoSessionRef(path.join(root, 'empty-conv'))).toBeNull();
  });

  test('快照目录缺失时返回空数组 (不抛错)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-doubao-snap-'));
    expect(readDoubaoSnapshots('conv-x', { DOUBAO_SNAPSHOT_DIR: root } as any)).toEqual([]);
  });

  test('convert: token 恒 0 且标 partial, bash 信号可聚合', async () => {
    const lines: any[] = [
      { role: 'user', content: '第一个需求' },
      { role: 'assistant', tool_calls: [{ id: 'c1', function: { name: 'Bash', arguments: { command: 'git status' } } }] },
      { role: 'tool', content: "Command 'git status' exited with code 0. stdout: clean", tool_call_id: 'c1' },
      { role: 'assistant', content: '完成' },
    ];
    const ref = baseRef({
      agents: [{ agentId: 'm_a', role: 'main', assignmentPath: '', trajectoryPath: '/nonexistent/trajectory.jsonl', socketDir: '' }],
    });
    // 用桩替换读取: 这里直接测转换后的统计口径
    const messages = convertDoubaoTrajectoryToMessages('conv-1', lines, ref);
    expect(messages).toHaveLength(3);
    // 读不到 trajectory 时 convert 仍返回 session (0 消息), 不抛错
    const info = await convertDoubaoSession(ref);
    expect(info.source).toBe('doubao');
    expect(info.total_tokens).toBe(0);
    expect(info.cost_is_partial).toBe(true);
    expect(info.title).toBe('第一个需求');
  });
});
