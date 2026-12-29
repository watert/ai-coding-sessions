/**
 * Pi adapter 单元测试：convert 统计 / toolResult 配对 / status 映射 / usage_by_model 聚合
 * / reported-cost rescale / listRefs dirty mark
 */
import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  listPiCodeSessions,
  listPiSessionRefs,
  getPiSession,
  readPiSessionEvents,
  resolvePiSessionsRoot,
  type PiEvent,
} from './pi-code';
import {
  convertPiSession,
  convertPiEventsToMessages,
  getPiSessionDetail,
  derivePiTitle,
  classifyPiUserQueueOrigin,
} from './pi-source';
import { writeJsonl, mkFixtureDir } from './__fixtures__/tmp';

const T0 = Date.UTC(2026, 6, 15, 12, 0, 0);

/** 空的 delegate runtime root：避免 list 测试扫到本机真实 delegate 会话 */
function emptyRuntimeRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'acs-pi-runtime-'));
}

function withEnv<T>(patch: Record<string, string | undefined>, fn: () => T): T {
  const prev: Record<string, string | undefined> = {};
  // 未显式指定时默认钉住空 runtime root，否则会读到本机 ~/.pi/bg-tasks 下的
  // delegate child session，让纯 fixture 断言被真实数据污染
  const effective = { PI_BG_RUNTIME_DIR: emptyRuntimeRoot(), ...patch };
  for (const k of Object.keys(effective)) {
    prev[k] = process.env[k];
    const v = effective[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const k of Object.keys(effective)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  };
  try {
    const result = fn();
    if (result && typeof (result as any).then === 'function') {
      return (result as any).then(
        (v: T) => { restore(); return v; },
        (e: unknown) => { restore(); throw e; },
      );
    }
    restore();
    return result;
  } catch (e) {
    restore();
    throw e;
  }
}

/** 构造一个含完整 user/assistant+tool/toolResult/usage 的 pi jsonl */
function writePiSample(dir: string, opts: {
  sessionId?: string;
  cwd?: string;
  cwdSlug?: string;
  rows?: any[];
} = {}) {
  const root = path.join(dir, 'sessions');
  const cwdSlug = opts.cwdSlug || '--tmp-pi--';
  const sessDir = path.join(root, cwdSlug);
  fs.mkdirSync(sessDir, { recursive: true });
  const sessionId = opts.sessionId || 'pi-test-001';
  const cwd = opts.cwd || '/tmp/p';
  const jsonlPath = path.join(sessDir, `2026-09-03T02-02-57-168Z_${sessionId}.jsonl`);
  const baseRows: any[] = [
    { type: 'session', version: 3, id: sessionId, timestamp: new Date(T0).toISOString(), cwd },
    {
      type: 'model_change',
      id: 'mc1',
      parentId: null,
      timestamp: new Date(T0 + 50).toISOString(),
      provider: 'opencode-go',
      modelId: 'kimi-k2.6',
    },
    {
      type: 'message',
      id: 'u1',
      parentId: 'mc1',
      timestamp: new Date(T0 + 100).toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: '请读下 README.md' }] },
    },
    {
      type: 'message',
      id: 'a1',
      parentId: 'u1',
      timestamp: new Date(T0 + 1000).toISOString(),
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '需要先看文件' },
          {
            type: 'toolCall',
            id: 'call_a1_1',
            name: 'read',
            arguments: { path: '/tmp/p/README.md' },
          },
          { type: 'text', text: '已读到 README' },
        ],
        provider: 'opencode-go',
        model: 'kimi-k2.6',
        usage: {
          input: 50, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 70,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.00021 },
        },
        stopReason: 'toolUse',
      },
    },
    {
      type: 'message',
      id: 'tr_a1_1',
      parentId: 'a1',
      timestamp: new Date(T0 + 1100).toISOString(),
      message: {
        role: 'toolResult',
        toolCallId: 'call_a1_1',
        toolName: 'read',
        content: [{ type: 'text', text: '# Sample\nhello' }],
        isError: false,
      },
    },
    {
      type: 'message',
      id: 'a2',
      parentId: 'tr_a1_1',
      timestamp: new Date(T0 + 2000).toISOString(),
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        provider: 'opencode-go',
        model: 'kimi-k2.6',
        usage: {
          input: 80, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 85,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.00009 },
        },
        stopReason: 'stop',
      },
    },
  ];
  writeJsonl(jsonlPath, opts.rows || baseRows);
  return { root, cwdSlug, sessDir, jsonlPath, cwd, sessionId };
}

describe('resolvePiSessionsRoot', () => {
  test('env override / normalize', () => {
    const tmp = mkFixtureDir('acs-pi-root-');
    const sessions = path.join(tmp, 'sessions');
    fs.mkdirSync(sessions, { recursive: true });
    expect(resolvePiSessionsRoot({ PI_SESSIONS_DIR: sessions } as any)).toBe(sessions);

    const piHome = path.join(tmp, 'pi-home');
    fs.mkdirSync(path.join(piHome, 'agent', 'sessions'), { recursive: true });
    expect(resolvePiSessionsRoot({ PI_HOME: piHome } as any)).toBe(
      path.join(piHome, 'agent', 'sessions'),
    );
  });
});

