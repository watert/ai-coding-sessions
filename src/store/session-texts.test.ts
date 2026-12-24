/**
 * session-texts 单元测试（临时 DB, 不依赖真实 session 数据）
 * 口径: 只取 text part（默认 assistant）, 排除 reasoning/thinking/tool/snapshot
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initStoreDb, closeStoreDb } from './db';
import {
  extractTextParts,
  flattenTextParts,
  getSessionTexts,
  getTextsBuiltAt,
  replaceTexts,
  shapeTextParts,
  textsCoverage,
} from './session-texts';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-texts-'));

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

function msg(info: any, parts: any[]) {
  return { info, parts };
}

const fixture = [
  msg({ role: 'user', id: 'u1' }, [
    { type: 'text', text: '把索引重建一下' },
    { type: 'tool', tool: 'Bash', state: { status: 'completed', input: { command: 'ls' }, output: 'x'.repeat(9999) } },
  ]),
  msg(
    { role: 'assistant', id: 'a1', time: { created: 1_700_000_000_000 } },
    [
      { type: 'reasoning', text: '先想想……' },
      { type: 'text', text: '   ' },
      { type: 'text', text: '索引已重建, 用时 10s。' },
      { type: 'tool', tool: 'read', state: { status: 'completed', input: { path: '/a.md' }, output: 'ok' } },
      { type: 'snapshot', text: 'not-a-text-part' },
    ],
  ),
  msg({ role: 'user', id: 'u2' }, [{ type: 'text', text: '再跑一次' }]),
  msg({ role: 'assistant', id: 'a2' }, [
    { text: '第二轮结论: 无需重建。' }, // 无 type 但带 text (兼容少数 source)
  ]),
];

beforeAll(async () => {
  await initStoreDb({ dbPath: path.join(tmpDir, 'test.sqlite'), metaPath: path.join(tmpDir, 'test.meta.json') });
});

afterAll(async () => {
  closeStoreDb();
  await rmTmpDirWithRetry(tmpDir);
});

describe('session-texts', () => {
  test('extractTextParts: 默认只取 assistant text part, 排除 reasoning/tool/snapshot 与空白', () => {
    const parts = extractTextParts(fixture);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toMatchObject({ idx: 0, role: 'assistant', msg_idx: 1, turn: 0, created_at: 1_700_000_000_000 });
    expect(parts[0].text).toBe('索引已重建, 用时 10s。');
    // 第二个 assistant 消息落在 turn=1; 无 type 但带 text 的 part 也收录
    expect(parts[1]).toMatchObject({ idx: 1, role: 'assistant', msg_idx: 3, turn: 1 });
    expect(parts[1].text).toBe('第二轮结论: 无需重建。');
    // 不含 tool 输出 / reasoning 文本
    expect(parts.map((p) => p.text).join('')).not.toContain('先想想');
    expect(parts.map((p) => p.text).join('')).not.toContain('xxxx');
  });

  test('extractTextParts: --include-user 收录 user 侧, turn 仍按 user 消息递增', () => {
    const parts = extractTextParts(fixture, { includeUser: true });
    expect(parts).toHaveLength(4);
    expect(parts[0]).toMatchObject({ role: 'user', turn: 0, text: '把索引重建一下' });
    expect(parts[1]).toMatchObject({ role: 'assistant', turn: 0 });
    expect(parts[2]).toMatchObject({ role: 'user', turn: 1, text: '再跑一次' });
    expect(parts[3]).toMatchObject({ role: 'assistant', turn: 1 });
  });

  test('extractTextParts: maxCharsPerPart 头尾各半截断 + truncated 标记', () => {
    const [p] = extractTextParts([msg({ role: 'assistant' }, [{ type: 'text', text: 'x'.repeat(1000) }])], {
      maxCharsPerPart: 10,
    });
    expect(p.truncated).toBe(true);
    expect(p.text).toHaveLength(11); // 5 + '…' + 5
    expect(p.text.startsWith('xxxxx…')).toBe(true);

    // 未超限不截断、无标记
    const [q] = extractTextParts([msg({ role: 'assistant' }, [{ type: 'text', text: 'short' }])], { maxCharsPerPart: 10 });
    expect(q.truncated).toBeUndefined();
    expect(q.text).toBe('short');
  });

  test('flattenTextParts / shapeTextParts: 拼接与幂等截断', () => {
    const parts = extractTextParts(fixture);
    expect(flattenTextParts(parts)).toBe('索引已重建, 用时 10s。\n\n第二轮结论: 无需重建。');

    const shaped = shapeTextParts(
      [{ idx: 0, role: 'assistant', text: 'y'.repeat(100), msg_idx: 0, turn: 0, created_at: null }],
      10,
    );
    expect(shaped[0].truncated).toBe(true);
    // 再截一次不再变化 (已 ≤ max)
    expect(shapeTextParts(shaped, 10)[0].text).toBe(shaped[0].text);
  });

  test('物化 roundtrip: replace → get, chars/part_count/built_at + 空 events 也承载 built_at', () => {
    const parts = extractTextParts(fixture);
    expect(replaceTexts('kimi', 's-1', parts, 1_700_000_200_000)).toBe(2);

    const rec = getSessionTexts('kimi', 's-1');
    expect(rec).not.toBeNull();
    expect(rec!.part_count).toBe(2);
    expect(rec!.chars).toBe(parts.reduce((n, p) => n + p.text.length, 0));
    expect(rec!.texts[0].text).toBe('索引已重建, 用时 10s。');
    expect(getTextsBuiltAt('kimi', 's-1')).toBe(1_700_000_200_000);
    expect(getTextsBuiltAt('kimi', 's-missing')).toBeNull();

    // 覆盖式替换: 二次写入清旧行
    replaceTexts('kimi', 's-1', parts.slice(0, 1), 1_700_000_300_000);
    expect(getSessionTexts('kimi', 's-1')!.part_count).toBe(1);
    expect(getTextsBuiltAt('kimi', 's-1')).toBe(1_700_000_300_000);

    // 空 events: 仍写一行承载 built_at (避免每轮重拉)
    replaceTexts('grok', 's-empty', [], 1_700_000_400_000);
    expect(getSessionTexts('grok', 's-empty')!.part_count).toBe(0);
    expect(getTextsBuiltAt('grok', 's-empty')).toBe(1_700_000_400_000);
  });

  test('textsCoverage: session/part/字符量聚合 + source 作用域', () => {
    const all = textsCoverage('all');
    expect(all.sessions).toBeGreaterThanOrEqual(2);
    expect(all.parts).toBeGreaterThanOrEqual(1);
    expect(all.chars).toBeGreaterThan(0);
    expect(all.max_built_at).toBe(1_700_000_400_000);

    const kimi = textsCoverage('kimi');
    expect(kimi.sessions).toBe(1);
    expect(kimi.parts).toBe(1);
  });
});
