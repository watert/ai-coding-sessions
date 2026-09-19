/**
 * 各 source list + convert 主路径（hermetic fixture，无真实 CLI 数据）
 */
import { describe, expect, test, afterEach } from 'bun:test';
import {
  createClaudeFixture,
  createCodexFixture,
  createKimiFixture,
  createGrokFixture,
  createZcodeFixture,
  createWorkbuddyFixture,
  createCursorFixture,
  createPiFixture,
  createDshFixture,
  createMmxFixture,
} from './__fixtures__/sources';
import { listClaudeCodeSessions } from './claude-code';
import { convertClaudeSession } from './claude-source';
import { listCodexSessions, closeCodexDb } from './codex-code';
import { convertCodexSession } from './codex-source';
import { listKimiCodeSessions } from './kimi-code';
import { convertKimiSession } from './kimi-source';
import { listGrokCodeSessions } from './grok-code';
import { convertGrokSession } from './grok-source';
import { listZcodeSessions, closeZcodeDb, initZcodeDb } from './zcode-code';
import { convertZcodeSession } from './zcode-source';
import { listWorkbuddySessions, closeWorkbuddyDb, initWorkbuddyDb } from './workbuddy-code';
import { convertWorkbuddySession } from './workbuddy-source';
import { listCursorSessions, closeCursorDb, initCursorDb } from './cursor-code';
import { convertCursorSession } from './cursor-source';
import { listPiCodeSessions, getPiSession } from './pi-code';
import { convertPiSession, getPiSessionDetail } from './pi-source';
import { listDshSessions } from './dsh-code';
import { convertDshSession, getDshSessionDetail } from './dsh-source';
import { listMmxCodeSessions } from './mmx-code';
import { convertMmxSession, getMmxSessionDetail } from './mmx-source';

