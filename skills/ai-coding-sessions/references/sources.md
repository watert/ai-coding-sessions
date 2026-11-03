# AI Coding Sessions · Source 适配

## Source 表

| source | 本地形态（默认） | 适配文件 |
|--------|------------------|----------|
| `opencode` | OpenCode SQLite（`opencode db path`） | `opencode.ts` + 统一层 |
| `claude` | `~/.claude/` history + project JSONL | `claude-code.ts` + `claude-main-chain.ts` + `claude-source.ts` |
| `kimi` | `~/.kimi-code/` index + wire.jsonl | `kimi-code.ts` + `kimi-source.ts`（含 subagent 虚拟 session）。`prompt.steered` / `turn.steer(origin=user)` → `insert`；`turn.cancel` + `injection.variant=interruption` → `interrupt` |
| `grok` | `~/.grok/sessions/` | `grok-code.ts` + `grok-source.ts`（真实 usage；cost 优先 costUsdTicks；旧 → `usage_source=estimate`）。while-working 前缀 → `insert`；`prior_turn_interrupt=mid_turn_abort` → `interrupt`。**compact 前历史双格式**（见下方「grok compact 前历史还原」） |
| `codex` | `~/.codex/` state sqlite + rollout JSONL/`.jsonl.zst` | `codex-code.ts` + `codex-source.ts` |
| `zcode` | `~/.zcode/cli/db/db.sqlite` | `zcode-code.ts` + `zcode-source.ts` |
| `workbuddy` | `~/.workbuddy/workbuddy.db` + `projects/<hash>/<sid>.jsonl` + `.../<sid>/subagents/agent-*.jsonl` | `workbuddy-code.ts` + `workbuddy-source.ts`（`Agent` tool → 虚拟 subagent，`parent_id` / `spawn_group_id`）；时序/日志排查见 [workbuddy-internals.md](./workbuddy-internals.md) |
| `cursor` | Desktop `state.vscdb`（composerHeaders + bubbleId）+ `~/.cursor/projects/*/agent-transcripts` | `cursor-code.ts` + `cursor-source.ts` |
| `pi` | `~/.pi/agent/sessions/*.jsonl` + **pi-timing extension** 落盘的 custom entry（TTFT/流式时长，T0/1/2）；**pi-subagents** 子会话在父 jsonl sidecar：`<stem>/<runId>/run-N/session.jsonl`（`parent_id` / `spawn_group_id`）。`<stem>/forks/*.jsonl` 是拷贝父 transcript 的 worker 副本：仍作 child 列出，但 convert **剥 inherited 事件**（否则父 usage 被每个 fork 再计一遍） | `pi-code.ts` + `pi-source.ts`（extension: `extensions/pi-timing.ts`，装到 `~/.pi/agent/extensions/pi-timing.ts`）。运行中插入无显式 flag：tool 循环中 → `insert`，提交时刻落在上一轮窗口 → `queued` |
| `dsh` | `~/.dsh/sessions/<cwd-slug>/session-<id>/session.vN.jsonl(.zstd)`（取最高 generation；也接受未压缩 `.jsonl`） | `dsh-code.ts` + `dsh-source.ts`。真实 usage（`assistant/message.data.usage`，input 已剔除 cache）；stream `time`/`time0+dt` → TTFT/decode。`user/message.source.kind=user` 才算人话。inbox `next-step`（turn 开着）→ `insert`，`next-turn` → `queued`。`header.parentSession` → `parent_id`；`session/end-seed inherited` 剥 fork 前缀 |
| `mmx` | `~/.minimax/v2/sessions/<YYYY>/<MM>/<DD>/<HH-mm-ss-SSS>-session_<b64>/`（`manifest.json` + `messages.jsonl`） | `mmx-code.ts` + `mmx-source.ts`。真实 usage（`message.usage`；`totalTokens = input + output + cacheRead`，input 已剔除 cache）。**user 真实输入 = content text 按 `canonicalTextRange` 切片**（`agent-context` / `user_profile_missing` 注入不计，否则 4KB 注入串会当 title）。cwd 优先取 `~/.minimax/v2/sqlite/runtime-state.sqlite` 的 `project_workspace_dir` / `workspace_dir`（新版 `agent-context` 已不再注入 workspace 字段；default 项目为每 session 临时 workspace），库缺失时才回退 `agent-context` 的 `YOUR WORKSPACE DIRECTORY`（`manifest.json` 不带 cwd）。同 `turn_id` 出现第 2 条及以后 user → `insert`。assistant 未落盘完成时刻 → latency/tps 不采样（宁缺勿造）。无 fork / 无 sidecar 子会话；一个 session 目录 = 一个 session |
| `qoder` | `~/.qoder/projects/<cwd-slug>/<sid>.jsonl` + `.../<sid>/subagents/`（`agent-*.jsonl` + `agent-*.meta.json` + `task-*.json`） | `qoder-code.ts` + `qoder-source.ts`（复用 claude 的 `parseClaudeJsonl` / `reconstructClaudeMainChain`）。**主链叶子必须按 `active-leaf.leafUuid` 定**（转录是分支树；共享算法按时间戳猜叶子会把 335 条消息截成 20 条），父链要穿透 `attachment`，并行 `tool_result` 兄弟要补回。**usage token 恒 0**（客户端被置 0），但 `usage.context_usage_ratio` × `runtime-config.contextWindow` = 该轮上下文 token（实测整数）→ 输入侧估算 + `usage_source: 'estimate'`，输出侧无从得知。真实计费在 `usage.credits` → `total_credits` + `meta.qoder.creditsByModel`（workbuddy credits 口径）。`message.model` 是内部别名（`dfmodel`→DeepSeek-Flash / `qfmodel`→Qwen3.8-Flash / `qmodel_38max`→Qwen3.8-Max / `efficient`→Efficient / `auto`→Auto），映射成展示名出、别名留档 `meta.qoder.modelAliases`（`efficient`/`auto` 是档位，源侧 model/url 为空 → 具体后端模型本地不可见）。「上一轮仍在跑时发的消息」被记为 `attachment.queued_command`（不是 user 记录）→ 还原成 user 并标 `user_origin: 'queued'`。拆分的 assistant 记录按 `message.id` 合并（usage 落在哪条不定）；`tool_result` user 记录不产出独立消息、只回填 tool part。`agent-*.jsonl`（记录全 `isSidechain: true`）→ 虚拟 subagent（`parent_id` / `spawn_group_id` = 父 Agent tool_use 所在 message.id；status 取 meta/task）。`subagents/` 全文件指纹进 dirtyMark。`state.json` 加密，不读（凭据 `.auth` 同样不读） |
| `doubao` | `~/Library/Application Support/Doubao/Default/.doubao/agent_mode/workspace/.sessions/<convId>/`（`agents/<agentId>/system/assignment.md` + `trajectory.jsonl`；另有 `<AppSupport>/coding/snapshot/<uid>/<convId>/<execId>/<agentId>.json`） | `doubao-code.ts` + `doubao-source.ts`。豆包桌面版 coding agent（云端沙盒跑在本机路径上）。`assignment.md` 是 turn 清单（`## [ISO] 需求` + 正文，**头部「需求」标签要剥掉**），给标题与时间锚点；`trajectory.jsonl` 是 OpenAI 格式（`role` / `content` / `tool_calls` / `tool_call_id`），`tool` 行不单独成 message、只回填 tool part。**无 usage / 无模型名**：token 恒 0、`cost_is_partial=true`。消息时间由 turn 窗口推断（同一轮内按行序均分，`state.time.start < end`）。`coding/snapshot` 的 `files[]` 给 `editDiffs`。子 agent（`Role` 非 main）展开虚拟子会话（`parent_id` = convId）。env: `DOUBAO_APP_SUPPORT` / `DOUBAO_SESSIONS_DIR` / `DOUBAO_SNAPSHOT_DIR` |

