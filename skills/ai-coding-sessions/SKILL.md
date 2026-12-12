---
name: ai-coding-sessions
description: "本地 AI Coding Sessions 全局查询、轨迹分析与导出（list/detail/trace/handoff/prompts/texts/skill-reads/tool-errors/stats/sync/set-title）。仅管原始会话与本地统计；跨 session 聚合看板用 token-stats，套餐额度监控与倍率反推用 plan-usage，单价与汇率表用 ai-model-pricing。"
metadata:
  version: 2.0.0
---

# AI Coding Sessions

多数据源 AI 编程会话聚合：**统一协议 + SQLite 缓存 + 全局 CLI**（只读聚合本地落盘数据；无云、无账号）。
默认直接用全局命令 `ai-coding-sessions`（任意 cwd 可用）；若环境 PATH 缺 `~/.bun/bin`，回落 `bun ~/fetch-av-cover/packages/ai-coding-sessions/src/store/cli.ts <cmd>`。
缓存默认：`~/data/ai-coding-sessions.sqlite` + `.meta.json`（`AI_CODING_SESSIONS_DB` / `_META` 覆盖）。

## 按任务加载（显式路由）

| 你要做什么 | 必读参考 |
|---|---|
| 查完整 CLI 参数、L0→L1→L2 读链路、自识别当前会话、裸查 SQLite 口径 | [references/cli.md](./references/cli.md) |
| 跑 `skill-reads` / `texts` 批量物化与历史审计（含 `agent-tip-card` 配方） | [references/audit-recipes.md](./references/audit-recipes.md) |
| 适配新 source、查各家本地路径与字段差异 | [references/sources.md](./references/sources.md) · [references/workbuddy-internals.md](./references/workbuddy-internals.md) · [references/other-agents.md](./references/other-agents.md) |
| 改包源码、查库 API 导出、宿主 monorepo 集成与 `pi-timing` 软链 | [references/architecture.md](./references/architecture.md) |
| 排查报错、限流、解析或缓存异常 | [references/troubleshooting.md](./references/troubleshooting.md) |

## 高频 CLI 速查

默认 **JSON stdout**（日志走 stderr，sqlite 开关库 banner 默认静默；`--verbose` 打开）。支持 `--flag val` 空格传参、位置参数、URL/`?source=` 与 ≥6 位短前缀；`--days=0/1` 均指本地当天。

| 命令 | 源 | 用途 |
|---|---|---|
| `list` | `cache (--live)` | 列表（`--live` · `--fresh` · `--parent=` · `--roots` · `--cwd=` · `--status=` · `--grep=` · `--id=` · `--untitled` · `--model=` · `--format=table\|md`） |
| `children` | `cache (--live)` | 子 session（`<parentId>` / `--id=`） |
| `resolve` | `cache` | 解析 `latest` / id / ≥6 位前缀 / URL(`?source=`) / path / 标题（歧义 exit 2） |
| `trace` / `timeline` | `live` | 轨迹骨架（默认无 I/O；`--turns=` · `--after-msg=` · `--io` · `--tool=` · `--format=md --out=`） |
| `detail` | `live` | 详情 live + 体量控制（`--view=l1` / `--l1` · `--turns=` · `--after-msg=` · `--tool-display=condensed\|verbose` · `--msg=` · `--tools-only` · `--no-reasoning` · `--max-output-chars=` · `--format=md --out=`） |
| `handoff` / `resume-summary` | `live` | 跨 agent 续作摘要（inert + L0 turns 索引 + 最近 2 轮 L1 condensed；`--recent-turns=` · `--tool-display=` · `--text-preview=`） |
| `digest` | `live` | 多 session 日度 digest（默认当天 roots-only；`--format=md` 按 project 分组，可 append memory） |
| `tool-errors` / `failures` | `live` | 单 session 失败（`--status=hard`）/ 跨 source API 异常与工具失败汇总 |
| `prompts` | `cache` | 缓存 user prompts（`<ref>` / URL / `--id=a,b` / 窗口过滤；默认每条截断 300，`--truncate-chars=0` 全量） |
| `set-title` / `title-review` | `cache` | `custom_title` overlay（`--batch` stdin JSONL · `--clear` · OpenCode `--write-source`）/ 标题审查候选（`--weak-only`） |
| `stats` | `cache` | token / 成本 / TPS / tool_fail 聚合（`--cwd=` · `--model=` · `--by=source\|model\|day\|fails` · `--format=table\|md`） |
| `scan` | `cache` | 跨 session prompt 检索（`--grep=` · `--regex` · `--format=table\|md`） |
| `tool-calls` / `skill-reads` / `texts` | `cache (--live)` | 跨 session 物化与导出（`--build` / `--build --out=` 一步到位 · `--live` · `--full`） |
| `sync` / `schema` | `live → cache` / `cache` | 增量同步（`--reconcile` · `--full`）/ 查缓存表结构与口径速查 |

```bash
# 1) 自识别当前会话 & 查最近活动
ai-coding-sessions list --cwd=. --days=0 --status=in-progress --fresh --table
ai-coding-sessions resolve --cwd=. --ref=latest

# 2) 续读最新一轮 / 增量追踪（trace 看骨架 → detail 拉完整内容）
ai-coding-sessions trace "<id>?source=grok" --turns=-1 --io --format=md
ai-coding-sessions detail "<id>?source=grok" --turns=-1 --format=md --max-output-chars=5000
ai-coding-sessions detail "<id>?source=grok" --after-msg=14 --format=md --max-output-chars=0

# 3) L0 → L1 → L2 跨 agent 续作与多维统计
ai-coding-sessions handoff --source=grok --cwd=. --ref=latest --fresh --format=md
ai-coding-sessions detail e2e11111 --view=l1 --turns=-2 --format=md
ai-coding-sessions stats --days=30 --by=source,fails --format=table
ai-coding-sessions sync --days=7 --source=all --reconcile
```

## 不可懒加载的硬口径

- **状态枚举**：`in-progress` | `done` | `error` | `aborted` | `unknown`；`parent_id` 为 fork/subagent 父会话，`spawn_group_id` 为同轮并发组。
- **title overlay 纪律**：展示 `title = custom_title || source_title`，`sync` 不覆盖自定义标题；禁止自行回写各 source 本地库（仅 OpenCode 支持显式 `--write-source`）。
- **cacheRate 口径**：`cacheRead / (input + cacheRead + cacheWrite)`，不含 output。
- **缓存边界**：SQLite 不存 `session.pricing`（只存 `usage_by_model` 供宿主重计价）；`detail/messages` 不进缓存库，始终直读源文件。
- **Coding Plan 额度反推**：需结合 `plan-usage/*.jsonl` 评估 5h/周等效 API Cost 与倍率时，配合宿主 `plan-usage` skill（及其 `quota-reverse-engineering.md`）。