function withEnv(patch: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  const prev: Record<string, string | undefined> = {};
  for (const k of Object.keys(patch)) {
    prev[k] = process.env[k];
    const v = patch[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve(fn()).finally(() => {
    for (const k of Object.keys(patch)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });
}

afterEach(() => {
  try { closeZcodeDb(); } catch { /* */ }
  try { closeCursorDb(); } catch { /* */ }
  try { closeCodexDb(); } catch { /* */ }
  try { closeWorkbuddyDb(); } catch { /* */ }
});

describe('source fixtures list+convert', () => {
  test('claude', async () => {
    const fx = createClaudeFixture();
    await withEnv({ CLAUDE_CONFIG_DIR: fx.root }, async () => {
      const list = await listClaudeCodeSessions();
      expect(list.length).toBe(1);
      expect(list[0].sessionId).toBe(fx.sessionId);
      const info = await convertClaudeSession(list[0]);
      expect(info.id).toBe(fx.sessionId);
      expect(info.total_messages).toBeGreaterThanOrEqual(1);
      expect(info.total_tokens).toBeGreaterThanOrEqual(15);
    });
  });

  test('codex', async () => {
    const fx = createCodexFixture();
    await withEnv({ CODEX_HOME: fx.root }, async () => {
      closeCodexDb();
      const list = await listCodexSessions();
      expect(list.some((s) => s.sessionId === fx.sessionId)).toBe(true);
      const sess = list.find((s) => s.sessionId === fx.sessionId)!;
      const info = await convertCodexSession(sess);
      expect(info.id).toBe(fx.sessionId);
      expect(info.total_messages).toBeGreaterThanOrEqual(1);
    });
  });

  test('kimi', async () => {
    const fx = createKimiFixture();
    await withEnv({ KIMI_DATA_DIR: fx.root }, async () => {
      const list = await listKimiCodeSessions();
      expect(list.some((s) => s.sessionId === fx.sessionId)).toBe(true);
      const sess = list.find((s) => s.sessionId === fx.sessionId)!;
      const info = await convertKimiSession(sess);
      expect(info.id).toBe(fx.sessionId);
      expect(info.title).toContain('Kimi');
    });
  });

  test('grok', async () => {
    const fx = createGrokFixture();
    await withEnv({ GROK_SESSIONS_DIR: fx.sessionsRoot }, async () => {
      const list = await listGrokCodeSessions();
      expect(list.some((s) => s.sessionId === fx.sessionId)).toBe(true);
      const sess = list.find((s) => s.sessionId === fx.sessionId)!;
      const info = await convertGrokSession(sess);
      expect(info.id).toBe(fx.sessionId);
    });
  });

  test('zcode', async () => {
    const fx = createZcodeFixture();
    await withEnv({ ZCODE_DB_PATH: fx.dbPath }, async () => {
      closeZcodeDb();
      const ok = await initZcodeDb();
      expect(ok).toBe(true);
      const list = await listZcodeSessions();
      expect(list.some((s) => s.sessionId === fx.sessionId)).toBe(true);
      const sess = list.find((s) => s.sessionId === fx.sessionId)!;
      const info = await convertZcodeSession(sess);
      expect(info.id).toBe(fx.sessionId);
      expect(info.total_messages).toBeGreaterThanOrEqual(1);
    });
  });

  test('workbuddy', async () => {
    const fx = createWorkbuddyFixture();
    await withEnv({ WORKBUDDY_HOME: fx.root }, async () => {
      closeWorkbuddyDb();
      const ok = await initWorkbuddyDb();
      expect(ok).toBe(true);
      const list = await listWorkbuddySessions();
      expect(list.some((s) => s.sessionId === fx.sessionId)).toBe(true);
      const sess = list.find((s) => s.sessionId === fx.sessionId)!;
      const info = await convertWorkbuddySession(sess);
      expect(info.id).toBe(fx.sessionId);
    });
  });

  test('cursor', async () => {
    const fx = createCursorFixture();
    await withEnv(
      {
        CURSOR_APP_DATA: fx.appData,
        CURSOR_HOME: fx.cursorHome,
        CURSOR_STATE_DB: fx.dbPath,
      },
      async () => {
        closeCursorDb();
        const ok = await initCursorDb();
        expect(ok).toBe(true);
        const list = await listCursorSessions();
        expect(list.some((s) => s.sessionId === fx.sessionId)).toBe(true);
        const sess = list.find((s) => s.sessionId === fx.sessionId)!;
        const info = await convertCursorSession(sess);
        expect(info.id).toBe(fx.sessionId);
        expect(info.total_messages).toBeGreaterThanOrEqual(1);
      },
    );
  });

  test('pi', async () => {
    const fx = createPiFixture();
    await withEnv({ PI_SESSIONS_DIR: fx.sessionsRoot }, async () => {
      const list = await listPiCodeSessions();
      expect(list.some((s) => s.sessionId === fx.sessionId)).toBe(true);
      const sess = list.find((s) => s.sessionId === fx.sessionId)!;
      expect(sess.cwd).toBe(fx.cwd);
      expect(sess.cwdSlug).toBe(fx.cwdSlug);
      const info = await convertPiSession(sess);
      expect(info.id).toBe(fx.sessionId);
      expect(info.source).toBe('pi');
      expect(info.total_messages).toBeGreaterThanOrEqual(2);
      expect(info.title).toContain('hello pi');
      expect(info.models_used).toContain('kimi-k2.6');
      expect(info.usage_source).toBe('real');
      // reported-cost rescale: pricing.usd 应等于两条 assistant cost.total 之和
      // asst1=0.00042 + asst2=0.000014936 = 0.000434936
      expect(info.pricing?.usd).toBeGreaterThan(0);
      expect(info.pricing?.usd ?? 0).toBeLessThan(0.01);
    });
  });

  test('dsh', async () => {
    const fx = createDshFixture();
    await withEnv({ DSH_HOME: fx.root }, async () => {
      const list = await listDshSessions();
      expect(list.some((s) => s.sessionId === fx.sessionId)).toBe(true);
      const sess = list.find((s) => s.sessionId === fx.sessionId)!;
      expect(sess.cwd).toBe(fx.cwd);
      const info = await convertDshSession(sess);
      expect(info.id).toBe(fx.sessionId);
      expect(info.source).toBe('dsh');
      expect(info.title).toBe('DSH fixture title');
      expect(info.total_user_messages).toBe(1);
      expect(info.total_tool_calls).toBe(1);
      expect(info.models_used).toContain('MiniMax-M3');
      expect(info.usage_source).toBe('real');
      expect(info.total_input).toBe(140);
      expect(info.total_output).toBe(28);
      expect(info.total_cache_read).toBe(140);
      expect(info.session_status).toBe('done');
      const detail = await getDshSessionDetail(fx.sessionId);
      expect(detail?.messages.length).toBeGreaterThanOrEqual(3);
      const tools = detail!.messages.flatMap((m) => m.parts || []).filter((p: any) => p.type === 'tool');
      expect(tools).toHaveLength(1);
      expect((tools[0] as any).state.output).toContain('README.md');
    });
  });

  test('mmx', async () => {
    const fx = createMmxFixture();
    await withEnv({ MINIMAX_DATA_DIR: fx.root }, async () => {
      const list = await listMmxCodeSessions();
      expect(list.some((s) => s.sessionId === fx.sessionId)).toBe(true);
      const sess = list.find((s) => s.sessionId === fx.sessionId)!;
      const info = await convertMmxSession(sess);
      expect(info.id).toBe(fx.sessionId);
      expect(info.source).toBe('mmx');
      // canonicalTextRange 剪掉 agent-context 注入，title 只取真实输入
      expect(info.title).toBe('hello mmx fixture');
      // cwd 从 agent-context 的 YOUR WORKSPACE DIRECTORY 提取
      expect(info.directory).toBe(fx.cwd);
      expect(info.total_user_messages).toBe(1);
      expect(info.total_tool_calls).toBe(1);
      expect(info.total_tool_calls_failed).toBe(0);
      expect(info.models_used).toContain('MiniMax-M3');
      expect(info.usage_source).toBe('real');
      expect(info.total_input).toBe(140);
      expect(info.total_output).toBe(28);
      expect(info.total_cache_read).toBe(140);
      // mmx totalTokens = input + output + cacheRead
      expect(info.total_tokens).toBe(308);
      expect(info.session_status).toBe('done');
      const detail = await getMmxSessionDetail(fx.sessionId);
      expect(detail?.messages.length).toBeGreaterThanOrEqual(3);
      const tools = detail!.messages.flatMap((m) => m.parts || []).filter((p: any) => p.type === 'tool');
      expect(tools).toHaveLength(1);
      expect((tools[0] as any).state.output).toContain('README.md');
      expect((tools[0] as any).state.status).toBe('completed');
      // 首条 user 消息的 text part 不含注入串
      const firstUser = detail!.messages.find((m) => m.info.role === 'user')!;
      expect((firstUser.parts[0] as any).text).toBe('hello mmx fixture');
    });
  });
});