describe('listPiCodeSessions / listPiSessionRefs', () => {
  test('reads header + dirty mark', () => {
    const tmp = mkFixtureDir('acs-pi-list-');
    const fx = writePiSample(tmp);
    withEnv({ PI_SESSIONS_DIR: fx.root }, async () => {
      const list = await listPiCodeSessions();
      expect(list).toHaveLength(1);
      const item = list[0];
      expect(item.sessionId).toBe(fx.sessionId);
      expect(item.cwd).toBe(fx.cwd);
      expect(item.cwdSlug).toBe(fx.cwdSlug);
      expect(item.dirtyMark).toMatch(/^\d+:\d+$/);
      expect(item.updatedAt).toBeGreaterThan(0);

      const refs = await listPiSessionRefs();
      expect(refs).toHaveLength(1);
      expect(refs[0].firstUserText).toContain('README');
    });
  });

  test('skips malformed / non-session files', () => {
    const tmp = mkFixtureDir('acs-pi-bad-');
    fs.mkdirSync(path.join(tmp, 'sessions', '--bad--'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'sessions', '--bad--', 'garbage.jsonl'), 'not json\n', 'utf-8');
    withEnv({ PI_SESSIONS_DIR: path.join(tmp, 'sessions') }, async () => {
      const list = await listPiCodeSessions();
      expect(list).toHaveLength(0);
    });
  });

  test('cwd-slug with spaces (iCloud Mobile Documents)', () => {
    // 模拟本机真实路径: --Users-waterwu-Library-Mobile Documents-...--
    const tmp = mkFixtureDir('acs-pi-spaces-');
    const fx = writePiSample(tmp, {
      cwdSlug: '--Users-foo-Library-Mobile Documents-iCloud--',
      cwd: '/Users/foo/Library/Mobile Documents/iCloud',
    });
    withEnv({ PI_SESSIONS_DIR: fx.root }, async () => {
      const list = await listPiCodeSessions();
      expect(list).toHaveLength(1);
      expect(list[0].cwdSlug).toContain('Mobile Documents');
      expect(list[0].cwd).toContain('Mobile Documents');
    });
  });

  test('runtime root 里的 delegate child session 也能列出，父 id 从 run 目录名还原', () => {
    // pi-background-tasks（本地 fork）把 delegate 产物落在 runtime root 而非
    // ~/.pi/agent/sessions：<root>/delegate/<父sessionId>-<pid>/<taskId>/child-session/*.jsonl
    const tmp = mkFixtureDir('acs-pi-delegate-');
    const fx = writePiSample(tmp, { sessionId: 'parent-uuid-0001' });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-pi-rt-'));
    const runDir = 'parent-uuid-0001-4242';
    const taskId = 'd0123456789abcdef0123456789abcdef';
    const childDir = path.join(root, 'delegate', runDir, taskId, 'child-session');
    fs.mkdirSync(childDir, { recursive: true });
    fs.writeFileSync(
      path.join(childDir, `2026-10-01T09-51-20-753Z_delegate-abc.jsonl`),
      [
        JSON.stringify({ type: 'session', version: 3, id: 'delegate-abc', timestamp: new Date(T0).toISOString(), cwd: fx.cwd }),
        JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: new Date(T0 + 1).toISOString(), message: { role: 'user', content: [{ type: 'text', text: 'TASK SEED (JSON). ' + 'x'.repeat(2000) }] } }),
        JSON.stringify({ type: 'message', id: 'a1', parentId: 'u1', timestamp: new Date(T0 + 2).toISOString(), message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'done' }] } }),
      ].join('\n') + '\n',
      'utf-8',
    );
    // 任务元数据里的 name 才是真实标题
    const tasksRun = path.join(root, 'tasks', runDir);
    fs.mkdirSync(tasksRun, { recursive: true });
    fs.writeFileSync(
      path.join(tasksRun, `${taskId}.json`),
      JSON.stringify({ id: taskId, name: 'HyperFrames skills 复核', outputPath: `${root}/tasks/${runDir}/${taskId}.output` }),
      'utf-8',
    );
    // seed.json 里的 directive.text 才是真正的任务描述
    fs.writeFileSync(
      path.join(root, 'delegate', runDir, taskId, 'seed.json'),
      JSON.stringify({ directive: { text: '只读调查：通读全部 SKILL.md' } }),
      'utf-8',
    );

    withEnv({ PI_SESSIONS_DIR: fx.root, PI_BG_RUNTIME_DIR: root }, async () => {
      const list = await listPiCodeSessions();
      expect(list).toHaveLength(2);
      const child = list.find((s) => s.sessionId === 'delegate-abc')!;
      expect(child).toBeDefined();
      expect(child.parentId).toBe('parent-uuid-0001');
      expect(child.cwd).toBe(fx.cwd);
      // 与父会话共享 cwd → 复用父的 slug，项目归属不丢
      expect(child.cwdSlug).toBe(fx.cwdSlug);
      expect(child.titleHint).toBe('HyperFrames skills 复核');

      const detail = await convertPiSession(child);
      expect(detail.title).toBe('HyperFrames skills 复核');
      // 59KB 的 TASK SEED 不该原样出现在 userParts 里
      const userText = (detail.userParts?.[0] as any)?.text || '';
      expect(userText).toContain('只读调查：通读全部 SKILL.md');
      expect(userText).not.toContain('xxxxxxxxxx');
    });
  });
});