路径均基于 `os.homedir()` + `path.join`；缺目录时跳过并 warn，其它 source 仍可用。

> ⚠️ **dsh 上游处于「开发者预览」，官方明确未来会有破坏兼容性的变更**（事实快照: 2026-09-15; 上游版本 `0.1.5-rc.2`）。会话格式代会 bump（当前 `SESSION_FORMAT_VERSION = 3`）—— **解析开始报错或漏字段时，先查上游 `docs/session-format-status.zh.md` 确认格式代**，再决定要不要补 `session-format-vN-to-vM` 迁移分支，别靠改字段猜测。

### grok compact 前历史还原

`chat_history.jsonl` 在 compact 后只剩「续写摘要 + 之后的消息」，pre-compact 得从旁路捞。**grok CLI 换过一次落盘格式**（分界 ~2026-09-30），两条路都得认：

| | 旧版（≤ 09-29） | 新版（≥ 09-30） |
|---|---|---|
| 落盘 | `compaction_requests/<uuid>.json` 的 `chat_history` | `compaction/segment_NNN.md` 的 `## Verbatim turns` |
| 形态 | 完整 wire entries | markdown 转录（`### Turn N (System/Human/Assistant/Function)`） |
| 解析 | 直接当 entries 用 | `grok-compact-segment.ts` 解析 → 合成 wire entries |
| 缝合 | 去 system + 去末尾 compaction prompt | 段序直拼（段尾即缝合点） |

