#!/usr/bin/env bun
/**
 * AI Coding Sessions CLI 薄入口（命令路由分发，业务逻辑在 src/store/cli/ 各域模块）
 *
 * env: AI_CODING_SESSIONS_DB / AI_CODING_SESSIONS_META
 */

import { setSqliteQuiet } from '../lib/sqlite';
import { loadDefaultUserPromptFilterConfig } from './filter-config';
import {
  formatSubcommandHelp,
  isCommand,
  parseArgs,
  type CliArgs,
  type Command,
} from './cli-args';
import { cmdDetail, cmdHandoff, cmdToolErrors, cmdTrace } from './cli/inspect';
import {
  cmdChildren,
  cmdDigest,
  cmdList,
  cmdPrompts,
  cmdResolve,
  cmdScan,
} from './cli/query';
import {
  cmdSkillReads,
  cmdTexts,
  cmdToolCalls,
  runSkillReadsBuild,
  runTextsBuild,
} from './cli/export';
import { cmdFailures, cmdPerf, cmdStats } from './cli/analytics';
import {
  cmdRefs,
  cmdSchema,
  cmdSetTitle,
  cmdSweep,
  cmdSync,
  cmdTitleReview,
} from './cli/admin';

export { runSkillReadsBuild, runTextsBuild };

function usage(cmd?: Command) {
  console.log(formatSubcommandHelp(cmd));
}

/** Agent 常把 stdout+stderr 一起 JSON.parse; CLI 默认关掉 sqlite 开关库 banner */
function applyCliSqliteQuiet(args: CliArgs) {
  if (args.verbose) {
    setSqliteQuiet(false);
    return;
  }
  const v = process.env.AI_CODING_SESSIONS_QUIET;
  if (v === '0' || v === 'false') {
    setSqliteQuiet(false);
    return;
  }
  setSqliteQuiet(true);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  applyCliSqliteQuiet(args);
  if (args.help || args.cmd === 'help') {
    const targetCmd = args.cmd === 'help'
      ? (args.positionals[0] && isCommand(args.positionals[0]) ? args.positionals[0] : undefined)
      : args.cmd;
    usage(targetCmd);
    return;
  }

  // CLI 入口自动发现默认过滤配置（与宿主注入保持同口径）
  loadDefaultUserPromptFilterConfig();

  switch (args.cmd) {
    case 'list':
      await cmdList(args);
      break;
    case 'children':
      await cmdChildren(args);
      break;
    case 'detail':
      await cmdDetail(args);
      break;
    case 'trace':
    case 'timeline':
      await cmdTrace(args);
      break;
    case 'tool-errors':
      await cmdToolErrors(args);
      break;
    case 'failures':
      await cmdFailures(args);
      break;
    case 'handoff':
    case 'resume-summary':
      await cmdHandoff(args);
      break;
    case 'digest':
      await cmdDigest(args);
      break;
    case 'resolve':
      await cmdResolve(args);
      break;
    case 'prompts':
      await cmdPrompts(args);
      break;
    case 'set-title':
      await cmdSetTitle(args);
      break;
    case 'title-review':
      await cmdTitleReview(args);
      break;
    case 'stats':
      await cmdStats(args);
      break;
    case 'scan':
      await cmdScan(args);
      break;
    case 'tool-calls':
      await cmdToolCalls(args);
      break;
    case 'skill-reads':
      await cmdSkillReads(args);
      break;
    case 'texts':
      await cmdTexts(args);
      break;
    case 'perf':
      await cmdPerf(args);
      break;
    case 'refs':
      await cmdRefs(args);
      break;
    case 'schema':
      await cmdSchema(args);
      break;
    case 'sync':
      await cmdSync(args);
      break;
    case 'sweep':
      await cmdSweep(args);
      break;
    default:
      usage();
      process.exitCode = 1;
  }
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
