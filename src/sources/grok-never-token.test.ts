/**
 * grok 首 token 前死掉：waiting_for_model 阶段进程没了，末条停在 user，
 * 无 retry_state / 无 tool call → 既有兜底都不命中，应降级 unknown 而非 in-progress。
 */
import { describe, it, expect, afterAll } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { GROK_NEVER_TOKEN_STALE_MS } from './grok-code';
import { convertGrokSession } from './grok-source';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-never-token-'));

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function writeSession(name: string, opts: {
  lastActiveMs: number;
  firstToken?: boolean;
  withAssistant?: boolean;
  withEvents?: boolean;
  retryState?: boolean;
}): string {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  const iso = new Date(opts.lastActiveMs).toISOString();
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({
    info: { id: name },
    current_model_id: 'grok-4.6',
    created_at: iso,
    updated_at: iso,
    last_active_at: iso,
  }));
  const chat: unknown[] = [{ type: 'user', content: '<user_query>research db trends</user_query>' }];
  if (opts.withAssistant) {
    chat.push({ type: 'assistant', content: 'ok', model_id: 'grok-4.6' });
  }
  fs.writeFileSync(
    path.join(dir, 'chat_history.jsonl'),
    chat.map((x) => JSON.stringify(x)).join('\n') + '\n',
  );
  fs.writeFileSync(
    path.join(dir, 'updates.jsonl'),
    JSON.stringify({
      timestamp: Math.floor(opts.lastActiveMs / 1000),
      method: 'session/update',
      params: { update: { sessionUpdate: 'user_message_chunk' }, _meta: { agentTimestampMs: opts.lastActiveMs } },
    }) + '\n',
  );
  if (opts.retryState) {
    fs.appendFileSync(
      path.join(dir, 'updates.jsonl'),
      JSON.stringify({
        timestamp: Math.floor(opts.lastActiveMs / 1000),
        method: 'session/update',
        params: {
          update: { sessionUpdate: 'retry_state', type: 'retrying', attempt: 1, max_retries: 5, message: 'rate limited' },
          _meta: { agentTimestampMs: opts.lastActiveMs },
        },
      }) + '\n',
    );
  }
  if (opts.withEvents !== false) {
    const events: unknown[] = [
      { ts: iso, type: 'turn_started' },
      { ts: iso, type: 'loop_started', loop_index: 0 },
      { ts: iso, type: 'phase_changed', phase: 'waiting_for_model' },
    ];
    if (opts.firstToken) events.push({ ts: iso, type: 'first_token' });
    fs.writeFileSync(
      path.join(dir, 'events.jsonl'),
      events.map((x) => JSON.stringify(x)).join('\n') + '\n',
    );
  }
  const sec = opts.lastActiveMs / 1000;
  for (const f of ['events.jsonl', 'updates.jsonl', 'summary.json']) {
    const p = path.join(dir, f);
    if (fs.existsSync(p)) fs.utimesSync(p, sec, sec);
  }
  return dir;
}

async function statusOf(name: string, dir: string) {
  return (await convertGrokSession({
    sessionId: name,
    sessionDir: dir,
    workDir: '/tmp',
    title: name,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })).session_status;
}

describe('grok stale before first token', () => {
  it('waiting_for_model 后静默 2h、无 first_token → unknown', async () => {
    const dir = writeSession('dead-before-token', { lastActiveMs: Date.now() - 2 * 60 * 60_000 });
    expect(await statusOf('dead-before-token', dir)).toBe('unknown');
  });

  it('心跳仍在窗口内 → 保持 in-progress', async () => {
    const dir = writeSession('live-no-token', { lastActiveMs: Date.now() - 10_000 });
    expect(await statusOf('live-no-token', dir)).toBe('in-progress');
  });

  it('已出现 first_token → 即便静默也不降级', async () => {
    const dir = writeSession('token-but-stale', {
      lastActiveMs: Date.now() - GROK_NEVER_TOKEN_STALE_MS - 60_000,
      firstToken: true,
    });
    expect(await statusOf('token-but-stale', dir)).toBe('in-progress');
  });

  it('已有 assistant 输出 → 不降级', async () => {
    const dir = writeSession('has-assistant', {
      lastActiveMs: Date.now() - 2 * 60 * 60_000,
      withAssistant: true,
    });
    // 有 assistant 输出时不会走 unknown 分支（具体终态由 checkSessionStatus 决定）
    expect(await statusOf('has-assistant', dir)).not.toBe('unknown');
  });

  it('末条是 retry_state（重试中）→ 交回 retry 兜底，不降级', async () => {
    const dir = writeSession('retrying', {
      lastActiveMs: Date.now() - 2 * 60 * 60_000,
      firstToken: false,
      retryState: true,
    });
    // 交回 retry 兜底：静默 2h 已超 backoff，按 retry 终态判 error（而非 unknown）
    expect(await statusOf('retrying', dir)).toBe('error');
  });

  it('无 events.jsonl（旧会话）→ 不降级', async () => {
    const dir = writeSession('no-events', {
      lastActiveMs: Date.now() - 2 * 60 * 60_000,
      withEvents: false,
    });
    expect(await statusOf('no-events', dir)).toBe('in-progress');
  });
});
