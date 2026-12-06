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
  opts: { id: string; cwd: string; promptText: string; assistantText: string; toolError?: boolean; tsMs: number },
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
  const OLD_ID = 'old99999-2222-3333-4444-555566667777';
  const WEAK_ID = 'weak8888-2222-3333-4444-555566667777';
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

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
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
});
