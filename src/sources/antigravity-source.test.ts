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
  convertAntigravitySession,
  convertAntigravityStepsToMessages,
  extractAntigravityUserText,
  getAntigravitySessionDetail,
  splitAntigravityModelEffort,
} from './antigravity-source';
import { AI_MODEL_PRICING_TABLE } from '../core/model-pricing';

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
      fs.rmSync(root, { recursive: true, force: true });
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
      fs.rmSync(rootDesktop, { recursive: true, force: true });
      fs.rmSync(rootCli, { recursive: true, force: true });
    }
  });
});
