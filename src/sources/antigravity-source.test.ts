/**
 * Antigravity source: 用户文本剥壳 / transcript 转换 / DB+brain 扫描
 */
import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  closeAntigravityDb,
  listAntigravitySessions,
  parseWorkspaceUris,
  type AntigravityTranscriptStep,
} from './antigravity-code';
import {
  calculateEditDiffsFromAntigravityMessages,
  convertAntigravitySession,
  convertAntigravityStepsToMessages,
  extractAntigravityUserText,
  getAntigravitySessionDetail,
  parseAntigravitySystemMessage,
  splitAntigravityModelEffort,
} from './antigravity-source';
import { AI_MODEL_PRICING_TABLE } from '../core/model-pricing';

/** Windows 下 sqlite 句柄释放有延迟，删临时目录做有限重试 + 主动 GC */
function rmTmpDir(dir: string): void {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (e: any) {
      const busy = e?.code === 'EBUSY' || e?.code === 'EPERM' || e?.code === 'ENOTEMPTY';
      if (!busy || attempt === 5) throw e;
      Bun.gc?.(true);
      Bun.sleepSync(50 * (attempt + 1));
    }
  }
}

describe('antigravity source', () => {
  test('extractAntigravityUserText & parseWorkspaceUris', () => {
    const raw = `<USER_REQUEST>\n帮我查一下日志\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-03T15:08:58+08:00.\n</ADDITIONAL_METADATA>`;
    expect(extractAntigravityUserText(raw)).toBe('帮我查一下日志');
    expect(extractAntigravityUserText('普通文本')).toBe('普通文本');

    expect(parseWorkspaceUris('["file:///Users/demo/my%20repo"]')).toBe('/Users/demo/my repo');
    expect(parseWorkspaceUris('/tmp/work')).toBe('/tmp/work');

    expect(splitAntigravityModelEffort('gemini-4-hydrogen-medium')).toEqual({
      modelID: 'gemini-4-hydrogen',
      thinkingEffort: 'medium',
    });
    expect(splitAntigravityModelEffort('gemini-4-hydrogen-none')).toEqual({
      modelID: 'gemini-4-hydrogen',
      thinkingEffort: undefined,
    });
    expect(AI_MODEL_PRICING_TABLE.find((m) => m.id === 'gemini-4-hydrogen')?.inputPrice).toBe(1.5);
  });

  test('convertAntigravityStepsToMessages: token 互斥与 GENERIC 工具回填', () => {
    const steps: AntigravityTranscriptStep[] = [
      {
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-03T07:00:00Z',
        content: '<USER_REQUEST>\n读一下 README\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-03T07:00:02Z',
        model: 'gemini-4-hydrogen-medium',
        input_tokens: 1000,
        cache_read_tokens: 2000,
        output_tokens: 150,
        thinking: '先读 README',
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/README.md' } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-03T07:00:03Z',
        content: 'Created At: 2026-12-03T15:00:03+08:00\nCompleted At: 2026-12-03T15:00:05+08:00\n# Hello',
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-03T07:00:06Z',
        model: 'gemini-4-hydrogen-medium',
        input_tokens: 200,
        cache_read_tokens: 3000,
        output_tokens: 80,
        content: '已经读完',
      },
    ];

    const msgs = convertAntigravityStepsToMessages('s1', steps, '/tmp');
    // GENERIC 不单独成 message
    expect(msgs.map((m) => m.info.role)).toEqual(['user', 'assistant', 'assistant']);
    const t1 = (msgs[1].info as any).tokens;
    expect(t1).toEqual({
      total: 3150,
      input: 1000,
      output: 150,
      reasoning: 0,
      cache: { read: 2000, write: 0 },
      context: { total: 3000, input: 1000, cacheRead: 2000 },
    });

    const toolPart = (msgs[1].parts as any[]).find((p) => p.type === 'tool');
    expect(toolPart.tool).toBe('read_file');
    expect(toolPart.state.status).toBe('completed');
    expect(toolPart.state.time.end - toolPart.state.time.start).toBe(2000);
  });

  test('parseAntigravitySystemMessage: 剥外壳 + 区分父会话指令 / 后台任务结果', () => {
    const parent = `The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-05T08:24:36Z sender=0266bdcb-c965-4b97-a9bd-b52598535c0a priority=MESSAGE_PRIORITY_HIGH content=只做本件事 sender=正文里的假字段\n</SYSTEM_MESSAGE>`;
    expect(parseAntigravitySystemMessage(parent)).toEqual({
      sender: '0266bdcb-c965-4b97-a9bd-b52598535c0a',
      taskId: undefined,
      content: '只做本件事 sender=正文里的假字段',
    });

    const task = `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-05T08:25:24Z sender=9b3e6594/task-15 priority=MESSAGE_PRIORITY_HIGH content=Task id "9b3e6594/task-15" finished with result:\nok\n</SYSTEM_MESSAGE>`;
    expect(parseAntigravitySystemMessage(task)).toEqual({
      sender: '9b3e6594/task-15',
      taskId: 'task-15',
      content: 'Task id "9b3e6594/task-15" finished with result:\nok',
    });

    // 无 [Message] 头的纯系统提示
    expect(parseAntigravitySystemMessage('<SYSTEM_MESSAGE>\n环境信息\n</SYSTEM_MESSAGE>')).toEqual({
      sender: undefined,
      taskId: undefined,
      content: '环境信息',
    });
    expect(parseAntigravitySystemMessage(undefined).content).toBe('');
  });

  test('subagent 会话（无 USER_INPUT）：父指令合成 user 消息 + 后台任务结果回填', () => {
    const steps: AntigravityTranscriptStep[] = [
      {
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-05T08:24:36Z',
        content:
          'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-05T08:24:36Z sender=parent-1 priority=MESSAGE_PRIORITY_HIGH content=只读评估 Kimi 额度\n</SYSTEM_MESSAGE>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-05T08:24:38Z',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 100,
        output_tokens: 20,
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'sleep 1' } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-05T08:24:40Z',
        content:
          'Created At: 2026-12-05T16:24:40+08:00\nTool is running as a background task with task id: conv-1/task-15\nTask Description: sleep 1',
      },
      {
        step_index: 3,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-05T08:25:24Z',
        content:
          '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-05T08:25:24Z sender=conv-1/task-15 priority=MESSAGE_PRIORITY_HIGH content=Task id "conv-1/task-15" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>',
      },
      // 无主 GENERIC（没有对应 tool_calls）：保留原文而非丢弃
      {
        step_index: 4,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-05T08:25:30Z',
        content: 'Created At: 2026-12-05T16:25:30+08:00\nCompleted At: 2026-12-05T16:25:31+08:00\n孤儿输出',
      },
    ];

    const msgs = convertAntigravityStepsToMessages('conv-1', steps, '/tmp', 'parent-1');
    expect(msgs.map((m) => m.info.role)).toEqual(['user', 'assistant', 'assistant']);

    const userMsg = msgs[0] as any;
    expect(userMsg.info.synthetic).toBe(true);
    expect(userMsg.info.syntheticKind).toBe('parent-instruction');
    expect(userMsg.info.systemSender).toBe('parent-1');
    expect(userMsg.parts[0].text).toBe('只读评估 Kimi 额度');

    const toolPart = (msgs[1].parts as any[]).find((p) => p.type === 'tool');
    expect(toolPart.state.status).toBe('completed');
    expect(toolPart.state.output).toContain('Command exited with code 0.');
    expect(toolPart.state.time.end).toBe(Date.parse('2026-12-05T08:25:24Z'));

    const orphan = msgs[2] as any;
    expect(orphan.info.syntheticKind).toBe('orphan-tool-result');
    expect(orphan.parts[0].text).toContain('孤儿输出');
  });

  test('父会话收到 subagent 回报：不算 user prompt', () => {
    const steps: AntigravityTranscriptStep[] = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-07T03:48:40Z',
        content: '<USER_REQUEST>\n拆 5 路 subagent\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-07T03:58:11Z',
        content:
          'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-07T03:58:11Z sender=child-1 priority=MESSAGE_PRIORITY_HIGH content=已完成全部 6 个文件\n</SYSTEM_MESSAGE>',
      },
    ];

    // 父会话（parentId 为空）：child-1 是 subagent 回报 → assistant 合成消息
    const parentMsgs = convertAntigravityStepsToMessages('parent-1', steps, '/tmp', undefined);
    expect(parentMsgs.map((m) => m.info.role)).toEqual(['user', 'assistant']);
    expect((parentMsgs[1].info as any).syntheticKind).toBe('subagent-report');
    expect((parentMsgs[1].info as any).systemSender).toBe('child-1');

    // 反向：subagent 会话收到 sender=父会话 id 的指令 → 仍是 user prompt（任务 prompt）
    const subMsgs = convertAntigravityStepsToMessages('child-1', [
      { ...steps[1], content: steps[1].content!.replace('sender=child-1', 'sender=parent-1') },
    ], '/tmp', 'parent-1');
    expect(subMsgs.map((m) => m.info.role)).toEqual(['user']);
    expect((subMsgs[0].info as any).syntheticKind).toBe('parent-instruction');
  });

  test('source 硬门禁：非 USER_EXPLICIT 的 USER_INPUT 不产 user 消息', () => {
    const steps: AntigravityTranscriptStep[] = [
      {
        step_index: 0,
        source: 'SYSTEM',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-07T03:48:40Z',
        content: '<USER_REQUEST>\n注入的假输入\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-07T03:49:00Z',
        content: '<USER_REQUEST>\n真人输入\n</USER_REQUEST>',
      },
    ];

    const msgs = convertAntigravityStepsToMessages('s1', steps, '/tmp');
    expect(msgs.map((m) => m.info.role)).toEqual(['assistant', 'user']);
    expect((msgs[0].info as any).syntheticKind).toBe('non-explicit-input');
    expect((msgs[1].parts as any[])[0].text).toBe('真人输入');
  });

  test('subagent 会话 title 兜底：DB 无 title 时用父会话指令', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-ag-sub-'));
    const prevHome = process.env.ANTIGRAVITY_HOME;
    try {
      process.env.ANTIGRAVITY_HOME = root;
      const db = new Database(path.join(root, 'conversation_summaries.db'));
      db.run(`CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT "",
        preview TEXT NOT NULL DEFAULT "",
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time DATETIME NOT NULL,
        workspace_uris TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT "",
        source TEXT NOT NULL DEFAULT "",
        project_id TEXT NOT NULL DEFAULT "",
        agent_name TEXT NOT NULL DEFAULT "",
        parent_conversation_id TEXT NOT NULL DEFAULT "",
        nesting_depth INTEGER NOT NULL DEFAULT 0,
        last_user_input_time DATETIME NOT NULL
      )`);
      db.run(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
        'conv-sub-1',
        '',
        '',
        2,
        '2026-12-05T08:30:00Z',
        '[]',
        'IDLE',
        '',
        'proj-1',
        'self',
        'parent-1',
        1,
        '0001-01-01 00:00:00+00:00',
      ]);
      db.close();

      const logsDir = path.join(root, 'brain', 'conv-sub-1', '.system_generated', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });
      fs.writeFileSync(
        path.join(logsDir, 'transcript_full.jsonl'),
        [
          JSON.stringify({
            step_index: 0,
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            created_at: '2026-12-05T08:24:36Z',
            content:
              '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-05T08:24:36Z sender=parent-1 priority=MESSAGE_PRIORITY_HIGH content=评估 Kimi K3.1 Pro 额度\n</SYSTEM_MESSAGE>',
          }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-05T08:24:40Z',
            model: 'gemini-4-hydrogen-high',
            input_tokens: 10,
            output_tokens: 5,
            content: '已完成',
          }),
        ].join('\n'),
      );

      const list = await listAntigravitySessions();
      const info = await convertAntigravitySession(list[0]);
      expect(info.title).toBe('评估 Kimi K3.1 Pro 额度');
      // 源侧 synthetic 父会话指令保留在 userParts 供 UI 显示徽标，但不计入真人 total_user_messages
      expect(info.userParts).toHaveLength(1);
      expect(info.userParts?.[0]?.synthetic).toBe(true);
      expect(info.total_user_messages).toBe(0);
      expect(info.parent_id).toBe('parent-1');
    } finally {
      closeAntigravityDb();
      if (prevHome === undefined) delete process.env.ANTIGRAVITY_HOME;
      else process.env.ANTIGRAVITY_HOME = prevHome;
      rmTmpDir(root);
    }
  });

  test('subagent title 优先用父会话 invoke_subagent 的 Role', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-ag-role-'));
    const prevHome = process.env.ANTIGRAVITY_HOME;
    try {
      process.env.ANTIGRAVITY_HOME = root;
      const db = new Database(path.join(root, 'conversation_summaries.db'));
      db.run(`CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT "",
        preview TEXT NOT NULL DEFAULT "",
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time DATETIME NOT NULL,
        workspace_uris TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT "",
        source TEXT NOT NULL DEFAULT "",
        project_id TEXT NOT NULL DEFAULT "",
        agent_name TEXT NOT NULL DEFAULT "",
        parent_conversation_id TEXT NOT NULL DEFAULT "",
        nesting_depth INTEGER NOT NULL DEFAULT 0,
        last_user_input_time DATETIME NOT NULL
      )`);
      db.run(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
        'conv-sub-role',
        '',
        '',
        2,
        '2026-12-05T08:30:00Z',
        '[]',
        'IDLE',
        '',
        'proj-1',
        'self',
        'parent-role',
        1,
        '0001-01-01 00:00:00+00:00',
      ]);
      db.close();

      const logsDir = path.join(root, 'brain', 'conv-sub-role', '.system_generated', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });
      fs.writeFileSync(
        path.join(logsDir, 'transcript_full.jsonl'),
        [
          JSON.stringify({
            step_index: 0,
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            created_at: '2026-12-05T08:24:36Z',
            content:
              '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-05T08:24:36Z sender=parent-role priority=MESSAGE_PRIORITY_HIGH content=只做本件事，发现其他问题只回报不越界；这一整段是很长的父会话任务指令\n</SYSTEM_MESSAGE>',
          }),
        ].join('\n'),
      );
      // 父会话 brain 下 invoke_subagent 写入的 subagent 描述文件
      const subDir = path.join(root, 'brain', 'parent-role', '.system_generated', 'subagents');
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(
        path.join(subDir, 'conv-sub-role.json'),
        JSON.stringify({
          conversationId: 'conv-sub-role',
          subagentDescriptor: { typeName: 'self', role: 'Telegram Recovery Fixer' },
          state: 'SUBAGENT_STATE_ALIVE',
        }),
      );

      const list = await listAntigravitySessions();
      const info = await convertAntigravitySession(list[0]);
      expect(info.title).toBe('Telegram Recovery Fixer');
    } finally {
      closeAntigravityDb();
      if (prevHome === undefined) delete process.env.ANTIGRAVITY_HOME;
      else process.env.ANTIGRAVITY_HOME = prevHome;
      rmTmpDir(root);
    }
  });

  test('DB + brain 双源扫描与详情转换', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-ag-'));
    const prevHome = process.env.ANTIGRAVITY_HOME;
    try {
      process.env.ANTIGRAVITY_HOME = root;
      const dbPath = path.join(root, 'conversation_summaries.db');
      const db = new Database(dbPath);
      db.run(`CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT "",
        preview TEXT NOT NULL DEFAULT "",
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time DATETIME NOT NULL,
        workspace_uris TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT "",
        source TEXT NOT NULL DEFAULT "",
        project_id TEXT NOT NULL DEFAULT "",
        agent_name TEXT NOT NULL DEFAULT "",
        parent_conversation_id TEXT NOT NULL DEFAULT "",
        nesting_depth INTEGER NOT NULL DEFAULT 0,
        last_user_input_time DATETIME NOT NULL
      )`);
      db.run(
        `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'conv-ag-1',
          '测试会话标题',
          '预览',
          2,
          '2026-12-03T07:10:00Z',
          '["file:///tmp/my-proj"]',
          'DONE',
          'ide',
          'proj-1',
          'antigravity',
          'parent-0',
          1,
          '2026-12-03T07:09:00Z',
        ],
      );
      db.close();

      const logsDir = path.join(root, 'brain', 'conv-ag-1', '.system_generated', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });
      fs.writeFileSync(
        path.join(logsDir, 'transcript_full.jsonl'),
        [
          JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: '2026-12-03T07:09:00Z',
            content: '<USER_REQUEST>\n检查状态\n</USER_REQUEST>',
          }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-03T07:09:10Z',
            model: 'gemini-4-hydrogen-medium',
            input_tokens: 500,
            cache_read_tokens: 100,
            output_tokens: 40,
            content: '状态正常',
          }),
        ].join('\n'),
      );

      const list = await listAntigravitySessions();
      expect(list).toHaveLength(1);
      expect(list[0].directory).toBe('/tmp/my-proj');
      expect(list[0].parentId).toBe('parent-0');

      const info = await convertAntigravitySession(list[0]);
      expect(info.source).toBe('antigravity');
      expect(info.title).toBe('测试会话标题');
      expect(info.models_used).toBe('gemini-4-hydrogen');
      expect(info.thinking_effort).toBe('medium');
      expect(info.total_tokens).toBe(640);
      expect(info.total_input).toBe(500);
      expect(info.total_cache_read).toBe(100);
      expect(info.total_output).toBe(40);
      expect(info.usage_source).toBe('real');

      const detail = await getAntigravitySessionDetail('conv-ag-1');
      expect(detail?.messages).toHaveLength(2);
      expect(detail?.info.id).toBe('conv-ag-1');
    } finally {
      closeAntigravityDb();
      if (prevHome === undefined) delete process.env.ANTIGRAVITY_HOME;
      else process.env.ANTIGRAVITY_HOME = prevHome;
      rmTmpDir(root);
    }
  });

  test('多 root 合并（desktop + cli：补全 title 与仅在 CLI 存在的 brain 转录）', async () => {
    const rootDesktop = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-ag-d-'));
    const rootCli = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-ag-c-'));
    const prevHome = process.env.ANTIGRAVITY_HOME;
    try {
      process.env.ANTIGRAVITY_HOME = `${rootDesktop}${path.delimiter}${rootCli}`;
      const createDb = (dir: string, rows: any[][]) => {
        const db = new Database(path.join(dir, 'conversation_summaries.db'));
        db.run(`CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT "",
          preview TEXT NOT NULL DEFAULT "",
          step_count INTEGER NOT NULL DEFAULT 0,
          last_modified_time DATETIME NOT NULL,
          workspace_uris TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT "",
          source TEXT NOT NULL DEFAULT "",
          project_id TEXT NOT NULL DEFAULT "",
          agent_name TEXT NOT NULL DEFAULT "",
          parent_conversation_id TEXT NOT NULL DEFAULT "",
          nesting_depth INTEGER NOT NULL DEFAULT 0,
          last_user_input_time DATETIME NOT NULL
        )`);
        for (const r of rows) {
          db.run(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, r);
        }
        db.close();
      };

      // desktop 有空 title，cli 有真实 title 且 brain 只在 cli
      createDb(rootDesktop, [
        ['conv-shared', '', '', 4, '2026-12-03T07:20:00Z', '[]', 'DONE', 'cli', '', '', '', 0, '2026-12-03T07:19:00Z'],
      ]);
      createDb(rootCli, [
        ['conv-shared', 'Agy Yolo Mode', '', 4, '2026-12-03T07:23:00Z', '["file:///tmp/cli-proj"]', 'DONE', 'cli', '', '', '', 0, '2026-12-03T07:19:00Z'],
        ['conv-cli-only', 'CLI Only Session', '', 2, '2026-12-03T07:00:00Z', '/tmp/only', 'DONE', 'cli', '', '', '', 0, '2026-12-03T06:59:00Z'],
      ]);

      const cliLogs = path.join(rootCli, 'brain', 'conv-shared', '.system_generated', 'logs');
      fs.mkdirSync(cliLogs, { recursive: true });
      fs.writeFileSync(
        path.join(cliLogs, 'transcript_full.jsonl'),
        JSON.stringify({
          step_index: 0,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-03T07:22:00Z',
          model: 'gemini-4-hydrogen-medium',
          input_tokens: 120,
          output_tokens: 30,
          content: 'ok',
        }),
      );

      const list = await listAntigravitySessions();
      expect(list.map((s) => s.sessionId)).toEqual(['conv-shared', 'conv-cli-only']);
      expect(list[0].title).toBe('Agy Yolo Mode');
      expect(list[0].directory).toBe('/tmp/cli-proj');
      expect(list[0].transcriptPath).toContain(rootCli);

      const info = await convertAntigravitySession(list[0]);
      expect(info.models_used).toBe('gemini-4-hydrogen');
      expect(info.total_tokens).toBe(150);
    } finally {
      closeAntigravityDb();
      if (prevHome === undefined) delete process.env.ANTIGRAVITY_HOME;
      else process.env.ANTIGRAVITY_HOME = prevHome;
      rmTmpDir(rootDesktop);
      rmTmpDir(rootCli);
    }
  });

  test('calculateEditDiffsFromAntigravityMessages: 支持 edit_file(单改/Edits)、write_file 及 replace 系列', () => {
    const toolMsg = (tool: string, input: Record<string, unknown>, status = 'completed') => ({
      info: { id: 'a1', role: 'assistant' },
      parts: [{ type: 'tool', tool, state: { status, input } }],
    } as any);

    const single = calculateEditDiffsFromAntigravityMessages([
      toolMsg('edit_file', {
        Path: '/repo/a.ts',
        Target: 'const a = 1;\nconst b = 2;\n',
        Replacement: 'const a = 1;\nconst b = 3;\nconst c = 4;\n',
      }),
    ]);
    expect(single.filesChanged).toBe(1);
    expect(single.files).toEqual(['/repo/a.ts']);
    expect(single.additions).toBe(2);
    expect(single.deletions).toBe(1);

    const multi = calculateEditDiffsFromAntigravityMessages([
      toolMsg('edit_file', {
        Path: '/repo/b.ts',
        Edits: [
          { Target: 'old1\n', Replacement: 'new1\nnew2\n' },
          { Target: 'keep\ndrop\n', Replacement: 'keep\n' },
        ],
      }),
      toolMsg('write_file', {
        Path: '/repo/c.ts',
        Content: 'line1\nline2\n',
      }),
      toolMsg('replace_file_content', {
        TargetFile: '/repo/d.ts',
        TargetContent: 'x\ny\n',
        ReplacementContent: 'x\nz\n',
      }),
      toolMsg('multi_replace_file_content', {
        TargetFile: '/repo/e.ts',
        ReplacementChunks: [
          { TargetContent: 'p\n', ReplacementContent: 'p\nq\n' },
          { TargetContent: 'r\ns\n', ReplacementContent: 'r\n' },
        ],
      }),
    ]);
    expect(multi.filesChanged).toBe(4);
    expect(multi.files).toEqual(['/repo/b.ts', '/repo/c.ts', '/repo/d.ts', '/repo/e.ts']);
    expect(multi.additions).toBe(2 + 2 + 1 + 1);
    expect(multi.deletions).toBe(1 + 1 + 1 + 1);
  });

  test('convertAntigravityStepsToMessages: 成功编辑回填 metadata.filediff，失败编辑剔除且不计入总 diff', () => {
    const steps: AntigravityTranscriptStep[] = [
      {
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-12T04:00:00Z',
        content: '<USER_REQUEST>\n改两处文件\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-12T04:00:02Z',
        model: 'gemini-4-hydrogen-high',
        tool_calls: [
          {
            name: 'edit_file',
            args: {
              Path: '/repo/ok.ts',
              Target: 'a\nb\n',
              Replacement: 'a\nb2\nc\n',
            },
          },
          {
            name: 'edit_file',
            args: {
              Path: '/repo/fail.ts',
              Target: 'x\n',
              Replacement: 'y\nz\n',
            },
          },
        ],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-12T04:00:03Z',
        content: 'OK',
      },
      {
        step_index: 3,
        type: 'GENERIC',
        status: 'ERROR',
        created_at: '2026-12-12T04:00:04Z',
        error: 'Target not found',
      },
    ];

    const msgs = convertAntigravityStepsToMessages('s-diff', steps, '/repo');
    const toolParts = (msgs[1].parts as any[]).filter((p) => p.type === 'tool');
    expect(toolParts[0].state.status).toBe('completed');
    expect(toolParts[0].state.metadata?.filediff).toEqual({
      path: '/repo/ok.ts',
      additions: 2,
      deletions: 1,
    });
    expect(toolParts[1].state.status).toBe('error');
    expect(toolParts[1].state.metadata?.filediff).toBeUndefined();

    const diffs = calculateEditDiffsFromAntigravityMessages(msgs);
    expect(diffs).toEqual({
      additions: 2,
      deletions: 1,
      filesChanged: 1,
      files: ['/repo/ok.ts'],
    });
  });

  test('subagent 状态归一化：KILLED / 活跃等待 / 完成等待 / 全局 done 后 monitor 休眠', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-ag-swarm-'));
    const prevHome = process.env.ANTIGRAVITY_HOME;
    const parentId = 'parent-swarm';
    try {
      process.env.ANTIGRAVITY_HOME = root;
      const db = new Database(path.join(root, 'conversation_summaries.db'));
      db.run(`CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT "",
        preview TEXT NOT NULL DEFAULT "",
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time DATETIME NOT NULL,
        workspace_uris TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT "",
        source TEXT NOT NULL DEFAULT "",
        project_id TEXT NOT NULL DEFAULT "",
        agent_name TEXT NOT NULL DEFAULT "",
        parent_conversation_id TEXT NOT NULL DEFAULT "",
        nesting_depth INTEGER NOT NULL DEFAULT 0,
        last_user_input_time DATETIME NOT NULL
      )`);
      const insert = db.prepare(
        `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const childIds = {
        killed: 'child-killed',
        activeWait: 'child-active-wait',
        doneWait: 'child-done-wait',
        redispatched: 'child-redispatched',
        monitor: 'child-monitor',
        monitorRerun: 'child-monitor-rerun',
      };
      const rows: Array<[string, string]> = [
        [childIds.killed, 'worker-killed'],
        [childIds.activeWait, 'worker-active'],
        [childIds.doneWait, 'worker-done'],
        [childIds.redispatched, 'worker-redispatched'],
        [childIds.monitor, 'monitor'],
        [childIds.monitorRerun, 'monitor-2'],
      ];
      for (const [id, agentName] of rows) {
        insert.run(id, '', '', 2, '2026-12-19T08:30:00Z', '[]', 'CASCADE_RUN_STATUS_IDLE', 'ide', 'proj-1', agentName, parentId, 1, '2026-12-19T08:22:00Z');
      }
      db.close();

      const genDir = path.join(root, 'brain', parentId, '.system_generated');
      const subDir = path.join(genDir, 'subagents');
      const swarmDir = path.join(genDir, 'swarm');
      fs.mkdirSync(subDir, { recursive: true });
      fs.mkdirSync(swarmDir, { recursive: true });
      fs.writeFileSync(path.join(swarmDir, 'members.json'), JSON.stringify({
        members: {
          'worker-active': { conversation_id: childIds.activeWait, role: 'worker', phase: 'RUNNING', killed: false },
          'monitor-2': { conversation_id: childIds.monitorRerun, role: 'worker', phase: 'RUNNING', killed: false },
          monitor: { conversation_id: childIds.monitor, role: 'worker', phase: 'RUNNING', killed: false },
        },
      }));
      fs.writeFileSync(path.join(swarmDir, 'board.jsonl'), [
        JSON.stringify({ seq: 1, agent: 'worker-done', text: '@verifier [done] 完成', time: '2026-12-19 16:28:00' }),
        JSON.stringify({ seq: 2, agent: 'coordinator', text: '[done] 全局完成', time: '2026-12-19 16:30:00' }),
        JSON.stringify({ seq: 3, agent: 'coordinator', text: '@monitor-rerun 新一轮任务开始', time: '2026-12-19 16:40:00' }),
      ].join('\n'));

      const writeSubMeta = (id: string, state: string, role: string) => {
        fs.writeFileSync(path.join(subDir, `${id}.json`), JSON.stringify({
          conversationId: id,
          subagentDescriptor: { typeName: 'worker', role },
          state,
        }));
      };
      writeSubMeta(childIds.killed, 'SUBAGENT_STATE_KILLED', 'Swarm Worker (worker-killed)');
      writeSubMeta(childIds.activeWait, 'SUBAGENT_STATE_ALIVE', 'Swarm Worker (worker-active)');
      writeSubMeta(childIds.doneWait, 'SUBAGENT_STATE_ALIVE', 'Swarm Worker (worker-done)');
      writeSubMeta(childIds.redispatched, 'SUBAGENT_STATE_ALIVE', 'Swarm Worker (worker-redispatched)');
      writeSubMeta(childIds.monitor, 'SUBAGENT_STATE_ALIVE', 'Swarm Worker (monitor)');
      writeSubMeta(childIds.monitorRerun, 'SUBAGENT_STATE_ALIVE', 'Swarm Worker (monitor-2)');

      const writeTranscript = (id: string, steps: AntigravityTranscriptStep[]) => {
        const logsDir = path.join(root, 'brain', id, '.system_generated', 'logs');
        fs.mkdirSync(logsDir, { recursive: true });
        fs.writeFileSync(
          path.join(logsDir, 'transcript_full.jsonl'),
          steps.map((s, i) => JSON.stringify({ step_index: i, created_at: '2026-12-19T08:30:00Z', ...s })).join('\n'),
        );
      };
      const planner = (toolCalls: Array<{ name: string; args?: Record<string, any> }>): AntigravityTranscriptStep => ({
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-helium-medium',
        input_tokens: 10,
        output_tokens: 5,
        tool_calls: toolCalls,
      });
      const waitingOutput: AntigravityTranscriptStep = {
        type: 'GENERIC',
        status: 'DONE',
        content: 'Waiting for a message that calls on you by name, or on @all posted after #1.',
      };

      // KILLED：transcript 末尾仍是带工具调用的 PLANNER（finish=tool-calls），仍应归一化为 done
      writeTranscript(childIds.killed, [planner([{ name: 'swarm_wait', args: { since: 1 } }])]);
      // 活跃等待：只回报进展（正文顺带提到 [done] 不算自己发出），在 swarm_wait 等别人 → 保持 in-progress
      writeTranscript(childIds.activeWait, [
        planner([
          { name: 'post_message', args: { text: '@coordinator 待用户放行后补验并出最终 [done]' } },
          { name: 'swarm_wait', args: { since: 1 } },
        ]),
        waitingOutput,
      ]);
      // 完成等待：已发自己的 [done] 再 swarm_wait → done
      writeTranscript(childIds.doneWait, [
        planner([
          { name: 'post_message', args: { text: '@verifier [done] 全部完成' } },
          { name: 'swarm_wait', args: { since: 2 } },
        ]),
        waitingOutput,
      ]);
      // 旧 [done] 后重新派活并执行新工具 → 旧完成标记失效，保持 in-progress
      writeTranscript(childIds.redispatched, [
        planner([
          { name: 'post_message', args: { text: '@verifier [done] 第一轮完成' } },
          { name: 'swarm_wait', args: { since: 2 } },
        ]),
        waitingOutput,
        planner([{ name: 'read_file', args: { Path: '/repo/new-task.md' } }]),
        planner([{ name: 'swarm_wait', args: { since: 3 } }]),
        waitingOutput,
      ]);
      // monitor：全局 [done] 后 kill cron 任务并 swarm_wait 休眠 → done
      writeTranscript(childIds.monitor, [
        planner([{ name: 'schedule', args: { CronExpression: '*/3 * * * *', IsDaemon: true } }]),
        planner([{ name: 'manage_task', args: { Action: 'kill', TaskId: `${childIds.monitor}/task-5` } }]),
        planner([{ name: 'swarm_wait', args: { mentions_only: false, since: 2 } }]),
        waitingOutput,
      ]);
      // monitor：全局 [done] 停 cron 后又收到新板消息重新 schedule，正在监视新一轮 → in-progress
      writeTranscript(childIds.monitorRerun, [
        planner([{ name: 'schedule', args: { CronExpression: '*/3 * * * *', IsDaemon: true } }]),
        planner([{ name: 'manage_task', args: { Action: 'kill', TaskId: `${childIds.monitorRerun}/task-5` } }]),
        planner([{ name: 'swarm_wait', args: { mentions_only: false, since: 2 } }]),
        waitingOutput,
        planner([{ name: 'read_board', args: { since: 2 } }]),
        planner([{ name: 'schedule', args: { CronExpression: '*/3 * * * *', IsDaemon: true } }]),
        planner([{ name: 'swarm_wait', args: { mentions_only: true, since: 3 } }]),
        waitingOutput,
      ]);

      const list = await listAntigravitySessions();
      const byId = new Map(list.map((s) => [s.sessionId, s]));
      expect((await convertAntigravitySession(byId.get(childIds.killed)!)).session_status).toBe('done');
      expect((await convertAntigravitySession(byId.get(childIds.activeWait)!)).session_status).toBe('in-progress');
      expect((await convertAntigravitySession(byId.get(childIds.doneWait)!)).session_status).toBe('done');
      expect((await convertAntigravitySession(byId.get(childIds.redispatched)!)).session_status).toBe('in-progress');
      expect((await convertAntigravitySession(byId.get(childIds.monitor)!)).session_status).toBe('done');
      expect((await convertAntigravitySession(byId.get(childIds.monitorRerun)!)).session_status).toBe('in-progress');

      // detail live 与 list 同口径
      expect((await getAntigravitySessionDetail(childIds.killed))?.info.session_status).toBe('done');
      expect((await getAntigravitySessionDetail(childIds.activeWait))?.info.session_status).toBe('in-progress');
    } finally {
      closeAntigravityDb();
      if (prevHome === undefined) delete process.env.ANTIGRAVITY_HOME;
      else process.env.ANTIGRAVITY_HOME = prevHome;
      rmTmpDir(root);
    }
  });

  test('PLANNER_RESPONSE ERROR 残留 tool 不卡 running，后续正常收尾判 done', async () => {
    const steps: AntigravityTranscriptStep[] = [
      {
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-21T15:01:54Z',
        content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-21T15:01:54Z sender=parent-1 priority=MESSAGE_PRIORITY_HIGH content=干活\n</SYSTEM_MESSAGE>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'ERROR',
        error: 'stream reading error: unexpected EOF',
        created_at: '2026-12-21T15:02:00Z',
        model: 'gemini-helium-medium',
        tool_calls: [{ name: 'update_focus', args: { focus: 'x' } }],
      },
      {
        step_index: 2,
        type: 'ERROR_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-21T15:02:22Z',
        error: 'API error (attempt 1): stream reading error: unexpected EOF',
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-21T15:03:28Z',
        model: 'gemini-helium-medium',
        content: '完成了',
      },
    ];

    const msgs = convertAntigravityStepsToMessages('s-err', steps, '/tmp', 'parent-1');
    const toolPart = (msgs[1].parts as any[]).find((p) => p.type === 'tool');
    expect(toolPart.state.status).toBe('error');
    expect(toolPart.state.error).toBe('stream reading error: unexpected EOF');

    const info = await convertAntigravitySession(
      {
        sessionId: 's-err',
        title: 's-err',
        directory: '/tmp',
        parentId: 'parent-1',
        createdAt: 0,
        updatedAt: 0,
        dirtyMark: '',
      },
      steps,
    );
    expect(info.session_status).toBe('done');
  });

  test('subagent 已 send_message 回报后残留 schedule 定时器仍判 done', async () => {
    const bgRunning = (taskId: string): AntigravityTranscriptStep => ({
      type: 'GENERIC',
      status: 'RUNNING',
      content: `Created At: 2026-12-28T15:53:42+08:00\nTool is running as a background task with task id: ${taskId}\nTask Description: test`,
    });
    const steps: AntigravityTranscriptStep[] = [
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-28T07:53:19Z',
        model: 'gemini-4-neon-medium',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'bun run test' } }],
      },
      { step_index: 1, created_at: '2026-12-28T07:53:20Z', ...bgRunning('child-report/task-1') },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-28T07:53:21Z',
        model: 'gemini-4-neon-medium',
        tool_calls: [{ name: 'schedule', args: { DurationSeconds: 180, Prompt: '检查 task-1' } }],
      },
      { step_index: 3, created_at: '2026-12-28T07:53:22Z', ...bgRunning('child-report/task-2') },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-28T07:53:23Z',
        model: 'gemini-4-neon-medium',
        tool_calls: [{ name: 'send_message', args: { Message: '已完成' } }],
      },
      {
        step_index: 5,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-28T07:53:24Z',
        content: 'Created At: 2026-12-28T15:53:24+08:00\nCompleted At: 2026-12-28T15:53:24+08:00\nMessage sent to "parent-1".',
      },
      {
        step_index: 6,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-28T07:53:25Z',
        model: 'gemini-4-neon-medium',
        content: '已完成并回报。',
      },
    ];
    const item = {
      sessionId: 'child-report',
      title: 'child-report',
      directory: '/tmp',
      parentId: 'parent-1',
      createdAt: 0,
      updatedAt: 0,
      dirtyMark: '',
    };
    expect((await convertAntigravitySession(item, steps)).session_status).toBe('done');

    // 没发出最终回报（末尾另有新工具调用）仍判 in-progress
    const stillWorking: AntigravityTranscriptStep[] = [
      ...steps,
      {
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-28T07:53:26Z',
        model: 'gemini-4-neon-medium',
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/x.ts' } }],
      },
    ];
    expect((await convertAntigravitySession(item, stillWorking)).session_status).toBe('in-progress');
  });
});
