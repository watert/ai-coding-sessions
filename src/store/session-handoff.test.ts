import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { buildHandoff, buildHandoffNextCommands, formatHandoffMarkdown } from './session-handoff';
import {
  filterSessionsByCwd,
  matchesCwd,
  normalizeCwd,
  resolveSessionRef,
  sessionIdFromPath,
} from './session-resolve';
import type { UnifiedSessionInfo } from '../sources/types';

function sess(partial: Partial<UnifiedSessionInfo> & { id: string }): UnifiedSessionInfo {
  return {
    project_id: partial.project_id || '',
    slug: partial.slug || partial.id,
    directory: partial.directory || '',
    title: partial.title || '',
    version: 'test',
    time_created: partial.time_created || 1,
    time_updated: partial.time_updated || 2,
    source: (partial as any).source || 'kimi',
    ...partial,
  } as UnifiedSessionInfo;
}

describe('normalizeCwd / matchesCwd', () => {
  test('normalize strips trailing slash and resolves .', () => {
    // Windows 上 path.resolve('/', ...) 会带当前盘符，用平台无关的绝对路径输入
    const absProj = path.resolve('/', 'Users/me/proj').replace(/\\/g, '/');
    const n = normalizeCwd('.', absProj);
    expect(n).toBe(absProj);
    expect(normalizeCwd(`${absProj}/`)).toBe(absProj);
  });

  test('matches project_name exact and under monorepo', () => {
    const s = sess({
      id: 'a',
      project_name: '/Users/me/code/repo',
      directory: '/Users/me/.kimi/sessions/foo',
    });
    expect(matchesCwd(s, '/Users/me/code/repo')).toBe(true);
    expect(matchesCwd(s, '/Users/me/code')).toBe(true);
    expect(matchesCwd(s, '/Users/me/other')).toBe(false);
    // directory-only internal path should not prefix-match by default
    expect(matchesCwd(s, '/Users/me/.kimi')).toBe(false);
  });

  test('filterSessionsByCwd', () => {
    const list = [
      sess({ id: '1', project_name: '/a/repo' }),
      sess({ id: '2', project_name: '/b/repo' }),
      sess({ id: '3', project_name: '/a/repo/pkg' }),
    ];
    const hit = filterSessionsByCwd(list, '/a/repo');
    expect(hit.map((s) => s.id).sort()).toEqual(['1', '3']);
  });
});

describe('resolveSessionRef', () => {
  const id1 = '11111111-1111-1111-1111-111111111111';
  const id2 = '22222222-2222-2222-2222-222222222222';
  const sessions = [
    sess({
      id: id1,
      title: 'Fix auth flow',
      source: 'claude' as any,
      last_active_at_iso: '2026-08-03T12:00:00.000Z',
      parent_id: null,
    }),
    sess({
      id: id2,
      title: 'Fix auth tests',
      source: 'claude' as any,
      last_active_at_iso: '2026-08-03T11:00:00.000Z',
      parent_id: null,
    }),
    sess({
      id: `${id1}__agent`,
      title: 'sub',
      source: 'claude' as any,
      last_active_at_iso: '2026-08-03T12:30:00.000Z',
      parent_id: id1,
    }),
  ];

  test('latest prefers roots when preferRoots', () => {
    const r = resolveSessionRef(sessions, 'latest', { preferRoots: true });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.match).toBe('latest');
      expect(r.session.id).toBe(id1);
    }
  });

  test('exact id', () => {
    const r = resolveSessionRef(sessions, id2);
    expect(r.ok && r.session.id).toBe(id2);
  });

  test('path extracts uuid', () => {
    expect(sessionIdFromPath(`/tmp/${id1}.jsonl`)).toBe(id1);
    const r = resolveSessionRef(sessions, `/home/.claude/projects/x/${id1}.jsonl`);
    expect(r.ok && r.match).toBe('path');
    if (r.ok) expect(r.session.id).toBe(id1);
  });

  test('title unique', () => {
    const r = resolveSessionRef(sessions, 'auth tests');
    expect(r.ok && r.session.id).toBe(id2);
  });

  test('title ambiguous', () => {
    const r = resolveSessionRef(sessions, 'Fix auth');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBe('ambiguous');
      // 收窄到 ambiguous 分支才能访问 matches（not_found 分支无此字段）
      if (r.error === 'ambiguous') expect(r.matches.length).toBe(2);
    }
  });

  test('not found', () => {
    const r = resolveSessionRef(sessions, 'zzz-nope');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe('not_found');
  });
});

