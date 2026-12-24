/**
 * CLI 端到端测试：通过子进程 + 临时 SQLite / PI_SESSIONS_DIR 覆盖核心交互与导出链路
 */

import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initStoreDb, closeStoreDb } from './db';
import { upsertSession } from './upsert';
import type { UnifiedSessionInfo } from '../sources/types';

const storeDir = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.join(storeDir, 'cli.ts');

// Windows 下 SQLite WAL 与 Bun.spawnSync 子进程句柄释放有延迟，删临时目录做有限退避重试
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

function runCli(
  argv: string[],
  env: Record<string, string>,
  stdinText?: string,
) {
  const proc = Bun.spawnSync(['bun', cliPath, ...argv], {
    stdin: stdinText != null ? Buffer.from(stdinText, 'utf8') : 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ...env },
  });
  return {
    code: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

function makePiSessionFile(
  sessionsRoot: string,
  opts: {
    id: string;
    cwd: string;
    promptText: string;
    assistantText: string;
    toolError?: boolean;
    tsMs: number;
    secondTurn?: { promptText: string; assistantText: string; toolOutput: string };
  },
) {
  const dir = path.join(sessionsRoot, '--tmp-e2e--');
  fs.mkdirSync(dir, { recursive: true });
  const t = opts.tsMs;
  const rows: unknown[] = [
    { type: 'session', version: 3, id: opts.id, timestamp: new Date(t).toISOString(), cwd: opts.cwd },
    {
      type: 'model_change',
      id: 'mc1',
      parentId: null,
      timestamp: new Date(t + 20).toISOString(),
      provider: 'opencode-go',
      modelId: 'kimi-k2.6',
    },
    {
      type: 'message',
      id: 'u1',
      parentId: 'mc1',
      timestamp: new Date(t + 100).toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: opts.promptText }] },
    },
    {
      type: 'message',
      id: 'a1',
      parentId: 'u1',
      timestamp: new Date(t + 500).toISOString(),
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '先检查环境' },
          { type: 'toolCall', id: 'call_1', name: 'bash', arguments: { command: 'ls -la' } },
        ],
        provider: 'opencode-go',
        model: 'kimi-k2.6',
        usage: { input: 100, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 130 },
        stopReason: 'toolUse',
      },
    },
    {
      type: 'message',
      id: 'tr_1',
      parentId: 'a1',
      timestamp: new Date(t + 700).toISOString(),
      message: {
        role: 'toolResult',
        toolCallId: 'call_1',
        toolName: 'bash',
        content: [{ type: 'text', text: opts.toolError ? 'command exited with code 2' : 'ok' }],
        isError: !!opts.toolError,
      },
    },
    {
      type: 'message',
      id: 'a2',
      parentId: 'tr_1',
      timestamp: new Date(t + 1200).toISOString(),
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: opts.assistantText }],
        provider: 'opencode-go',
        model: 'kimi-k2.6',
        usage: { input: 120, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 140 },
        stopReason: 'stop',
      },
    },
  ];
  if (opts.secondTurn) {
    rows.push(
      {
        type: 'message',
        id: 'u2',
        parentId: 'a2',
        timestamp: new Date(t + 2100).toISOString(),
        message: { role: 'user', content: [{ type: 'text', text: opts.secondTurn.promptText }] },
      },
      {
        type: 'message',
        id: 'a3',
        parentId: 'u2',
        timestamp: new Date(t + 2500).toISOString(),
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'call_2', name: 'bash', arguments: { command: 'echo turn2' } }],
          provider: 'opencode-go',
          model: 'kimi-k2.6',
          usage: { input: 80, output: 15, cacheRead: 0, cacheWrite: 0, totalTokens: 95 },
          stopReason: 'toolUse',
        },
      },
      {
        type: 'message',
        id: 'tr_2',
        parentId: 'a3',
        timestamp: new Date(t + 2700).toISOString(),
        message: {
          role: 'toolResult',
          toolCallId: 'call_2',
          toolName: 'bash',
          content: [{ type: 'text', text: opts.secondTurn.toolOutput }],
          isError: false,
        },
      },
      {
        type: 'message',
        id: 'a4',
        parentId: 'tr_2',
        timestamp: new Date(t + 3200).toISOString(),
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: opts.secondTurn.assistantText }],
          provider: 'opencode-go',
          model: 'kimi-k2.6',
          usage: { input: 90, output: 25, cacheRead: 0, cacheWrite: 0, totalTokens: 115 },
          stopReason: 'stop',
        },
      },
    );
  }
  const filePath = path.join(dir, `2026-12-06T10-00-00-000Z_${opts.id}.jsonl`);
  fs.writeFileSync(filePath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  return filePath;
}

