# AI Coding Sessions · 审计与语料导出配方

从主 `SKILL.md` 下沉的低频批量物化、语料导出与历史审计 SOP。日常单会话查询优先走主文件 CLI 速查表。

## 1. 技能使用审计（`skill-reads`）

**口径**：Skill tool 调用 + read 类工具命中 `skills/<name>/`（含 `SKILL.md` 主文件）。每个 session 级物化为一行 `reads` JSON 列，导出时打平为 jsonl。

**典型场景**：30 天 skill 使用频次、跨 source 命中分布、按 skill / session 反查、回放某次会话实际读了哪几个 skill。

```bash
# 一步物化并导出（--build --out= 合写时先增量物化再导出）
ai-coding-sessions skill-reads --build --days=30 --out=/tmp/skills.jsonl

# 仅增量物化（已 built 且 last_active 未超过 built_at 的 session 自动跳过）
ai-coding-sessions skill-reads --build --days=30

# 仅从物化表导出（每行 self-contained 含 source/session_id/skill/path）
ai-coding-sessions skill-reads --days=30 --out=/tmp/skills.jsonl

# 跳过物化表直读（排查某 session 为什么没物化到；不写 sqlite skill_reads）
ai-coding-sessions skill-reads --days=30 --live --out=/tmp/skills-live.jsonl

# 强制重建（绕过 built_at 短路；新 source extractor 接入后使用）
ai-coding-sessions skill-reads --build --days=30 --full
```

- `--build`：live 提取并增量物化到 sqlite `skill_reads` 表。
- `--out=PATH`：导出到文件（默认 `jsonl` 每行一个 event；加 `--format=json` 包装为 `{ok, count, records: [...]}`）。
- `--live`：跳过物化表，直接 `getSessionDetail` + `extractSkillReads` 兜底导出。
- `--full` / `--force-rebuild`：绕过 `builtAt != null && lastActiveMs <= builtAt` 短路，强制重提窗口内所有 session。
- `--skill=NAME`：精确匹配（`--skill=vault-ops`）或子串模糊（`--skill='ai-%'`，`%` 替换通配语义）。
- `--limit=N`：行数上限（默认 5000）。

## 2. 会话正文语料（`texts`）

**口径**：会话正文 = **assistant 可见 text part**（默认；`--include-user` 附 user 侧），`reasoning` / `thinking` / tool I/O / snapshot 一律不收——tool 输出量级是正文的十倍以上，属纯噪音。session 级物化为 `session_texts` 一行。

**为什么不拿 `prompts` 当语料**：77% 的 user prompt ≤100 字符（「继续」类短指令脱离上下文无主语），而 top 1% 的条数占 58.9% 字符量，当检索语料既不自足又易被污染；正文侧约 2.5K 字符/session，语义自足。

```bash
# 一步物化并导出（默认 --per=part 一行一 part，每行自含 session 归因）
ai-coding-sessions texts --build --days=90 --out=/tmp/texts.jsonl

# 一行一 session（正文拼接 + title/date；--with-prompts 附带 user prompts）→ content-search 语料用这个
ai-coding-sessions texts --days=90 --per=session --with-prompts --out=/tmp/corpus.jsonl

# 兜底：跳过物化表 live 直读
ai-coding-sessions texts --days=7 --live --per=session

# 单 part 截断 20K 字符（head/tail 各半）+ 附带 user 侧文本
ai-coding-sessions texts --days=30 --max-chars=20000 --include-user
```

- `--per=part|session`：`part` 一行一 text part；`session` 一行一 session（`text` 为拼接正文，附 `date` / `part_count` / `chars`）。
- `--max-chars=N`：单 part 字符上限（head/tail 各半 + `…`；`0` = 不截断）；导出侧对已物化 parts 幂等重截，cache-first 与 `--live` 口径一致。
- `--include-user`：收录 user role 的 text part（默认只 assistant）。
- `--with-prompts`：`--per=session` 时附 `prompts[]`（缓存 prompts 表）。
- `--build` 回报 `{built, skipped, empty, total_parts, chars, coverage}`：`empty` = detail 拿到了但确无 text part（仍写 `built_at`）；detail 拉取失败计入 `skipped` 且不写。

## 3. 配方：`agent-tip-card` 历史审计

要统计「某段时间 agent 到底输出了几张 tip card」，**卡片输出（`texts`）与 skill 加载（`skill-reads`）是两条独立证据，不能互相替代**：

- `skill-reads`：`kind=skill-tool` 是显式 Skill tool 调用；`kind=skill-file` 是**文件加载候选**（直接读了 `skills/<name>/SKILL.md`）。后者同样说明 skill 进了上下文，但不等于显式调用；统计 `skill-file` 只看 `/SKILL.md` 主文件并按 `source + session_id + turn` 去重。
- `texts`：只有 assistant 正文里真出现卡片才算输出，判定用 `(?m)^> AGENT-TIP: `（行首锚定，排除正文顺手提及）。

```bash
# ① 增量物化（窗口与导出一致）
ai-coding-sessions skill-reads --build --days=90
ai-coding-sessions texts --build --days=90

# ② 导出（texts 用 per=part + --max-chars=0 保留完整卡片与归因）
ai-coding-sessions skill-reads --days=90 --skill=agent-tip-card --limit=200000 --out=/tmp/skill-reads.jsonl
ai-coding-sessions texts --days=90 --per=part --max-chars=0 --limit=200000 --out=/tmp/texts.jsonl
```

```bash
# ③ 判卡片输出（排除 compact 续写摘要）
python3 - <<'PY'
import json, re
CARD = re.compile(r'(?m)^> AGENT-TIP: ')
COMPACT = re.compile(r'^(?:This session is being continued|\[Context Compacted\])')
total = 0
sessions = set()
for line in open('/tmp/texts.jsonl', encoding='utf-8'):
    r = json.loads(line)
    if COMPACT.match(r['text'].lstrip()): continue
    count = len(CARD.findall(r['text']))
    if count:
        total += count
        sessions.add(r['session_id'])
print(total, len(sessions))
PY
```

### 覆盖盲区（汇报结论必带限定）

- 导出只从**缓存窗口内** session 取行（`--days/--source` 与 `--build` 不一致即漏）；
- `--limit` 默认 5000 行**静默截断**（`--format=json` 看 `truncated`）；
- **识别器更新后必须 `--build --full`**：`skill_reads` / `session_texts` 按 `built_at` 做增量短路，改 extractor 后老行不会自动重算；
- detail 拉取失败计 `skipped` 且不写行；grok 上游已剥离 compact 续写摘要，其它 source 需按上述 `COMPACT` 排除；`texts` 只取 assistant 可见 text part。