describe('convertPiEventsToMessages', () => {
  test('pairs toolCall → toolResult into state.output', () => {
    const tmp = mkFixtureDir('acs-pi-conv-');
    const fx = writePiSample(tmp);
    const events = readPiSessionEvents(fx.jsonlPath);
    const { messages, lastStopReason } = convertPiEventsToMessages(fx.sessionId, events, {
      fallbackCwd: fx.cwd,
    });
    expect(lastStopReason).toBe('stop');
    // 1 user + 2 assistant (a1/a2) — toolResult 不产出独立 message
    expect(messages).toHaveLength(3);
    expect(messages[0].info.role).toBe('user');
    expect(messages[1].info.role).toBe('assistant');
    expect(messages[2].info.role).toBe('assistant');

    const a1 = messages[1];
    const tools = a1.parts.filter((p: any) => p.type === 'tool');
    expect(tools).toHaveLength(1);
    const tool = tools[0] as any;
    expect(tool.tool).toBe('read');
    expect(tool.state.status).toBe('completed');
    expect(tool.state.output).toContain('Sample');
    expect(tool.state.input).toEqual({ path: '/tmp/p/README.md' });
  });

  test('toolResult.durationMs 回填 tool part 真实耗时窗口', () => {
    const toolTs = T0 + 5000;
    const base = {
      type: 'message' as const,
      parentId: null,
      timestamp: new Date(T0).toISOString(),
    };
    const mkEvents = (durationMs?: number): any[] => [
      { ...base, id: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'sleep 30' }] } },
      {
        ...base,
        id: 'a1',
        parentId: 'u1',
        timestamp: new Date(T0 + 1000).toISOString(),
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'tc1', name: 'bash', arguments: { command: 'sleep 30' } }],
          provider: 'opencode-go',
          model: 'kimi-k2.6',
          stopReason: 'toolUse',
        },
      },
      {
        ...base,
        id: 'tr1',
        parentId: 'a1',
        timestamp: new Date(toolTs).toISOString(),
        message: {
          role: 'toolResult',
          toolCallId: 'tc1',
          content: [{ type: 'text', text: 'ok' }],
          isError: false,
          timestamp: toolTs,
          ...(durationMs == null ? {} : { durationMs }),
        },
      },
    ];

    const withDur = convertPiEventsToMessages('pi-dur', mkEvents(1234) as PiEvent[]);
    const tool = (withDur.messages[1].parts as any[]).find((p) => p.type === 'tool');
    expect(tool.state.time).toEqual({ start: toolTs - 1234, end: toolTs });

    // 无 durationMs（pi < 2026-10-08 落盘）: 保持 toolCall 时刻占位，不臆测
    const noDur = convertPiEventsToMessages('pi-nodur', mkEvents() as PiEvent[]);
    const placeholder = (noDur.messages[1].parts as any[]).find((p) => p.type === 'tool');
    expect(placeholder.state.time).toEqual({ start: T0 + 1000, end: T0 + 1000 });
  });

  test('unknown event types are skipped', () => {
    const tmp = mkFixtureDir('acs-pi-unknown-');
    const fx = writePiSample(tmp, {
      sessionId: 'pi-test-unknown',
      rows: [
        { type: 'session', version: 3, id: 'pi-test-unknown', timestamp: new Date(T0).toISOString(), cwd: '/tmp/p' },
        { type: 'future_event_v4', whatever: true },
        { type: 'model_change', id: 'mc', parentId: null, timestamp: new Date(T0).toISOString(), provider: 'p', modelId: 'm' },
        {
          type: 'message',
          id: 'u1',
          parentId: 'mc',
          timestamp: new Date(T0 + 100).toISOString(),
          message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        },
      ],
    });
    const events = readPiSessionEvents(fx.jsonlPath);
    const { messages } = convertPiEventsToMessages(fx.sessionId, events);
    expect(messages).toHaveLength(1);
    expect(messages[0].info.role).toBe('user');
  });

  test('isError=true flips tool state.status', () => {
    const tmp = mkFixtureDir('acs-pi-err-');
    const base = writePiSample(tmp);
    // 改 tr_a1_1 → isError=true
    fs.writeFileSync(
      base.jsonlPath,
      fs.readFileSync(base.jsonlPath, 'utf-8').replace('"isError":false', '"isError":true'),
      'utf-8',
    );
    const events = readPiSessionEvents(base.jsonlPath);
    const { messages } = convertPiEventsToMessages(base.sessionId, events);
    const a1 = messages[1];
    const tool = a1.parts.find((p: any) => p.type === 'tool') as any;
    expect(tool.state.status).toBe('error');
  });
});

