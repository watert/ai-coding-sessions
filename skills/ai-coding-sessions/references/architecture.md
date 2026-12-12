# AI Coding Sessions · 包架构、库 API 与宿主集成

仅在修改 `packages/ai-coding-sessions` 源码、接入新 source、引用库 API 或排查宿主集成时读取。

## 1. 数据流与包布局

```
本地源 (SQLite / JSONL / wire / grok logs)
  → sources/*   list · convert · detail(live)
  → store/*     sync → sessions + prompts + usage_by_day (+ cli/ 分域命令)
  → core/*      同构 stats + 静态单价表
  → CLI / 宿主 (REST · Web · 计价注入)
```

- `src/core/`：同构协议、静态单价、active duration、列表预览
- `src/sources/`：各 CLI 数据源适配器 + `listSessions` / `getSessionDetail` 聚合入口
- `src/store/`：SQLite schema、sync、queryCached、handoff、L1、trace、CLI 薄入口及 `src/store/cli/` 域模块
- `src/pricing.ts`：`configurePricing` 计价注入钩子
- `skills/ai-coding-sessions/`：本 skill 真身（经 `~/.agents/skills/ai-coding-sessions` 软链全局暴露）

## 2. Source 注册与 pi-timing 扩展

- 支持的 source 列表以 `src/store/schema.ts` 的 `ALL_SOURCES` 为准。
- 新增 source：在 `src/sources/` 实现 `*-code.ts` + `*-source.ts` 并在 `src/sources/index.ts` 与 `schema.ts` 注册；本地路径与适配细节见 [sources.md](./sources.md)。
- 本机目录探测（含未实现 agent 扫描）：`bun skills/ai-coding-sessions/scripts/check-local-agents.ts`（支持 `--format=md` · `--kind=other` · `--all`；pi 行会附带 **pi-timing extension** 检查）。
- **pi-timing extension**（pi source 真 TTFT / 流式时长 → TPS 的数据源，缺了则回退整段 call 时长估算）：

```bash
ln -sf packages/ai-coding-sessions/extensions/pi-timing.ts ~/.pi/agent/extensions/pi-timing.ts
```

## 3. 库 API 摘要与成本钩子

```ts
import {
  initAiCodingStats, listSessions, getSessionDetail,
  syncSessions, queryCached, getSessionPrompts,
  buildTraceSteps, shapeDetailMessages, collectToolErrors,
  formatTraceMarkdown, configurePricing,
  buildHandoff, buildHandoffNextCommands, formatHandoffMarkdown,
  buildL1Rounds, parseTurnSelector, formatL1RoundsMarkdown,
  resolveSessionRef, filterSessionsByCwd, matchesCwd,
  setSessionTitle, isWeakTitle,
  collectSessionFailures, resolveFailureWindow,
} from 'ai-coding-sessions';
```

- 未调用 `configurePricing` 时动态 AUTO 模型计价常为 0；`core` 内置静态表可自接，宿主可注入 `models.dev` + 汇率。
- 缓存默认：`~/data/ai-coding-sessions.sqlite` + `.meta.json`（`AI_CODING_SESSIONS_DB` / `AI_CODING_SESSIONS_META`）。缓存**不固化** `session.pricing`（只存 `usage_by_model` 供宿主重计价）。

## 4. 宿主集成（fetch-av-cover monorepo）

| 能力 | 位置 / 说明 |
|---|---|
| REST `/api/ai-coding/*` | `server-hono` router + `listSessionsCached` / `fillSessionPricing` |
| Web Sessions / TokenStats | `web` 前端 + 宿主 skill `token-stats` |
| Coding Plan 额度反推 | `plan-usage` skill 及 `references/quota-reverse-engineering.md`（结合 `plan-usage/*.jsonl` 反推等效 API Cost 与套餐倍率） |
| 宿主聚合 / 工具 CLI | `server-hono` `ai-coding-stats-cli.ts token-stats` 与 `bun opencode` 子命令（见 [cli.md](./cli.md) 宿主节） |
| 改 title | 首选包 CLI `set-title`（缓存 overlay）；宿主 `PATCH /api/ai-coding/session-title`；OpenCode 源库可用 `--write-source` 或旧 `update-session-title` |