- **`compaction_checkpoints/<uuid>.json` 的 `compacted_history` 不是 pre-compact** —— 只有 5 条，是 compact **后**的重建上下文（system + preamble + 最后一条 query + 续写摘要 + reminder）。「列表里只剩最后一条 prompt」就是这么来的，别拿它当 compact 前数据。
- **工具真值不靠 markdown**：`[tool_request:]` 后面是 `- key: value` 渲染（有损）。真 id / 真名 / 真参数在 `updates.jsonl` 的 `tool_call` 更新里（`toolCallId` / `title` / `rawInput`）。**`updates.jsonl` 是工具调用的权威清单** —— grok 自落的 `signals.toolCallCount` 与它逐条一致，对账就拿它当基准。
  - 对齐用**顺序贪心**（从 cursor 往后找第一个同名），不要用 LCS：LCS 只保证长度最优不保证位置，会把靠后的调用配到 post-compact 区域去（实测 146→149、153→176），真正的 pre-compact 调用反而被当成"缺失"再补一遍 → 重复计数。
  - `rawInput` 是 **Python dict 字面量** `{'variant': 'WebSearch', 'backend': True}`，不是 JSON。`True/False/None` 必须转成小写，否则整个参数退化成 `{raw}`（grok 的 rawInput 里遍地都是布尔值）。
  - `backend_tool`（xAI 的 `Web search` / `X search`，`_meta.backend === true`）**不进转录、compact 时还会从 chat_history 被删**，只剩 updates 元数据 → 按 updates 序号就近补挂到前一个 assistant step。它的 `title` 是 `'Web search:'`（搜索词为空），真名在 `rawInput.variant`；query/URL 在 chat_history entry 的 `kind.action` 里（补 args 时优先用它）。
  - **子动作 fan-out**：web/x search 是服务端 agentic 工具，一次模型响应炸出 N 个子动作（search/open_page 各一条），id `ws_<响应id>_call-<call组>-<全局序号>` 由服务端直给。grok 官方 `signals.toolCallCount` 是**子动作粒度**；我们的 `total_tool_calls` 也保持子动作粒度（与 signals / 其他 source / messages 里的 tool part 三者对齐）。另有独立指标 `total_tool_rounds` 按轮折叠（`grokBackendToolRoundKey`：同 类型+响应id+call组 = 1 轮，见 `grok-source.ts foldGrokBackendToolStats`），仅作展示口径；两者差值 = 子动作数 − 轮数（30 天实测 1431 → 468，≈3.1x）。
  - 补挂的调用**必须显式给 status**（缺失时补 `completed`），否则会被 `applyGrokStaleToolTimeouts` 当成卡死而误报超时失败。
  - 转录渲染了但 updates 没记的占位（对不齐的 `grok-seg-*`）直接剔除 —— 无真 id / 参数 / 状态，留着只污染统计。
- **失败状态在 `events.jsonl`**：`tool_completed.outcome = 'error'`；`updates.jsonl` 的 `tool_call_update.status` **恒为 `completed`**，只信它会把 tool 失败统计全算成 0。
- **prompt 墙钟**：`updates.jsonl` 的 `_meta.turnStartMs` 覆盖 compact 前后全部轮次（`events.jsonl` 的 `turn_started` 是等价备份），第 N 个 `<user_query>` 对第 N 个 turn 起点。
- **改了 grok 解析器后缓存不会自动失效**（grok 的 `dirty_mark` 只看 `last_active` + `updates.jsonl` 大小，解析器变更不动这两个）—— 首次上线要 `sync --full` 或 `?reconvert=1` 刷一遍，否则列表还是旧值。

