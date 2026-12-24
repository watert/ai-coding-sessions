import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initStoreDb, closeStoreDb, getStoreDb } from './db';
import { buildScanMatcher, prefilterPromptSessionKeys, scanPreview, scanPromptRows, scanSessions } from './session-scan';
import type { UnifiedSessionInfo } from '../sources/types';

// Windows 下 SQLite WAL 句柄释放有延迟，删临时目录做有限退避重试
async function rmTmpDirWithRetry(dir: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 20 });
      return;
    } catch (e: any) {
      const transient = ['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(e?.code);
      if (!transient || attempt >= 20) throw e;
      await Bun.sleep(50);
    }
  }
}

function mkSession(overrides: Partial<UnifiedSessionInfo> = {}): UnifiedSessionInfo {
  return {
    source: 'grok',
    id: 's-1',
    title: 'ROI 盘点',
    directory: '/tmp/proj',
    project_name: '/tmp/proj',
    models_used: 'grok-4.6',
    last_active_at_iso: '2026-08-29T13:46:25.000Z',
    ...overrides,
  } as UnifiedSessionInfo;
}

describe('session-scan (prompt-only)', () => {
  it('buildScanMatcher: substring 大小写不敏感 + regex', () => {
    const sub = buildScanMatcher('Kimi -P');
    expect(sub.test("run: kimi -p 'hi'")).toBe(true);
    expect(sub.index("run: kimi -p 'hi'")).toBe(5);
    expect(sub.test('nothing')).toBe(false);

    const re = buildScanMatcher('grok -m \\S+', true);
    expect(re.test('use grok -m grok-4.6 now')).toBe(true);
    expect(re.index('use grok -m grok-4.6 now')).toBe(4);
    expect(re.test('no match')).toBe(false);
  });

  it('scanPreview: 以命中为中心截断并带省略号', () => {
    const m = buildScanMatcher('needle');
    const long = `${'x'.repeat(300)} needle ${'y'.repeat(300)}`;
    const p = scanPreview(long, m, 50)!;
    expect(p.startsWith('…')).toBe(true);
    expect(p.endsWith('…')).toBe(true);
    expect(p).toContain('needle');

    // 命中在开头时不带前导省略号
    expect(scanPreview('needle at head', m, 50)).toBe('needle at head');
    expect(scanPreview('no hit here', m, 50)).toBeNull();
  });

  it('scanPromptRows: 逐行命中 + maxMatches 截断', () => {
    const m = buildScanMatcher('opencode run');
    const rows = [
      { idx: 0, text: '先 opencode run --model x 看看' },
      { idx: 1, text: '今天天气不错' },
      { idx: 2, text: '再 opencode run 一次' },
      { idx: 3, text: '第三次 opencode run' },
    ];
    const hits = scanPromptRows(rows, m, 200, 2);
    expect(hits.map((h) => h.idx)).toEqual([0, 2]);
  });

  it('scanSessions: 汇总命中 session, 未命中的不出现', () => {
    const s1 = mkSession({ id: 's-1' });
    const s2 = mkSession({ id: 's-2', title: '无关 session' });

    const result = scanSessions(
      [s1, s2],
      { pattern: 'opencode run', maxChars: 200, maxMatches: 20 },
      {
        getPrompts: (s) =>
          s.id === 's-1'
            ? [{ idx: 0, text: '先 opencode run --model x 看看' }]
            : [{ idx: 0, text: '今天天气不错' }],
      },
    );

    expect(result.scanned).toBe(2);
    expect(result.matched).toBe(1);
    expect(result.matches[0]).toMatchObject({ id: 's-1', match_count: 1 });
    expect(result.notes.join('\n')).toContain('tool-calls');
  });
});

describe('prefilterPromptSessionKeys', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-scan-prefilter-'));
  const dbPath = path.join(tmpDir, 'test.sqlite');
  const metaPath = path.join(tmpDir, 'test.meta.json');

  beforeAll(async () => {
    await initStoreDb({ dbPath, metaPath });
  });

  beforeEach(() => {
    const db = getStoreDb();
    db.exec('DELETE FROM prompts');
    const insert = db.prepare(
      'INSERT INTO prompts (source, session_id, idx, created_at, text, origin) VALUES (?, ?, ?, ?, ?, ?)',
    );
    insert.run('pi', 'sess-1', 0, 1000, 'Run Kimi -P task', null);
    insert.run('pi', 'sess-1', 1, 2000, 'Second KIMI -P prompt in same session', null);
    insert.run('dsh', 'sess-2', 0, 3000, 'Check kimi -p status', null);
    insert.run('grok', 'sess-3', 0, 4000, 'Unrelated prompt text', null);
  });

  afterAll(async () => {
    closeStoreDb();
    await rmTmpDirWithRetry(tmpDir);
  });

  it('空 pattern 返回 null', () => {
    expect(prefilterPromptSessionKeys({ pattern: '' })).toBeNull();
    expect(prefilterPromptSessionKeys({ pattern: '', source: 'pi' })).toBeNull();
  });

  it('大小写不敏感匹配并按 source:session_id 去重', () => {
    const keys = prefilterPromptSessionKeys({ pattern: 'kImI -p' });
    expect(keys).not.toBeNull();
    expect(Array.from(keys!).sort()).toEqual(['dsh:sess-2', 'pi:sess-1']);
  });

  it('source 过滤仅返回目标源命中的 session key', () => {
    const piKeys = prefilterPromptSessionKeys({ pattern: 'kimi -p', source: 'pi' });
    expect(Array.from(piKeys!)).toEqual(['pi:sess-1']);

    const allKeys = prefilterPromptSessionKeys({ pattern: 'kimi -p', source: 'all' });
    expect(Array.from(allKeys!).sort()).toEqual(['dsh:sess-2', 'pi:sess-1']);
  });

  it('空命中返回空 Set', () => {
    const empty1 = prefilterPromptSessionKeys({ pattern: 'non-existent-needle' });
    expect(empty1).toBeInstanceOf(Set);
    expect(empty1!.size).toBe(0);

    const empty2 = prefilterPromptSessionKeys({ pattern: 'kimi -p', source: 'grok' });
    expect(empty2).toBeInstanceOf(Set);
    expect(empty2!.size).toBe(0);
  });
});
