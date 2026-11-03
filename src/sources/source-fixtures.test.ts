/**
 * 各 source list + convert 主路径（hermetic fixture，无真实 CLI 数据）
 */
import { describe, expect, test, afterEach } from 'bun:test';
import path from 'node:path';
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
  createQoderFixture,
  createQoderBranchFixture,
  createDoubaoFixture,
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
import { listQoderCodeSessions, listQoderSubagents } from './qoder-code';
import { convertQoderSession, convertQoderSubagentSession, getQoderSessionDetail } from './qoder-source';
import { listDoubaoSessionRefs } from './doubao-code';
import { convertDoubaoSession, getDoubaoSessionDetail } from './doubao-source';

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

  test('qoder', async () => {
    const fx = createQoderFixture();
    await withEnv({ QODER_CONFIG_DIR: fx.root }, async () => {
      const list = await listQoderCodeSessions();
      expect(list.some((s) => s.sessionId === fx.sessionId)).toBe(true);
      const sess = list.find((s) => s.sessionId === fx.sessionId)!;
      // subagents/ 指纹进 dirtyMark：子 agent 写盘要能脏父 session
      // 指纹覆盖 subagents/ 下全部文件（agent jsonl + meta.json + task json = 3 个）
      expect(sess.dirtyMark).toContain('|s:3:');

      const info = await convertQoderSession(sess);
      expect(info.id).toBe(fx.sessionId);
      expect(info.source).toBe('qoder');
      expect(info.title).toBe('hello qoder fixture');
      expect(info.directory).toBe(fx.cwd);
      expect(info.version).toBe('1.1.64');
      // tool_result 不产出独立消息；拆分的 assistant 记录按 message.id 合并
      expect(info.total_messages).toBe(3);
      expect(info.total_user_messages).toBe(1);
      expect(info.total_tool_calls).toBe(1);
      expect(info.total_tool_calls_success).toBe(1);
      // 输入侧 token 是估算（ratio 0.2 × window 200000 = 40000/轮）；输出侧源侧不记录
      expect(info.total_input).toBe(80000);
      expect(info.total_output).toBe(0);
      expect(info.total_tokens).toBe(80000);
      expect(info.max_context_tokens).toBe(40000);
      expect(info.last_message_tokens).toBe(40000);
      // 模型别名映射成展示名；别名留档在 meta
      expect(info.models_used).toBe('DeepSeek-Flash');
      expect(info.total_credits).toBeCloseTo(0.75, 6);
      expect((info.meta as any).qoder.totalCredits).toBeCloseTo(0.75, 6);
      expect((info.meta as any).qoder.creditsByModel['DeepSeek-Flash']).toBeCloseTo(0.75, 6);
      expect((info.meta as any).qoder.modelAliases).toEqual({ dfmodel: 'DeepSeek-Flash' });
      expect(info.usage_source).toBe('estimate');
      // user → 首个 assistant 的 latency 采样
      expect(info.avg_latency_ms).toBe(1000);
      expect(info.session_status).toBe('done');

      const detail = await getQoderSessionDetail(fx.sessionId);
      expect(detail?.messages.length).toBe(3);
      const tools = detail!.messages.flatMap((m) => m.parts || []).filter((p: any) => p.type === 'tool');
      expect(tools).toHaveLength(1);
      expect((tools[0] as any).state.output).toBe('fixture file content');
      expect((tools[0] as any).state.status).toBe('completed');
      // Agent tool_use ↔ subagent 虚拟 session 链接
      expect((tools[0] as any).state.metadata?.kind).toBe('agent');
      expect((tools[0] as any).state.metadata?.sessionId).toBe(fx.virtualSessionId);

      // subagent 展开：整文件 isSidechain / 首条 prompt 无 promptId 均要能重建主链
      const metas = listQoderSubagents(sess);
      expect(metas).toHaveLength(1);
      expect(metas[0].toolUseId).toBe('call_q1');
      expect(metas[0].spawnGroupId).toBe('QMSG1');
      expect(metas[0].subagentType).toBe('Explore');

      const child = await convertQoderSubagentSession(sess, metas[0]);
      expect(child.id).toBe(fx.virtualSessionId);
      expect(child.parent_id).toBe(fx.sessionId);
      expect(child.spawn_group_id).toBe('QMSG1');
      expect(child.title).toBe('Explore: count files');
      expect(child.total_credits).toBeCloseTo(0.1, 6);
      expect(child.session_status).toBe('done');

      const childDetail = await getQoderSessionDetail(fx.virtualSessionId);
      expect(childDetail?.messages.length).toBe(2);
      expect(childDetail?.info.parent_id).toBe(fx.sessionId);
    });
  });

  // 真实数据的三个坑：叶子要按 active-leaf 定、父链要穿透 attachment、
  // queued_command 是用户消息、并行 tool_result 是同挂兄弟
  test('qoder 分支转录: leaf 定主链 / attachment 穿透 / queued_command / 并行 tool_result', async () => {
    const fx = createQoderBranchFixture();
    await withEnv({ QODER_CONFIG_DIR: fx.root }, async () => {
      const sess = (await listQoderCodeSessions()).find((s) => s.sessionId === fx.sessionId)!;
      expect(sess).toBeTruthy();

      const detail = await getQoderSessionDetail(fx.sessionId);
      expect(detail).not.toBeNull();
      const texts = detail!.messages.map((m) => (m.parts as any[]).map((p) => p.text || '').join(' '));
      // queued_command 还原成 user 消息；被 active-leaf 弃掉的分支不进主链
      expect(texts.some((t) => t.includes('q2 queued prompt'))).toBe(true);
      expect(texts.some((t) => t.includes('decoy'))).toBe(false);

      const users = detail!.messages.filter((m) => m.info.role === 'user');
      expect(users).toHaveLength(2);
      expect((users[0].parts[0] as any).text).toBe('q1 first prompt');
      expect((users[1].info as any).user_origin).toBe('queued');

      // attachment 打断的父链已重连 + 并行 tool_result 兄弟已补回 → 3 个 tool 全配对
      const tools = detail!.messages.flatMap((m) => m.parts as any[]).filter((p) => p.type === 'tool');
      expect(tools).toHaveLength(3);
      expect(tools.map((p) => p.tool).sort()).toEqual(['Bash', 'Grep', 'Read']);
      expect(tools.every((p) => p.state.status === 'completed' && p.state.output)).toBe(true);

      const info = detail!.info;
      expect(info.title).toBe('q1 first prompt');
      expect(info.total_messages).toBe(5);
      expect(info.total_user_messages).toBe(2);
      expect(info.queued_count).toBe(1);
      expect(info.total_tool_calls).toBe(3);
      expect(info.total_tool_calls_success).toBe(3);
      // 被弃分支的 0.9 credit 不计入；上下文估算只算主链上的三轮
      expect(info.total_credits).toBeCloseTo(1, 6);
      expect(info.total_input).toBe(30000 + 40000 + 50000);
      expect(info.max_context_tokens).toBe(50000);
    });
  });

  test('doubao', async () => {
    const fx = createDoubaoFixture();
    await withEnv({ DOUBAO_SESSIONS_DIR: fx.root, DOUBAO_SNAPSHOT_DIR: path.join(fx.root, 'snap') }, async () => {
      const refs = listDoubaoSessionRefs();
      expect(refs.map((r) => r.sessionId)).toEqual([fx.sessionId]);
      const info = await convertDoubaoSession(refs[0]);
      expect(info.id).toBe(fx.sessionId);
      expect(info.source).toBe('doubao');
      expect(info.title).toBe('帮我看看图片搜索');
      expect(info.total_user_messages).toBe(2);
      expect(info.total_tool_calls).toBe(1);
      expect(info.total_tool_calls_success).toBe(1);
      // 豆包不上报 usage: token 恒 0 且成本标 partial
      expect(info.total_tokens).toBe(0);
      expect(info.cost_is_partial).toBe(true);
      const detail = await getDoubaoSessionDetail(fx.sessionId);
      expect(detail?.messages.map((m) => m.info.role)).toEqual(['user', 'assistant', 'assistant', 'user', 'assistant']);
      const tools = detail!.messages.flatMap((m) => m.parts || []).filter((p: any) => p.type === 'tool');
      expect(tools).toHaveLength(1);
      expect((tools[0] as any).state.status).toBe('completed');
      expect(detail?.messages[0].info.time.created).toBe(fx.t0);
    });
  });
});
