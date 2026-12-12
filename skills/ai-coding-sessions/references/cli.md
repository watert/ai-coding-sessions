# AI Coding Sessions · CLI

- [全局与包内 CLI](#全局与包内-cli) · [Agent 轨迹](#agent-轨迹) · [识别当前会话](#识别当前会话agent-自定位) · [跨 agent handoff 与 L0→L1→L2 读链路](#跨-agent-handoff-与-l0l1l2-读链路4)
- [多 session digest](#多-session-digest自动化-memory-整理) · [按模型 / 趋势分析（stats）](#按模型--趋势分析stats) · [会话正文导出（texts）](#会话正文导出texts) · [tool call 导出与耗时](#tool-call-导出与耗时tool-calls)
- [直查 sqlite](#直查-sqlitecli-聚合不够用时) · [同步与改标题](#同步) · [宿主 monorepo CLI](#宿主-monorepo-cli可选不在本包)

## 全局与包内 CLI

```bash
# 全局命令（bun link 后任意 cwd 可用，推荐）
ai-coding-sessions <command> [options]

# 兜底 / 包内开发路径
bun ~/fetch-av-cover/packages/ai-coding-sessions/src/store/cli.ts <command> [options]
bun src/store/cli.ts <command> [options]
```

| 命令 | 源 | 用途 |
|------|----|------|
| `list` | `cache (--live)` | 列表（cache 默认；`--live`；`--fresh`；`--parent=` / `--roots` / **`--cwd=`** / **`--status=`** / **`--grep=`** / **`--id=`** / **`--model=`** / `--format=table\|md`） |
| `children` | `cache (--live)` | 子 session（支持 `<parentId>`；`list --parent=<id>`） |
| `trace` / `timeline` | `live` | **轨迹骨架**（支持 `<ref>` / URL / 短前缀；turn + soft-fail + lag/prefill；默认无 tool I/O；`--turns=` / `--after-msg=` / `--io` / `--format=md` / `--out=`） |
| `tool-errors` | `live` | 单 session soft/hard 工具失败（支持 `<ref>` / URL / 短前缀；`--status=hard` / `--tool=` / `--out=`） |
| `failures` | `live` | 跨 source API 异常与工具失败汇总（`--days=` / `--start=` / `--end=` / `--source=`） |
| `handoff` / `resume-summary` | `live` | **跨 agent 续作摘要**（inert + L0 turns 索引 + 最近 2 轮 L1 condensed 骨架；支持 `--recent-turns=` / `--tool-display=`） |
| `digest` | `live` | **多 session 日度 digest**（roots → handoff 聚合；默认当天 roots-only；`--format=md` 按 project 分组，可 append memory） |
| `resolve` | `cache` | 解析 session 引用：`latest` \| id \| ≥6 位前缀 \| URL(`?source=`) \| path \| 标题子串（歧义 exit 2） |
| `detail` | `live` | 详情 live（支持 `<ref>` / URL / 短前缀；**`--view=l1` / `--l1` / `--turns=` / `--after-msg=` / `--tool-display=`** / `--tools-only` / `--max-output-chars=`（`0` 不截断）/ `--from`/`--to` / `--msg=` / `--no-reasoning` / `--with-children` / **`--format=md --out=`**） |
| `prompts` | `cache` | 缓存 user prompts（单条 `<ref>` / `--id` / URL；批量 `--id=a,b` / 窗口过滤；`--jsonl` / `--out=`；默认每条截断 300 字符，`--truncate-chars=0` 全量） |
| `set-title` | `cache` | 缓存 `custom_title` overlay（`<ref> <title>` · `--batch` stdin JSONL · `--clear`；OpenCode `--write-source`） |
| `title-review` | `cache` | **标题审查候选**：`title` + prompt count + truncated prompts（**`--weak-only`** · `--cwd=` · `--jsonl` · `--format=table` · `--out=`） |
| `stats` | `cache` | **多维度聚合**：`bySource` / `by_model` / `tokensByDay` / `costByDay` / root-vs-subagent split / `tool_fail`；**`--cwd=`** · **`--model=`** · **`--by=source\|model\|day\|fails`** · `--format=table\|md` |
| `sync` | `live → cache` | 增量同步缓存（`--reconcile` / `--full`；空参默认 help） |
| `scan` | `cache` | **跨 session prompt 检索**（`--grep=` · `--regex` · `--format=table\|md`；缓存 prompts 表 + SQL 预筛） |
| `tool-calls` | `cache (--live)` | **跨 session tool call 导出 jsonl**（`--id=` · `--fresh` · **`--build --out=` 一步到位** / `--live` / `--tool=` / `--status=` / `--min-dur=` / `--sort=dur`） |
| `skill-reads` | `cache (--live)` | **skill 使用轨迹**（`--id=` · `--build` / `--build --out=` / `--live` / `--skill=`） |
| `texts` | `cache (--live)` | **会话正文导出**（`--id=` · `--build` / `--build --out=` / `--per=part\|session` / `--max-chars=` / `--include-user` / `--with-prompts` / `--live`） |
| `perf` | `live` | 压测 `list` / `detail` / 提取链路耗时 |
| `refs` | `live` | listRefs（无 convert/write） |
| `schema` | `cache` | **缓存表结构 + 口径速查**（`--table=` 单表；裸查 sqlite 前的第一站） |
| `help [cmd]` | — | 全局帮助或单子命令帮助 |

默认 stdout **JSON**（`--raw` 单行；`--sparse` 省略 null；`--format=table` / `--table` 终端对齐表格；`--format=md --out=x.md` 落盘；参数支持 `--flag=val` 与 `--flag val` 空格传参）。日志走 **stderr**。sqlite 开关库 banner **默认静默**（`--verbose` / `AI_CODING_SESSIONS_QUIET=0` 打开）。

### Agent 轨迹

```bash
bun src/store/cli.ts list --source=all --days=3 --roots --limit=20
bun src/store/cli.ts children --source=kimi --id=<parent>
bun src/store/cli.ts trace --source=kimi --id=<id>
bun src/store/cli.ts tool-errors --source=kimi --id=<id> --status=hard
bun src/store/cli.ts trace --source=kimi --id=<id> --io --from=0 --to=12
bun src/store/cli.ts trace --source=kimi --id=<id> --format=md --out=/tmp/trace.md
bun src/store/cli.ts detail --source=kimi --id=<id> --tools-only --max-output-chars=500
```

设计：[issue #1](https://github.com/watert/ai-coding-sessions/issues/1)

### 识别当前会话（Agent 自定位）

标题不可信（各 agent 标题生成机制不同），主要靠 prompts 识别。判定顺序：`--cwd=` 圈定项目 → `session_status=="in-progress"` + `last_active_at_iso` 最新 → `prompts` 首条预览比对确认。

```bash
bun src/store/cli.ts list --cwd=. --days=0 --status=in-progress --table
bun src/store/cli.ts list --cwd=. --days=0 --fresh --compact
bun src/store/cli.ts resolve --cwd=. --ref=latest                 # 多数场景: 最近活跃即当前会话
bun src/store/cli.ts prompts <id_or_url_or_prefix>                # 省略 --source, 默认截断 300
```

- `list` 支持 `--status=`、`--grep=`、`--id=`、`--format=table`；`--days=0` 与 `--days=1` 均为本地当天
- 拿不准缓存新鲜度直接加 `--fresh`（跑轻量增量脏检，无需手动拆成 `sync && ...`）
- 勿用 `title-review` 自识别：它排除 `custom_title` session, 恰好漏当前会话

### 跨 agent handoff 与 L0→L1→L2 读链路（#4）

把「在 Claude/Codex/Kimi/Grok 里做到一半的活」接到**新 agent** 时用。`handoff` 现默认内联最近 **2 轮** `condensed` L1 骨架（完整正文 + 折叠工具突发 + 每轮 `artifacts`），配合 L0 `turns[]` 索引，多数场景一跳即可续作。

| 要什么 | 用什么 |
|--------|--------|
| L0 目录 + 最近 2 轮 L1 骨架 | **`handoff`**（`--recent-turns=0` 仅 L0） |
| 任意轮次完整正文 + condensed 工具突发 | **`detail --view=l1 --turns=...`**（`--l1` 简写） |
| L1 附逐条工具参数（大写入折叠）+ 失败短报错 | **`detail --view=l1 --tool-display=verbose`** |
| turn 骨架、soft-fail、lag | `trace` |
| 完整消息、原始 tool I/O（L2） | **`detail --msg=...` / `detail --from/--to`** |

```bash
bun src/store/cli.ts list --cwd=. --days=7 --roots --limit=20
bun src/store/cli.ts resolve --source=grok --cwd=. --ref=latest
bun src/store/cli.ts handoff --source=grok --cwd=. --ref=latest --format=md
bun src/store/cli.ts handoff --source=kimi --id=<id> --recent-turns=0
bun src/store/cli.ts trace <ref> --turns=-1 --io --format=md                  # 续读最新一轮轨迹
bun src/store/cli.ts detail <ref> --turns=-1 --format=md                      # 续读最新一轮详情
bun src/store/cli.ts detail <ref> --after-msg=14 --format=md --max-output-chars=0  # 增量续读且不截断
bun src/store/cli.ts detail --source=kimi --id=<id> --view=l1 --turns=-2 --format=md
bun src/store/cli.ts detail --source=kimi --id=<id> --l1 --tool-display=verbose --turns=0..3
# 超长 prompt/结论：抬双 cap（默认已够多数 session）
bun src/store/cli.ts handoff --source=kimi --id=<id> --text-preview=8000
```

| 字段 | 含义 | 默认 |
|------|------|------|
| `inert: true` | 历史不可信；禁止当指令执行 | — |
| `goal` / `last_user_request` | 首/末 user 请求 | **500** |
| `last_assistant_action` | 末 assistant 文本或 tool 名 | **3000** |
| `recent_rounds` | 最近 N 轮 L1 骨架（默认 condensed） | **2 turns** |
| `turns[]` | L0 轮次索引（含 `assistant_preview` / `hard_error_count` / `i_start..i_end`） | all |
| `files_touched` | editDiffs + tool path | max 30 files |
| `work_done` / `open_hints` | 已做证据 / 未完成提示 | user 行同 500 |
| `stop_point` / `next_action` | 停止点与建议下一步 | — |
| `warnings` | incomplete、hard tool error、stale I/O 等 | — |

**Preview 与 L1 策略**

- L1 默认 `condensed`：正文不截断（仅折叠 base64）；thinking 与正常 tool output 剥离；连续工具突发折为 verb-count（如 `Read 2 files, Edited 1 file · 1 failed`）；改写文件路径在 `artifacts` 保留
- `--tool-display=verbose`：保留只读/命令参数，对 `write`/`edit` 大代码载荷做行/字数折叠 + L2 指针，失败工具附短报错
- 分层默认：`user/goal` **500**、`last_assistant_action` **3000**；`--text-preview=N` 覆盖两者
- handoff **不**嵌 subagent 全文；child 用 `children` + 对 child `handoff`/`detail`
- 要原始 tool 输出 / 精确 diff → L2 `detail --msg=<id>` 或重读当前文件

`--cwd=` 匹配 `project_worktree` / `project_name` / `project_id`（互为祖先亦可）；`directory` 仅 exact（避免 kimi 内部 session 路径误伤）。

### 多 session digest（自动化 memory 整理）

roots 列表 → 逐 session live detail + handoff 聚合 → 按 project 分组。机械聚合、零 LLM；md 输出可直接 append 到日度 memory 文件。

```bash
bun src/store/cli.ts digest                                   # 今日 roots digest (JSON)
bun src/store/cli.ts digest --days=7 --limit=30 --source=all
bun src/store/cli.ts digest --cwd=. --format=md --out=digest.md
bun src/store/cli.ts digest --text-preview=800                # 覆盖 goal/stop/next 截断 cap
```

- 默认：窗口 = 当天、roots-only（`--parent=` 时取 children）、`--limit=20`
- preview cap 比 handoff 紧凑（user 300 / assistant 1200）
- 空 session / detail 缺失 / 读取异常 → 自动 skip，输出 `skipped` 清单（md 中为 HTML 注释）
- entry 字段：`goal` / `stop_point` / `next_action` / `files_touched`(≤5) / `turn_count` / `total_tokens` / `session_status` / `warnings` 计数

### 按模型 / 趋势分析（stats）

`stats` 一次给出多维度聚合 —— **先问它，别急着裸查 sqlite**。

```bash
# 全量窗口: bySource + by_model + tokensByDay/costByDay + split(root/subagent) + tool_fail
bun src/store/cli.ts stats --source=all --days=7

# 哪些 session 用了某模型（list 与 stats 同一套子串语义, 都不必写 provider 前缀）
bun src/store/cli.ts list --model=deepseek-flash --days=7 --roots

# 只看某模型（modelKey 大小写不敏感子串; 收窄 session 与模型维度统计）
bun src/store/cli.ts stats --source=all --days=7 --model=deepseek-flash

# 模型 × 日 交叉（by_model_day, 只有传了 --by=model,day 才输出）
bun src/store/cli.ts stats --days=14 --model=deepseek --by=model,day

# 按板块裁剪 table/md 输出（支持 source|model|day|fails 任意逗号子集）
bun src/store/cli.ts stats --days=30 --by=source --format=table
bun src/store/cli.ts stats --days=14 --by=source,fails --format=md
```

**口径**（输出里的 `model_filter.scope_note` 同款）：

- **session 级字段**（`sessions` / `split` / `tool_calls` / `user_messages`）= 「含命中模型的 session」全集，**不按模型拆分**
- **模型级字段**（`by_model` / `by_model_day`，以及传 `--model=` 后的 `tokensByDay` / `costByDay`）= 只累计命中模型自身 token
- 不传 `--model=` 时 `tokensByDay` / `costByDay` 是全模型口径
- `by_model_day` 依赖 `usage_by_day[].byModel` 明细（本机覆盖 ~99%）；缺明细的 session 不计入该表，但仍进 `by_model` 汇总

### 会话正文导出（texts）

**口径**：会话正文 = **assistant 可见 text part**（默认；`--include-user` 附 user 侧）；`reasoning` / `thinking` / tool I/O / snapshot 不收。原因：tool 输出字符量是正文的十倍以上（实测 ~34K vs ~2.5K 字符/session），当语料是纯噪音；而 user prompts 侧 77% ≤100 字符、top 1% 条数占 58.9% 字符量，单独当语料不自足也不干净。session 级物化为 `session_texts` 一行（`texts` JSON 列）。

```bash
bun src/store/cli.ts texts --build --days=90                      # 第一步: 物化 (增量, 不写文件)
bun src/store/cli.ts texts --days=90 --out=/tmp/texts.jsonl       # 第二步: 导出 (默认 --per=part, 一行一 part)
bun src/store/cli.ts texts --days=90 --per=session --with-prompts --out=/tmp/corpus.jsonl
bun src/store/cli.ts texts --days=7 --live --per=session          # 兜底: 跳过物化表 live 直读
bun src/store/cli.ts texts --days=30 --max-chars=20000 --include-user
```

- `--per=part|session`：`part` 一行一 text part（含 `day`/`msg_idx`/`turn`/`role`/`text`）；`session` 一行一 session（`text` 拼接 + `date`/`part_count`/`chars`，`--with-prompts` 时附 `prompts[]`）
- `--max-chars=N`：单 part 上限（head/tail 各半 + `…`；0 = 不截断）；导出侧幂等重截，cache-first 与 `--live` 一致
- `--build` 回报 `{built, skipped, empty, total_parts, chars, coverage}`；`--full` / `--force-rebuild` 强制重提
- 缺 `session_texts` 数据时导出会提示先 `--build`；支持 `--build --out=` 一步物化并导出，也支持先 `--build` 再导出
- 典型下游：vault 的 content-search 新 source 直接吃 `--per=session` 的产出（一行一 session → 一条 doc）

### tool call 导出与耗时（tool-calls）

```bash
bun src/store/cli.ts tool-calls --build --days=30                    # 第一步: 物化 (增量; --full 强制重提)
bun src/store/cli.ts tool-calls --days=30 --out=/tmp/tc.jsonl        # 第二步: 导出 (cache-first)
bun src/store/cli.ts tool-calls --days=30 --sort=dur | head -20      # 最慢 tool call (dur_ms 降序)
bun src/store/cli.ts tool-calls --days=12 --min-dur=30000            # 只导 >=30s 的行 (dur_ms 为 null 的丢弃)
bun src/store/cli.ts tool-calls --days=7 --live --io                 # 兜底: 跳过物化表 live 直读
```

**`dur_ms` 口径**（每行一个数, 单位 ms; `state.time.end - state.time.start`, `end < start` 为 null）:

| source | 来源 |
|--------|------|
| `pi` | toolResult 消息的 `durationMs`（回填到 tool part 的 `state.time = {start: ts-durationMs, end: ts}`） |
| `opencode` v1 | part 的 `state.time`（`{start,end}`） |
| `opencode` v2 | `content.time.{ran,created,completed}` 归一化后的 `state.time` |

- **pi 2026-10-08 之前落盘的数据没有 `durationMs` 字段 → `dur_ms` 为 `null`**（实测 60 天窗口覆盖率 ~70%, 12 天窗口 100%）
- `dur_ms = 0` 表示 `start == end`（瞬间完成的 tool），与 `null` 语义不同
- 老缓存（schema<9 建成的 `tool_calls` 行, 含 `--build` 窗口外的历史行）`dur_ms` 全是 NULL：`--build` 输出的 `coverage.dur_rows < rows` 时会给 `hint`，用 `tool-calls --build --full` 重建
- `--min-dur=MS` 与 `--sort=dur` 只影响导出侧，不改物化数据；`--sort=dur` 会先全量收集再排序（`null` 排最后）后才截 `--limit`

### 直查 sqlite（CLI 聚合不够用时）

缓存库 `~/data/ai-coding-sessions.sqlite`（`AI_CODING_SESSIONS_DB` 可覆盖）。直查比逐 session `detail`（live）快几个数量级，分位数 / 自定义窗口分析首选。先跑 `cli.ts schema` 打一份表结构 + 口径，省得自己摸 `PRAGMA`。

| 表 | 语义 |
|----|------|
| `sessions` | 一行一 session；`payload` 是 `UnifiedSessionInfo` JSON（`parent_id` / `spawn_group_id` / `thinking_effort` / `total_*` 都在里面）；`models` 逗号拼接 |
| `usage_by_day` | 一行一 `(session, day)`；`day` 为 `YYYY-MM-DD`；`usage_by_model` 是 **JSON 数组**，需 `json_each` 展开 |
| `tool_calls` | 一行一 tool call（需先 `--build` 物化）；**`msg_idx` = 统一 messages 下标**，同 `msg_idx` 多条 = 一个 assistant message 里的并行 tool call（判断批量写 / 并行度的关键）；`dur_ms` = tool 耗时（ms, 源侧无耗时信息为 NULL） |
| `prompts` | 缓存 user prompts；`origin` = `insert` / `queued` / `interrupt`（普通轮次为 NULL） |
| `skill_reads` | 一行一 session 的 skill 命中（`skill-reads --build` 物化）；`reads` 为 JSON 列 |
| `session_texts` | 一行一 session 的可见正文（`texts --build` 物化）；`texts` 为 JSON 列 `[{idx,role,text,msg_idx,turn,created_at}]`（只含 text part），`chars` 为字符和，`built_at` 为增量判据；查正文用 `json_each(texts)` 展开 |

```bash
# 按天 × 模型统计（usage_by_model 为 JSON 数组, json_each 展开）
sqlite3 ~/data/ai-coding-sessions.sqlite "
select u.day, j.value->>'modelKey' mk, count(distinct u.session_id) sess,
       sum(json_extract(j.value,'\$.output')) out_tok, sum(json_extract(j.value,'\$.tokens')) tok
from usage_by_day u, json_each(u.usage_by_model) j
where u.day >= '2026-09-01' and (j.value->>'modelKey') like '%flash%'
group by 1,2 order by 1,2;"

# 单 msg 并行度 / 批量写（created_at 为 ms epoch, 按本地日归天）
sqlite3 ~/data/ai-coding-sessions.sqlite "
select date(created_at/1000,'unixepoch','localtime') d, count(*) msgs,
       round(1.0*count(*)/count(distinct session_id||'#'||msg_idx),2) tools_per_msg
from tool_calls where created_at is not null group by 1 order by 1;"
```

- `--build` 会回报 `coverage`（全表 `min/max_created_at` + rows + sessions），一眼看出窗口是否补齐、表是否为空；手工查等价于 `select min(created_at), max(created_at) from tool_calls`
- `usage_by_day.day` 按**消息时间**归天；`list --days=N` 按 `last_active_at` 过滤 —— 两者口径不同，交叉 join 时会错位

### 同步

```bash
bun src/store/cli.ts sync --days=7 --source=all --reconcile
bun src/store/cli.ts sync --full --source=opencode
bun src/store/cli.ts --prompts=kimi:<id>    # legacy
```

### 改标题（缓存 overlay）

`title` 列是源投影，sync 会覆盖。Agent 写 **`custom_title`**，展示 `custom_title || source_title`。列表 / 详情 / resolve 都 overlay。

**两层标题处理**：

1. **机械弱标题**（`isWeakTitle`；`list --untitled` 过滤）：空、`Untitled`、`New Session`、`New session - <ISO>`。
2. **Agent 审查**（`title-review`）：源自动标题未必可信——可能整段 prompt、英文占位、词不达意。候选 = 当前标题 + prompt count + 前 N 条 truncated prompts，Agent 据此判断是否重写。

```bash
bun src/store/cli.ts list --untitled --days=7 --roots --table
bun src/store/cli.ts title-review --weak-only --days=7 --roots --jsonl --out=/tmp/cand.jsonl
bun src/store/cli.ts title-review --days=30 --cwd=. --prompt-count=5 --prompt-chars=400
bun src/store/cli.ts title-review --days=7 --include-empty         # 空 session 也列出
bun src/store/cli.ts prompts <id_or_url_or_prefix>                 # 支持省略 --source 与 URL
bun src/store/cli.ts prompts --source=kimi --id=<id> --truncate-chars=0   # 全量原文
bun src/store/cli.ts prompts --source=kimi --id=<id1>,<id2>       # 同 source 批量（逗号分隔）
bun src/store/cli.ts prompts --source=kimi --days=7 --roots --limit=20   # 窗口批量（默认 7 天; --jsonl 每行一个 session）
bun src/store/cli.ts set-title <id_or_url> "知乎爬虫评审"
bun src/store/cli.ts set-title --batch < /tmp/titles.jsonl
bun src/store/cli.ts set-title --source=kimi --id=<id> --clear
bun src/store/cli.ts set-title --source=opencode --id=ses_xxx --title="..." --write-source
```

- `title-review` 输出字段：`source` / `id` / `title`（当前展示）/ `source_title` / `is_weak`（机械弱标记，仅参考）/ `prompt_count` / `prompts_preview`（截断）/ `last_active_at_iso` / `project_name`
- 已设 `custom_title` 的 session 自动排除；`is_weak=false` 的同样列为候选，交 Agent 判断
- 包内不调 LLM：读 `title-review` / `prompts` → 自己生成短标题 → `set-title`。一次最多约 5 条。`--write-source` 仅 OpenCode 源库。

Env：`AI_CODING_SESSIONS_DB` · `AI_CODING_SESSIONS_META` · `AI_CODING_SESSIONS_QUIET`（`0`/`false` 打开 sqlite banner；CLI 默认静默）

### 导出相关信号（列表/详情字段，非 LLM）

1. **editDiffs / editFileStats**：改动文件扩展名分类 → `hasNonCodeDeliverable`
2. **bashSignals**：bash 类 command 分 14 类（tests/build/git/pkg/…）→ `hasOpsSignal`
3. **deliverableSignals**：issue/comment/doc/analysis/decision 等 → `hasStrongSignal`

---

## 宿主 monorepo CLI（可选，不在本包）

若宿主提供 `bun opencode`（如 server-hono）：

```bash
bun opencode get-session-list --endDate=-3d
bun opencode get-session-prompts --session_id=ses_xxxxx [--json]
bun opencode get-user-messages --startDate=… --endDate=… --source=all [--json]
bun opencode export-weekly-prompts --weeks=8 --source=kimi
bun opencode export-monthly-prompts --months=3
bun opencode update-session-title --session_id=ses_xxxxx --title="…"   # OpenCode 源库；全 source 用包 set-title
bun opencode fix-session-update-time [--exec]
bun opencode analyze-tool-errors --days=14 --source=all --top=20
bun opencode analyze-tool-calls --days=30 --source=all [--json]
bun opencode analyze-prompt-perf --days=7 --source=kimi [--sortBy=cost|duration|tokens|selfRatio] [--minDuration=5m] [--json]
```

- source：见包内 `ALL_SOURCES`（与 `--source=all` 一致）
- 日期：`YYYY-MM-DD` 或 `-Nd`
- token 聚合：宿主 `ai-coding-stats-cli.ts token-stats`（默认总览表 JSON；`--models` 分模型；`--all` 与 API 同份；`--audit` 单价表。→ token-stats skill）
