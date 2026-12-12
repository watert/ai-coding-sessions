/**
 * Session L1 确定性骨架构建与渲染（Episodic Memory L1）
 * - 按完整 Round（Turn）组织，复用 buildTurnIndex
 * - 全文保留 user / assistant 可见文本（仅折叠内联 base64 / 纯 base64 载荷），绝不做小额度截断
 * - 剥离 thinking/reasoning 与正常完成的 tool output
 * - 默认 condensed 模式（对齐 Grok TUI / round-slices）：连续工具突发折为 verb-count 摘要，不刷文件名与参数；thinking/空文本不打断突发
 * - 可选 verbose 模式：保留工具名、关键参数（大写入载荷折叠）与失败短报错
 */

import {
  extractToolDetailsFromPart,
  resolveToolDurationMs,
} from '../sources/advisor-details';
import {
  buildTurnIndex,
  classifyToolPartSoft,
  matchToolFilter,
  toolName,
  toolStatus,
} from './session-trace';

export const L1_DEFAULT_TOOL_INPUT_CHARS = 600;
export const L1_DEFAULT_WRITE_FIELD_CHARS = 240;
export const L1_DEFAULT_ERROR_CHARS = 300;
const MAX_ARTIFACTS_PER_ROUND = 8;

/** 写入类/代码正文载荷字段：verbose 模式下折叠为长度+行数+L2指针，避免写文件/patch 撑爆上下文 */
const WRITE_PAYLOAD_FIELDS = new Set([
  'content',
  'contents',
  'file_content',
  'fileContent',
  'new_string',
  'old_string',
  'newString',
  'oldString',
  'new_str',
  'old_str',
  'replacement',
  'target',
  'patch',
  'diff',
  'code',
  'text',
  'body',
  'data',
  'base64',
]);

const BASE64_DATA_URI_RE = /data:([^;\s]+);base64,([A-Za-z0-9+/=\s]{500,})/g;

export type L1ToolDisplay = 'condensed' | 'verbose';

export interface L1ToolEvent {
  name: string;
  status: string;
  call_id?: string;
  dur_ms?: number | null;
  input?: unknown;
  output_len: number;
  output_omitted: boolean;
  soft?: boolean;
  soft_kind?: string;
  error_preview?: string;
}

export type L1RoundItem =
  | {
      kind: 'message';
      i: number;
      id: string;
      role: string;
      t: number | null;
      model?: string | null;
      text: string;
      reasoning_omitted_chars?: number;
    }
  | {
      kind: 'tool_burst';
      /** 半开消息下标区间 [i_start, i_end) */
      i_start: number;
      i_end: number;
      label: string;
      tool_count: number;
      failed_count: number;
      soft_count: number;
    }
  | {
      kind: 'tool';
      i: number;
      id: string;
      tool: L1ToolEvent;
    };

export interface L1Round {
  turn: number;
  status: 'completed' | 'interrupted';
  tool_display: L1ToolDisplay;
  user_i: number | null;
  user_id: string | null;
  i_start: number;
  i_end: number;
  message_count: number;
  tool_count: number;
  tool_error_hard: number;
  tool_error_soft: number;
  artifacts: string[];
  items: L1RoundItem[];
}

export interface BuildL1Options {
  /** turn 选择器：-2 / 3 / 2..5 / 2-5 / 1,3,5 */
  turns?: string;
  /** 取最后 N 个 turn（turns 未传时生效；0 = 返回空） */
  recentTurns?: number;
  /** 消息下标区间 [from, to) */
  from?: number;
  to?: number;
  /** 按 message id 精确或前缀筛选（优先于 turns/from/to） */
  msgIds?: string[];
  /** 过滤工具名（大小写不敏感子串） */
  tool?: string;
  /** 过滤工具状态（soft|hard|error|completed...） */
  status?: string;
  /** 工具展示模式：condensed（默认 verb-count 折叠）| verbose（逐条工具详情） */
  toolDisplay?: L1ToolDisplay;
  /** verbose: 非写入字段/总参数字符串上限（默认 600） */
  maxToolInputChars?: number;
  /** verbose: 写入类字段折叠阈值（默认 240） */
  maxWriteFieldChars?: number;
  /** verbose: 失败工具 error_preview 截断上限（默认 300） */
  maxErrorChars?: number;
}

