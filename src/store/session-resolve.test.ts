/**
 * session-resolve 单元测试：URL/片段解析、id 前缀匹配、sourceHint 收窄、本地路径与 title 消歧
 */

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { UnifiedSessionInfo } from '../sources/types';
import {
  matchesCwd,
  normalizeCwd,
  parseSessionRefInput,
  resolveSessionRef,
  sessionPathCandidates,
} from './session-resolve';

function makeSession(
  partial: Partial<UnifiedSessionInfo> & { id: string },
): UnifiedSessionInfo {
  const { id, ...rest } = partial;
  return {
    id,
    project_id: 'proj',
    slug: id,
    directory: '/tmp/proj',
    title: partial.title ?? 'Untitled',
    version: '1',
    time_created: 1_700_000_000_000,
    time_updated: 1_700_000_100_000,
    source: partial.source ?? 'kimi',
    total_tokens: 10,
    last_active_at_iso: partial.last_active_at_iso ?? '2026-12-06T10:00:00.000Z',
    ...rest,
  } as UnifiedSessionInfo;
}

describe('parseSessionRefInput', () => {
  test('解析完整 Web URL 与 query sourceHint', () => {
    expect(
      parseSessionRefInput('http://localhost:3025/myboard/coding-sessions/ses_abc123?source=grok'),
    ).toEqual({
      ref: 'ses_abc123',
      sourceHint: 'grok',
    });

    expect(
      parseSessionRefInput('https://example.com/dev/coding-sessions/019f0001-1111-2222-3333-444455556666/?source=opencode#top'),
    ).toEqual({
      ref: '019f0001-1111-2222-3333-444455556666',
      sourceHint: 'opencode',
    });
  });

  test('解析相对 Web URL 与 <id>?source= 片段', () => {
    expect(parseSessionRefInput('/myboard/coding-sessions/kimi-999?source=kimi')).toEqual({
      ref: 'kimi-999',
      sourceHint: 'kimi',
    });
    expect(parseSessionRefInput('/coding-sessions/abc-def')).toEqual({
      ref: 'abc-def',
      sourceHint: undefined,
    });
    expect(parseSessionRefInput('ses_xxx?source=opencode')).toEqual({
      ref: 'ses_xxx',
      sourceHint: 'opencode',
    });
    expect(parseSessionRefInput('ses_xxx?source=not-a-source')).toEqual({
      ref: 'ses_xxx',
      sourceHint: undefined,
    });
  });

  test('保留真实本地 .jsonl / .jsonl.zst 文件路径', () => {
    const jsonl = '/var/tmp/myboard/sessions/rollout-2026-019f0001-1111-2222-3333-444455556666.jsonl';
    expect(parseSessionRefInput(jsonl)).toEqual({
      ref: jsonl,
      sourceHint: undefined,
    });

    const zst = '/var/tmp/coding-sessions/ses_12345678.jsonl.zst';
    expect(parseSessionRefInput(zst)).toEqual({
      ref: zst,
      sourceHint: undefined,
    });
  });
});

describe('resolveSessionRef', () => {
  const sessions: UnifiedSessionInfo[] = [
    makeSession({
      id: 'ses_alpha111',
      source: 'grok',
      title: 'Auth refactor',
      last_active_at_iso: '2026-12-06T12:00:00.000Z',
    }),
    makeSession({
      id: 'ses_alpha222',
      source: 'kimi',
      title: 'Auth refactor',
      last_active_at_iso: '2026-12-06T11:00:00.000Z',
    }),
    makeSession({
      id: 'ses_unique999',
      source: 'opencode',
      title: 'Bugfix CLI',
      last_active_at_iso: '2026-12-06T10:00:00.000Z',
    }),
    makeSession({
      id: 'sub_child888',
      source: 'kimi',
      parent_id: 'ses_alpha222',
      title: 'Subagent task',
      last_active_at_iso: '2026-12-06T09:00:00.000Z',
    }),
    makeSession({
      id: '019f0001-1111-2222-3333-444455556666',
      source: 'codex',
      title: 'Codex rollout',
      last_active_at_iso: '2026-12-06T08:00:00.000Z',
    }),
  ];

  test('URL sourceHint 收窄池子并消除歧义', () => {
    const r = resolveSessionRef(
      sessions,
      'http://localhost:3025/myboard/coding-sessions/ses_alpha?source=grok',
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.session.id).toBe('ses_alpha111');
      expect(r.match).toBe('id');
    }

    const rLatest = resolveSessionRef(sessions, 'latest?source=kimi');
    expect(rLatest.ok).toBe(true);
    if (rLatest.ok) {
      expect(rLatest.session.id).toBe('ses_alpha222');
      expect(rLatest.match).toBe('latest');
    }
  });

  test('sourceHint 无命中记录时保留原池子不误清空', () => {
    const r = resolveSessionRef(sessions, 'ses_unique999?source=claude');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.session.id).toBe('ses_unique999');
    }
  });

  test('id 前缀匹配：>=6 位唯一命中、多条歧义、<6 位不触发前缀', () => {
    const hit = resolveSessionRef(sessions, 'ses_uniq');
    expect(hit.ok).toBe(true);
    if (hit.ok) {
      expect(hit.session.id).toBe('ses_unique999');
      expect(hit.match).toBe('id');
    }

    const amb = resolveSessionRef(sessions, 'ses_alpha');
    expect(amb.ok).toBe(false);
    if (!amb.ok && amb.error === 'ambiguous') {
      expect(amb.matches.map((m) => m.id)).toEqual(['ses_alpha111', 'ses_alpha222']);
    }

    // 长度 < 6 不走前缀匹配
    const tooShort = resolveSessionRef(sessions, 'ses_u');
    expect(tooShort.ok).toBe(false);
    if (!tooShort.ok) {
      expect(tooShort.error).toBe('not_found');
    }
  });

  test('preferRoots 下 root 未命中前缀时回退全集查 subagent', () => {
    const r = resolveSessionRef(sessions, 'sub_child', { preferRoots: true });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.session.id).toBe('sub_child888');
      expect(r.match).toBe('id');
    }
  });

  test('本地 .jsonl 路径保留并经 sessionIdFromPath 命中', () => {
    const r = resolveSessionRef(
      sessions,
      '/var/tmp/myboard/rollout-2026-019f0001-1111-2222-3333-444455556666.jsonl',
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.session.id).toBe('019f0001-1111-2222-3333-444455556666');
      expect(r.match).toBe('path');
    }
  });
});