describe('cli end-to-end', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-cli-e2e-'));
  const dbPath = path.join(tmpDir, 'cache.sqlite');
  const metaPath = path.join(tmpDir, 'cache.meta.json');
  const piRoot = path.join(tmpDir, 'pi-sessions');
  const piRuntime = path.join(tmpDir, 'pi-runtime');
  const workDirA = path.join(tmpDir, 'proj-alpha');
  const workDirB = path.join(tmpDir, 'proj-beta');
  const env = {
    AI_CODING_SESSIONS_DB: dbPath,
    AI_CODING_SESSIONS_META: metaPath,
    PI_SESSIONS_DIR: piRoot,
    PI_BG_RUNTIME_DIR: piRuntime,
  };

  const PI_ID = 'e2e11111-2222-3333-4444-555566667777';
  const MULTI_ID = 'mult4444-2222-3333-4444-555566667777';
  const OLD_ID = 'old99999-2222-3333-4444-555566667777';
  const WEAK_ID = 'weak8888-2222-3333-4444-555566667777';
  const LONG_TAIL_MARKER = 'END_OF_LONG_TOOL_OUTPUT_MARKER';
  const LONG_TOOL_OUTPUT = `${'x'.repeat(1500)}_${LONG_TAIL_MARKER}`;
  const now = Date.now();

  beforeAll(async () => {
    fs.mkdirSync(piRuntime, { recursive: true });
    fs.mkdirSync(workDirA, { recursive: true });
    fs.mkdirSync(workDirB, { recursive: true });
    makePiSessionFile(piRoot, {
      id: PI_ID,
      cwd: workDirA,
      promptText: '请排查 CLI 超时与排序问题',
      assistantText: '已完成 CLI 超时排查与修复。',
      toolError: true,
      tsMs: now - 30_000,
    });
    makePiSessionFile(piRoot, {
      id: MULTI_ID,
      cwd: workDirB,
      promptText: '第一轮初始化',
      assistantText: '第一轮已完成。',
      tsMs: now - 200_000,
      secondTurn: {
        promptText: '第二轮续读验证',
        assistantText: '第二轮长输出验证完成。',
        toolOutput: LONG_TOOL_OUTPUT,
      },
    });

    await initStoreDb({ dbPath, metaPath });
    try {
      upsertSession({
        id: PI_ID,
        source: 'pi',
        project_id: workDirA,
        project_name: path.basename(workDirA),
        project_worktree: workDirA,
        directory: workDirA,
        slug: PI_ID,
        title: 'CLI 超时排查修复',
        version: '1',
        time_created: now - 40_000,
        time_updated: now - 20_000,
        last_active_at_iso: new Date(now - 20_000).toISOString(),
        session_status: 'in-progress',
        active_duration_ms: 65_000,
        total_tokens: 270,
        total_input: 220,
        total_output: 50,
        total_messages: 4,
        total_user_messages: 1,
        userParts: [{ text: '请排查 CLI 超时与排序问题', startTime: now - 30_000 }],
      } as UnifiedSessionInfo);

      upsertSession({
        id: WEAK_ID,
        source: 'kimi',
        project_id: workDirA,
        project_name: path.basename(workDirA),
        project_worktree: workDirA,
        directory: workDirA,
        slug: WEAK_ID,
        title: 'Untitled',
        version: '1',
        time_created: now - 100_000,
        time_updated: now - 90_000,
        last_active_at_iso: new Date(now - 90_000).toISOString(),
        session_status: 'done',
        active_duration_ms: 12_000,
        total_tokens: 500,
        total_input: 400,
        total_output: 100,
        total_messages: 2,
        total_user_messages: 1,
        userParts: [{ text: '帮我整理部署清单', startTime: now - 95_000 }],
      } as UnifiedSessionInfo);

      const oldTs = now - 10 * 86_400_000;
      upsertSession({
        id: OLD_ID,
        source: 'claude',
        project_id: workDirB,
        project_name: path.basename(workDirB),
        project_worktree: workDirB,
        directory: workDirB,
        slug: OLD_ID,
        title: '旧会话迁移',
        version: '1',
        time_created: oldTs,
        time_updated: oldTs,
        last_active_at_iso: new Date(oldTs).toISOString(),
        session_status: 'error',
        total_tokens: 1000,
        total_input: 800,
        total_output: 200,
        total_messages: 2,
        total_user_messages: 1,
        userParts: [{ text: '迁移旧配置到新目录', startTime: oldTs }],
      } as UnifiedSessionInfo);
    } finally {
      closeStoreDb();
    }
  });

  afterAll(async () => {
    await rmTmpDirWithRetry(tmpDir);
  });

  test('空参输出全局 help；未知命令报错；子命令 help 精简输出', () => {
    const empty = runCli([], env);
    expect(empty.code).toBe(0);
    expect(empty.stdout).toContain('ai-coding-sessions CLI');
    expect(empty.stdout).toContain('Commands:');

    const bad = runCli(['lst'], env);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain('unknown command: lst');

    const subHelp = runCli(['list', '--help'], env);
    expect(subHelp.code).toBe(0);
    expect(subHelp.stdout).toContain('Usage: ai-coding-sessions list');
    expect(subHelp.stdout).not.toContain('detail       Session detail live');
  });

  test('空格传参、--days=0 当天窗口、status/grep/id/table/sparse', () => {
    const todayRes = runCli(['list', '--days', '0', '--raw'], env);
    expect(todayRes.code).toBe(0);
    const todayJson = JSON.parse(todayRes.stdout);
    expect(todayJson.startDate).toBe(todayJson.endDate);
    expect(todayJson.total).toBe(2);

    const running = runCli(['list', '--status', 'in-progress', '--sparse', '--raw'], env);
    expect(running.code).toBe(0);
    const runningJson = JSON.parse(running.stdout);
    expect(runningJson.total).toBe(1);
    expect(runningJson.sessions[0].id).toBe(PI_ID);
    expect(runningJson.sessions[0].active_duration_ms).toBe(65_000);
    expect('parent_id' in runningJson.sessions[0]).toBe(false);

    const byPrefix = runCli(['list', '--id', 'e2e11111', '--grep', '超时', '--table'], env);
    expect(byPrefix.code).toBe(0);
    expect(byPrefix.stdout).toContain('SOURCE');
    expect(byPrefix.stdout).toContain('e2e11111');
    expect(byPrefix.stdout).toContain('1m5s');
    expect(byPrefix.stdout).toContain('Showing 1 of 1 sessions');
  });

  test('resolve / prompts / detail 支持 URL?source=、短前缀、省略 --source 与 md 落盘', () => {
    const urlRef = `http://localhost:3025/myboard/coding-sessions/${PI_ID}?source=pi`;
    const resolved = runCli(['resolve', urlRef, '--raw'], env);
    expect(resolved.code).toBe(0);
    expect(JSON.parse(resolved.stdout).session.id).toBe(PI_ID);

    const prompts = runCli(['prompts', 'e2e11111', '--raw'], env);
    expect(prompts.code).toBe(0);
    const pJson = JSON.parse(prompts.stdout);
    expect(pJson.source).toBe('pi');
    expect(pJson.prompts[0].text).toContain('CLI 超时');

    const mdOut = path.join(tmpDir, 'detail.md');
    const detailMd = runCli(
      ['detail', `${PI_ID.slice(0, 8)}?source=pi`, '--tools-only=false', '--format', 'md', '--out', mdOut],
      env,
    );
    expect(detailMd.code).toBe(0);
    const receipt = JSON.parse(detailMd.stdout);
    expect(receipt.ok).toBe(true);
    expect(receipt.format).toBe('md');
    const mdText = fs.readFileSync(mdOut, 'utf8');
    expect(mdText).toContain('# 请排查 CLI 超时与排序问题');
    expect(mdText).toContain('已完成 CLI 超时排查与修复。');
    expect(mdText).toContain('bash');
  });

  test('title-review 支持 --weak-only / --cwd / --jsonl / --out，set-title 支持 --batch', () => {
    const candPath = path.join(tmpDir, 'review.jsonl');
    const rev = runCli(
      ['title-review', '--weak-only', '--cwd', workDirA, '--jsonl', '--out', candPath],
      env,
    );
    expect(rev.code).toBe(0);
    const revMeta = JSON.parse(rev.stdout);
    expect(revMeta.returned).toBe(1);
    const lines = fs.readFileSync(candPath, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).id).toBe(WEAK_ID);

    const batchIn = [
      JSON.stringify({ id: WEAK_ID, title: '部署清单梳理' }),
      JSON.stringify({ id: 'missing-id', title: 'skip' }),
      '{bad-json',
    ].join('\n');
    const batchRes = runCli(['set-title', '--batch', '--raw'], env, batchIn);
    expect(batchRes.code).toBe(0);
    const bJson = JSON.parse(batchRes.stdout);
    expect(bJson.total).toBe(3);
    expect(bJson.updated).toBe(1);
    expect(bJson.failed).toBe(2);

    const after = runCli(['list', '--id', WEAK_ID, '--raw'], env);
    expect(JSON.parse(after.stdout).sessions[0].title).toBe('部署清单梳理');
  });

  test('stats 支持 --cwd + --table；scan 支持 SQL 预筛 + --table', () => {
    const st = runCli(['stats', '--cwd', workDirA, '--table'], env);
    expect(st.code).toBe(0);
    expect(st.stdout).toContain('Sessions:');
    expect(st.stdout).toContain(`cwd=${workDirA}`);

    const sc = runCli(['scan', '--grep', '迁移', '--days', '30', '--table'], env);
    expect(sc.code).toBe(0);
    expect(sc.stdout).toContain('1 matched / 3 scanned');
    expect(sc.stdout).toContain('old99999');
  });

  test('texts --id --build --out 一步物化导出；failures --source=pi 正常采集', () => {
    const outTexts = path.join(tmpDir, 'texts.jsonl');
    const txtRes = runCli(
      ['texts', '--id', PI_ID.slice(0, 8), '--build', '--per', 'session', '--out', outTexts],
      env,
    );
    expect(txtRes.code).toBe(0);
    const tj = JSON.parse(txtRes.stdout);
    expect(tj.ok).toBe(true);
    expect(tj.build.built).toBe(1);
    expect(tj.lines).toBe(1);
    const exported = JSON.parse(fs.readFileSync(outTexts, 'utf8').trim());
    expect(exported.session_id).toBe(PI_ID);
    expect(exported.text).toContain('已完成 CLI 超时排查与修复');

    const failRes = runCli(['failures', '--days', '7', '--source', 'pi', '--raw'], env);
    expect(failRes.code).toBe(0);
    const fj = JSON.parse(failRes.stdout);
    expect(fj.toolCount).toBeGreaterThanOrEqual(1);
    expect(fj.bySource[0].key).toBe('pi');
  });

  test('detail --view=l1 (condensed/verbose) 与 handoff 内联 L1 骨架', () => {
    const l1JsonRes = runCli(
      ['detail', PI_ID.slice(0, 8), '--view=l1', '--turns=-1', '--raw'],
      env,
    );
    expect(l1JsonRes.code).toBe(0);
    const l1Json = JSON.parse(l1JsonRes.stdout);
    expect(l1Json.ok).toBe(true);
    expect(l1Json.view).toBe('l1');
    expect(l1Json.tool_display).toBe('condensed');
    expect(l1Json.rounds).toHaveLength(1);
    expect(l1Json.rounds[0].items.some((it: any) => it.kind === 'tool_burst' && it.label.includes('Ran 1 command'))).toBe(true);

    const l1MdRes = runCli(
      ['detail', PI_ID.slice(0, 8), '--l1', '--tool-display=verbose', '--format=md'],
      env,
    );
    expect(l1MdRes.code).toBe(0);
    expect(l1MdRes.stdout).toContain('# L1 Skeleton:');
    expect(l1MdRes.stdout).toContain('`!bash`');
    expect(l1MdRes.stdout).toContain('error: command exited with code 2');

    const handoffRes = runCli(['handoff', '--cwd', workDirA, '--ref=latest', '--format=md'], env);
    expect(handoffRes.code).toBe(0);
    expect(handoffRes.stdout).toContain('## Turns (L0 index)');
    expect(handoffRes.stdout).toContain('## Recent rounds (L1 skeleton)');
    expect(handoffRes.stdout).toContain('Ran 1 command · 1 failed');
  });

  test('trace --turns=-1、detail --after-msg / --max-output-chars、stats --by=source', () => {
    // 1. trace --turns=-1（只保留最后一轮但保持原始 i/turn；--max-steps 在 turns 过滤后截断）
    const traceRes = runCli(
      ['trace', `${MULTI_ID}?source=pi`, '--turns=-1', '--max-steps=2', '--raw'],
      env,
    );
    expect(traceRes.code).toBe(0);
    const traceJson = JSON.parse(traceRes.stdout);
    expect(traceJson.options.turns).toBe('-1');
    expect(traceJson.step_count).toBe(2);
    expect(traceJson.steps[0].turn).toBe(1);
    expect(traceJson.steps[0].i).toBeGreaterThanOrEqual(2);
    expect(traceJson.turns).toHaveLength(1);
    expect(traceJson.turns[0].turn).toBe(1);

    // 2. detail --after-msg（先取全量消息数确认第二轮起点，再按 --after-msg 增量续读 full 与 l1）
    const fullDetail = JSON.parse(runCli(['detail', `${MULTI_ID}?source=pi`, '--raw'], env).stdout);
    const turn1StartIdx = fullDetail.messages.findIndex((m: any) =>
      (m.parts || []).some((p: any) => p.type === 'text' && String(p.text).includes('第二轮续读验证')),
    );
    expect(turn1StartIdx).toBeGreaterThan(0);

    const afterFullRes = runCli(
      ['detail', `${MULTI_ID}?source=pi`, `--after-msg=${turn1StartIdx - 1}`, '--raw'],
      env,
    );
    expect(afterFullRes.code).toBe(0);
    const afterFull = JSON.parse(afterFullRes.stdout);
    expect(afterFull.shape.after_msg).toBe(turn1StartIdx - 1);
    expect(afterFull.messages_returned).toBe(fullDetail.message_count - turn1StartIdx);

    const afterL1Res = runCli(
      ['detail', `${MULTI_ID}?source=pi`, '--view=l1', `--after-msg=${turn1StartIdx - 1}`, '--raw'],
      env,
    );
    expect(afterL1Res.code).toBe(0);
    const afterL1 = JSON.parse(afterL1Res.stdout);
    expect(afterL1.shape.after_msg).toBe(turn1StartIdx - 1);
    expect(afterL1.rounds).toHaveLength(1);
    expect(afterL1.rounds[0].turn).toBe(1);

    // 3. detail --max-output-chars（0 为不截断 vs 默认/指定上限截断）
    const unlimitedMd = runCli(
      ['detail', `${MULTI_ID}?source=pi`, '--turns=-1', '--max-output-chars=0', '--format=md'],
      env,
    );
    expect(unlimitedMd.code).toBe(0);
    expect(unlimitedMd.stdout).toContain(LONG_TAIL_MARKER);

    const cappedMd = runCli(
      ['detail', `${MULTI_ID}?source=pi`, '--turns=-1', '--max-output-chars=120', '--format=md'],
      env,
    );
    expect(cappedMd.code).toBe(0);
    expect(cappedMd.stdout).not.toContain(LONG_TAIL_MARKER);

    // 4. stats --by=source 板块裁剪与非法 --by 报错
    const statsBySource = runCli(['stats', '--by=source', '--format=md'], env);
    expect(statsBySource.code).toBe(0);
    expect(statsBySource.stdout).toContain('## By Source');
    expect(statsBySource.stdout).not.toContain('## Top Models');
    expect(statsBySource.stdout).not.toContain('## Daily');

    const statsBadBy = runCli(['stats', '--by=bad'], env);
    expect(statsBadBy.code).toBe(1);
    expect(statsBadBy.stderr).toContain('--by expects comma-separated subset of source,model,day,fails');
  });
});
