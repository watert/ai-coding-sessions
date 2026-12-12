/**
 * cli-format 纯格式化函数单元测试
 */
import { describe, expect, test } from 'bun:test';
import type { UnifiedSessionInfo } from '../sources/types';
import type { CliStatsResult } from './session-stats';
import type { ScanResult } from './session-scan';
import type { TitleReviewEntry } from './query';
import {
  displayWidth,
  truncateDisplay,
  padDisplay,
  formatCompactNumber,
  formatDurationMs,
  formatLocalTime,
  formatCacheAge,
  stripNullFields,
  formatListTable,
  formatListMarkdown,
  formatStatsTable,
  formatStatsMarkdown,
  formatScanTable,
  formatScanMarkdown,
  formatTitleReviewTable,
  formatTitleReviewJsonl,
  formatDetailMarkdown,
  type StatsSection,
} from './cli-format';

function mkSession(overrides: Partial<UnifiedSessionInfo> = {}): UnifiedSessionInfo {
  return {
    id: 'ses_0123456789abcdef',
    project_id: 'proj-1',
    slug: 'proj-1',
    directory: '/workspace/demo-app',
    title: '默认测试会话',
    version: '1',
    time_created: 1740000000000,
    time_updated: 1740003600000,
    source: 'opencode',
    session_status: 'done',
    total_tokens: 85000,
    total_input: 50000,
    total_output: 15000,
    total_cache_read: 20000,
    total_messages: 18,
    active_duration_ms: 135000,
    last_active_at_iso: '2026-05-10T08:30:00.000Z',
    models_used: 'anthropic/claude-sonnet-4',
    ...overrides,
  };
}

function mkStats(overrides: Partial<CliStatsResult> = {}): CliStatsResult {
  return {
    sessions: 12,
    clipped: false,
    window: { start: '2026-05-01', end: '2026-05-10' },
    split: {
      root: {
        sessions: 9,
        tokens: 1_200_000,
        input: 700_000,
        output: 200_000,
        cache_read: 300_000,
        cache_write: 0,
        user_messages: 40,
        tool_calls: 100,
        tool_calls_failed: 5,
        usd: 4.5,
        cny: 32.4,
      },
      subagent: {
        sessions: 3,
        tokens: 300_000,
        input: 200_000,
        output: 50_000,
        cache_read: 50_000,
        cache_write: 0,
        user_messages: 6,
        tool_calls: 20,
        tool_calls_failed: 1,
        usd: 0.75,
        cny: 5.4,
      },
    },
    quality: {
      incomplete: 1,
      partial: 2,
      estimated: 0,
      cost_missing_calls_total: 3,
      sessions_clipped: 4,
      sessions_unclipped: 8,
    },
    totals: {
      sessions: 12,
      tokens: 1_500_000,
      input: 900_000,
      output: 250_000,
      cache_read: 350_000,
      cache_write: 0,
      user_messages: 46,
      tool_calls: 120,
      tool_calls_failed: 6,
      usd: 5.25,
      cny: 37.8,
      cost_available: true,
      cost_note: null,
    },
    bySource: { opencode: 8, claude: 4 },
    bySourceDetail: {
      opencode: {
        sessions: 8,
        tokens: 1_000_000,
        user_messages: 30,
        root_sessions: 6,
        subagent_sessions: 2,
        usd: 3.5,
        cny: 25.2,
      },
      claude: {
        sessions: 4,
        tokens: 500_000,
        user_messages: 16,
        root_sessions: 3,
        subagent_sessions: 1,
        usd: 1.75,
        cny: 12.6,
      },
    },
    by_model: [
      {
        modelKey: 'anthropic/claude-sonnet-4',
        tokens: 1_000_000,
        input: 600_000,
        output: 150_000,
        cache_read: 250_000,
        cache_write: 0,
        sessions: 8,
        usd: 3.5,
        cny: 25.2,
      },
      {
        modelKey: 'openai/gpt-4.1',
        tokens: 500_000,
        input: 300_000,
        output: 100_000,
        cache_read: 100_000,
        cache_write: 0,
        sessions: 4,
        usd: 1.75,
        cny: 12.6,
      },
    ],
    tokensByDay: {
      '2026-05-09': 600_000,
      '2026-05-10': 900_000,
    },
    costByDay: {
      '2026-05-09': { usd: 2.1, cny: 15.12 },
      '2026-05-10': { usd: 3.15, cny: 22.68 },
    },
    tool_fail: {
      tool_calls: 120,
      tool_calls_failed: 6,
      fail_rate: 0.05,
      sessions_with_fails: 2,
      top_sessions: [
        {
          id: 'ses_fail_000001',
          source: 'opencode',
          title: '修复构建脚本报错',
          parent_id: null,
          tool_calls: 40,
          tool_calls_failed: 4,
          fail_rate: 0.1,
        },
      ],
    },
    ...overrides,
  };
}

