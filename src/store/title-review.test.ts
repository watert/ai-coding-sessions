/**
 * title-review: 标题审查候选 = 当前标题 + prompt count + truncated prompts
 * 非弱标题同样列为候选,交 Agent 依据 prompts 判断是否需重写
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initStoreDb, closeStoreDb } from './db';
import { upsertSession } from './upsert';
import { listTitleReview, queryCached } from './query';
import { setSessionTitle } from './session-title';
import type { UnifiedSessionInfo } from '../sources/types';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-review-'));
const dbPath = path.join(tmpDir, 'test.sqlite');
const metaPath = path.join(tmpDir, 'test.meta.json');

function makeSession(
  partial: Partial<UnifiedSessionInfo> & { id: string },
): UnifiedSessionInfo {
  const { id, ...rest } = partial;
  return {
    id,
    project_id: 'proj',
    slug: partial.id,
    directory: '/tmp',
    title: partial.title || 'Untitled',
    version: '1',
    time_created: 1_700_000_000_000,
    time_updated: 1_700_000_100_000,
    source: partial.source || 'kimi',
    total_tokens: partial.total_tokens ?? 10,
    last_active_at_iso: new Date(1_700_000_100_000).toISOString(),
    userParts: partial.userParts ?? [],
    ...rest,
  } as UnifiedSessionInfo;
}

beforeAll(async () => {
  await initStoreDb({ dbPath, metaPath });
});

afterAll(() => {
  closeStoreDb();
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

describe('listTitleReview', () => {
  test('弱标题 + prompts 列为候选, is_weak=true, preview 截断', () => {
    upsertSession(
      makeSession({
        id: 'rev-weak',
        title: 'Untitled',
        userParts: [
          { text: '帮我评审一下这个 monkey script: monkey-scripts/zhihu.js', startTime: 1_700_000_000_000 },
          { text: '结论整理到 ~/docs/posts', startTime: 1_700_000_001_000 },
        ],
      }),
    );
    const { sessions } = listTitleReview({ source: 'kimi' });
    const hit = sessions.find((s) => s.id === 'rev-weak');
    expect(hit).toBeTruthy();
    expect(hit!.is_weak).toBe(true);
    expect(hit!.prompt_count).toBe(2);
    expect(hit!.prompts_preview.length).toBe(2);
    expect(hit!.prompts_preview[0]).toContain('monkey script');
  });

  test('非弱标题同样列为候选(交 Agent 判断), is_weak=false', () => {
    upsertSession(
      makeSession({
        id: 'rev-real',
        title: '知乎爬虫评审',
        userParts: [{ text: '看看知乎爬虫', startTime: 1_700_000_000_000 }],
      }),
    );
    const { sessions } = listTitleReview({ source: 'kimi' });
    const hit = sessions.find((s) => s.id === 'rev-real');
    expect(hit).toBeTruthy();
    expect(hit!.is_weak).toBe(false);
    expect(hit!.title).toBe('知乎爬虫评审');
  });

  test('已有 custom_title 不列为候选', () => {
    upsertSession(makeSession({ id: 'rev-custom', title: 'Untitled' }));
    setSessionTitle('kimi', 'rev-custom', '已处理标题');
    const { sessions } = listTitleReview({ source: 'kimi' });
    expect(sessions.some((s) => s.id === 'rev-custom')).toBe(false);
  });

  test('无 prompts 默认跳过; --include-empty 可列出', () => {
    upsertSession(makeSession({ id: 'rev-empty', title: 'Untitled', userParts: [] }));
    expect(listTitleReview({ source: 'kimi' }).sessions.some((s) => s.id === 'rev-empty')).toBe(false);
    const { sessions } = listTitleReview({ source: 'kimi', includeEmpty: true });
    const hit = sessions.find((s) => s.id === 'rev-empty');
    expect(hit).toBeTruthy();
    expect(hit!.prompt_count).toBe(0);
    expect(hit!.prompts_preview).toEqual([]);
  });

  test('promptPreviewCount / promptPreviewChars 控制预览量', () => {
    upsertSession(
      makeSession({
        id: 'rev-preview',
        title: 'Untitled',
        userParts: [
          { text: '第一条 prompt 内容一', startTime: 1_700_000_000_000 },
          { text: '第二条 prompt 内容二', startTime: 1_700_000_001_000 },
        ],
      }),
    );
    const one = listTitleReview({ source: 'kimi', promptPreviewCount: 1 }).sessions.find(
      (s) => s.id === 'rev-preview',
    );
    expect(one!.prompts_preview.length).toBe(1);
    const short = listTitleReview({ source: 'kimi', promptPreviewChars: 6 }).sessions.find(
      (s) => s.id === 'rev-preview',
    );
    expect(short!.prompts_preview[0].length).toBeLessThanOrEqual(7);
  });

  test('weakOnly 与 cwd 过滤透传且跳过非弱标题', () => {
    upsertSession(
      makeSession({
        id: 'rev-cwd-weak',
        source: 'grok',
        title: 'Untitled',
        project_worktree: '/workspace/proj-alpha',
        userParts: [{ text: 'alpha weak', startTime: 1_700_000_000_000 }],
      }),
    );
    upsertSession(
      makeSession({
        id: 'rev-cwd-strong',
        source: 'grok',
        title: '已经是有意义的标题',
        project_worktree: '/workspace/proj-alpha',
        userParts: [{ text: 'alpha strong', startTime: 1_700_000_000_000 }],
      }),
    );
    upsertSession(
      makeSession({
        id: 'rev-other-cwd',
        source: 'grok',
        title: 'Untitled',
        project_worktree: '/workspace/proj-beta',
        userParts: [{ text: 'beta weak', startTime: 1_700_000_000_000 }],
      }),
    );

    const alphaAll = listTitleReview({ source: 'grok', cwd: '/workspace/proj-alpha' });
    expect(alphaAll.sessions.map((s) => s.id).sort()).toEqual(['rev-cwd-strong', 'rev-cwd-weak']);

    const alphaWeak = listTitleReview({
      source: 'grok',
      cwd: '/workspace/proj-alpha',
      weakOnly: true,
    });
    expect(alphaWeak.sessions.map((s) => s.id)).toEqual(['rev-cwd-weak']);
  });
});

describe('queryCached filters & SQL fast path', () => {
  test('id 精确与 >=6 前缀匹配，且正确转义 SQL LIKE 通配符', () => {
    upsertSession(
      makeSession({
        id: 'qf_prefix_alpha1',
        source: 'codex',
        title: 'Alpha 1',
        session_status: 'done',
      }),
    );
    upsertSession(
      makeSession({
        id: 'qf_prefix_alpha2',
        source: 'codex',
        title: 'Alpha 2',
        session_status: 'error',
      }),
    );
    upsertSession(
      makeSession({
        id: 'qf%wild_card1',
        source: 'codex',
        title: 'Wildcard ID',
        session_status: 'done',
      }),
    );
    upsertSession(
      makeSession({
        id: 'qfXwildZcard1',
        source: 'codex',
        title: 'Non-wildcard ID',
        session_status: 'done',
      }),
    );

    expect(
      queryCached({ source: 'codex', id: 'qf_prefix_alpha' }).sessions.map((s) => s.id).sort(),
    ).toEqual(['qf_prefix_alpha1', 'qf_prefix_alpha2']);

    // <6 仅走精确匹配，不前缀模糊
    expect(queryCached({ source: 'codex', id: 'qf_pr' }).sessions).toEqual([]);
    expect(queryCached({ source: 'codex', id: 'qf_prefix_alpha1' }).sessions.map((s) => s.id)).toEqual([
      'qf_prefix_alpha1',
    ]);

    // % 与 _ 必须被转义，不能匹配 qfXwildZcard1
    expect(queryCached({ source: 'codex', id: 'qf%wild_' }).sessions.map((s) => s.id)).toEqual([
      'qf%wild_card1',
    ]);
  });

  test('status 逗号分隔多值下推与 grep 大小写不敏感匹配', () => {
    upsertSession(
      makeSession({
        id: 'qf-grep-1',
        source: 'opencode',
        title: 'Refactor Auth Flow',
        project_name: 'billing-core',
        directory: '/srv/billing',
        session_status: 'in-progress',
        time_updated: 1_700_000_300_000,
        last_active_at_iso: new Date(1_700_000_300_000).toISOString(),
      }),
    );
    upsertSession(
      makeSession({
        id: 'qf-grep-2',
        source: 'opencode',
        title: 'Fix UI Layout',
        project_name: 'web-portal',
        directory: '/srv/portal',
        session_status: 'error',
        time_updated: 1_700_000_200_000,
        last_active_at_iso: new Date(1_700_000_200_000).toISOString(),
      }),
    );
    setSessionTitle('opencode', 'qf-grep-2', 'Custom Portal Hotfix');

    expect(
      queryCached({ source: 'opencode', status: 'in-progress, error' }).sessions.map((s) => s.id).sort(),
    ).toEqual(['qf-grep-1', 'qf-grep-2']);

    expect(
      queryCached({ source: 'opencode', grep: 'BILLING' }).sessions.map((s) => s.id),
    ).toEqual(['qf-grep-1']);

    // custom_title 也能被 grep 命中
    expect(
      queryCached({ source: 'opencode', grep: 'portal hotfix' }).sessions.map((s) => s.id),
    ).toEqual(['qf-grep-2']);

    // id 也能被 grep 命中
    expect(
      queryCached({ source: 'opencode', grep: 'QF-GREP-1' }).sessions.map((s) => s.id),
    ).toEqual(['qf-grep-1']);
  });

  test('SQL 快路径：无 JS 过滤且带 limit/offset 时 total 与 bySource 准确', () => {
    upsertSession(
      makeSession({
        id: 'qf-fast-1',
        source: 'pi',
        title: 'Fast 1',
        time_updated: 1_700_000_500_000,
        last_active_at_iso: new Date(1_700_000_500_000).toISOString(),
      }),
    );
    upsertSession(
      makeSession({
        id: 'qf-fast-2',
        source: 'pi',
        title: 'Fast 2',
        time_updated: 1_700_000_400_000,
        last_active_at_iso: new Date(1_700_000_400_000).toISOString(),
      }),
    );
    upsertSession(
      makeSession({
        id: 'qf-fast-3',
        source: 'pi',
        title: 'Fast 3',
        time_updated: 1_700_000_300_000,
        last_active_at_iso: new Date(1_700_000_300_000).toISOString(),
      }),
    );

    const page = queryCached({ source: 'pi', limit: 1, offset: 1 });
    expect(page.total).toBe(3);
    expect(page.bySource.pi).toBe(3);
    expect(page.sessions.map((s) => s.id)).toEqual(['qf-fast-2']);
  });
});