describe('matchesCwd', () => {
  test('绝对路径 project_worktree / project_id 与子目录 / worktree 仍匹配', () => {
    const target = '/Users/waterwu/www/github/housipaya';
    const s = makeSession({
      id: 'abs',
      project_id: target,
      project_name: 'housipaya',
      project_worktree: target,
      directory: '/Users/me/.kimi/sessions/x',
    });
    expect(matchesCwd(s, target)).toBe(true);
    expect(matchesCwd(s, `${target}/moneyspark-server`)).toBe(true);
    expect(matchesCwd(s, '/Users/waterwu/www/github/other')).toBe(false);

    const sub = makeSession({
      id: 'sub',
      project_id: 'opaque-id',
      project_name: null,
      project_worktree: `${target}/moneyspark-server`,
      directory: '/tmp/sessions/sub',
    });
    expect(matchesCwd(sub, target)).toBe(true);

    const worktree = makeSession({
      id: 'wt',
      project_id: 'opaque-id',
      project_name: null,
      project_worktree: '/Users/me/.worktrees/housipaya-fix',
      directory: '/tmp/sessions/wt',
    });
    expect(matchesCwd(worktree, '/Users/me/.worktrees/housipaya-fix')).toBe(true);
  });

  test('process.cwd() 在 target 内时，相对 project_name 不被解析为他人的项目路径', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-cwd-'));
    const fakeTarget = path.join(root, 'housipaya');
    fs.mkdirSync(fakeTarget);
    const orig = process.cwd();
    process.chdir(fakeTarget);
    try {
      const other = makeSession({
        id: 'other',
        project_id: 'user-docs',
        project_name: 'user-docs',
        project_worktree: null,
        directory: '/Users/me/.kimi/sessions/other',
      });
      expect(matchesCwd(other, fakeTarget)).toBe(false);
      expect(matchesCwd(other, fakeTarget, { baseCwd: fakeTarget })).toBe(false);

      const relWithSlash = makeSession({
        id: 'rel',
        project_id: 'foo/bar',
        project_name: 'foo/bar',
        project_worktree: null,
        directory: '',
      });
      expect(matchesCwd(relWithSlash, fakeTarget)).toBe(false);
      expect(sessionPathCandidates(other).includes(normalizeCwd('user-docs'))).toBe(false);

      const abs = makeSession({
        id: 'abs',
        project_id: fakeTarget,
        project_name: null,
        project_worktree: fakeTarget,
        directory: fakeTarget,
      });
      expect(matchesCwd(abs, fakeTarget)).toBe(true);
    } finally {
      process.chdir(orig);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('~/ 项目路径与 directory exact / 可选前缀匹配保留', () => {
    const homeProject = normalizeCwd('~/www/github/housipaya');
    const s = makeSession({
      id: 'home',
      project_id: '~/www/github/housipaya',
      project_name: null,
      project_worktree: null,
      directory: '~/sessions/x',
    });
    expect(matchesCwd(s, homeProject)).toBe(true);
    expect(matchesCwd(s, normalizeCwd('~/www/github'))).toBe(true);
    expect(matchesCwd(s, normalizeCwd('~/sessions/x'))).toBe(true);
    expect(matchesCwd(s, normalizeCwd('~/sessions'))).toBe(false);
    expect(matchesCwd(s, normalizeCwd('~/sessions'), { includeDirectoryPrefix: true })).toBe(true);
  });

  test('sessionPathCandidates 只保留绝对路径 / ~/ / 盘符', () => {
    const relOnly = makeSession({
      id: 'rel-only',
      project_id: 'user-docs',
      project_name: 'housipaya',
      project_worktree: null,
      directory: '',
    });
    expect(sessionPathCandidates(relOnly)).toEqual([]);

    // Windows 上 path.resolve('/', ...) 会带当前盘符，用平台无关的绝对路径输入
    const absWorktree = path.resolve('/', 'Users/waterwu/www/github/housipaya').replace(/\\/g, '/');
    const mixed = makeSession({
      id: 'mixed',
      project_id: 'opaque-id',
      project_name: 'housipaya',
      project_worktree: absWorktree,
      directory: '~/sessions/x',
    });
    expect(sessionPathCandidates(mixed)).toEqual([
      absWorktree,
      normalizeCwd('~/sessions/x'),
    ]);
  });
});