describe('classifyPiUserQueueOrigin', () => {
  test('toolResult / toolUse → insert；Task: 跳过', () => {
    expect(classifyPiUserQueueOrigin({
      text: '先改 AGENTS.md',
      lastNonUserRole: 'toolResult',
      lastAssistantFinish: 'toolUse',
    })).toBe('insert');
    expect(classifyPiUserQueueOrigin({
      text: 'go',
      lastNonUserRole: 'assistant',
      lastAssistantFinish: 'toolUse',
    })).toBe('insert');
    expect(classifyPiUserQueueOrigin({
      text: 'Task: You are a delegated subagent',
      lastNonUserRole: 'toolResult',
      lastAssistantFinish: 'toolUse',
    })).toBeUndefined();
  });

  test('提交时刻落在上一轮 assistant 窗口 → queued', () => {
    expect(classifyPiUserQueueOrigin({
      text: '做完再总结',
      lastNonUserRole: 'assistant',
      lastAssistantFinish: 'stop',
      submittedAt: T0 + 3000,
      lastAssistantCreated: T0 + 1000,
      lastAssistantCompleted: T0 + 5000,
    })).toBe('queued');
    expect(classifyPiUserQueueOrigin({
      text: '下一轮',
      lastNonUserRole: 'assistant',
      lastAssistantFinish: 'stop',
      submittedAt: T0 + 6000,
      lastAssistantCreated: T0 + 1000,
      lastAssistantCompleted: T0 + 5000,
    })).toBeUndefined();
  });
});