export interface FormatL1MarkdownOptions {
  source?: string;
  id?: string;
  title?: string | null;
  /** 标题级别：独立导出用 2（## Turn），内嵌 handoff 用 3（### Turn） */
  headingLevel?: 2 | 3;
  /** 是否输出顶部文档头与元信息（默认 true） */
  includeHeader?: boolean;
  /** 原会话总 turn 数 */
  totalTurns?: number;
}

type VerbKind =
  | 'file'
  | 'skill'
  | 'search'
  | 'dir'
  | 'web_fetch'
  | 'web_search'
  | 'memory'
  | 'mcp_search'
  | 'subagent'
  | 'command'
  | 'edit'
  | 'mcp'
  | 'message'
  | 'other';

const VERB_NOUN: Record<VerbKind, { verb: string; one: string; many: string }> = {
  file: { verb: 'Read', one: 'file', many: 'files' },
  skill: { verb: 'Read', one: 'skill', many: 'skills' },
  search: { verb: 'Searched', one: 'pattern', many: 'patterns' },
  dir: { verb: 'Listed', one: 'dir', many: 'dirs' },
  web_fetch: { verb: 'Fetched', one: 'website', many: 'websites' },
  web_search: { verb: 'Searched', one: 'website', many: 'websites' },
  memory: { verb: 'Searched', one: 'memory', many: 'memories' },
  mcp_search: { verb: 'Searched', one: 'MCP tool', many: 'MCP tools' },
  subagent: { verb: 'Ran', one: 'subagent', many: 'subagents' },
  command: { verb: 'Ran', one: 'command', many: 'commands' },
  edit: { verb: 'Edited', one: 'file', many: 'files' },
  mcp: { verb: 'Called', one: 'MCP tool', many: 'MCP tools' },
  message: { verb: 'Sent', one: 'message', many: 'messages' },
  other: { verb: 'Ran', one: 'tool', many: 'tools' },
};

function classifyTool(name: string): VerbKind {
  const n = name.toLowerCase().replace(/[\s_-]+/g, '');
  if (/searchreplace|strreplace|applypatch|multiedit/.test(n)) return 'edit';
  if (/^(write|edit|editfile|writefile|patch)$/.test(n)) return 'edit';
  if (/subagent|spawnsubagent|^(task|agent)$/.test(n)) return 'subagent';
  if (/^(bash|shell|execute)$/.test(n) || /runcommand|runterminalcommand/.test(n)) return 'command';
  if (/^ls$|listdir|listdirectory/.test(n)) return 'dir';
  if (/websearch|searchweb|xkeyword|xsemantic|xusersearch|bravesearch/.test(n)) return 'web_search';
  if (/webfetch|openpage|^fetch$/.test(n)) return 'web_fetch';
  if (/memorysearch|searchmemory/.test(n)) return 'memory';
  if (/searchtool/.test(n)) return 'mcp_search';
  if (/^usetool$|^mcp$/.test(n)) return 'mcp';
  if (/sendmessage/.test(n)) return 'message';
  if (/skill/.test(n)) return 'skill';
  if (/^(read|readfile|viewfile)$/.test(n)) return 'file';
  if (/grep|glob|codebasesearch|findbyname|^search$/.test(n)) return 'search';
  return 'other';
}

function msgInfo(m: any): any {
  return m?.info || m || {};
}

function isToolPart(p: any): boolean {
  if (!p || typeof p !== 'object') return false;
  return (
    p.type === 'tool'
    || p.type === 'tool_use'
    || p.type === 'tool_call'
    || Boolean(p.tool)
  );
}

