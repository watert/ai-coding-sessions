/**
 * cli-args 单元测试：参数解析、布尔/值 flag、位置参数、时间窗口与帮助输出
 */

import { describe, test, expect } from 'bun:test';
import {
  COMMANDS,
  parseArgs,
  resolveWindow,
  formatGlobalUsage,
  formatSubcommandHelp,
} from './cli-args';

describe('cli-args', () => {
  test('空 argv 返回 cmd=help', () => {
    const args = parseArgs([]);
    expect(args.cmd).toBe('help');
    expect(args.positionals).toEqual([]);
  });

  test('子命令与别名解析', () => {
    expect(parseArgs(['list']).cmd).toBe('list');
    expect(parseArgs(['timeline']).cmd).toBe('trace');
    expect(parseArgs(['resume-summary']).cmd).toBe('handoff');
    expect(() => parseArgs(['not-a-cmd'])).toThrow('unknown command: not-a-cmd; run with --help');
  });

  test('flag-only 兼容模式：--help/-h / --refs-only / --prompts / 默认 sync', () => {
    expect(parseArgs(['--help'])).toMatchObject({ cmd: 'help', help: true });
    expect(parseArgs(['-h'])).toMatchObject({ cmd: 'help', help: true });
    expect(parseArgs(['--refs-only'])).toMatchObject({ cmd: 'refs', refsOnly: true });
    expect(parseArgs(['--prompts=kimi:s1'])).toMatchObject({
      cmd: 'prompts',
      promptsSpec: 'kimi:s1',
    });
    expect(parseArgs(['--prompts', 'kimi:s1'])).toMatchObject({
      cmd: 'prompts',
      promptsSpec: 'kimi:s1',
    });
    expect(parseArgs(['--days=7', '--reconcile'])).toMatchObject({
      cmd: 'sync',
      days: 7,
      reconcile: true,
    });
  });

  test('支持 --flag=val 与 --flag val 空格传参', () => {
    const eqArgs = parseArgs([
      'list',
      '--source=grok',
      '--days=3',
      '--limit=20',
      '--offset=5',
      '--cwd=.',
      '--status=done,error',
      '--search=auth',
      '--format=markdown',
      '--out=out.md',
      '--session_id=ses_1',
      '--msg=m1,m2',
    ]);
    expect(eqArgs).toMatchObject({
      cmd: 'list',
      source: 'grok',
      days: 3,
      limit: 20,
      offset: 5,
      cwd: '.',
      status: 'done,error',
      grep: 'auth',
      format: 'md',
      out: 'out.md',
      id: 'ses_1',
      msgIds: ['m1', 'm2'],
    });

    const spaceArgs = parseArgs([
      'list',
      '--source',
      'kimi',
      '--days',
      '-3',
      '--limit',
      '10',
      '--cwd',
      '/tmp/proj',
      '--grep',
      'bug',
      '--format',
      'table',
      '--output',
      'a.txt',
    ]);
    expect(spaceArgs).toMatchObject({
      cmd: 'list',
      source: 'kimi',
      days: -3,
      limit: 10,
      cwd: '/tmp/proj',
      grep: 'bug',
      format: 'table',
      out: 'a.txt',
    });
  });

  test('空格传参缺值或遇其他 flag 时抛出 requires a value', () => {
    expect(() => parseArgs(['list', '--source'])).toThrow('--source requires a value');
    expect(() => parseArgs(['list', '--limit', '--roots'])).toThrow('--limit requires a value');
    expect(() => parseArgs(['list', '--days', '-h'])).toThrow('--days requires a value');
    expect(() => parseArgs(['list', '--days', 'abc'])).toThrow('--days expects a number');
  });

  test('布尔 flag 支持 =true|false|1|0 及否定翻转', () => {
    const a = parseArgs([
      'detail',
      '--tools-only=false',
      '--no-reasoning=false',
      '--pretty=false',
      '--compact=0',
      '--fresh=1',
      '--batch=true',
      '--sparse=1',
      '--weak-only',
    ]);
    expect(a).toMatchObject({
      cmd: 'detail',
      toolsOnly: false,
      noReasoning: false,
      pretty: false,
      compact: false,
      fresh: true,
      batch: true,
      sparse: true,
      untitledOnly: true,
    });

    const b = parseArgs(['list', '--no-compact=false', '--no-messages=0', '--raw=false', '--table']);
    expect(b).toMatchObject({
      compact: true,
      messages: true,
      pretty: true,
      format: 'table',
    });

    const c = parseArgs(['list', '--table', '--table=false']);
    expect(c.format).toBeUndefined();

    expect(() => parseArgs(['list', '--fresh=maybe'])).toThrow(
      '--fresh expects boolean (true|false|1|0)',
    );
  });

  test('schema --table 与非 schema --table 兼容', () => {
    expect(parseArgs(['schema', '--table', 'sessions']).table).toBe('sessions');
    expect(parseArgs(['schema', '--table=prompts']).table).toBe('prompts');
    expect(() => parseArgs(['schema', '--table'])).toThrow('--table requires a value');

    const listTable = parseArgs(['list', '--table', 'ses_abc']);
    expect(listTable.format).toBe('table');
    expect(listTable.positionals).toEqual(['ses_abc']);
  });

  test('短参数 -h / -v 与位置参数收集', () => {
    const args = parseArgs(['set-title', 'ses_123', '新标题', '--source', 'kimi', '-v']);
    expect(args.cmd).toBe('set-title');
    expect(args.positionals).toEqual(['ses_123', '新标题']);
    expect(args.source).toBe('kimi');
    expect(args.verbose).toBe(true);

    const helpCmd = parseArgs(['help', 'stats', '-h']);
    expect(helpCmd.cmd).toBe('help');
    expect(helpCmd.help).toBe(true);
    expect(helpCmd.positionals).toEqual(['stats']);

    expect(() => parseArgs(['list', '-x'])).toThrow('unknown flag: -x');
  });

  test('resolveWindow 本地日期计算与边界语义', () => {
    // 构造本地时间 2026-12-06 23:30:00，避开 UTC 跨天误差
    const now = new Date(2026, 11, 6, 23, 30, 0);

    expect(resolveWindow({}, now)).toEqual({});
    expect(resolveWindow({ days: 0 }, now)).toEqual({
      startDate: '2026-12-06',
      endDate: '2026-12-06',
    });
    expect(resolveWindow({ days: 1 }, now)).toEqual({
      startDate: '2026-12-06',
      endDate: '2026-12-06',
    });
    expect(resolveWindow({ days: 7 }, now)).toEqual({
      startDate: '2026-11-30',
      endDate: '2026-12-06',
    });
    expect(
      resolveWindow({ days: 3, startDate: '2026-10-01', endDate: '2026-10-05' }, now),
    ).toEqual({
      startDate: '2026-10-01',
      endDate: '2026-10-05',
    });
  });

  test('帮助文案涵盖所有命令与单命令视图', () => {
    const globalText = formatGlobalUsage();
    expect(globalText).toContain('Usage:');
    expect(globalText).toContain('list');
    expect(globalText).toContain('schema');
    expect(formatSubcommandHelp()).toBe(globalText);
    expect(formatSubcommandHelp('help')).toBe(globalText);

    for (const cmd of COMMANDS) {
      const txt = formatSubcommandHelp(cmd);
      expect(txt.length).toBeGreaterThan(20);
      expect(txt).not.toContain('/Users/');
    }
    expect(formatSubcommandHelp('timeline')).toContain('trace');
    expect(formatSubcommandHelp('resume-summary')).toContain('handoff');
  });

  test('L1 detail / handoff 新参数解析与校验', () => {
    expect(parseArgs(['detail', '--view=l1', '--turns=-2', '--tool-display=verbose'])).toMatchObject({
      cmd: 'detail',
      view: 'l1',
      turns: '-2',
      toolDisplay: 'verbose',
    });
    expect(parseArgs(['detail', '--l1', '--turns', '-2'])).toMatchObject({
      cmd: 'detail',
      view: 'l1',
      turns: '-2',
    });
    expect(parseArgs(['detail', '--skeleton', '--turns', '2..5'])).toMatchObject({
      cmd: 'detail',
      view: 'l1',
      turns: '2..5',
    });
    expect(parseArgs(['handoff', '--recent-turns=0', '--tool-display=condensed'])).toMatchObject({
      cmd: 'handoff',
      recentTurns: 0,
      toolDisplay: 'condensed',
    });
    expect(parseArgs(['detail', '--after-msg=0'])).toMatchObject({
      cmd: 'detail',
      afterMsg: 0,
    });
    expect(parseArgs(['trace', '--after-msg', '14', '--turns=-1'])).toMatchObject({
      cmd: 'trace',
      afterMsg: 14,
      turns: '-1',
    });
    expect(() => parseArgs(['detail', '--view=bad'])).toThrow('--view expects full|l1');
    expect(() => parseArgs(['detail', '--tool-display=bad'])).toThrow('--tool-display expects condensed|verbose');
    expect(() => parseArgs(['handoff', '--recent-turns=-1'])).toThrow('--recent-turns expects integer >= 0');
    expect(() => parseArgs(['detail', '--after-msg=-1'])).toThrow('--after-msg expects integer >= 0');
    expect(() => parseArgs(['detail', '--after-msg=1.5'])).toThrow('--after-msg expects integer >= 0');
    expect(() => parseArgs(['trace', '--after-msg=abc'])).toThrow('--after-msg expects a number');

    expect(formatSubcommandHelp('detail')).toContain('--after-msg=N');
    expect(formatSubcommandHelp('detail')).toContain('detail ses_xxx --turns=-1 --format=md');
    expect(formatSubcommandHelp('trace')).toContain('--turns=SPEC');
    expect(formatSubcommandHelp('trace')).toContain('trace ses_xxx --turns=-1 --io --format=md');
    expect(formatSubcommandHelp('stats')).toContain('source,model,day,fails');
  });
});
