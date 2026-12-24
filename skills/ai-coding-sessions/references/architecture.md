# AI Coding Sessions · 包架构、库 API 与向上集成

仅在修改本包源码、接入新 source、引用库 API 或排查向上集成时读取。

> **改代码位置**：主开发阵地在 monorepo `~/fetch-av-cover/packages/ai-coding-sessions`（真身 `~/www/codebase/node/fetch-av-cover/packages/ai-coding-sessions`），改完走 `git pub-ai-coding-sessions` subtree 单向推公开仓；`~/github/ai-coding-sessions` 与公开仓 `watert/ai-coding-sessions` 都只是镜像，**不要直接改镜像 clone**。详见 `~/docs/rules/repo-map.md`。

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
- `skills/ai-coding-sessions/`：本 skill 真身（可软链到 agent 的 skills 目录全局暴露）

## 2. Source 注册与 pi-timing 扩展

- 支持的 source 列表以 `src/store/schema.ts` 的 `ALL_SOURCES` 为准。
- 新增 source：在 `src/sources/` 实现 `*-code.ts` + `*-source.ts` 并在 `src/sources/index.ts` 与 `schema.ts` 注册；本地路径与适配细节见 [sources.md](./sources.md)。
- 本机目录探测（含未实现 agent 扫描）：`bun skills/ai-coding-sessions/scripts/check-local-agents.ts`（支持 `--format=md` · `--kind=other` · `--all`；pi 行会附带 **pi-timing extension** 检查）。
- **pi-timing extension**（pi source 真 TTFT / 流式时长 → TPS 的数据源，缺了则回退整段 call 时长估算）：

```bash
ln -sf <pkg>/extensions/pi-timing.ts ~/.pi/agent/extensions/pi-timing.ts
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

## 4. 向上集成（可选，由宿主提供）

- **计价注入**：宿主可用 `configurePricing` 注入 models.dev 实时单价 + 汇率；未注入时动态 AUTO 模型计价为 0。
- **缓存周期**：宿主可在查询前调 `ensureFresh`（对应本包 `?fresh=1`），或定时 `syncSessions`。
- **REST / Web / 其它 CLI**：均属宿主实现，不在本包；改标题首选本包 `set-title`（缓存 overlay），OpenCode 源库写回用 `--write-source`。
