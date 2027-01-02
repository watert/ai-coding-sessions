/**
 * CLI 默认过滤配置加载与 queryCached / getCachedSession session_kind 集成测试
 */
import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureUserPromptFilter, hasSessionKindRules, hasUserPromptFilter } from '../core/user-prompt-filter';
import {
  loadDefaultUserPromptFilterConfig,
  resolveDefaultUserPromptFilterConfigPath,
} from './filter-config';
import { closeStoreDb, initStoreDb } from './db';
import { upsertSession } from './upsert';
import { getCachedSession, queryCached } from './query';
import { compactSession } from './cli/shared';

const prevEnv = process.env.AI_CODING_SESSIONS_FILTER_CONFIG;

afterEach(() => {
  configureUserPromptFilter(null);
  closeStoreDb();
  if (prevEnv === undefined) delete process.env.AI_CODING_SESSIONS_FILTER_CONFIG;
  else process.env.AI_CODING_SESSIONS_FILTER_CONFIG = prevEnv;
});

describe('filter-config & queryCached session_kind', () => {
  it('优先读 env 路径，文件缺失返回 null，损坏 JSON warn 不抛错', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-fc-'));
    try {
      const missing = path.join(dir, 'missing.json');
      process.env.AI_CODING_SESSIONS_FILTER_CONFIG = missing;
      expect(resolveDefaultUserPromptFilterConfigPath()).toBe(missing);
      expect(loadDefaultUserPromptFilterConfig()).toBeNull();
      expect(hasUserPromptFilter()).toBe(false);

      const broken = path.join(dir, 'broken.json');
      fs.writeFileSync(broken, '{invalid-json');
      expect(loadDefaultUserPromptFilterConfig(broken)).toBeNull();

      const valid = path.join(dir, 'valid.json');
      fs.writeFileSync(
        valid,
        JSON.stringify({
          rules: [{ id: 'noise', pattern: '^<noise>' }],
          sessionRules: [{ id: 'auto', kind: 'automation', pattern: '^\\[AUTO\\]' }],
        }),
      );
      const loaded = loadDefaultUserPromptFilterConfig(valid);
      expect(loaded?.rules).toHaveLength(1);
      expect(loaded?.sessionRules).toHaveLength(1);
      expect(hasSessionKindRules()).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('queryCached / getCachedSession：userParts 为空时补查 prompts 表并透传 session_kind', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-qk-'));
    try {
      await initStoreDb({
        dbPath: path.join(dir, 'sessions.sqlite'),
        metaPath: path.join(dir, 'meta.json'),
      });
      upsertSession({
        id: 'sess-auto',
        project_id: 'p1',
        slug: 'sess-auto',
        directory: '/tmp/p1',
        title: 'auto',
        version: '1',
        time_created: 1_700_000_000_000,
        time_updated: 1_700_000_010_000,
        total_messages: 2,
        total_user_messages: 1,
        allUserParts: [{ text: '[AUTO] run report', startTime: 1_700_000_000_000 }],
        source: 'opencode',
      });
      upsertSession({
        id: 'sess-sub',
        project_id: 'p1',
        parent_id: 'sess-auto',
        slug: 'sess-sub',
        directory: '/tmp/p1',
        title: 'sub',
        version: '1',
        time_created: 1_700_000_001_000,
        time_updated: 1_700_000_011_000,
        total_messages: 2,
        total_user_messages: 1,
        allUserParts: [{ text: 'sub task', startTime: 1_700_000_001_000 }],
        source: 'opencode',
      });

      configureUserPromptFilter({
        rules: [],
        sessionRules: [{ id: 'auto-rule', kind: 'automation', pattern: '^\\[AUTO\\]' }],
      });

      const list = queryCached({ source: 'opencode' });
      const autoItem = list.sessions.find((s) => s.id === 'sess-auto')!;
      const subItem = list.sessions.find((s) => s.id === 'sess-sub')!;
      expect(autoItem.session_kind).toBe('automation');
      expect(autoItem.session_kind_rule).toBe('auto-rule');
      expect(subItem.session_kind).toBe('subagent');

      const single = getCachedSession('opencode', 'sess-auto')!;
      expect(single.session_kind).toBe('automation');
      expect(single.session_kind_rule).toBe('auto-rule');

      const compact = compactSession(single);
      expect(compact.session_kind).toBe('automation');
      expect(compact.session_kind_rule).toBe('auto-rule');
    } finally {
      closeStoreDb();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
