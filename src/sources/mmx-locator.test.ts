/**
 * mmx compaction 布局: user 消息经 locator 从 snapshot 恢复
 *
 * 覆盖:
 * - artifactRevision → history-catalog → snapshots/gNNN--ctx_*.jsonl 对位
 * - byteOffset 取正文；偏移错位时按 lineNumber 兜底
 * - 与 messages.jsonl 合并去重（老布局 user 已在正文里，不回归）
 * - detail 的 title / total_user_messages / userParts 恢复
 * - 产物缺失时静默跳过，不影响 assistant/token 统计
 */
import { describe, expect, test, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  readMmxMessagesWithLocators,
  mmxUserText,
} from './mmx-code';
import { getMmxSessionDetail } from './mmx-source';

const FIXTURES = path.join(import.meta.dir, '__fixtures__');
const ENV_KEYS = ['MMX_SESSIONS_DIR', 'MMX_RUNTIME_DB', 'MINIMAX_DATA_DIR'] as const;
const savedEnv: Record<string, string | undefined> = {};
const tmpRoots: string[] = [];

function setEnv(patch: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

afterEach(() => {
  for (const k of ENV_KEYS) {
    const v = savedEnv[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** 把 fixture 拷进临时 sessions 根，返回 session 目录 */
function installFixture(fixture: string, sessionId: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-mmx-locator-'));
  tmpRoots.push(root);
  const dirName = `12-00-00-000-session_${Buffer.from(sessionId).toString('base64').replace(/=+$/, '')}`;
  const sessDir = path.join(root, 'v2', 'sessions', '2026', '11', '06', dirName);
  fs.cpSync(path.join(FIXTURES, fixture), sessDir, { recursive: true });
  // manifest.paths.messages 的绝对路径已失效 → loader 回落 sessionDir/messages.jsonl
  setEnv({ MMX_SESSIONS_DIR: path.join(root, 'v2', 'sessions'), MMX_RUNTIME_DB: undefined });
  return sessDir;
}

function readLocators(sessDir: string): any[] {
  return fs
    .readFileSync(path.join(sessDir, 'user-message-locators.jsonl'), 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function writeLocators(sessDir: string, locs: any[]): void {
  fs.writeFileSync(
    path.join(sessDir, 'user-message-locators.jsonl'),
    locs.map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
}

describe('mmx user locator', () => {
  test('按 revision 对位 snapshot 并合并进消息流（去重、按时间排序）', () => {
    const sessDir = installFixture('mmx-compacted', 'mvs_compacted_fixture_0001');
    const envelopes = readMmxMessagesWithLocators(
      path.join(sessDir, 'messages.jsonl'),
      sessDir,
    );
    const ids = envelopes.map((e) => e.message_id);
    // ccc 已在 messages.jsonl 里 → locator 不重复追加
    expect(ids.filter((id) => id === 'msg-user-v1-ccc')).toHaveLength(1);
    // 只恢复 user；历史 assistant/toolResult 仍以 active 产物为准
    expect(ids).toEqual([
      'msg-user-v1-aaa',
      'msg-user-v1-bbb',
      'msg-sum',
      'msg-asst-3',
      'msg-tool-2',
      'msg-user-v1-ccc',
      'msg-asst-4',
    ]);
    const users = envelopes.filter((e) => e.message.role === 'user');
    expect(users).toHaveLength(3);
    // canonicalTextRange 仍生效：注入串不会混进正文
    expect(mmxUserText(users[0].message)).toBe('帮我总结一下这个仓库的 mmx 会话解析逻辑');
    expect(mmxUserText(users[1].message)).toBe('再补一条 locator 恢复逻辑');
  });

  test('byteOffset 错位时按 lineNumber 兜底', () => {
    const sessDir = installFixture('mmx-compacted', 'mvs_compacted_fixture_0001');
    const locs = readLocators(sessDir);
    const target = locs.find((l) => l.messageId === 'msg-user-v1-bbb');
    target.byteOffset = 0; // 指向首行 aaa，messageId 不匹配 → 行号兜底
    writeLocators(sessDir, locs);

    const envelopes = readMmxMessagesWithLocators(
      path.join(sessDir, 'messages.jsonl'),
      sessDir,
    );
    const bbb = envelopes.find((e) => e.message_id === 'msg-user-v1-bbb');
    expect(bbb).toBeDefined();
    expect(mmxUserText(bbb!.message)).toBe('再补一条 locator 恢复逻辑');
  });

  test('detail: title / total_user_messages / userParts 均从恢复的 user 取', async () => {
    installFixture('mmx-compacted', 'mvs_compacted_fixture_0001');
    const detail = await getMmxSessionDetail('mvs_compacted_fixture_0001');
    expect(detail).not.toBeNull();
    const info = detail!.info;
    expect(info.title).toBe('帮我总结一下这个仓库的 mmx 会话解析逻辑');
    expect(info.title).not.toBe('mvs_comp');
    expect(info.total_user_messages).toBe(3);
    const roles = detail!.messages.map((m) => m.info.role);
    expect(roles.filter((r) => r === 'user')).toHaveLength(3);
    // 首条就是 user（不再以 compactionSummary 开头）
    expect(roles[0]).toBe('user');
    const userTexts = (info.userParts || []).map((p: any) => p.text);
    expect(userTexts).toContain('再补一条 locator 恢复逻辑');
    // token 统计仍只取 active 产物的 assistant 行（40 + 50）
    expect(info.total_output).toBe(90);
  });

  test('老布局（user 仍在 messages.jsonl）不重复插入', async () => {
    installFixture('mmx-legacy-locators', 'mvs_legacy_fixture_0002');
    const detail = await getMmxSessionDetail('mvs_legacy_fixture_0002');
    expect(detail).not.toBeNull();
    expect(detail!.info.title).toBe('老布局第一条输入');
    expect(detail!.info.total_user_messages).toBe(2);
    const userTexts = (detail!.info.userParts || []).map((p: any) => p.text);
    expect(userTexts).toEqual(['老布局第一条输入', '老布局第二条输入']);
  });

  test('snapshot 产物缺失时静默跳过，不炸 detail', async () => {
    const sessDir = installFixture('mmx-compacted', 'mvs_compacted_fixture_0001');
    fs.rmSync(path.join(sessDir, 'snapshots'), { recursive: true, force: true });
    const detail = await getMmxSessionDetail('mvs_compacted_fixture_0001');
    expect(detail).not.toBeNull();
    // 只剩 active 产物里原本就有的 ccc
    expect(detail!.info.total_user_messages).toBe(1);
    expect(detail!.info.title).toBe('压缩之后的新提问');
    expect(detail!.messages.some((m) => m.info.role === 'assistant')).toBe(true);
  });
});