describe('convertPiSession / getPiSessionDetail', () => {
  test('stats + usage_by_model + status mapping', () => {
    const tmp = mkFixtureDir('acs-pi-stats-');
    const fx = writePiSample(tmp);
    withEnv({ PI_SESSIONS_DIR: fx.root }, async () => {
      const list = await listPiCodeSessions();
      const sess = list[0];
      const info = await convertPiSession(sess);

      expect(info.id).toBe(fx.sessionId);
      expect(info.source).toBe('pi');
      expect(info.title).toContain('README');
      expect(info.total_messages).toBe(3);
      expect(info.total_user_messages).toBe(1);
      expect(info.total_tool_calls).toBe(1);
      expect(info.total_tool_calls_success).toBe(1);
      expect(info.total_tool_calls_failed).toBe(0);
      expect(info.total_input).toBe(130);
      expect(info.total_output).toBe(25);
      expect(info.total_tokens).toBe(155);

      expect(info.session_status).toBe('done');
      expect(info.usage_source).toBe('real');
      expect(info.models_used).toBe('kimi-k2.6');

      // usage_by_model 应包含 kimi-k2.6 的累加
      expect(info.usage_by_model).toBeDefined();
      const m = info.usage_by_model!.find((u) => u.model === 'kimi-k2.6');
      expect(m).toBeDefined();
      expect(m!.input).toBe(130);
      expect(m!.output).toBe(25);
    });
  });

  test('toolUse stopReason → in-progress', () => {
    const tmp = mkFixtureDir('acs-pi-inprog-');
    // 改成只剩 toolUse 不带后续 a2
    const fx = writePiSample(tmp, {
      rows: [
        { type: 'session', version: 3, id: 'pi-ip', timestamp: new Date(T0).toISOString(), cwd: '/tmp/p' },
        {
          type: 'message',
          id: 'u1',
          parentId: null,
          timestamp: new Date(T0 + 100).toISOString(),
          message: { role: 'user', content: [{ type: 'text', text: 'do it' }] },
        },
        {
          type: 'message',
          id: 'a1',
          parentId: 'u1',
          timestamp: new Date(T0 + 1000).toISOString(),
          message: {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'tc1', name: 'bash', arguments: { command: 'ls' } }],
            provider: 'opencode-go',
            model: 'kimi-k2.6',
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 15 },
            stopReason: 'toolUse',
          },
        },
      ],
    });
    withEnv({ PI_SESSIONS_DIR: fx.root }, async () => {
      const list = await listPiCodeSessions();
      const info = await convertPiSession(list[0]);
      expect(info.session_status).toBe('in-progress');
    });
  });

  test('stopReason=error + errorMessage → status error 且 info.error 透传错误原文', async () => {
    const tmp = mkFixtureDir('acs-pi-error-');
    const fx = writePiSample(tmp, {
      rows: [
        { type: 'session', version: 3, id: 'pi-err', timestamp: new Date(T0).toISOString(), cwd: '/tmp/p' },
        {
          type: 'message',
          id: 'u1',
          parentId: null,
          timestamp: new Date(T0 + 100).toISOString(),
          message: { role: 'user', content: [{ type: 'text', text: 'do it' }] },
        },
        {
          type: 'message',
          id: 'a1',
          parentId: 'u1',
          timestamp: new Date(T0 + 1000).toISOString(),
          message: {
            role: 'assistant',
            content: [],
            provider: 'opencode-go',
            model: 'kimi-k2.6',
            timestamp: T0 + 900,
            stopReason: 'error',
            errorMessage: '429: rate_limit_error',
          },
        },
      ],
    });
    withEnv({ PI_SESSIONS_DIR: fx.root }, async () => {
      const list = await listPiCodeSessions();
      const info = await convertPiSession(list[0]);
      expect(info.session_status).toBe('error');
      const detail = await getPiSessionDetail('pi-err');
      const last = detail!.messages[detail!.messages.length - 1];
      expect(last.info.finish).toBe('error');
      expect(last.info.error).toBe('429: rate_limit_error');
    });
  });

  test('reported-cost rescale overrides table price', () => {
    const tmp = mkFixtureDir('acs-pi-cost-');
    const fx = writePiSample(tmp, {
      rows: [
        { type: 'session', version: 3, id: 'pi-cost', timestamp: new Date(T0).toISOString(), cwd: '/tmp/p' },
        {
          type: 'message',
          id: 'u1',
          parentId: null,
          timestamp: new Date(T0 + 100).toISOString(),
          message: { role: 'user', content: [{ type: 'text', text: 'q' }] },
        },
        {
          type: 'message',
          id: 'a1',
          parentId: 'u1',
          timestamp: new Date(T0 + 1000).toISOString(),
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'a' }],
            provider: 'opencode-go',
            model: 'kimi-k2.6',
            usage: {
              input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 1100,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.005678 },
            },
            stopReason: 'stop',
          },
        },
      ],
    });
    withEnv({ PI_SESSIONS_DIR: fx.root }, async () => {
      const list = await listPiCodeSessions();
      const info = await convertPiSession(list[0]);
      // reported cost 兜底后 pricing.usd 应为 reported total
      expect(info.pricing?.usd).toBeCloseTo(0.005678, 5);
      expect(info.cost_is_partial).toBe(false);
    });
  });

  test('reported-cost for unknown model (mimo-v2.5) → details from reported only', () => {
    const tmp = mkFixtureDir('acs-pi-mimo-');
    const fx = writePiSample(tmp, {
      rows: [
        { type: 'session', version: 3, id: 'pi-mimo', timestamp: new Date(T0).toISOString(), cwd: '/tmp/p' },
        {
          type: 'message',
          id: 'u1',
          parentId: null,
          timestamp: new Date(T0 + 100).toISOString(),
          message: { role: 'user', content: [{ type: 'text', text: 'q' }] },
        },
        {
          type: 'message',
          id: 'a1',
          parentId: 'u1',
          timestamp: new Date(T0 + 1000).toISOString(),
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'a' }],
            provider: 'opencode-go',
            model: 'mimo-v2.5',
            usage: {
              input: 200, output: 50, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 250,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.000123 },
            },
            stopReason: 'stop',
          },
        },
      ],
    });
    withEnv({ PI_SESSIONS_DIR: fx.root }, async () => {
      const list = await listPiCodeSessions();
      const info = await convertPiSession(list[0]);
      expect(info.pricing?.usd).toBeCloseTo(0.000123, 5);
      expect(info.cost_is_partial).toBe(false);
    });
  });

  test('getPiSessionDetail returns null for missing session', async () => {
    const tmp = mkFixtureDir('acs-pi-empty-');
    withEnv({ PI_SESSIONS_DIR: path.join(tmp, 'sessions') }, async () => {
      const detail = await getPiSessionDetail('nope');
      expect(detail).toBeNull();
    });
  });

  test('tps sampling: every assistant sampled with per-call decode duration', () => {
    // 模拟真实 pi 时序: user → assistant(toolUse) → toolResult → assistant(stop)
    // envoy.timestamp = 落盘(完成)时刻; message.timestamp(ms) = LLM 发起时刻
    const tmp = mkFixtureDir('acs-pi-tps-');
    const fx = writePiSample(tmp, {
      sessionId: 'pi-tps',
      rows: [
        { type: 'session', version: 3, id: 'pi-tps', timestamp: new Date(T0).toISOString(), cwd: '/tmp/p' },
        {
          type: 'message',
          id: 'u1',
          parentId: null,
          timestamp: new Date(T0 + 100).toISOString(),
          message: { role: 'user', content: [{ type: 'text', text: 'q1' }], timestamp: T0 + 100 },
        },
        {
          type: 'message',
          id: 'a1',
          parentId: 'u1',
          timestamp: new Date(T0 + 1000).toISOString(),
          message: {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'tc1', name: 'bash', arguments: { command: 'ls' } }],
            provider: 'opencode-go',
            model: 'kimi-k2.6',
            timestamp: T0 + 200, // 发起时刻（紧随 user 落盘）
            usage: { input: 10, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 110 },
            stopReason: 'toolUse',
          },
        },
        {
          type: 'message',
          id: 'tr1',
          parentId: 'a1',
          timestamp: new Date(T0 + 1100).toISOString(),
          message: { role: 'toolResult', toolCallId: 'tc1', content: [{ type: 'text', text: 'ok' }] },
        },
        {
          type: 'message',
          id: 'a2',
          parentId: 'tr1',
          timestamp: new Date(T0 + 2500).toISOString(),
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'done' }],
            provider: 'opencode-go',
            model: 'kimi-k2.6',
            timestamp: T0 + 1200, // 发起时刻（紧随 toolResult 落盘）
            usage: { input: 10, output: 200, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 210 },
            stopReason: 'stop',
          },
        },
      ],
    });
    withEnv({ PI_SESSIONS_DIR: fx.root }, async () => {
      const list = await listPiCodeSessions();
      const info = await convertPiSession(list[0]);
      // 两条 assistant 都采样（旧实现只采 user 后首条）
      expect(info.assistant_tps_list).toHaveLength(2);
      // a1: 100 tokens / (1000-200)ms = 125; a2: 200 / (2500-1200)ms = 153.85
      expect(info.assistant_tps_list![0]).toBeCloseTo(125, 1);
      expect(info.assistant_tps_list![1]).toBeCloseTo(153.85, 1);
      expect(info.avg_tps).toBeCloseTo(139.42, 1);
      // pi 无 TTFT 数据：latency 缺省，不外示误导性的 ttft
      expect(info.avg_latency_ms).toBeUndefined();
      expect(info.latency_list).toBeUndefined();
    });
  });
  test('pi-timing custom entry → real TTFT / decode window / tps', () => {
    // 扩展落盘：custom entry 紧邻 assistant message 之前（扩展先于持久化）
    // t0=请求发起(=assistant m.timestamp) / t1=首 token / t2=流结束
    const tmp = mkFixtureDir('acs-pi-timing-');
    const T1a = T0 + 300; // a1 首 token
    const T2a = T0 + 800; // a1 流结束
    const T1b = T0 + 1250;
    const T2b = T0 + 1750;
    const fx = writePiSample(tmp, {
      sessionId: 'pi-timing',
      rows: [
        { type: 'session', version: 3, id: 'pi-timing', timestamp: new Date(T0).toISOString(), cwd: '/tmp/p' },
        {
          type: 'message',
          id: 'u1',
          parentId: null,
          timestamp: new Date(T0 + 100).toISOString(),
          message: { role: 'user', content: [{ type: 'text', text: 'q1' }], timestamp: T0 + 100 },
        },
        {
          type: 'custom',
          id: 'c1',
          parentId: 'u1',
          timestamp: new Date(T0 + 810).toISOString(),
          customType: 'pi-timing',
          data: { t0: T0 + 200, t1: T1a, t2: T2a, ttftMs: 100, streamDurationMs: 500 },
        },
        {
          type: 'message',
          id: 'a1',
          parentId: 'u1',
          timestamp: new Date(T0 + 900).toISOString(),
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'r1' }],
            provider: 'opencode-go',
            model: 'kimi-k2.6',
            timestamp: T0 + 200,
            usage: { input: 10, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 110 },
            stopReason: 'stop',
          },
        },
        {
          type: 'custom',
          id: 'c2',
          parentId: 'a1',
          timestamp: new Date(T0 + 1760).toISOString(),
          customType: 'pi-timing',
          data: { t0: T0 + 1200, t1: T1b, t2: T2b, ttftMs: 50, streamDurationMs: 500 },
        },
        {
          type: 'message',
          id: 'a2',
          parentId: 'a1',
          timestamp: new Date(T0 + 1800).toISOString(),
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'done' }],
            provider: 'opencode-go',
            model: 'kimi-k2.6',
            timestamp: T0 + 1200,
            usage: { input: 20, output: 200, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 220 },
            stopReason: 'stop',
          },
        },
        // 尾部孤儿 custom（坏数据 + 无后续 assistant）→ 忽略不崩溃
        {
          type: 'custom',
          id: 'c3',
          parentId: 'a2',
          timestamp: new Date(T0 + 1900).toISOString(),
          customType: 'pi-timing',
          data: { broken: true },
        },
      ],
    });
    withEnv({ PI_SESSIONS_DIR: fx.root }, async () => {
      const events = readPiSessionEvents(fx.jsonlPath);
      const { messages } = convertPiEventsToMessages('pi-timing', events);
      const a1 = messages.find((m) => m.info.id === 'a1');
      const a2 = messages.find((m) => m.info.id === 'a2');
      // 真 TTFT：decodeStart = 首 token（t1），decodeEnd = 流结束（t2）
      expect(a1!.info.time!.decodeStart).toBe(T1a);
      expect(a1!.info.time!.decodeEnd).toBe(T2a);
      expect(a2!.info.time!.decodeStart).toBe(T1b);
      // lag = t1 - t0；a1: 300-200=100ms
      expect(a1!.info.time!.decodeStart! - a1!.info.time!.created!).toBe(100);
      // tps：a1 prefill=10/0.1s=100, decode=100/0.5s=200；a2 prefill=20/0.05s=400, decode=200/0.5s=400
      expect(a1!.info.tps).toEqual({ prefill: 100, decode: 200 });
      expect(a2!.info.tps).toEqual({ prefill: 400, decode: 400 });

      const list = await listPiCodeSessions();
      const info = await convertPiSession(list[0]);
      // stats 采样用真 TTFT + 流式窗口（不再是整段 call 时长）
      expect(info.latency_list).toEqual([100, 50]);
      expect(info.avg_latency_ms).toBe(75);
      expect(info.assistant_tps_list![0]).toBeCloseTo(200, 1);
      expect(info.assistant_tps_list![1]).toBeCloseTo(400, 1);
      expect(info.avg_prefill_tps).toBe(250);
    });
  });
});

