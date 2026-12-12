---
name: ai-coding-sessions
description: 查询、分析、导出本地 AI Coding Sessions（opencode / claude / kimi / grok / codex / zcode / workbuddy / cursor / pi / dsh / mmx / qoder / doubao / antigravity）：会话列表/详情、轨迹 trace、handoff 跨 agent 续作摘要、prompts 导出、token/成本/TPS（按模型/按天聚合、模型×日交叉）、subagent 聚合、tool 失败排查、缓存 sync、弱标题/set-title 生成覆盖标题、skill 使用频次盘点 / 审计、会话正文导出（texts）。跨 session Token 看板用 token-stats；单价/models.dev 用 ai-model-pricing。
metadata:
  version: 1.14.1
---

# AI Coding Sessions

多数据源 AI 编程会话：**统一协议 + 库 API + SQLite 缓存 + Agent CLI**。只读聚合本地 CLI 落盘数据（无云、无账号）。

- 包 README：`../../README.md`
- 轨迹设计：[issue #1](https://github.com/watert/ai-coding-sessions/issues/1)
- 跨 agent handoff：[issue #4](https://github.com/watert/ai-coding-sessions/issues/4)
- Claude/Codex 主链 fidelity：[issue #5](https://github.com/watert/ai-coding-sessions/issues/5)
- 参考：[Source](./references/sources.md) · [CLI](./references/cli.md) · [排查](./references/troubleshooting.md) · [其它 agent](./references/other-agents.md) · [WorkBuddy 内部机制](./references/workbuddy-internals.md)

## 触发场景

- 列表 / 详情 / **轨迹 trace** / **handoff 续作摘要** / prompts / stats
- **按模型 / 按天趋势聚合**（`stats --model=` · `--by=model,day`）与裸查 sqlite 口径
- Agent 对话中自识别当前会话（`list --cwd` + `in-progress` + prompts 比对）
- 成本、token、TPS、latency、cache、subagent
- 缓存 sync / reconcile / 脏检
- 弱标题 / Untitled / 生成或改 session title（`set-title`）/ 批量标题审查（`title-review`）
- 新 source 适配或字段不对
- **技能使用频次盘点 / 审计 / skill 命中统计 / 哪个 session 触发了某 skill**（`skill-reads`；详见「审计 / 盘点」段）
- **会话正文语料 / 会话内容进检索索引 / 从对话里翻结论**（`texts`；只取 assistant 可见 text part，排除 reasoning/tool；详见「会话正文语料」段）
- 未实现 agent 本地目录 / 本机有哪些 CLI 落盘数据（check 脚本, **不实现解析**）

## 数据流

```
本地源 (SQLite / JSONL / wire / grok logs)
  → sources/*   list · convert · detail(live)
  → store/*     sync → sessions + prompts + usage_by_day
  → core/*      同构 stats + 静态单价表
  → CLI / 宿主 (REST · Web · 计价注入)
```

## 包布局

```
src/core/       同构协议、静态单价、列表预览
src/sources/    11 source + listSessions / getSessionDetail
src/store/      schema · sync · queryCached · session-trace · CLI
src/pricing.ts  configurePricing 钩子
skills/ai-coding-sessions/   本 skill
```

## Source

`opencode | claude | kimi | grok | codex | zcode | workbuddy | cursor | pi | dsh | mmx | qoder | doubao | antigravity`  
> ⚠️ `dsh`(DeepSeek Harness) 上游处于**开发者预览**, 官方明示会有破坏兼容性的变更(快照 2026-09-15): 路径 / 字段 / 格式代都可能变 —— 解析出问题先看 [references/sources.md](./references/sources.md) 顶部的时效声明。  
本地路径与适配见 [references/sources.md](./references/sources.md)。  
WorkBuddy 时序 / 吞吐 / 日志排查 → [workbuddy-internals.md](./references/workbuddy-internals.md)。  
未实现 agent 目录与落盘形态 → [other-agents.md](./references/other-agents.md)。  
本机探测：`bun skills/ai-coding-sessions/scripts/check-local-agents.ts`（`--format=md` · `--kind=other` · `--all`；pi 行会附带 **pi-timing extension** 检查）。  
**pi-timing extension**（pi source 真 TTFT/流式时长 → TPS 的数据源，缺了则回退整段 call 时长估算）：

```bash
ln -sf packages/ai-coding-sessions/extensions/pi-timing.ts ~/.pi/agent/extensions/pi-timing.ts
```  
新 source：`*-code` + `*-source` → `sources/index.ts` 注册。

## 审计 / 盘点（skill-reads）

**口径**：Skill tool 调用 + read 类工具命中 `skills/<name>/`（含 `SKILL.md` 主文件）。每个 session 级物化为一行 `reads` JSON 列，导出时打平 jsonl。  
**典型场景**：30 天 skill 使用频次、跨 source 命中分布、按 skill / session 反查、回放某次会话实际读了哪几个 skill。

**三阶段语义**：`--build`（物化，**不写文件**）→ 默认 cache-first 导出 → `--live`（跳过物化表直读）。

```bash
# 第一步：物化（增量；已 built 且 last_active 未超过 built_at 的 session 跳过）
bun packages/ai-coding-sessions/src/store/cli.ts skill-reads --build --days=30

# 第二步：导出（默认 cache-first 读物化表打平 jsonl；每行 self-contained 含 source/session_id/skill/path）
bun packages/ai-coding-sessions/src/store/cli.ts skill-reads --days=30 --out=/tmp/skills.jsonl

# 兜底：跳过物化表 live 直读（适合物化错过 / 临时抽样；不写 sqlite skill_reads）
bun packages/ai-coding-sessions/src/store/cli.ts skill-reads --days=30 --live --out=/tmp/skills-live.jsonl

# 强制重建（绕过 built_at 短路；适合新 source extractor 接入后 / 怀疑识别漏数据）
bun packages/ai-coding-sessions/src/store/cli.ts skill-reads --build --days=30 --full
```

- `--build`：live 提取并物化到 sqlite `skill_reads` 表（**增量，不写文件**，必须分两步）
- `--out=PATH`：导出到文件（独立步骤；默认按 `--format=jsonl` 每行一个 event，stdout 直读时同样 jsonl）
- `--live`：跳过物化表，直接 `getSessionDetail` + `extractSkillReads` 兜底导出（**不读写 sqlite `skill_reads`**，适合排查"为什么某 session 没物化到"）
- `--full` / `--force-rebuild`：`--build` 时跳过 `builtAt != null && lastActiveMs <= builtAt` 短路，强制重提窗口内所有 session（参考 sync `--full` 语义）
- `--skill=NAME`：精确匹配（`--skill=vault-ops`）/ 子串模糊（`--skill='ai-%'`，`%` 替换通配语义）
- `--format=json`：包装为 `{ok, count, records: [...]}` 数组（适合直接 pipe 给 `jq` / `python -m json.tool`）；默认 `jsonl` 每行一 record
- `--limit=N`：行数上限（默认 5000）

> ⚠️ `--build --out=` 合在同一行 **不会** 落盘：build 只物化表，写文件请单独再跑导出。常见踩坑见 issue #14。

**JSON stdout**：CLI **默认静默** sqlite 生命周期 banner（`[sqlite:…] 运行时/已关闭`）。Agent 把 stdout+stderr 一起 `JSON.parse` 时不再撕碎。排查连接时加 `--verbose`（或 `AI_CODING_SESSIONS_QUIET=0`）：

```bash
bun packages/ai-coding-sessions/src/store/cli.ts skill-reads --days=30 --format=json | python3 -m json.tool
bun packages/ai-coding-sessions/src/store/cli.ts list --source=kimi --days=1 --limit=1 --verbose
```

## 会话正文语料（texts）

**口径**：会话正文 = **assistant 可见 text part**（默认；`--include-user` 附 user 侧），`reasoning` / `thinking` / tool I/O / snapshot **一律不收** —— tool 输出量级是正文的十倍以上，是纯噪音。session 级物化为一行 `texts` JSON 列（`session_texts` 表）。

**为什么不是 `prompts` 当语料**（roots 窗口实测）：77% 的 user prompt ≤100 字符（"继续"类短指令，脱离 dir/rule/skills 上下文无主语），而 top 1% 的条数占了 58.9% 的字符量（少量大粘贴）；当检索语料既不自足又易被污染。正文侧约 2.5K 字符/session，量级与 posts/知乎同级且语义自足。

**三阶段语义**：`--build`（物化，**不写文件**）→ 默认 cache-first 导出 → `--live`（跳过物化表直读）。

```bash
# 第一步：物化（增量；已 built 且 last_active 未超过 built_at 的 session 跳过）
bun packages/ai-coding-sessions/src/store/cli.ts texts --build --days=90

# 第二步：导出（默认 --per=part；一行一 part，每行自含 session 归因）
bun packages/ai-coding-sessions/src/store/cli.ts texts --days=90 --out=/tmp/texts.jsonl

# 一行一 session（正文拼接 + title/date；--with-prompts 附带 user prompts）→ 语料消费（如 content-search）用这个
bun packages/ai-coding-sessions/src/store/cli.ts texts --days=90 --per=session --with-prompts --out=/tmp/corpus.jsonl

# 兜底：跳过物化表 live 直读（排查"某 session 为什么没物化到"）
bun packages/ai-coding-sessions/src/store/cli.ts texts --days=7 --live --per=session

# 单 part 截断 20K 字符（head/tail 各半）+ 附带 user 侧文本
bun packages/ai-coding-sessions/src/store/cli.ts texts --days=30 --max-chars=20000 --include-user
```

- `--per=part|session`：导出粒度（默认 `part` 一行一 text part；`session` 一行一 session，`text` 字段为正文拼接、附 `date` / `part_count` / `chars`）
- `--max-chars=N`：单 part 字符上限（head/tail 各半 + `…`；0 = 不截断）；导出侧对已物化 parts **幂等重截**，cache-first 与 `--live` 口径一致
- `--include-user`：收录 user role 的 text part（默认只 assistant）
- `--with-prompts`：`--per=session` 时附 `prompts[]`（缓存 prompts 表）
- `--build` 回报 `{built, skipped, empty, total_parts, chars, coverage}`：`empty` = detail 拿到了但确无 text part（仍写 `built_at`，避免每轮重拉）；detail 拉取失败则计入 `skipped` 且不写。`--full` / `--force-rebuild` 绕过 `built_at` 短路
- 与 `skill-reads` / `tool-calls` 同构：live → 物化（增量）→ cache-first 导出，`--build --out=` 合写不落盘（分两步）

## 配方：agent-tip-card 历史审计

想回答「某段时间 agent 到底吐了几张 tip card」时，**卡片输出（texts）与 skill 加载（skill-reads）是两条独立证据，不能互相替代**：

- `skill-reads`：`kind=skill-tool` 是显式 Skill tool 调用；`kind=skill-file` 只是**文件加载候选**（agent 直接 read 了 `skills/<name>/SKILL.md`，pi 走的就是这条）。后者**不能一概当成「没触发」**，它同样说明 skill 内容进了上下文；但也**不等于显式调用**（可能是顺手读文件）。
- `texts`：只有 assistant 正文里真出现卡片才算输出，判定用 `(?m)^> AGENT-TIP: `（行首锚定，避免正文里顺手提到这个词造成假命中）。

```bash
cd packages/ai-coding-sessions
# ① 物化（build 与导出分两步；窗口前后必须一致）
bun src/store/cli.ts skill-reads --build --days=90
bun src/store/cli.ts texts --build --days=90
# ② 导出（texts 用 per=part + 不截断，保留完整卡片与归因）
bun src/store/cli.ts skill-reads --days=90 --skill=agent-tip-card --limit=200000 --out=/tmp/skill-reads.jsonl
bun src/store/cli.ts texts --days=90 --per=part --max-chars=0 --limit=200000 --out=/tmp/texts.jsonl
```

```bash
# ③ 判卡片输出（per=part 一行一 part，直接对 text 字段跑多行正则）
python3 - <<'PY'
import json, re
CARD = re.compile(r'(?m)^> AGENT-TIP: ')
COMPACT = re.compile(r'^(?:This session is being continued|\[Context Compacted\])')
total = 0
sessions = set()
for line in open('/tmp/texts.jsonl', encoding='utf-8'):
    r = json.loads(line)
    if COMPACT.match(r['text'].lstrip()): continue   # compact 续写摘要是模型自己的总结, 不是卡片
    count = len(CARD.findall(r['text']))             # 一个 text part 也可能含多张卡
    if count:
        total += count
        sessions.add(r['session_id'])
print(total, len(sessions))
PY
```

- **输出不反推触发**：卡片只证明 assistant 输出了该标记，也可能来自格式仿写或用户手写 prompt；skill-tool / skill-file 与卡片标记分别报告，不用一方推算另一方。统计 `skill-file` 时只看 `/SKILL.md` 主文件并按 `source + session_id + turn` 去重，references 重读不算多次加载。
- **识别器更新后必须 `--build --full`**：`skill_reads` / `session_texts` 都按 `built_at` 做增量短路，改 extractor（如给 grok 补 `target_file`）后老行不会自动重算，窗口内需 `skill-reads --build --days=N --full`（`texts` 同理）。
- **覆盖盲区**（结论要带上这些限定）：导出只从**缓存窗口内** session 取行（`--days/--source` 与 build 不一致即漏）；`--limit` 默认 5000 行**静默截断**（`--format=json` 看 `truncated`）；detail 拉取失败计 `skipped` 且不写行；grok 上游已剥离 compact 续写摘要、其它 source 未剥离的需按上面 `COMPACT` 自行排除；`texts` 只取 assistant 可见 text part，卡片若走 tool 输出/备注形态则不在此口径内。

## 数据模型要点

- 列表：`id`, `title`, `source`, `parent_id`, `spawn_group_id`, `total_*`, `avg_tps`, `avg_latency_ms`, `session_status`, `thinking_effort`, `usage_by_model`, `usage_by_day`, `editDiffs`, `usage_source`, `usage_is_incomplete`, `cost_is_partial`, `insert_count`, `queued_count`, `interrupt_count` …
- 运行中插入（`userParts.origin` / `prompts.origin`）：`insert` 不打断当前轮插话 · `queued` 等本轮结束再送 · `interrupt` 先打断再重说。pi 无显式 flag（tool 循环推断 insert）；kimi 用 `prompt.steered` / `injection.interruption`；grok 用 while-working 前缀 / `prior_turn_interrupt=mid_turn_abort`；dsh 用 inbox `next-step` / `next-turn`（turn 开着时）；mmx 同 `turn_id` 出现第 2 条及以后 user
- `parent_id`：fork/subagent 父会话；`spawn_group_id`：同轮并发 subagent 组
- 状态：`in-progress` | `done` | `error` | `aborted` | `unknown`
- 详情 live：`info` + `messages` + `editDiffs` + 可选 `pricing`
- **cacheRate**（TokenStats）：`cacheRead / (input + cacheRead + cacheWrite)`，不含 output。helper：`cacheHitRate()`
- 缓存：**不存** `session.pricing`（存 `usage_by_model`，宿主可重计价）；detail/messages 不进 SQLite
- **title overlay**：`title` = `custom_title || source_title`。`custom_title` 是缓存标注（Agent `set-title`），**sync 不覆盖**。列表/详情/resolve 都走 overlay。勿回写各 source 本地库（OpenCode 可用 `--write-source`）

## CLI（Agent 优先 JSON stdout）

```bash
# 包根或 monorepo 路径
bun src/store/cli.ts <cmd> …
# monorepo:
bun packages/ai-coding-sessions/src/store/cli.ts <cmd> …
```

| 命令 | 源 | 用途 |
|------|----|------|
| `list` | `cache (--live)` | 缓存列表（`--live` · `--fresh` · `--parent=` · `--roots` · **`--cwd=`** · **`--status=`** · **`--grep=`** · **`--id=`** · `--untitled` · **`--model=`** · `--format=table\|md`） |
| `children` | `cache (--live)` | 子 session（支持位置参数 `<parentId>`） |
| `trace` / `timeline` | `live` | **轨迹骨架**（支持 `<ref>` / URL / 短前缀；默认无 tool I/O；`--turns=` · `--after-msg=` · `--format=md --out=`） |
| `tool-errors` | `live` | 单 session soft/hard 工具失败（支持 `<ref>` / URL / 短前缀） |
| `failures` | `live` | **跨 source 失败汇总**（全 14 源 API 异常 + Tool fail；`--days=`/`--start=`/`--end=`/`--source=`） |
| `handoff` / `resume-summary` | `live` | **跨 agent 续作摘要**（inert + L0 turns 索引 + 最近 2 轮 L1 condensed 骨架；支持位置参数 / URL / `--ref=` / `--cwd=` / `--fresh` / `--recent-turns=` / `--tool-display=`） |
| `digest` | `live` | **多 session 日度 digest**（roots → handoff 聚合；默认当天 roots-only；`--format=md` 按 project 分组，可 append memory） |
| `resolve` | `cache` | 解析 `latest` / id / ≥6 位前缀 / URL(`?source=`) / path / 标题（歧义 exit 2） |
| `detail` | `live` | 详情 live + 体量控制 + `timing`（支持 `<ref>` / URL / 短前缀；**`--view=l1` / `--l1` / `--turns=` / `--after-msg=` / `--tool-display=condensed\|verbose`** · `--msg=` · `--tools-only` · `--no-reasoning` · `--max-output-chars=` · `--format=md --out=`） |
| `prompts` | `cache` | 缓存 user prompts（单条 `<ref>` / `--id` / URL；批量 `--id=a,b` / 窗口过滤；`--jsonl` / `--out=`；默认每条截断 300 字符，`--truncate-chars=0` 全量原文） |
| `set-title` | `cache` | 缓存 `custom_title`（`<ref> <title>` · `--batch` stdin JSONL 批量 · `--clear` · OpenCode `--write-source`） |
| `title-review` | `cache` | 标题审查候选：`title` + prompt count + truncated prompts（**`--weak-only`** · `--cwd=` · `--jsonl` · `--format=table` · `--out=`） |
| `stats` | `cache` | **多维度聚合**：`by_model` / `tokensByDay` / `costByDay` / `split`(root vs subagent) / `tool_fail` / `quality`；**`--cwd=`** · **`--model=`** · **`--by=source\|model\|day\|fails`** · `--format=table\|md` |
| `scan` | `cache` | **跨 session prompt 检索**（缓存 prompts 表 + SQL 预筛；`--grep=` · `--regex` · `--days=` · `--format=table\|md`） |
| `tool-calls` | `cache (--live)` | **跨 session tool call 导出 jsonl**（支持 `--id=` · `--fresh` · **`--build --out=` 一步到位** · `--live` · `--tool=` · `--status=` · `--min-dur=` · `--sort=dur`） |
| `skill-reads` | `cache (--live)` | **skill 使用频次盘点**（`--id=` · `--build` 物化 / `--build --out=` 一步到位 / 默认 cache 导出 / `--live` / `--full` / `--skill=`） |
| `texts` | `cache (--live)` | **会话正文导出**（assistant 可见 text part，排除 reasoning/tool；`--id=` · `--build` · `--build --out=` / `--per=part\|session` / `--max-chars=` / `--include-user` / `--with-prompts` / `--live`） |
| `sync` | `live → cache` | 增量同步（`--reconcile` · `--full`；空参默认 help） |
| `refs` | `live` | listRefs |
| `schema` | `cache` | 缓存表结构 + 口径速查（`--table=` 单表；裸查 sqlite 前先看） |

**按模型 / 趋势聚合与按板块裁剪**（先看 `stats`，别急着裸查 sqlite；口径与直查姿势见 [CLI](./references/cli.md)）：

```bash
bun src/store/cli.ts stats --source=all --days=7                       # 全量板块：bySource + by_model + tokensByDay/costByDay + split + tool_fail
bun src/store/cli.ts stats --days=14 --model=deepseek-flash            # 只看某模型（大小写不敏感子串; 收窄 session 与模型维度）
bun src/store/cli.ts stats --days=14 --by=source,fails --format=md     # --by=source|model|day|fails 按板块裁剪 table/md 输出
bun src/store/cli.ts stats --days=14 --model=deepseek --by=model,day   # 兼容 --by=model,day：同时输出 Model / Daily 与 Model × Day 交叉表
```

**识别当前会话**（Agent 在对话中定位"我"是哪条 session；**标题不可信**——各 agent 标题生成机制不同，主要靠 prompts 识别）：

```bash
bun src/store/cli.ts list --cwd=. --days=0 --status=in-progress --table   # --days=0/1 为本地当天; 支持空格参数
bun src/store/cli.ts list --cwd=. --days=0 --fresh --compact              # --fresh 先跑轻量增量脏检
bun src/store/cli.ts resolve --cwd=. --ref=latest                         # 多数场景: 最近活跃一条就是当前会话
bun src/store/cli.ts prompts <id_or_url>                                  # 省略 --source, 支持 URL(?source=) 与 >=6位短前缀
```

- 判定顺序：`--cwd=` 圈定项目 → `--status=in-progress` + `last_active_at_iso` 最新 → `prompts` 首条预览比对（当前会话的首条 prompt 就是你正在处理的请求）
- 缓存可能滞后于本轮对话，直接给读命令加 **`--fresh`**（或先 `sync --days=1`）
- `--days=0` 与 `--days=1` 均表示本地时区当天（不传 `--days/--start/--end` 为全量）；参数支持 `--flag=val` 与 `--flag val` 空格传参，布尔 flag 支持 `=false`
- 不要用 `title-review` 做自识别：它排除已有 `custom_title` 的 session，恰好会漏掉当前会话

**轨迹推荐**（#1）：

```bash
bun src/store/cli.ts list --source=kimi --days=3 --roots --limit=20
bun src/store/cli.ts children --source=kimi --id=<parent>
bun src/store/cli.ts trace --source=kimi --id=<id>
bun src/store/cli.ts tool-errors --source=kimi --id=<id> --status=hard
bun src/store/cli.ts failures --days=7                  # 跨 source 失败汇总 (JSON)
bun src/store/cli.ts failures --source=grok --days=3 --format=md --out=failures.md
bun src/store/cli.ts trace --source=kimi --id=<id> --io --tool=Bash --max-steps=30
bun src/store/cli.ts trace --source=kimi --id=<id> --out=trace.md
bun src/store/cli.ts detail --source=kimi --id=<id> --tools-only --max-output-chars=500
bun src/store/cli.ts scan --grep='kimi -p' --days=90                      # prompt 侧 CLI 入口归因 (cache-first)
bun src/store/cli.ts tool-calls --build --days=90                          # tool call 物化 (增量)
bun src/store/cli.ts tool-calls --days=90 --out=tc.jsonl                   # 导出 jsonl (0.1s 级) → grep/jq/python
bun src/store/cli.ts tool-calls --days=14 --tool=Bash | grep 'grok -m'     # 管道直查
bun src/store/cli.ts tool-calls --days=30 --sort=dur | head -20            # 最慢 tool call (dur_ms 降序)
bun src/store/cli.ts tool-calls --days=12 --min-dur=30000 --out=slow.jsonl # 只导 >=30s 的行
bun src/store/cli.ts sync --days=7 --source=all --reconcile
```

**跨 agent handoff 与 L0→L1→L2 读链路**（#4）：

续作摘要（inert）现由 **L0 薄目录 + 尾部 L1 确定性骨架** 组成：
- `handoff` 默认在 `recent_rounds` 中内联最近 **2 轮** L1 骨架（默认 `condensed` 模式：完整保留 user/assistant 正文，连续工具调用折成 Grok TUI verb-count 一行，剥离 thinking 与正常 tool output；`--recent-turns=0` 退回纯 L0）。
- `turns[]` 每行自带 `assistant_preview`、`hard_error_count` 与 `i_start..i_end` 指针；`next_commands` 按 **L0 → L1（`detail --view=l1 --turns=...`）→ L2（`detail --msg=` / `detail --from/--to` / `tool-errors --io`）** 分层展开。
- 默认 cap：`goal`/`last_user_request` **500**、`last_assistant_action` **3000**；`files_touched` 30、`work_done` 12 条、user turns 最近 3 轮。`--text-preview=N` 覆盖两者（`0` = 不截断）。

```bash
bun src/store/cli.ts list --cwd=. --days=7 --roots --limit=20
bun src/store/cli.ts resolve --source=grok --cwd=. --ref=latest
bun src/store/cli.ts handoff --source=grok --cwd=. --ref=latest --format=md
bun src/store/cli.ts handoff --source=kimi --id=<id> --recent-turns=0                 # 纯 L0 目录
bun src/store/cli.ts trace <ref> --turns=-1 --io --format=md                          # 续读最新一轮轨迹（含 tool I/O 预览）
bun src/store/cli.ts detail <ref> --turns=-1 --format=md                              # 续读最新一轮完整正文与工具输出
bun src/store/cli.ts detail <ref> --after-msg=N --format=md                           # 增量续读 msg index > N；加 --max-output-chars=0 不截断
bun src/store/cli.ts detail --source=kimi --id=<id> --view=l1 --turns=-3 --format=md # L1 最近 3 轮 (condensed)
bun src/store/cli.ts detail --source=kimi --id=<id> --l1 --tool-display=verbose      # L1 逐条工具参数 (大写入折叠)
bun src/store/cli.ts detail --source=kimi --id=<id> --msg=<msgId>                    # L2 按 msg id 单条展开
bun src/store/cli.ts detail --source=kimi --id=<id> --from=N --to=M --no-reasoning   # L2 整轮原始 I/O
```

- 续读最新一轮 / 增量追踪推荐：`trace <ref> --turns=-1 --io --format=md` 先看最新一轮步骤骨架，再用 `detail <ref> --turns=-1 --format=md` 或 `detail <ref> --after-msg=N --format=md` 拉新增消息（`--max-output-chars=0` 表示 Markdown 导出不截断 tool I/O 与长文本）。

**日度 digest**（自动化 memory 整理原料；机械聚合、零 LLM）：

```bash
bun src/store/cli.ts digest                          # 今日 roots digest (JSON)
bun src/store/cli.ts digest --days=7 --limit=30 --source=all
bun src/store/cli.ts digest --cwd=. --format=md --out=digest.md   # 按 project 分组, 可直接 append memory
```

- 默认窗口 = 当天、roots-only（`--parent=` 时取其 children）、`--limit` 默认 20
- 逐 session live detail + handoff 聚合；空 session / detail 缺失自动 skip（输出 `skipped` 计数）
- digest 的 preview cap 比 handoff 更紧凑（user 300 / assistant 1200），`--text-preview=N` 覆盖

**改标题**（读 prompts → 生成 → 写缓存 overlay）：

```bash
bun src/store/cli.ts list --untitled --days=7 --roots --table    # 机械弱标题
bun src/store/cli.ts title-review --weak-only --days=7 --roots --jsonl --out=/tmp/cand.jsonl
bun src/store/cli.ts prompts <id_or_url_or_prefix>
bun src/store/cli.ts prompts --source=kimi --id=<id1>,<id2>       # 同 source 批量 (逗号分隔)
bun src/store/cli.ts prompts --source=kimi --days=7 --roots --limit=20   # 窗口批量 (默认 7 天; --jsonl 每行一个 session)
bun src/store/cli.ts set-title <id_or_url> "知乎爬虫评审"
bun src/store/cli.ts set-title --batch < /tmp/titles.jsonl        # stdin JSONL {"source"?:,"id":,"title":} 批量更新
bun src/store/cli.ts set-title --source=opencode --id=ses_xxx --title="..." --write-source
```

- **机械弱标题**（`isWeakTitle`，`list --untitled` / `title-review --weak-only` 过滤）：空 / `Untitled` / `New Session` / `New session - <ISO>` 前缀
- **Agent 审查**（`title-review`）：非弱标题也可疑——源自动标题可能是整段 prompt、英文占位、词不达意。候选输出 `title + prompt_count + prompts_preview`（默认前 3 条 × 300 字符，`--prompt-count=` / `--prompt-chars=` 可调；`--weak-only` 只看机械弱标题；`--cwd=` 按项目过滤；`--jsonl` / `--out=` 直出），由 Agent 依据 prompts 判断是否重写
- `prompts` 默认每条截断 300 字符（`--truncate-chars=` 可调，`0` = 全量原文）；标题生成用途够用，逐字核对时才关
- 一次最多改约 5 条（或用 `--batch`）。标题短、可检索，不要整段 prompt。

标志速查：`--cwd=` · `--ref=` · `--id=` · `--status=` · `--grep=`/`--search=` · `--by=source|model|day|fails` · `--untitled`/`--weak-only` · `--title=` · `--batch` · `--clear` · `--write-source` · `--fresh` · `--sparse` · `--table` · `--pretty` · `--prompt-count=` · `--prompt-chars=` · `--include-empty` · `--truncate-chars=` · `--view=full|l1` · `--l1` · `--skeleton` · `--turns=` · `--after-msg=` · `--tool-display=condensed|verbose` · `--recent-turns=` · `--text-preview=` · `--max-files=` · `--max-work-items=` · `--max-user-turns=` · `--msg=` · `--io` · `--reasoning` · `--tools-only` · `--no-reasoning` · `--max-output-chars=` · `--from=`/`--to=` · `--tool=` · `--jsonl` · `--format=json|jsonl|md|table` · `--out=` · `--with-children` · `--raw` · `--verbose`  
完整说明 → [references/cli.md](./references/cli.md)

## 库 API 摘要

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

缓存默认：`~/data/ai-coding-sessions.sqlite` + `.meta.json`（`AI_CODING_SESSIONS_DB` / `_META`）。

## 成本

- 未 `configurePricing` 时动态 AUTO 常为 0；`core` 有静态表可自接
- 宿主可注入 models.dev + 汇率；缓存不固化 pricing

## 宿主集成（可选 monorepo）

本 skill **以包为准**。若在 fetch-av-cover 等宿主中：

| 能力 | 位置 |
|------|------|
| REST `/api/ai-coding/*` | 宿主 router + `listSessionsCached` / `fillSessionPricing` |
| Web Sessions / TokenStats | 宿主前端 + **token-stats** skill |
| 周报导出 / tool-errors / prompt-perf | 宿主 `opencode` CLI（见 [cli.md 宿主节](./references/cli.md)） |
| 改 title | 包 CLI `set-title`（缓存 overlay）；宿主 `PATCH /api/ai-coding/session-title`；OpenCode 源库用 `--write-source` 或旧 `update-session-title` |

跨 session 看板 → **token-stats**；单价表 → **ai-model-pricing**。
