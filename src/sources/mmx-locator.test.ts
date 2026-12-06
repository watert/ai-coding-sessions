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
  readMmxLocatedUserEnvelopes,
  listMmxSessionRefs,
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

describe('mmx user locator & snapshot 恢复', () => {
  test('按代际顺序合并 snapshot 与 active 消息流（去重、含 compactionSummary）', () => {
    const sessDir = installFixture('mmx-compacted', 'mvs_compacted_fixture_0001');
    const envelopes = readMmxMessagesWithLocators(
      path.join(sessDir, 'messages.jsonl'),
      sessDir,
    );
    const ids = envelopes.map((e) => e.message_id);
    expect(ids.filter((id) => id === 'msg-user-v1-ccc')).toHaveLength(1);
    expect(ids).toEqual([
      'msg-user-v1-aaa',
      'msg-asst-1',
      'msg-tool-1',
      'msg-user-v1-bbb',
      'msg-asst-2',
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

  test('byteOffset 错位时 locator 仍按 lineNumber 兜底（非标准文件名场景）', () => {
    const sessDir = installFixture('mmx-compacted', 'mvs_compacted_fixture_0001');
    // 将 snapshot 改成非 gNNN-- 前缀，使全代际扫描走不到它，专测 catalog+locator 兜底路径
    const oldSnap = path.join(sessDir, 'snapshots', 'g000000000000--ctx_11111111-2222-3333-4444-555555555555.jsonl');
    const customSnap = path.join(sessDir, 'snapshots', 'custom-archive.jsonl');
    fs.renameSync(oldSnap, customSnap);
    const catalogPath = path.join(sessDir, 'history-catalog.json');
    const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf-8'));
    catalog.artifacts[0].fileName = 'custom-archive.jsonl';
    fs.writeFileSync(catalogPath, JSON.stringify(catalog));

    const locs = readLocators(sessDir);
    const target = locs.find((l) => l.messageId === 'msg-user-v1-bbb');
    target.byteOffset = 0; // 指向首行 aaa，messageId 不匹配 → 行号兜底
    writeLocators(sessDir, locs);

    const located = readMmxLocatedUserEnvelopes(sessDir);
    const bbbLoc = located.find((e) => e.message_id === 'msg-user-v1-bbb');
    expect(bbbLoc).toBeDefined();
    expect(mmxUserText(bbbLoc!.message)).toBe('再补一条 locator 恢复逻辑');

    const envelopes = readMmxMessagesWithLocators(
      path.join(sessDir, 'messages.jsonl'),
      sessDir,
    );
    const bbb = envelopes.find((e) => e.message_id === 'msg-user-v1-bbb');
    expect(bbb).toBeDefined();
    expect(mmxUserText(bbb!.message)).toBe('再补一条 locator 恢复逻辑');
  });

  test('detail: title / total_user_messages / userParts / token / compaction 均从全代际恢复', async () => {
    installFixture('mmx-compacted', 'mvs_compacted_fixture_0001');
    const detail = await getMmxSessionDetail('mvs_compacted_fixture_0001');
    expect(detail).not.toBeNull();
    const info = detail!.info;
    expect(info.title).toBe('帮我总结一下这个仓库的 mmx 会话解析逻辑');
    expect(info.title).not.toBe('mvs_comp');
    expect(info.total_user_messages).toBe(3);
    expect(info.compact_count).toBe(1);
    const roles = detail!.messages.map((m) => m.info.role);
    expect(roles.filter((r) => r === 'user')).toHaveLength(3);
    // 首条就是 user（不再以 compactionSummary 开头）
    expect(roles[0]).toBe('user');
    // compactionSummary 映射为带 compaction:true 的 assistant 消息
    const compMsg = detail!.messages.find((m) => (m.info as any).compaction);
    expect(compMsg).toBeDefined();
    expect((compMsg!.parts[0] as any).text).toContain('[Context Compacted]');
    const userTexts = (info.userParts || []).map((p: any) => p.text);
    expect(userTexts).toContain('再补一条 locator 恢复逻辑');
    // token 统计汇总 snapshot + active 全部 assistant 行（20 + 30 + 40 + 50）
    expect(info.total_output).toBe(140);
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

  test('新版 compaction（无 locator 与 catalog）完整恢复全代际对话、tokens 与 refs 预览', async () => {
    const sessDir = installFixture('mmx-compacted', 'mvs_no_locator_0003');
    fs.rmSync(path.join(sessDir, 'user-message-locators.jsonl'), { force: true });
    fs.rmSync(path.join(sessDir, 'history-catalog.json'), { force: true });
    const manifestPath = path.join(sessDir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    manifest.sessionId = 'mvs_no_locator_0003';
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    const refs = await listMmxSessionRefs();
    expect(refs).toHaveLength(1);
    expect(refs[0].firstUserText).toBe('帮我总结一下这个仓库的 mmx 会话解析逻辑');

    const detail = await getMmxSessionDetail('mvs_no_locator_0003');
    expect(detail).not.toBeNull();
    expect(detail!.info.title).toBe('帮我总结一下这个仓库的 mmx 会话解析逻辑');
    expect(detail!.info.total_user_messages).toBe(3);
    expect(detail!.info.compact_count).toBe(1);
    expect(detail!.info.total_output).toBe(140);
    expect(detail!.info.total_input).toBe(1000); // 100 + 200 + 300 + 400
  });

  test('多代 compaction（g0 + g1 + messages.jsonl）按代际升序拼接并去重', async () => {
    const sessDir = installFixture('mmx-compacted', 'mvs_multi_gen_0004');
    fs.rmSync(path.join(sessDir, 'user-message-locators.jsonl'), { force: true });
    fs.rmSync(path.join(sessDir, 'history-catalog.json'), { force: true });
    const manifestPath = path.join(sessDir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    manifest.sessionId = 'mvs_multi_gen_0004';
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    // g1 包含一条跨代重叠的 msg-user-v1-bbb（同 id 不应重复），外加第 2 次 compactionSummary 与新 assistant
    const g1Lines = [
      { message_id: 'msg-sum-1', turn_id: 't1:compaction', message: { role: 'compactionSummary', summary: '第一轮压缩摘要', tokensBefore: 1000, timestamp: 4100 } },
      { message_id: 'msg-user-v1-bbb', turn_id: 'turn-2', message: { role: 'user', content: [{ type: 'text', text: '再补一条 locator 恢复逻辑' }], timestamp: 3000, canonicalTextRange: { startOffset: 0, endOffset: 17 } } },
      { message_id: 'msg-asst-g1', turn_id: 'turn-2b', message: { role: 'assistant', content: [{ type: 'text', text: 'g1 回复' }], provider: 'minimax', model: 'MiniMax-M3', stopReason: 'stop', timestamp: 4500, usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 60 } } },
    ];
    fs.writeFileSync(
      path.join(sessDir, 'snapshots', 'g000000000001--ctx_22222222-3333-4444-5555-666666666666.jsonl'),
      g1Lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
    );

    const detail = await getMmxSessionDetail('mvs_multi_gen_0004');
    expect(detail).not.toBeNull();
    expect(detail!.info.compact_count).toBe(2);
    expect(detail!.info.total_user_messages).toBe(3); // aaa / bbb / ccc，bbb 不重复
    expect(detail!.info.total_output).toBe(150); // 140 + 10
    const ids = detail!.messages.map((m) => m.info.id);
    expect(ids.filter((id) => id === 'msg-user-v1-bbb')).toHaveLength(1);
    expect(ids.indexOf('msg-asst-g1')).toBeGreaterThan(ids.indexOf('msg-asst-2'));
    expect(ids.indexOf('msg-sum')).toBeGreaterThan(ids.indexOf('msg-asst-g1'));
  });

  test('系统伪 user 消息过滤：<background-task-finished> 与 <system-reminder> 不污染 prompt 与 title', async () => {
    const sessDir = installFixture('mmx-compacted', 'mvs_sys_user_0005');
    fs.rmSync(path.join(sessDir, 'user-message-locators.jsonl'), { force: true });
    fs.rmSync(path.join(sessDir, 'history-catalog.json'), { force: true });
    const manifestPath = path.join(sessDir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    manifest.sessionId = 'mvs_sys_user_0005';
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    // 清空 snapshots，在 messages.jsonl 构造含伪 user 的对话流
    fs.rmSync(path.join(sessDir, 'snapshots'), { recursive: true, force: true });
    const bgText = '<background-task-finished>\nLocal background tasks have finished.\n</background-task-finished>';
    const sysText = '<system-reminder>\nUse tool_search first.\n</system-reminder>';
    const realPrefix = '<system-reminder>\nhi\n</system-reminder>\n\n';
    const realText = '真实的第一条用户提问';
    const rows = [
      { message_id: 'msg-sys-1', turn_id: 'turn-0', message: { role: 'user', content: [{ type: 'text', text: sysText }], timestamp: 900 } },
      { message_id: 'msg-real-1', turn_id: 'turn-1', message: { role: 'user', content: [{ type: 'text', text: realPrefix + realText }], timestamp: 1000, canonicalTextRange: { startOffset: realPrefix.length, endOffset: realPrefix.length + realText.length } } },
      { message_id: 'msg-asst-1', turn_id: 'turn-1', message: { role: 'assistant', content: [{ type: 'text', text: '收到' }], provider: 'minimax', model: 'MiniMax-M3', stopReason: 'stop', timestamp: 1100, usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 } } },
      { message_id: 'msg-bg-1', turn_id: 'turn-1', message: { role: 'user', content: [{ type: 'text', text: bgText }], timestamp: 1200, canonicalTextRange: { startOffset: bgText.length, endOffset: bgText.length } } },
      { message_id: 'msg-asst-2', turn_id: 'turn-1', message: { role: 'assistant', content: [{ type: 'text', text: '后台任务完成处理' }], provider: 'minimax', model: 'MiniMax-M3', stopReason: 'stop', timestamp: 1300, usage: { input: 20, output: 8, cacheRead: 0, cacheWrite: 0, totalTokens: 28 } } },
    ];
    fs.writeFileSync(path.join(sessDir, 'messages.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');

    const detail = await getMmxSessionDetail('mvs_sys_user_0005');
    expect(detail).not.toBeNull();
    expect(detail!.info.title).toBe('真实的第一条用户提问');
    expect(detail!.info.total_user_messages).toBe(1);
    expect((detail!.info.userParts || []).map((p: any) => p.text)).toEqual(['真实的第一条用户提问']);
    // <system-reminder> 伪 user 被忽略
    expect(detail!.messages.find((m) => m.info.id === 'msg-sys-1')).toBeUndefined();
    // <background-task-finished> 转为 synthetic assistant 消息挂在 msg-real-1 下
    const bgMsg = detail!.messages.find((m) => m.info.id === 'msg-bg-1');
    expect(bgMsg).toBeDefined();
    expect(bgMsg!.info.role).toBe('assistant');
    expect((bgMsg!.info as any).synthetic).toBe(true);
    expect((bgMsg!.info as any).syntheticKind).toBe('task-result');
    expect((bgMsg!.info as any).parentID).toBe('msg-real-1');
    // synthetic 不污染 textParts
    expect((detail!.info.textParts || []).some((p: any) => String(p.text).includes('<background-task-finished>'))).toBe(false);
  });
});