describe('pi compaction', () => {
  const cpRow = (over: Partial<any> = {}) => ({
    type: 'compaction',
    id: 'cp1',
    parentId: 'a1',
    timestamp: new Date(T0 + 3000).toISOString(),
    summary: '## Goal\n继续之前的活',
    firstKeptEntryId: 'a1',
    tokensBefore: 50357,
    fromHook: false,
    usage: {
      input: 120, output: 30, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 150,
      cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
    },
    ...over,
  });

  test('compaction entry → 合成 assistant 消息（compaction 标记 + usage + cost rescale）', () => {
    const events: PiEvent[] = [
      { type: 'session', version: 3, id: 's', timestamp: new Date(T0).toISOString(), cwd: '/tmp/p' } as any,
      {
        type: 'message', id: 'u1', parentId: null, timestamp: new Date(T0 + 100).toISOString(),
        message: { role: 'user', content: [{ type: 'text', text: '干活' }] },
      },
      {
        type: 'message', id: 'a1', parentId: 'u1', timestamp: new Date(T0 + 1000).toISOString(),
        message: {
          role: 'assistant', content: [{ type: 'text', text: 'ok' }],
          provider: 'opencode-go', model: 'kimi-k2.6',
          usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 60,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 } },
          stopReason: 'stop',
        },
      },
      cpRow(),
    ] as any;

    const r = convertPiEventsToMessages('s', events);
    const cp = r.messages.find((m: any) => m.info?.compaction) as any;
    expect(cp).toBeDefined();
    expect(cp.info.role).toBe('assistant');
    expect(cp.info.parentID).toBe('u1');
    expect(cp.info.finish).toBe('stop');
    expect(cp.parts[0].text).toContain('[Context Compacted]');
    expect(cp.parts[0].text).toContain('继续之前的活');
    // compact 自身 usage 要计入 tokens
    expect(cp.info.tokens.total).toBe(150);
    expect(cp.info.tokens.input).toBe(120);
    // piUsageCost 进 reported-cost 汇总（在 convert 内部）
    const lastMsg = r.messages[r.messages.length - 1];
    expect(lastMsg.info.id).toBe('cp1');
  });

  test('compact_count / time_compacting / total_tokens 含 compact usage', () => {
    const tmp = mkFixtureDir('acs-pi-compact-');
    const fx = writePiSample(tmp, {
      sessionId: 'pi-cp-001',
      rows: [
        { type: 'session', version: 3, id: 'pi-cp-001', timestamp: new Date(T0).toISOString(), cwd: '/tmp/p' },
        {
          type: 'message', id: 'u1', parentId: null, timestamp: new Date(T0 + 100).toISOString(),
          message: { role: 'user', content: [{ type: 'text', text: '干活' }] },
        },
        {
          type: 'message', id: 'a1', parentId: 'u1', timestamp: new Date(T0 + 1000).toISOString(),
          message: {
            role: 'assistant', content: [{ type: 'text', text: 'ok' }],
            provider: 'opencode-go', model: 'kimi-k2.6',
            usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 60,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 } },
            stopReason: 'stop',
          },
        },
        cpRow(),
      ],
    });
    withEnv({ PI_SESSIONS_DIR: fx.root }, async () => {
      const list = await listPiCodeSessions();
      const info = await convertPiSession(list[0]);
      expect(info.compact_count).toBe(1);
      expect(info.time_compacting).toBe(T0 + 3000);
      // compact 的 usage 计入总 token（input 50+120 / output 10+30 / total 60+150）
      expect(info.total_input).toBe(170);
      expect(info.total_output).toBe(40);
      expect(info.total_tokens).toBe(210);
      // pricing 应被 reported cost 重标定（0.001 + 0.003）
      expect(info.pricing?.usd).toBeCloseTo(0.004, 6);
    });
  });

  test('hook 自动压缩 → 文案带标记', () => {
    const r = convertPiEventsToMessages('s', [cpRow({ fromHook: true })] as any);
    const cp = r.messages.find((m: any) => m.info?.compaction) as any;
    expect(cp.parts[0].text).toContain('hook');
  });
});