function numOrNull(v: unknown): number | null {
  if (v == null) return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function lenOf(v: unknown): number {
  if (v == null) return 0;
  if (typeof v === 'string') return v.length;
  try {
    return JSON.stringify(v).length;
  } catch {
    return String(v).length;
  }
}

function countLines(s: string): number {
  if (!s) return 0;
  let lines = 1;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

function makeL2Ref(id: string, i: number): string {
  return id ? `--msg=${id}` : `--from=${i} --to=${i + 1}`;
}

function previewError(v: unknown, max: number): string | undefined {
  if (v == null) return undefined;
  const raw = typeof v === 'string' ? v : (() => {
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  })();
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return undefined;
  return clean.length <= max ? clean : `${clean.slice(0, max)}…`;
}

function isWriteToolName(name: string): boolean {
  return /write|edit|replace|apply_patch|patch/i.test(name);
}

function extractArtifactPath(input: unknown): string | null {
  if (input == null) return null;
  let obj: unknown = input;
  if (typeof obj === 'string') {
    const trimmed = obj.trim();
    if (trimmed.startsWith('{')) {
      try {
        obj = JSON.parse(trimmed);
      } catch {
        // 回退正则抽路径
      }
    }
  }
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    const rec = obj as Record<string, unknown>;
    for (const k of [
      'path',
      'file',
      'filepath',
      'file_path',
      'filePath',
      'target_file',
      'targetFile',
      'dest',
    ]) {
      const v = rec[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
  }
  if (typeof input === 'string') {
    const tok = input
      .split(/[\s"'`,]+/)
      .find((t) => t.includes('/') || /\.(md|ts|tsx|js|jsx|json|py|go|rs|css|html)$/i.test(t));
    if (tok) return tok;
  }
  return null;
}

/**
 * 解析 turn 选择器：支持 `-2`（最后 2 个）、`3`、`2..5`、`2-5`、`1,3,5` 组合。
 * 空串或 undefined 返回 null（不按 turn 过滤）。
 */
export function parseTurnSelector(
  spec: string | undefined | null,
  availableTurns: number[],
): Set<number> | null {
  if (spec == null) return null;
  const trimmed = spec.trim();
  if (!trimmed) return null;

  const sorted = [...new Set(availableTurns)].sort((a, b) => a - b);
  const selected = new Set<number>();
  const tokens = trimmed.split(',').map((t) => t.trim());

  for (const tok of tokens) {
    if (!tok) {
      throw new Error(`invalid --turns="${spec}": empty segment (use e.g. -2, 3, 2..5, 1,3,5)`);
    }
    // 负整数 -N：取最后 N 个可用 turn
    if (/^-\d+$/.test(tok)) {
      const n = Number(tok.slice(1));
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`invalid --turns="${spec}": negative count "${tok}" must be <= -1`);
      }
      for (const t of sorted.slice(-n)) selected.add(t);
      continue;
    }
    // 闭区间 A..B 或 A-B（非负整数）
    const rangeMatch = tok.match(/^(\d+)(?:\.\.|-)(\d+)$/);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (start > end) {
        throw new Error(`invalid --turns="${spec}": range start > end in "${tok}"`);
      }
      for (const t of sorted) {
        if (t >= start && t <= end) selected.add(t);
      }
      continue;
    }
    // 单一非负整数
    if (/^\d+$/.test(tok)) {
      const n = Number(tok);
      if (sorted.includes(n)) selected.add(n);
      continue;
    }
    throw new Error(`invalid --turns="${spec}": token "${tok}" (use e.g. -2, 3, 2..5, 1,3,5)`);
  }

  return selected;
}

/**
 * L1 文本清理：保留完整对话正文不做截断，仅折叠超长内联 base64 data URI 或纯 base64 块。
 */
export function sanitizeL1Text(text: string, l2Ref: string): string {
  if (!text) return '';
  const afterUri = text.replace(BASE64_DATA_URI_RE, (_m, mime, payload) => {
    const cleanLen = String(payload).replace(/\s+/g, '').length;
    return `[base64 omitted (${mime}): ${cleanLen} chars; L2 detail ${l2Ref}]`;
  });
  // 纯 base64 块判定：必须存在 >= 200 连续无空白 base64 字符，避免把普通多行代码/英文单词误判为 base64
  if (afterUri.length >= 500 && /[A-Za-z0-9+/=]{200,}/.test(afterUri)) {
    const nonBase64 = afterUri.replace(/[A-Za-z0-9+/=\s]/g, '').length;
    if (nonBase64 / afterUri.length <= 0.05) {
      return `[base64 payload omitted: ${afterUri.length} chars; L2 detail ${l2Ref}]`;
    }
  }
  return afterUri;
}

/**
 * verbose 模式用：折叠写入类工具的大代码/diff 载荷，完整保留只读/命令类关键参数。
 */
export function compactL1ToolInput(
  input: unknown,
  l2Ref: string,
  opts: { maxToolInputChars?: number; maxWriteFieldChars?: number } = {},
): unknown {
  const maxInput = opts.maxToolInputChars ?? L1_DEFAULT_TOOL_INPUT_CHARS;
  const maxWrite = opts.maxWriteFieldChars ?? L1_DEFAULT_WRITE_FIELD_CHARS;

  const visit = (val: unknown, keyName?: string, depth = 0): unknown => {
    if (val == null || typeof val === 'number' || typeof val === 'boolean') return val;

    if (typeof val === 'string') {
      if (depth === 0 && (val.startsWith('{') || val.startsWith('['))) {
        try {
          const parsed = JSON.parse(val);
          if (parsed && typeof parsed === 'object') {
            return visit(parsed, undefined, 0);
          }
        } catch {
          // 非合法 JSON，按普通字符串处理
        }
      }
      if (keyName && WRITE_PAYLOAD_FIELDS.has(keyName) && val.length > maxWrite) {
        return `[omitted ${val.length} chars (${countLines(val)} lines); L2 detail ${l2Ref}]`;
      }
      const cleaned = sanitizeL1Text(val, l2Ref);
      if (cleaned.length > maxInput) {
        const omitted = cleaned.length - maxInput;
        return `${cleaned.slice(0, maxInput)}… [truncated ${omitted} chars; L2 detail ${l2Ref}]`;
      }
      return cleaned;
    }

    if (Array.isArray(val)) {
      if (depth > 4) return `[array(${val.length})]`;
      const cap = 20;
      const items = val.slice(0, cap).map((item) => visit(item, keyName, depth + 1));
      if (val.length > cap) {
        items.push(`… [${val.length - cap} more items; L2 detail ${l2Ref}]`);
      }
      return items;
    }

    if (typeof val === 'object') {
      if (depth > 4) return '[object]';
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        out[k] = visit(v, k, depth + 1);
      }
      return out;
    }

    return String(val);
  };

  return visit(input);
}

interface BurstToolEntry {
  i: number;
  kind: VerbKind;
  failed: boolean;
  soft: boolean;
}

function formatCondensedBurst(entries: BurstToolEntry[]): Extract<L1RoundItem, { kind: 'tool_burst' }> | null {
  if (!entries.length) return null;
  const order: VerbKind[] = [];
  const counts = new Map<VerbKind, number>();
  let failedCount = 0;
  let softCount = 0;

  for (const e of entries) {
    if (!counts.has(e.kind)) order.push(e.kind);
    counts.set(e.kind, (counts.get(e.kind) ?? 0) + 1);
    if (e.failed) failedCount += 1;
    if (e.soft) softCount += 1;
  }

  const labelBody = order
    .map((k) => {
      const n = counts.get(k) ?? 0;
      const meta = VERB_NOUN[k];
      return `${meta.verb} ${n} ${n === 1 ? meta.one : meta.many}`;
    })
    .join(', ');
  const suffix = failedCount > 0 ? ` · ${failedCount} failed` : '';

  return {
    kind: 'tool_burst',
    i_start: entries[0].i,
    i_end: entries[entries.length - 1].i + 1,
    label: `${labelBody}${suffix}`,
    tool_count: entries.length,
    failed_count: failedCount,
    soft_count: softCount,
  };
}

/**
 * 从统一 messages 构建按 Round/Turn 分组的 L1 确定性骨架。
 * 默认 toolDisplay='condensed'（突发折叠为 Grok TUI verb-count）；'verbose' 保留逐条参数与短报错。
 */
export function buildL1Rounds(
  messages: any[] | undefined | null,
  opts: BuildL1Options = {},
): L1Round[] {
  const list = Array.isArray(messages) ? messages : [];
  if (!list.length) return [];

  const toolDisplay: L1ToolDisplay = opts.toolDisplay ?? 'condensed';
  const { turnOf } = buildTurnIndex(list);
  const availableTurns = [...new Set(turnOf)].sort((a, b) => a - b);

  // 先确定保留的原始消息下标集合（切区间前已算好 canonical turn）
  let candidateIndices: number[] = [];
  if (opts.msgIds?.length) {
    const tokens = opts.msgIds.filter(Boolean);
    for (let i = 0; i < list.length; i++) {
      const id = String(msgInfo(list[i]).id || '');
      if (id && tokens.some((tok) => id === tok || id.startsWith(tok))) {
        candidateIndices.push(i);
      }
    }
  } else {
    const from = Math.max(0, opts.from ?? 0);
    const to = Math.min(list.length, opts.to ?? list.length);
    let turnSet: Set<number> | null = null;
    if (opts.turns != null && opts.turns.trim() !== '') {
      turnSet = parseTurnSelector(opts.turns, availableTurns);
    } else if (opts.recentTurns != null) {
      if (opts.recentTurns <= 0) return [];
      turnSet = new Set(availableTurns.slice(-opts.recentTurns));
    }
    for (let i = from; i < to; i++) {
      if (turnSet && !turnSet.has(turnOf[i])) continue;
      candidateIndices.push(i);
    }
  }

  if (!candidateIndices.length) return [];

  const maxToolInputChars = opts.maxToolInputChars ?? L1_DEFAULT_TOOL_INPUT_CHARS;
  const maxWriteFieldChars = opts.maxWriteFieldChars ?? L1_DEFAULT_WRITE_FIELD_CHARS;
  const maxErrorChars = opts.maxErrorChars ?? L1_DEFAULT_ERROR_CHARS;
  const hasToolFilter = Boolean(opts.tool || opts.status);

  // 按 turn 聚合原始消息下标
  const turnBuckets = new Map<number, number[]>();
  for (const absIdx of candidateIndices) {
    const turn = turnOf[absIdx] ?? 0;
    let bucket = turnBuckets.get(turn);
    if (!bucket) {
      bucket = [];
      turnBuckets.set(turn, bucket);
    }
    bucket.push(absIdx);
  }

  const rounds: L1Round[] = [];

  for (const turn of [...turnBuckets.keys()].sort((a, b) => a - b)) {
    const indices = turnBuckets.get(turn)!;
    const items: L1RoundItem[] = [];
    const artifacts: string[] = [];
    const seenArtifacts = new Set<string>();
    const keptIndices: number[] = [];

    let user_i: number | null = null;
    let user_id: string | null = null;
    let lastMsgRole = '';
    let lastMsgHasText = false;
    let toolCount = 0;
    let hardErrors = 0;
    let softErrors = 0;

    let burst: BurstToolEntry[] = [];
    const flushBurst = () => {
      if (toolDisplay === 'condensed' && burst.length > 0) {
        const b = formatCondensedBurst(burst);
        if (b) items.push(b);
      }
      burst = [];
    };

    for (const absIdx of indices) {
      const m = list[absIdx];
      const info = msgInfo(m);
      const role = String(info.role || '?');
      const id = String(info.id || '');
      const l2Ref = makeL2Ref(id, absIdx);
      const parts: any[] = Array.isArray(m?.parts) ? m.parts : [];
      const tRaw = info.time?.created ?? info.time?.start ?? info.created_at ?? null;
      const model = info.model?.modelID
        ? (info.model.providerID ? `${info.model.providerID}/${info.model.modelID}` : info.model.modelID)
        : (info.modelID || null);

      // 拆出当前消息的文本片段、reasoning 字数、工具事件（保持 part 顺序）
      let reasoningChars = 0;
      const msgChunks: Array<
        | { kind: 'text'; text: string }
        | { kind: 'tool'; tool: L1ToolEvent; rawName: string; rawInput: unknown; failed: boolean; soft: boolean }
      > = [];

      if (parts.length === 0) {
        const fallback = typeof m?.content === 'string'
          ? m.content
          : typeof m?.text === 'string'
            ? m.text
            : '';
        const cleaned = sanitizeL1Text(fallback.trimEnd(), l2Ref);
        if (cleaned.trim()) msgChunks.push({ kind: 'text', text: cleaned });
      } else {
        for (const p of parts) {
          if (!p || typeof p !== 'object') continue;
          const pType = p.type || '';
          if (pType === 'reasoning' || pType === 'thinking') {
            reasoningChars += lenOf(p.text);
            continue;
          }
          if (pType === 'text') {
            const raw = String(p.text ?? '').trimEnd();
            if (!raw.trim()) continue;
            msgChunks.push({ kind: 'text', text: sanitizeL1Text(raw, l2Ref) });
            continue;
          }
          if (isToolPart(p)) {
            const name = toolName(p);
            const status = toolStatus(p);
            const softInfo = classifyToolPartSoft(p);
            if (!matchToolFilter(name, status, softInfo.soft, opts.tool, opts.status)) {
              continue;
            }
            const input = p.state?.input ?? p.input ?? p.args;
            const output = p.state?.output ?? p.output ?? p.result;
            const error = p.state?.error ?? p.error;
            const details = extractToolDetailsFromPart(p);
            const durMs = resolveToolDurationMs(p, details);
            const outputLen = lenOf(output);
            const stLower = status.toLowerCase();
            const isHardFail =
              !softInfo.soft
              && (stLower.includes('error') || stLower.includes('fail') || error != null);
            const isErrorish = softInfo.soft || isHardFail;

            const evt: L1ToolEvent = {
              name,
              status,
              ...(p.callID || p.callId || p.toolCallId
                ? { call_id: String(p.callID || p.callId || p.toolCallId) }
                : {}),
              ...(durMs != null ? { dur_ms: durMs } : {}),
              ...(toolDisplay === 'verbose' && input != null && input !== ''
                ? {
                    input: compactL1ToolInput(input, l2Ref, {
                      maxToolInputChars,
                      maxWriteFieldChars,
                    }),
                  }
                : {}),
              output_len: outputLen,
              output_omitted: outputLen > 0,
              ...(softInfo.soft ? { soft: true, ...(softInfo.kind ? { soft_kind: softInfo.kind } : {}) } : {}),
            };
            if (toolDisplay === 'verbose' && isErrorish) {
              const errText = previewError(error ?? output, maxErrorChars);
              if (errText) evt.error_preview = errText;
            }
            msgChunks.push({
              kind: 'tool',
              tool: evt,
              rawName: name,
              rawInput: input,
              failed: isErrorish,
              soft: softInfo.soft,
            });
          }
        }
      }

      const matchedToolCount = msgChunks.filter((c) => c.kind === 'tool').length;
      if (hasToolFilter && role !== 'user' && matchedToolCount === 0) {
        continue;
      }

      keptIndices.push(absIdx);
      if (role === 'user' && user_i == null) {
        user_i = absIdx;
        user_id = id || null;
      }

      let hasVisibleTextInMsg = false;
      let attachedReasoning = false;
      // 合并相邻 text 片段，遇 tool 才自然切分
      let pendingTexts: string[] = [];
      const flushText = () => {
        if (!pendingTexts.length) return;
        flushBurst();
        hasVisibleTextInMsg = true;
        items.push({
          kind: 'message',
          i: absIdx,
          id,
          role,
          t: numOrNull(tRaw),
          ...(model ? { model: String(model) } : {}),
          text: pendingTexts.join('\n\n'),
          ...(!attachedReasoning && reasoningChars > 0
            ? { reasoning_omitted_chars: reasoningChars }
            : {}),
        });
        attachedReasoning = true;
        pendingTexts = [];
      };

      for (const ch of msgChunks) {
        if (ch.kind === 'text') {
          pendingTexts.push(ch.text);
          continue;
        }
        flushText();
        toolCount += 1;
        if (ch.soft) softErrors += 1;
        else if (ch.failed) hardErrors += 1;

        if (!ch.failed && isWriteToolName(ch.rawName) && artifacts.length < MAX_ARTIFACTS_PER_ROUND) {
          const p = extractArtifactPath(ch.rawInput);
          if (p && !seenArtifacts.has(p)) {
            seenArtifacts.add(p);
            artifacts.push(p);
          }
        }

        if (toolDisplay === 'condensed') {
          burst.push({
            i: absIdx,
            kind: classifyTool(ch.rawName),
            failed: ch.failed,
            soft: ch.soft,
          });
        } else {
          items.push({ kind: 'tool', i: absIdx, id, tool: ch.tool });
        }
      }
      flushText();

      lastMsgRole = role;
      lastMsgHasText = hasVisibleTextInMsg;
    }

    flushBurst();

    if (!keptIndices.length) continue;

    const completed = lastMsgRole === 'assistant' && lastMsgHasText;
    rounds.push({
      turn,
      status: completed ? 'completed' : 'interrupted',
      tool_display: toolDisplay,
      user_i,
      user_id,
      i_start: keptIndices[0],
      i_end: keptIndices[keptIndices.length - 1] + 1,
      message_count: keptIndices.length,
      tool_count: toolCount,
      tool_error_hard: hardErrors,
      tool_error_soft: softErrors,
      artifacts,
      items,
    });
  }

  return rounds;
}

function formatCompactInput(input: unknown): string {
  if (input == null) return '';
  if (typeof input === 'string') return input;
  try {
    return JSON.stringify(input);
  } catch {
    return String(input);
  }
}

/**
 * 将 L1Round 数组渲染为高信噪比 Markdown 骨架。
 */
export function formatL1RoundsMarkdown(
  rounds: L1Round[],
  meta: FormatL1MarkdownOptions = {},
): string {
  const includeHeader = meta.includeHeader ?? true;
  const hPrefix = '#'.repeat(meta.headingLevel ?? 2);
  const lines: string[] = [];

  if (includeHeader) {
    const title = (meta.title || meta.id || 'session').replace(/\s+/g, ' ').trim();
    lines.push(`# L1 Skeleton: ${title}`, '');
    if (meta.source || meta.id) {
      lines.push(`- **source**: \`${meta.source ?? '?'}\` · **id**: \`${meta.id ?? '?'}\``);
    }
    const displayMode = rounds[0]?.tool_display ?? 'condensed';
    const turnNote = meta.totalTurns != null
      ? `${rounds.length} / ${meta.totalTurns}`
      : `${rounds.length}`;
    const modeDesc = displayMode === 'condensed'
      ? 'full user/assistant text · condensed tool bursts · no thinking/output'
      : 'full user/assistant text · verbose tool inputs · no thinking/normal output';
    lines.push(`- **view**: \`l1\` (${displayMode}: ${modeDesc}) · **rounds**: ${turnNote}`, '');
  }

  if (!rounds.length) {
    lines.push('_(no matching rounds)_', '');
    return lines.join('\n');
  }

  for (const r of rounds) {
    const rangeStr = `msgs ${r.i_start}..${r.i_end - 1}`;
    const errBits: string[] = [];
    if (r.tool_error_hard > 0) errBits.push(`${r.tool_error_hard} hard-err`);
    if (r.tool_error_soft > 0) errBits.push(`${r.tool_error_soft} soft-err`);
    const metaBits = [rangeStr, `${r.tool_count} tools`, ...errBits].join(' · ');
    lines.push(`${hPrefix} Turn ${r.turn} [${r.status}] (${metaBits})`, '');

    if (r.artifacts.length) {
      lines.push(`- artifacts: ${r.artifacts.map((a) => `\`${a}\``).join(', ')}`, '');
    }

    for (const item of r.items) {
      if (item.kind === 'message') {
        const idBit = item.id ? `id=${item.id}` : `idx=${item.i}`;
        const modelBit = item.model ? ` · ${item.model}` : '';
        const reasonBit = item.reasoning_omitted_chars
          ? ` · _thinking omitted: ${item.reasoning_omitted_chars} chars_`
          : '';
        lines.push(`**[${item.i}] ${item.role}** (\`${idBit}\`${modelBit})${reasonBit}`, '', item.text, '');
      } else if (item.kind === 'tool_burst') {
        const span = item.i_end - item.i_start <= 1
          ? `msg ${item.i_start}`
          : `msgs ${item.i_start}..${item.i_end - 1}`;
        lines.push(`- _[${span}] ${item.label}_`, '');
      } else {
        const tool = item.tool;
        const mark = tool.soft ? '~' : /error|fail/i.test(tool.status) || tool.error_preview ? '!' : '';
        const durStr = tool.dur_ms != null ? ` ${tool.dur_ms}ms` : '';
        const l2Ref = makeL2Ref(item.id, item.i);
        const outNote = tool.output_omitted
          ? `output omitted: ${tool.output_len} chars -> detail ${l2Ref}`
          : 'no output';
        const inputStr = tool.input != null ? ` | in: \`${formatCompactInput(tool.input)}\`` : '';
        lines.push(`- \`${mark}${tool.name}\` [${tool.status}${durStr}]${inputStr} _(${outNote})_`);
        if (tool.error_preview) {
          lines.push(`  - error: ${tool.error_preview}`);
        }
      }
    }
    if (lines.length && lines[lines.length - 1] !== '') {
      lines.push('');
    }
  }

  return lines.join('\n');
}