### 环境变量覆盖（对齐 [ccusage](https://github.com/ccusage/ccusage) 习惯）

| 变量 | source | 说明 |
|------|--------|------|
| `CLAUDE_CONFIG_DIR` | claude | 逗号分隔；可指向 config 根或 `…/projects`；否则 `XDG_CONFIG_HOME/claude` → `~/.claude`（优先存在） |
| `KIMI_DATA_DIR` | kimi | 逗号分隔；否则优先存在的 `~/.kimi-code` / `~/.kimi` |
| `CODEX_HOME` | codex | 逗号分隔；默认 `~/.codex` |
| `GROK_HOME` / `GROK_SESSIONS_DIR` | grok | 可指 `~/.grok` 或 `…/sessions` |
| `ZCODE_HOME` / `ZCODE_DB_PATH` | zcode | 可指 db 文件或 `.zcode` 根 |
| `WORKBUDDY_HOME` | workbuddy | 默认 `~/.workbuddy` |
| `CURSOR_HOME` | cursor | 默认 `~/.cursor`（projects / transcripts） |
| `CURSOR_APP_DATA` | cursor | Desktop 应用数据根；macOS 默认 `~/Library/Application Support/Cursor` |
| `CURSOR_STATE_DB` | cursor | 直接指定 `state.vscdb` 路径 |
| `OPENCODE_DB_PATH` | opencode | 直接指定 `opencode.db`（优先于 `opencode db path`；hermetic 测试用） |
| `DSH_HOME` | dsh | 上游 DSH 官方开关; 默认 `~/.dsh`, 须在启动前 export |
| `DSH_SESSIONS_DIR` | dsh | **ACS 侧覆盖位, 上游 DSH 不读**: 直接当 sessions 根(测试/迁库用); 上游的 sessions 根由 profile patch 配置决定 |
| `MINIMAX_DATA_DIR` | mmx | MiniMax Code 的 dataDir；自动拼 `v2/sessions`（给到 `v2` 或 `sessions` 层级也认），默认 `~/.minimax` |
| `MMX_SESSIONS_DIR` | mmx | **ACS 侧覆盖位**: 直接当 sessions 根(测试/迁库用) |
| `QODER_CONFIG_DIR` | qoder | 可指向 `~/.qoder` 或 `…/projects`；默认 `~/.qoder` |
| `DOUBAO_APP_SUPPORT` | doubao | 豆包应用数据根；默认 `~/Library/Application Support/Doubao` |
| `DOUBAO_SESSIONS_DIR` | doubao | 直接当 `.sessions` 根 |
| `DOUBAO_SNAPSHOT_DIR` | doubao | 直接当 `coding/snapshot` 根 |

测试：`ACS_LIVE_TESTS=1` 才跑依赖本机真实 CLI 数据的冒烟（默认 skip）。各 source list/convert 主路径见 `src/sources/__fixtures__/` + `source-fixtures.test.ts` / `opencode.test.ts`。

实现：`src/lib/home-paths.ts`（`resolveHomeDir` / `resolveDataRoot`）。

### Windows 路径注意