describe('pi insert / queued', () => {
  test('tool 循环中插入的 user → insert_count + userParts.origin', () => {
    const tmp = mkFixtureDir('acs-pi-steer-');
    const fx = writePiSample(tmp, {
      sessionId: 'pi-steer',
      rows: [
        { type: 'session', version: 3, id: 'pi-steer', timestamp: new Date(T0).toISOString(), cwd: '/tmp/p' },
        {
          type: 'message', id: 'u1', parentId: null, timestamp: new Date(T0 + 100).toISOString(),
          message: { role: 'user', content: [{ type: 'text', text: '先做 A' }], timestamp: T0 + 100 },
        },
        {
          type: 'message', id: 'a1', parentId: 'u1', timestamp: new Date(T0 + 1000).toISOString(),
          message: {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'tc1', name: 'read', arguments: { path: '/tmp/p/a.md' } }],
            provider: 'opencode-go', model: 'kimi-k2.6',
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 15 },
            stopReason: 'toolUse', timestamp: T0 + 800,
          },
        },
        {
          type: 'message', id: 'tr1', parentId: 'a1', timestamp: new Date(T0 + 1100).toISOString(),
          message: { role: 'toolResult', toolCallId: 'tc1', toolName: 'read', content: [{ type: 'text', text: 'ok' }], isError: false },
        },
        {
          type: 'message', id: 'u2', parentId: 'tr1', timestamp: new Date(T0 + 1200).toISOString(),
          message: { role: 'user', content: [{ type: 'text', text: '哦，AGENTS.md 的不对齐先修改' }], timestamp: T0 + 900 },
        },
        {
          type: 'message', id: 'a2', parentId: 'u2', timestamp: new Date(T0 + 2000).toISOString(),
          message: {
            role: 'assistant', content: [{ type: 'text', text: 'done' }],
            provider: 'opencode-go', model: 'kimi-k2.6',
            usage: { input: 20, output: 8, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 28 },
            stopReason: 'stop', timestamp: T0 + 1800,
          },
        },
      ],
    });
    withEnv({ PI_SESSIONS_DIR: fx.root }, async () => {
      const events = readPiSessionEvents(fx.jsonlPath);
      const { messages } = convertPiEventsToMessages(fx.sessionId, events);
      const users = messages.filter((m) => m.info.role === 'user');
      expect(users).toHaveLength(2);
      expect((users[0].info as any).user_origin).toBeUndefined();
      expect((users[1].info as any).user_origin).toBe('insert');

      const list = await listPiCodeSessions();
      const info = await convertPiSession(list[0]);
      expect(info.insert_count).toBe(1);
      expect(info.queued_count).toBeUndefined();
      expect((info.userParts || []).map((p: any) => p.origin)).toEqual([undefined, 'insert']);
    });
  });
});