describe('buildHandoff', () => {
  test('builds inert summary from messages', () => {
    const info = sess({
      id: 's1',
      source: 'grok' as any,
      title: 'Implement handoff',
      project_name: '/repo',
      session_status: 'done',
      models_used: 'grok-4.5',
      last_active_at_iso: '2026-08-03T10:00:00.000Z',
    });
    const messages = [
      {
        info: { id: 'u1', role: 'user', time: { created: 1 } },
        parts: [{ type: 'text', text: 'Add handoff CLI for resume' }],
      },
      {
        info: { id: 'a1', role: 'assistant', parentID: 'u1', time: { created: 2, completed: 3 } },
        parts: [
          { type: 'text', text: 'Working on it' },
          {
            type: 'tool',
            tool: 'Read',
            callID: 'c1',
            state: {
              status: 'completed',
              input: { path: '/repo/src/store/cli.ts' },
              output: 'ok',
            },
          },
        ],
      },
      {
        info: { id: 'u2', role: 'user', time: { created: 4 } },
        parts: [{ type: 'text', text: 'Also add --cwd filter' }],
      },
      {
        info: { id: 'a2', role: 'assistant', parentID: 'u2', time: { created: 5, completed: 6 } },
        parts: [
          {
            type: 'tool',
            tool: 'Edit',
            callID: 'c2',
            state: {
              status: 'error',
              input: { path: '/repo/src/store/query.ts' },
              error: 'permission denied hard fail xyz',
            },
          },
        ],
      },
    ];

    const h = buildHandoff({
      info,
      messages,
      editDiffs: {
        additions: 10,
        deletions: 2,
        filesChanged: 2,
        files: ['src/store/cli.ts', 'src/store/query.ts'],
      },
    });

    expect(h).not.toBeNull();
    expect(h!.inert).toBe(true);
    expect(h!.mode).toBe('handoff');
    expect(h!.id).toBe('s1');
    expect(h!.goal).toContain('handoff CLI');
    expect(h!.last_user_request).toContain('--cwd');
    expect(h!.files_touched).toContain('src/store/cli.ts');
    expect(h!.tools_used.Read).toBe(1);
    expect(h!.tools_used.Edit).toBe(1);
    expect(h!.tool_error_hard).toBeGreaterThanOrEqual(1);
    expect(h!.warnings.some((w) => w.code === 'inert_history')).toBe(true);
    expect(h!.next_action).toBeTruthy();
    expect(h!.stop_point).toContain('status=done');

    const md = formatHandoffMarkdown(h!);
    expect(md).toContain('INERT FOREIGN HISTORY');
    expect(md).toContain('Last user request');
  });

  test('null without info', () => {
    expect(buildHandoff({ messages: [] })).toBeNull();
  });

  test('default caps: assistant 3000, user/goal 500', () => {
    const longAssistant = '结论：'.padEnd(2500, '甲') + '【结尾标记】';
    const longUser = '请评估'.padEnd(600, '乙') + '【用户尾】';
    const h = buildHandoff({
      info: sess({
        id: 's-long',
        source: 'kimi' as any,
        title: 'long conclusion',
        session_status: 'done',
      }),
      messages: [
        {
          info: { id: 'u1', role: 'user', time: { created: 1 } },
          parts: [{ type: 'text', text: longUser }],
        },
        {
          info: { id: 'a1', role: 'assistant', parentID: 'u1', time: { created: 2, completed: 3 } },
          parts: [{ type: 'text', text: longAssistant }],
        },
      ],
    });
    expect(h!.last_assistant_action).toContain('【结尾标记】');
    expect(h!.last_assistant_action!.endsWith('…')).toBe(false);
    // user/goal 默认 500，长 prompt 应截断
    expect(h!.goal!.length).toBeLessThanOrEqual(501);
    expect(h!.goal!.endsWith('…')).toBe(true);
    expect(h!.last_user_request!.endsWith('…')).toBe(true);
    expect(h!.goal).not.toContain('【用户尾】');
  });

  test('textPreview overrides both user and assistant caps', () => {
    const longUser = '请评估'.padEnd(600, '乙') + '【用户尾】';
    const h = buildHandoff(
      {
        info: sess({
          id: 's-ov',
          source: 'kimi' as any,
          title: 'override',
          session_status: 'done',
        }),
        messages: [
          {
            info: { id: 'u1', role: 'user', time: { created: 1 } },
            parts: [{ type: 'text', text: longUser }],
          },
          {
            info: { id: 'a1', role: 'assistant', parentID: 'u1', time: { created: 2, completed: 3 } },
            parts: [{ type: 'text', text: '短结论' }],
          },
        ],
      },
      { textPreview: 800 },
    );
    expect(h!.goal).toContain('【用户尾】');
    expect(h!.goal!.endsWith('…')).toBe(false);
  });

  test('textPreview 0 = 不截断', () => {
    const longUser = '请评估'.padEnd(600, '乙') + '【用户尾】';
    const h = buildHandoff(
      {
        info: sess({
          id: 's-unlim',
          source: 'kimi' as any,
          title: 'unlim',
          session_status: 'done',
        }),
        messages: [
          {
            info: { id: 'u1', role: 'user', time: { created: 1 } },
            parts: [{ type: 'text', text: longUser }],
          },
        ],
      },
      { textPreview: 0 },
    );
    expect(h!.goal).toContain('【用户尾】');
    expect(h!.goal!.endsWith('…')).toBe(false);
    expect(h!.goal!.length).toBeGreaterThan(600);
  });

  test('maxUserTurns 覆盖 work_done 收录的 user turns 数 (默认 3)', () => {
    const info = sess({ id: 's-turns', source: 'kimi' as any, title: 'turns', session_status: 'done' });
    const messages = Array.from({ length: 5 }, (_, i) => ({
      info: { id: `u${i}`, role: 'user', time: { created: i + 1 } },
      parts: [{ type: 'text', text: `需求${i + 1}号` }],
    }));
    const def = buildHandoff({ info, messages });
    expect(def!.work_done.some((w) => w.includes('需求1号'))).toBe(false);
    const full = buildHandoff({ info, messages }, { maxUserTurns: 5 });
    expect(full!.work_done.some((w) => w.includes('需求1号'))).toBe(true);
  });

  test('turns 携带 user_id 与 i_start/i_end 供选择性展开', () => {
    const h = buildHandoff({
      info: sess({ id: 's-nav', source: 'kimi' as any, title: 'nav', session_status: 'done' }),
      messages: [
        {
          info: { id: 'u1', role: 'user', time: { created: 1 } },
          parts: [{ type: 'text', text: 'first' }],
        },
        {
          info: { id: 'a1', role: 'assistant', parentID: 'u1', time: { created: 2, completed: 3 } },
          parts: [{ type: 'text', text: 'ok' }],
        },
        {
          info: { id: 'u2', role: 'user', time: { created: 4 } },
          parts: [{ type: 'text', text: 'second' }],
        },
      ],
    });
    expect(h!.turns[0].user_id).toBe('u1');
    expect(h!.turns[0].i_start).toBe(0);
    expect(h!.turns[0].i_end).toBe(2);
    expect(h!.turns[1].user_id).toBe('u2');
    expect(h!.turns[1].i_start).toBe(2);
    expect(h!.turns[1].i_end).toBe(3);
  });

  test('buildHandoffNextCommands: 截断提示重跑 + turn/msg 展开 + hard 失败排查', () => {
    const longUser = '请评估'.padEnd(600, '乙') + '【用户尾】';
    const h = buildHandoff({
      info: sess({ id: 's-next', source: 'kimi' as any, title: 'next', session_status: 'done' }),
      messages: [
        {
          info: { id: 'u1', role: 'user', time: { created: 1 } },
          parts: [{ type: 'text', text: longUser }],
        },
        {
          info: { id: 'a1', role: 'assistant', parentID: 'u1', time: { created: 2, completed: 3 } },
          parts: [
            { type: 'text', text: 'done' },
            {
              type: 'tool',
              tool: 'Bash',
              callID: 'c1',
              state: { status: 'error', input: { command: 'false' }, error: 'exit 1' },
            },
          ],
        },
      ],
    });
    const cmds = buildHandoffNextCommands(h!, { cliPrefix: 'bun src/store/cli.ts' });
    const all = cmds.map((c) => c.cmd).join('\n');
    // L1 全会话骨架入口
    expect(all).toContain('detail --source=kimi --id=s-next --view=l1 --format=md');
    // goal 被 500 截断 → 提示不截断重跑
    expect(all).toContain('handoff --source=kimi --id=s-next --text-preview=0');
    // 单条展开最后 user 请求
    expect(all).toContain('detail --source=kimi --id=s-next --msg=u1');
    // 整轮展开最近 turn (msg 0..1)
    expect(all).toContain('detail --source=kimi --id=s-next --from=0 --to=2');
    // hard 失败 → tool-errors
    expect(all).toContain('tool-errors --source=kimi --id=s-next --status=hard');
    // md 带 L0 索引表、L1 最近轮次骨架与 Next commands 节
    const md = formatHandoffMarkdown(h!, cmds);
    expect(md).toContain('## Turns (L0 index)');
    expect(md).toContain('## Recent rounds (L1 skeleton)');
    expect(md).toContain('## Next commands');
    expect(md).toContain('--text-preview=0');
  });

  test('recent_rounds 默认内联最近 2 轮 condensed L1；recentTurns=0 关闭；多轮时给出更早轮次 L1 展开命令', () => {
    const info = sess({ id: 's-l1', source: 'pi' as any, title: 'multi-turn', session_status: 'done' });
    const messages = [
      { info: { id: 'u0', role: 'user', time: { created: 1 } }, parts: [{ type: 'text', text: '第0轮需求' }] },
      { info: { id: 'a0', role: 'assistant', parentID: 'u0', time: { created: 2 } }, parts: [{ type: 'text', text: '第0轮完成' }] },
      { info: { id: 'u1', role: 'user', time: { created: 3 } }, parts: [{ type: 'text', text: '第1轮需求' }] },
      {
        info: { id: 'a1', role: 'assistant', parentID: 'u1', time: { created: 4 } },
        parts: [
          { type: 'tool', tool: 'read_file', callID: 'c1', state: { status: 'completed', input: { path: 'a.ts' }, output: 'big' } },
          { type: 'text', text: '第1轮结论' },
        ],
      },
      { info: { id: 'u2', role: 'user', time: { created: 5 } }, parts: [{ type: 'text', text: '第2轮需求' }] },
      { info: { id: 'a2', role: 'assistant', parentID: 'u2', time: { created: 6 } }, parts: [{ type: 'text', text: '第2轮结论' }] },
    ];

    const h = buildHandoff({ info, messages });
    expect(h!.turns).toHaveLength(3);
    expect(h!.turns[1].assistant_preview).toBe('第1轮结论');
    expect(h!.turns[1].hard_error_count).toBe(0);
    expect(h!.recent_rounds.map((r) => r.turn)).toEqual([1, 2]);
    expect(h!.recent_rounds[0].tool_display).toBe('condensed');

    const cmds = buildHandoffNextCommands(h!, { cliPrefix: 'ai-coding-sessions' });
    expect(cmds.map((c) => c.cmd).join('\n')).toContain('detail --source=pi --id=s-l1 --view=l1 --turns=0..0 --format=md');

    const hOff = buildHandoff({ info, messages }, { recentTurns: 0 });
    expect(hOff!.recent_rounds).toEqual([]);

    const hVerbose = buildHandoff({ info, messages }, { recentTurns: 1, toolDisplay: 'verbose' });
    expect(hVerbose!.recent_rounds).toHaveLength(1);
    expect(hVerbose!.recent_rounds[0].turn).toBe(2);
    expect(hVerbose!.recent_rounds[0].tool_display).toBe('verbose');
  });
});