- SQLite 只读：`toReadonlyUri` 用 `pathToFileURL` → `file:///C:/…?mode=ro`（勿手拼 `file:C:\…`）
- Claude project 目录名：`/` 与 `\` 均编码为 `-`
- JSONL 按行切分兼容 CRLF（`splitLines`：cache / Claude / kimi index / codex rollout / workbuddy）
- 缓存 meta 原子写：Windows 下 rename 覆盖目标会先 unlink
- **文档与验收按 Bun-only**；sqlite 层仍保留 better-sqlite3 代码分支但不宣传

## 新 source 步骤

1. 实现 `src/sources/<name>-code.ts`（list 原始）+ `<name>-source.ts`（convert / detail）
2. 在 `src/sources/index.ts` 注册 `listSessions` / `getSessionDetail` / init·close
3. `store/schema.ts` 的 `SourceId` / `ALL_SOURCES` 补上
4. （可选）宿主前端 source 选项、REST 透传

## 字段对齐注意

| 主题 | 说明 |
|------|------|
| subagent | kimi/opencode/workbuddy/pi 有 `parent_id` + `spawn_group_id`；用 `children` / `list --parent=`。pi 是真实 sidecar jsonl（非虚拟 id），扫 `<stem>/<runId>/run-N/session.jsonl`，不扫 `subagent-artifacts/`。`forks/*.jsonl` 当 child，但剥与父同 id 的 inherited 消息（tokens/title/prompts 只计 Task 之后）；改完需 `sync --source=pi --full` |
| grok usage | 新会话 real；旧 estimate；trace 时间戳可能偏序号化（见 #1 P1） |
| grok TTFT | **events.jsonl** `loop_started` → `first_token`。updates 里 thought chunk 会被 grok-shell 合成一条，`agentTimestampMs` 是思考结束不是首 token，不能当 ttft |
| 成本 | 缓存不写 pricing；detail 依赖 `configurePricing` 或源内 cost 字段 |
| step 边界 | opencode 有 `step-start`/`step-finish`；其它多条 assistant 拼一轮 |
| **Claude 主链**（[#5](https://github.com/watert/ai-coding-sessions/issues/5)） | `parentUuid` leaf 链；`compact_boundary` / snip；跳过 `isSidechain`；并行 tool sibling 回收 → 避免长会话 token **重复计入** |
| **Codex compact**（#5） | `.jsonl.zst`（需 `zstd`）；`compacted.replacement_history`；`thread_rolled_back` → 修正 usage 口径 |
| **Cursor usage** | 本地 **无 billed / per-call usage**（`usageData={}`，`bubble.tokenCount` 全 0）。**有**末次 context 快照：`composerData.promptTokenBreakdown`（`totalUsedTokens` / `maxTokens` / categories）+ `contextUsagePercent` → 挂 last assistant `tokens.context`，`usage_source=estimate`，**不**写入 `total_tokens`（避免 token-stats 把窗口占用当累计消耗）。Grok estimate 是多轮 context 累加；Cursor 只有一帧 |
| **Cursor steps** | bubble 按 **thinking 边界**拆 assistant（`capabilityType=30` / `thinking.text` → `reasoning` part）；tool=`capabilityType=15`+`toolFormerData`；text 归当前 step。对齐 UI「Thought for Xs」多轮，勿把整段 type=2 合成一条 |

改完 Claude/Codex 解析后需 **`sync --reconcile`**（或 `?fresh=1`）再看 token-stats。

## Timing 口径（TTFT / decode TPS）

全 source 共用 `lib/timing-stats.ts` 的合成器，**勿在 source 内另起一套**：

| 指标 | 口径 |
|------|------|
| `latencyMs`（TTFT） | 首个**模型输出 part** 的 start − 消息 `created`；无输出 part 时退化用 part 表最早落库时间（step-start 近似） |
| `decodeDurationMs` | 纯输出段：末个输出 part 的 end − 首个输出 part 的 start（尾部 tool 执行/等待不计入）；无输出 part 时退化 `completed − start` |
| `outputTokens` | `tokens.output + tokens.reasoning` —— 分子必须与 decode 窗口同源，只传 `output` 会把 TPS 砍半 |
| 样本 | **全部 assistant 消息**（含一轮内的多步 agent loop）；按 user 轮次只取首条会整批丢样本 |
| 上限 | `MAX_DECODE_TPS`（防御性，只拦脏窗口/单位错误；真实高速模型可超 1k）、`MAX_LATENCY_MS` = 5min |

opencode 侧窗口来自 `part.data.time`（仅 text / reasoning 带 `time`），`getMessageOutputWindows` 一条 SQL 取全；
detail 的内存版是 `pickPartTimingWindow` —— 两者必须同口径，改一个要改另一个。

> 同一 session 在 list / Web detail / CLI detail(`summarizeSessionTimingFromMessages`) 三处数字不一致时，先查这里。

## 研究 agent 源码（可选）

对照 wire / tool schema 时自行 clone 上游（opencode、kimi-code、grok-build、claude dump 等）。  
**不要把本机绝对路径写进包代码**；仅维护者本地笔记即可。

未实现的其它 CLI 目录与扫描思路（只读参考、不实现）→ [other-agents.md](./other-agents.md)。  
本机规模探测：`bun skills/ai-coding-sessions/scripts/check-local-agents.ts`。