describe('derivePiTitle', () => {
  test('truncates long user text', () => {
    const t = derivePiTitle('a'.repeat(200), 'sid-xyz');
    // slice(0, TITLE_MAX - 1) + '…' = 49 + 1 = 50 字符
    expect(t.length).toBe(50);
    expect(t.endsWith('…')).toBe(true);
  });
  test('returns full text when short', () => {
    expect(derivePiTitle('short prompt', 'sid-xyz')).toBe('short prompt');
  });
  test('falls back to sessionId prefix when no text', () => {
    expect(derivePiTitle(undefined, 'abcdef-1234')).toBe('abcdef-1');
  });
  test('Task: 长前置句后取指令段, 避免子会话标题撞车', () => {
    const a = derivePiTitle(
      'Task: 目标目录 /Users/foo/github/claude-code-src-with-map 是反编译源码（无 package.json）。请统计并分析它依赖的第三方开源模块, 输出中文侦察报告。',
      'sid',
    );
    const b = derivePiTitle(
      'Task: 目标目录 /Users/foo/github/claude-code-src-with-map 是反编译源码（无 package.json）。请调查它的【插件 / 扩展 / Skills】体系, 输出中文报告。',
      'sid',
    );
    expect(a).toContain('第三方开源');
    expect(b).toContain('插件');
    expect(a).not.toBe(b);
  });
  test('fork delegated 套话 → 取 ## 你的主题，避免 13 条撞成同一标题', () => {
    const t = derivePiTitle(
      [
        'Task: You are a delegated subagent running from a fork of the parent session. Treat the inherited conversation as reference-only.',
        '',
        'Task:',
        '任务：在 vault 新建一个 post-topics 主题索引文件。',
        '',
        '## 你的主题（programming 域，第 1 个）',
        'TypeScript · FP 生态与选型 · 文件名 /tmp/2609-ts-fp-ecosystem.md · slug: ts-fp-ecosystem',
      ].join('\n'),
      'sid',
    );
    expect(t).toContain('TypeScript');
    expect(t).toContain('FP');
    expect(t).not.toContain('delegated');
    expect(t).not.toContain('文件名');
  });
});