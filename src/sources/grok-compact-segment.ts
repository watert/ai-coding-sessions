/**
 * Grok 新版 compact 落盘（CLI ≥ 2026-09-30）解析。
 *
 * 旧版写 `compaction_requests/<uuid>.json`，其 `chat_history` 是 compact 前的**完整 wire entries**
 * （system/user/reasoning/assistant/tool_result 全在），解析器据此还原 pre-compact 历史。
 * 新版把它换成了两样东西：
 *   - `compaction/segment_NNN.md` —— grok 自己渲染的 markdown 转录，`## Verbatim turns` 段
 *     逐 turn 给出 `### Turn N (System | Human | Assistant | Function)`
 *   - `compaction_checkpoints/<uuid>.json` —— 只有 compact **后**的重建上下文
 *     （system + preamble + 最后一条 query + 续写摘要 + reminder），不含 pre-compact
 *
 * 于是 pre-compact 只剩 markdown 这一条线索。这里只做纯 markdown → 结构化 turn 的解析；
 * 工具的**真 id / 真参数 / 真状态**不靠 markdown（`- key: value` 渲染有损），而是由
 * updates.jsonl 的 `tool_call` / `tool_call_update` 更新按顺序对齐回填（见 grok-code.ts）。
 */

/** 单个 turn。Function = 工具结果回包（markdown 侧无 tool 名，靠顺序与 Assistant 的请求配对） */
export type GrokSegmentTurn =
  | { kind: 'system'; n: number; text: string }
  | { kind: 'human'; n: number; text: string }
  | { kind: 'assistant'; n: number; text: string; tools: string[] }
  | { kind: 'function'; n: number; text: string };

export type GrokSegmentFile = {
  /** segment_NNN 的 NNN */
  index: number;
  file: string;
  /** `- Timestamp: 2026-10-06T04:24:39Z` */
  createdAt?: string;
  createdAtMs: number;
  /** `## Summary (curated by compaction step)` 段正文 */
  summary?: string;
  turns: GrokSegmentTurn[];
};

const TURN_RE = /^### Turn (\d+) \((System|Human|Assistant|Function)\)\s*$/gm;
const TOOL_REQ_RE = /^\[tool_request: ([^\]]+)\]\s*$/;
const TOOL_RESP_RE = /^\[tool_response\]\s*$/;
const TIMESTAMP_RE = /^- Timestamp:\s*(\S+)\s*$/m;
const SUMMARY_HEAD_RE = /^## Summary \(curated by compaction step\)\s*$/m;

/** 抽取 `## Summary (curated by compaction step)` 到下一个二级标题之间的正文 */
function extractSummary(md: string): string | undefined {
  const m = SUMMARY_HEAD_RE.exec(md);
  if (!m) return undefined;
  const rest = md.slice(m.index + m[0].length);
  const next = /^## /m.exec(rest);
  const body = (next ? rest.slice(0, next.index) : rest).trim();
  // grok 会再套一层 "Summary:" 前缀，去掉避免和 [Context Compacted] 文案重复
  return body.replace(/^Summary:\s*/i, '').trim() || undefined;
}

/**
 * 解析单份 segment markdown。
 * 结构不符（没有 Verbatim turns / 解析不出 turn）时返回 null，调用方按「无该段数据」处理。
 */
export function parseGrokSegmentMarkdown(md: string, file = ''): GrokSegmentFile | null {
  const vIdx = md.indexOf('## Verbatim turns');
  if (vIdx < 0) return null;
  const body = md.slice(vIdx);

  const marks: Array<{ n: number; kind: string; head: number; start: number; end: number }> = [];
  TURN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TURN_RE.exec(body)) !== null) {
    marks.push({
      n: Number(m[1]),
      kind: m[2],
      head: m.index,
      start: m.index + m[0].length,
      end: body.length,
    });
  }
  if (marks.length === 0) return null;
  // 本 turn 正文到下一个标题**之前**为止（用 head；用 start 会把下一个标题行一起吞进来）
  for (let i = 0; i < marks.length - 1; i++) marks[i].end = marks[i + 1].head;

  const turns: GrokSegmentTurn[] = [];
  for (const mark of marks) {
    const raw = body.slice(mark.start, mark.end);
    const n = mark.n;
    if (mark.kind === 'System') {
      turns.push({ kind: 'system', n, text: raw.trim() });
      continue;
    }
    if (mark.kind === 'Human') {
      turns.push({ kind: 'human', n, text: raw.trim() });
      continue;
    }
    if (mark.kind === 'Function') {
      // 首行 [tool_response] 是标记行；其余原样保留（内容里的 `12→` 是 grok 自己的行号）
      const lines = raw.split('\n');
      const at = lines.findIndex((l) => TOOL_RESP_RE.test(l));
      turns.push({ kind: 'function', n, text: (at >= 0 ? lines.slice(at + 1) : lines).join('\n').trim() });
      continue;
    }
    // Assistant：首个 [tool_request:] 之前是文本，之后每遇到一个标记收一个工具名
    const lines = raw.split('\n');
    let cut = lines.length;
    const tools: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const t = TOOL_REQ_RE.exec(lines[i]);
      if (!t) continue;
      if (cut === lines.length) cut = i;
      tools.push(t[1].trim());
    }
    turns.push({ kind: 'assistant', n, text: lines.slice(0, cut).join('\n').trim(), tools });
  }

  const idx = /segment_(\d+)/.exec(file);
  const ts = TIMESTAMP_RE.exec(md);
  const createdAt = ts ? ts[1] : undefined;
  const createdAtMs = createdAt ? Date.parse(createdAt) : NaN;
  return {
    index: idx ? Number(idx[1]) : 0,
    file,
    createdAt,
    createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : 0,
    summary: extractSummary(md),
    turns,
  };
}