describe('cli-format', () => {
  test('宽度计算、截断与中英文混排对齐', () => {
    expect(displayWidth('abc')).toBe(3);
    expect(displayWidth('中文')).toBe(4);
    expect(displayWidth('a中b，')).toBe(6);
    expect(displayWidth('e\u0301')).toBe(1);
    expect(displayWidth('\x1b[32m测试\x1b[0m')).toBe(4);

    // 截断时不会把 CJK 字符劈半或超出 maxWidth
    expect(truncateDisplay('中文标题测试', 5)).toBe('中文…');
    expect(displayWidth(truncateDisplay('中文标题测试', 5))).toBe(5);
    expect(truncateDisplay('中文标题测试', 6)).toBe('中文…');
    expect(displayWidth(truncateDisplay('中文标题测试', 6))).toBeLessThanOrEqual(6);
    expect(truncateDisplay('abc', 5)).toBe('abc');
    expect(truncateDisplay('abcdef', 1)).toBe('…');
    expect(truncateDisplay('abcdef', 0)).toBe('');

    expect(padDisplay('中文', 6)).toBe('中文  ');
    expect(displayWidth(padDisplay('中文', 6))).toBe(6);
    expect(padDisplay('42', 5, 'right')).toBe('   42');
    expect(padDisplay('超长中文标题', 4)).toBe('超长中文标题');
  });

  test('数字、时长、本地时间与缓存年龄格式化', () => {
    expect(formatCompactNumber(1_200_000)).toBe('1.2M');
    expect(formatCompactNumber(85_000)).toBe('85K');
    expect(formatCompactNumber(432)).toBe('432');
    expect(formatCompactNumber(0)).toBe('0');
    expect(formatCompactNumber(null)).toBe('-');

    expect(formatDurationMs(135_000)).toBe('2m15s');
    expect(formatDurationMs(45_000)).toBe('45s');
    expect(formatDurationMs(4_320_000)).toBe('1.2h');
    expect(formatDurationMs(350)).toBe('350ms');
    expect(formatDurationMs(0)).toBe('0s');
    expect(formatDurationMs(null)).toBe('-');
    expect(formatDurationMs(-5)).toBe('-');

    const local = formatLocalTime('2026-05-10T08:30:00.000Z');
    expect(local).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(formatLocalTime('')).toBe('-');
    expect(formatLocalTime('not-a-date')).toBe('-');

    const now = Date.parse('2026-05-10T10:00:00.000Z');
    expect(formatCacheAge('2026-05-10T09:59:15.000Z', now)).toBe('45s ago');
    expect(formatCacheAge('2026-05-10T09:58:00.000Z', now)).toBe('2m ago');
    expect(formatCacheAge('2026-05-10T07:00:00.000Z', now)).toBe('3h ago');
    expect(formatCacheAge(null, now)).toBe('-');
  });

  test('stripNullFields 递归清理 null/undefined 且保留 0/false/"" 与数组元素', () => {
    const dt = new Date('2026-05-10T00:00:00.000Z');
    const input = {
      id: 's1',
      count: 0,
      ok: false,
      empty: '',
      nullable: null,
      undef: undefined,
      created: dt,
      nested: {
        a: 1,
        b: null,
        c: undefined,
      },
      items: [
        { name: 'x', extra: null },
        null,
        { name: '', flag: false },
      ],
    };

    const stripped = stripNullFields(input) as Record<string, unknown>;
    expect(stripped).toEqual({
      id: 's1',
      count: 0,
      ok: false,
      empty: '',
      created: dt,
      nested: { a: 1 },
      items: [
        { name: 'x' },
        null,
        { name: '', flag: false },
      ],
    });
    expect('nullable' in stripped).toBe(false);
    expect('undef' in stripped).toBe(false);
    expect(stripped.items as unknown[]).toHaveLength(3);
  });

  test('formatListTable & formatListMarkdown 对齐、缺失值与脚注', () => {
    const sessions = [
      mkSession({
        id: 'ses_aaaa111122223333',
        source: 'opencode',
        session_status: 'done',
        active_duration_ms: 135000,
        total_tokens: 1_200_000,
        total_messages: 42,
        title: '中文会话标题\n包含换行 | 管道符',
      }),
      mkSession({
        id: 'ses_bbbb',
        source: 'kimi',
        session_status: undefined,
        active_duration_ms: undefined,
        total_tokens: 432,
        total_messages: 4,
        title: 'ascii short title',
      }),
    ];

    const table = formatListTable(sessions, {
      total: 360,
      returned: 2,
      lastUpdatedAt: new Date(Date.now() - 120_000),
      truncated: true,
    });
    const lines = table.split('\n');
    expect(lines[0]).toContain('SOURCE');
    expect(lines[0]).toContain('LAST_ACTIVE');
    expect(lines[2]).toContain('ses_aaaa1111');
    expect(lines[2]).not.toContain('ses_aaaa11112222');
    expect(lines[2]).toContain('2m15s');
    expect(lines[2]).toContain('1.2M');
    expect(lines[2]).toContain('中文会话标题 包含换行 | 管道符');
    expect(lines[3]).toContain(' - ');
    expect(lines[lines.length - 1]).toContain('Showing 2 of 360 sessions');
    expect(lines[lines.length - 1]).toContain('cache:');
    expect(lines[lines.length - 1]).toContain('pass --limit=N or --all for more');

    const md = formatListMarkdown(sessions, { total: 2, returned: 2 });
    expect(md).toContain('| SOURCE | ID | STATUS | ACTIVE | TOKENS | MSGS | LAST_ACTIVE | TITLE |');
    expect(md).toContain('中文会话标题 包含换行 \\| 管道符');
    expect(md).toContain('Showing 2 of 2 sessions');
    expect(md).not.toContain('pass --limit=N');
  });

  test('formatStatsTable & formatStatsMarkdown 含成本、无成本 N/A、by_model_day 与截断', () => {
    const stats = mkStats();
    const text = formatStatsTable(stats, { source: 'all', model: 'claude' });
    expect(text).toContain('Window:');
    expect(text).toContain('2026-05-01 ~ 2026-05-10');
    expect(text).toContain('12 (root: 9 / subagent: 3)');
    expect(text).toContain('$5.25 / ¥37.80');
    expect(text).toContain('incomplete=1, partial=2, estimated=0, missing_calls=3');
    expect(text).toContain('[By Source]');
    expect(text).toContain('[By Model]');
    expect(text).toContain('[Daily Trend]');
    expect(text).toContain('[Top Tool Fails]');
    expect(text).toContain('修复构建脚本报错');

    // 无成本时标 N/A，传 by_model_day 时切换为 Model x Day 且上限 30 行
    const manyModelDay = Array.from({ length: 35 }, (_, i) => ({
      day: `2026-05-${String((i % 10) + 1).padStart(2, '0')}`,
      modelKey: `model-${i}`,
      tokens: 1000 * (35 - i),
      input: 800,
      output: 200,
      cache_read: 0,
      cache_write: 0,
      sessions: 1,
      usd: 0,
      cny: 0,
    }));
    const noCostStats = mkStats({
      totals: { ...stats.totals, usd: 0, cny: 0, cost_available: false },
      by_model_day: manyModelDay,
    });
    const md = formatStatsMarkdown(noCostStats);
    expect(md).toContain('# AI Coding Stats');
    expect(md).toContain('- **Cost**: N/A');
    expect(md).toContain('## Model x Day');
    expect(md).not.toContain('## Daily Trend');
    expect(md).toContain('... showing top 30 of 35 rows');
  });

  test('formatScanTable & formatScanMarkdown 对齐中文列与命中预览', () => {
    const scan: ScanResult = {
      ok: true,
      pattern: 'oauth',
      regex: false,
      scanned: 100,
      matched: 5,
      matches: [
        {
          source: 'claude',
          id: 'abc123456789xyz',
          title: '重构OAuth登录流程',
          directory: '/workspace/app',
          project: 'app',
          models_used: 'claude-sonnet-4',
          last_active_at_iso: '2026-05-10T08:00:00.000Z',
          match_count: 3,
          matches: [{ idx: 1, preview: '排查 oauth token | 刷新失败原因' }],
        },
        {
          source: 'opencode',
          id: 'def123',
          title: 'fix api',
          directory: '/workspace/app',
          project: 'app',
          models_used: 'gpt-4.1',
          last_active_at_iso: '2026-05-10T09:00:00.000Z',
          match_count: 1,
          matches: [{ idx: 0, preview: 'add oauth callback' }],
        },
      ],
      notes: [],
    };

    const table = formatScanTable(scan, { truncated: true, shown: 2 });
    const lines = table.split('\n');
    expect(lines[0]).toContain('Scan "oauth": 5 matched / 100 scanned | showing 2');
    // 校验中文标题后 FIRST_HIT_PREVIEW 起始显示宽度一致
    const row1 = lines[3];
    const row2 = lines[4];
    expect(displayWidth(row1.slice(0, row1.indexOf('排查')))).toBe(
      displayWidth(row2.slice(0, row2.indexOf('add'))),
    );

    const md = formatScanMarkdown(scan);
    expect(md).toContain('| SOURCE | ID | TITLE | MATCHES | FIRST_HIT_PREVIEW |');
    expect(md).toContain('排查 oauth token \\| 刷新失败原因');
  });

  test('formatTitleReviewTable & formatTitleReviewJsonl', () => {
    const entries: TitleReviewEntry[] = [
      {
        source: 'kimi',
        id: 'ses_weak_123456789',
        title: 'New Session',
        source_title: 'New Session',
        is_weak: true,
        prompt_count: 4,
        prompts_preview: ['帮我分析这个报错日志'],
        last_active_at_iso: '2026-05-10T08:00:00.000Z',
        project_name: 'demo',
      },
      {
        source: 'opencode',
        id: 'ses_good_123456789',
        title: '优化打包脚本',
        source_title: '优化打包脚本',
        is_weak: false,
        prompt_count: 2,
        prompts_preview: ['reduce bundle size'],
        last_active_at_iso: '2026-05-10T09:00:00.000Z',
        project_name: 'demo',
      },
    ];

    const table = formatTitleReviewTable({ sessions: entries, total: 10 });
    const lines = table.split('\n');
    expect(lines[0]).toContain('WEAK');
    expect(lines[2]).toContain('YES');
    expect(lines[3]).toContain(' - ');
    expect(lines[lines.length - 1]).toBe('Showing 2 of 10 candidates');
    // 中文标题列后 PREVIEW 列对齐
    expect(displayWidth(lines[2].slice(0, lines[2].indexOf('帮我分析')))).toBe(
      displayWidth(lines[3].slice(0, lines[3].indexOf('reduce'))),
    );

    const jsonl = formatTitleReviewJsonl(entries);
    const parsed = jsonl.trim().split('\n').map((l) => JSON.parse(l));
    expect(parsed).toHaveLength(2);
    expect(parsed[0].id).toBe('ses_weak_123456789');
    expect(formatTitleReviewJsonl([])).toBe('');
  });

  test('formatDetailMarkdown 渲染完整文档及 noReasoning / toolsOnly 模式', () => {
    const info = mkSession({
      title: '排查导出异常',
      pricing: { usd: 0.42, cny: 3.02 },
    });
    const messages = [
      {
        info: {
          id: 'm1',
          role: 'user',
          time: { created: 1746865800000 },
        },
        parts: [{ type: 'text', text: '请帮我看下导出脚本为什么空输出' }],
      },
      {
        info: {
          id: 'm2',
          role: 'assistant',
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
          time: { created: 1746865801000, completed: 1746865805000 },
          tokens: { input: 1000, output: 200, cacheRead: 500, total: 1700 },
          tps: { decode: 48.5 },
        },
        parts: [
          { type: 'reasoning', text: '先检查 CLI 参数和文件输出逻辑\n第二步看测试' },
          { type: 'text', text: '我先读取相关文件确认实现。' },
          {
            type: 'tool',
            tool: 'Read',
            state: {
              status: 'completed',
              input: { path: 'src/cli.ts' },
              output: '```ts\nconsole.log("hi");\n```',
              time: { start: 100, end: 350 },
            },
          },
          {
            type: 'tool_use',
            name: 'Bash',
            status: 'error',
            input: { command: 'bun test' },
            error: 'test failed',
          },
        ],
      },
    ];

    const detail = {
      source: 'opencode',
      id: 'ses_detail_1',
      info,
      messages,
      editDiffs: { filesChanged: 2, additions: 30, deletions: 5 },
      timing: { avg_latency_ms: 820, avg_tps: 48.5, avg_prefill_tps: 1200.4 },
      pricing: { usd: 0.42, cny: 3.02 },
      totalMessages: 5,
    };

    const full = formatDetailMarkdown(detail);
    expect(full).toContain('# 排查导出异常');
    expect(full).toContain('- **source**: `opencode` · **id**: `ses_detail_1`');
    expect(full).toContain('- **editDiffs**: 2 files (+30 / -5)');
    expect(full).toContain('- **messages**: 2 / 5');
    expect(full).toContain('## [0] user');
    expect(full).toContain('## [1] assistant');
    expect(full).toContain('anthropic/claude-sonnet-4');
    expect(full).toContain('> **Thinking**:\n> 先检查 CLI 参数和文件输出逻辑\n> 第二步看测试');
    expect(full).toContain('我先读取相关文件确认实现。');
    expect(full).toContain('- **Tool**: `Read` [completed] (250ms)');
    // 内含 ``` 的 output 自动升级为 ```` 围栏
    expect(full).toContain('````\n```ts');
    expect(full).toContain('- **Tool**: `Bash` [error]');
    expect(full).toContain('test failed');

    const noReas = formatDetailMarkdown(detail, { noReasoning: true });
    expect(noReas).not.toContain('**Thinking**');
    expect(noReas).toContain('我先读取相关文件确认实现。');

    const toolsOnly = formatDetailMarkdown(detail, { toolsOnly: true });
    expect(toolsOnly).not.toContain('**Thinking**');
    expect(toolsOnly).not.toContain('请帮我看下导出脚本为什么空输出');
    expect(toolsOnly).not.toContain('我先读取相关文件确认实现。');
    expect(toolsOnly).toContain('- **Tool**: `Read` [completed]');
    expect(toolsOnly).toContain('- **Tool**: `Bash` [error]');
  });

  test('formatDetailMarkdown 支持 maxOutputChars 截断/不截断与 prorated 标记', () => {
    const longOutput = 'X'.repeat(1500);
    const detail = {
      source: 'codex',
      id: 'ses_max_chars',
      info: mkSession({ title: '长输出与摊分测试' }),
      messages: [
        {
          info: {
            id: 'm1',
            role: 'assistant',
            tokens: { input: 5600, output: 599, cacheRead: 13901, total: 20100, prorated: true },
          },
          parts: [
            {
              type: 'tool',
              tool: 'Read',
              state: {
                status: 'completed',
                input: { path: 'big.txt' },
                output: longOutput,
              },
            },
          ],
        },
        {
          info: {
            id: 'm2',
            role: 'assistant',
            tokens: { input: 1000, output: 200, total: 1200, prorated: false },
          },
          parts: [{ type: 'text', text: 'done' }],
        },
      ],
    };

    // 默认按 1200 字符截断，且 prorated=true 展示约等号和 turn avg
    const defaultMd = formatDetailMarkdown(detail);
    expect(defaultMd).toContain('tok≈20.1K (in:5.6K out:599, turn avg)');
    expect(defaultMd).toContain('tok=1.2K (in:1K out:200)');
    expect(defaultMd).toContain('… (truncated)');
    expect(defaultMd).not.toContain(longOutput);

    // 自定义更小的 maxOutputChars=60
    const customMd = formatDetailMarkdown(detail, { maxOutputChars: 60 });
    expect(customMd).toContain('X'.repeat(60));
    expect(customMd).not.toContain('X'.repeat(61));
    expect(customMd).toContain('… (truncated)');

    // maxOutputChars=0 时不截断
    const fullMd = formatDetailMarkdown(detail, { maxOutputChars: 0 });
    expect(fullMd).toContain(longOutput);
    expect(fullMd).not.toContain('… (truncated)');
  });

  test('formatDetailMarkdown 精简 web_search / x_keyword_search 与单行 JSON 工具输出', () => {
    const detail = {
      source: 'grok',
      id: 'ses_search_fmt',
      info: mkSession({ title: '搜索工具展示优化' }),
      messages: [
        {
          info: { id: 'm1', role: 'assistant' },
          parts: [
            {
              type: 'tool',
              tool: 'web_search',
              state: {
                status: 'completed',
                output: JSON.stringify({
                  id: 'ws_0123456789abcdef',
                  status: 'completed',
                  action: {
                    type: 'search',
                    query: 'bun test runner',
                    sources: [
                      { type: 'url', url: 'https://bun.sh/docs/cli/test' },
                      { type: 'url', url: 'https://github.com/oven-sh/bun' },
                    ],
                  },
                }),
              },
            },
            {
              type: 'tool',
              tool: 'web_search',
              state: {
                status: 'completed',
                output: {
                  id: 'ws_open_999',
                  status: 'completed',
                  action: { type: 'open_page', url: 'https://bun.sh/docs' },
                },
              },
            },
            {
              type: 'tool',
              tool: 'x_keyword_search',
              state: {
                status: 'completed',
                input: { variant: 'grok-3', backend: 'x-search' },
                output: {
                  input: JSON.stringify({
                    query: 'ai coding',
                    limit: 10,
                    mode: 'Top',
                    extraDebugFlag: true,
                  }),
                  results: [{ id: 't1', text: 'hello' }],
                },
              },
            },
            {
              type: 'tool',
              tool: 'x_keyword_search',
              state: {
                status: 'completed',
                input: { variant: 'grok-3', query: 'explicit query' },
                output: JSON.stringify({
                  input: JSON.stringify({ query: 'explicit query', limit: 5, mode: 'Latest' }),
                  results: [],
                }),
              },
            },
            {
              type: 'tool',
              tool: 'custom_json_tool',
              state: {
                status: 'completed',
                output: '{"ok":true,"items":[1,2]}',
              },
            },
            {
              type: 'tool',
              tool: 'broken_json_tool',
              state: {
                status: 'completed',
                output: '{not valid json',
              },
            },
          ],
        },
      ],
    };

    const md = formatDetailMarkdown(detail);
    // web_search search 精简，去除 ws_ id 与 {type:'url'}
    expect(md).not.toContain('ws_0123456789abcdef');
    expect(md).not.toContain('"type": "url"');
    expect(md).toContain('"query": "bun test runner"');
    expect(md).toContain('"https://bun.sh/docs/cli/test"');
    expect(md).toContain('"https://github.com/oven-sh/bun"');

    // web_search open_page 精简
    expect(md).toContain('open_page: https://bun.sh/docs [completed]');
    expect(md).not.toContain('ws_open_999');

    // x_keyword_search: 仅含 variant/backend 时省略冗余 Input 块，并解包嵌套转义 input
    expect(md).not.toContain('"backend": "x-search"');
    expect(md).not.toContain('extraDebugFlag');
    expect(md).toContain('"query": "ai coding"');
    expect(md).toContain('"limit": 10');
    expect(md).toContain('"mode": "Top"');

    // x_keyword_search: 含除 variant/backend 外有意义字段时保留 Input 块
    expect(md).toContain('"query": "explicit query"');
    expect(md).toContain('"mode": "Latest"');

    // 其它工具单行 JSON 字符串自动缩进格式化；无效 JSON 原样输出
    expect(md).toContain('```json\n{\n  "ok": true,\n  "items": [\n    1,\n    2\n  ]\n}\n```');
    expect(md).toContain('```\n{not valid json\n```');
  });

  test('formatStatsTable & formatStatsMarkdown 支持 sections 板块裁剪与向后兼容', () => {
    const statsWithModelDay = mkStats({
      by_model_day: [
        {
          day: '2026-05-10',
          modelKey: 'anthropic/claude-sonnet-4',
          tokens: 900_000,
          input: 500_000,
          output: 150_000,
          cache_read: 250_000,
          cache_write: 0,
          sessions: 6,
          usd: 3.15,
          cny: 22.68,
        },
      ],
    });

    // 空 Set 等同未传，全量渲染
    const emptySetMd = formatStatsMarkdown(statsWithModelDay, { sections: new Set<StatsSection>() });
    const defaultMd = formatStatsMarkdown(statsWithModelDay);
    expect(emptySetMd).toBe(defaultMd);
    expect(emptySetMd).toContain('## By Source');
    expect(emptySetMd).toContain('## By Model');
    expect(emptySetMd).toContain('## Model x Day');
    expect(emptySetMd).toContain('## Top Tool Fails');

    // 只选 source
    const onlySource = formatStatsTable(statsWithModelDay, { sections: new Set<StatsSection>(['source']) });
    expect(onlySource).toContain('Window:');
    expect(onlySource).toContain('[By Source]');
    expect(onlySource).not.toContain('[By Model]');
    expect(onlySource).not.toContain('[Model x Day]');
    expect(onlySource).not.toContain('[Daily Trend]');
    expect(onlySource).not.toContain('[Top Tool Fails]');

    // 只选 model (不选 day 时不输出 Model x Day 与 Daily Trend)
    const onlyModel = formatStatsMarkdown(statsWithModelDay, { sections: new Set<StatsSection>(['model']) });
    expect(onlyModel).toContain('# AI Coding Stats');
    expect(onlyModel).toContain('## By Model');
    expect(onlyModel).not.toContain('## By Source');
    expect(onlyModel).not.toContain('## Model x Day');
    expect(onlyModel).not.toContain('## Daily Trend');
    expect(onlyModel).not.toContain('## Top Tool Fails');

    // 只选 day (即便存在 by_model_day，未选 model 时渲染 Daily Trend)
    const onlyDay = formatStatsMarkdown(statsWithModelDay, { sections: new Set<StatsSection>(['day']) });
    expect(onlyDay).toContain('## Daily Trend');
    expect(onlyDay).not.toContain('## Model x Day');
    expect(onlyDay).not.toContain('## By Model');
    expect(onlyDay).not.toContain('## By Source');

    // 同时选 model + day：有 by_model_day 时渲染 Model x Day
    const modelAndDay = formatStatsMarkdown(statsWithModelDay, { sections: new Set<StatsSection>(['model', 'day']) });
    expect(modelAndDay).toContain('## By Model');
    expect(modelAndDay).toContain('## Model x Day');
    expect(modelAndDay).not.toContain('## Daily Trend');
    expect(modelAndDay).not.toContain('## By Source');

    // 同时选 model + day 但无 by_model_day 时回退 Daily Trend
    const statsNoModelDay = mkStats({ by_model_day: [] });
    const modelAndDayFallback = formatStatsMarkdown(statsNoModelDay, { sections: new Set<StatsSection>(['model', 'day']) });
    expect(modelAndDayFallback).toContain('## By Model');
    expect(modelAndDayFallback).toContain('## Daily Trend');
    expect(modelAndDayFallback).not.toContain('## Model x Day');

    // 只选 fails
    const onlyFails = formatStatsTable(statsWithModelDay, { sections: new Set<StatsSection>(['fails']) });
    expect(onlyFails).toContain('[Top Tool Fails]');
    expect(onlyFails).not.toContain('[By Source]');
    expect(onlyFails).not.toContain('[By Model]');
  });
});
