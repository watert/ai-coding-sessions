/**
 * assistant 可见文本抽取与物化（session 级一行, texts 走 JSON 列）:
 * 口径 = message.parts 中 type==='text' 的 part（默认只取 assistant, 排除 reasoning/thinking/tool/文件快照）。
 * 数据源: live detail messages (texts --build 增量物化); 这是"会话正文"最适合进检索语料的一层
 *   对比: user prompts 一半是「继续」类短指令、字符量又被少量大粘贴吃掉; tool I/O 是 text 的十倍量级噪音。
 */
import type { SourceId } from './schema';
import { getStoreDb } from './db';

export interface TextPartEvent {
  /** session 内 text part 序号 (0..N) */
  idx: number;
  /** assistant | user (user 仅在 --include-user 时收录) */
  role: string;
  text: string;
  msg_idx: number;
  /** 与 session-tool-calls 同口径: 遇 user message 递增 */
  turn: number;
  created_at: number | null;
  /** --max-chars 截断标记（head/tail 各半拼接） */
  truncated?: boolean;
}

export interface SessionTextsRecord {
  source: SourceId;
  session_id: string;
  part_count: number;
  chars: number;
  texts: TextPartEvent[];
  built_at: number;
}

export interface ExtractTextPartsOptions {
  /** 收录 user role 的 text part（默认只 assistant） */
  includeUser?: boolean;
  /** 单 part 字符上限（head/tail 各半 + '…'）; 0 / 缺省 = 不截断 */
  maxCharsPerPart?: number;
}

/** 与 query.ts truncatePromptHeadTail 同口径: 截头尾各半, 中间省略 */
function truncateHeadTail(s: string, max: number): { text: string; truncated: boolean } {
  if (max <= 0 || s.length <= max) return { text: s, truncated: false };
  const head = Math.ceil(max / 2);
  const tail = max - head;
  return { text: `${s.slice(0, head)}…${s.slice(s.length - tail)}`, truncated: true };
}

/** 是否 text part: 显式 type='text', 或未标 type 但带 text 字段（兼容少数 source） */
function isTextPart(p: any): boolean {
  if (!p) return false;
  if (p.type === 'text') return true;
  return (p.type == null || p.type === '') && typeof p.text === 'string';
}

/**
 * 从 unified detail messages 抽取可见文本 part（默认 assistant 侧）。
 * 空白 part 跳过; 不触碰 reasoning / tool / snapshot。
 */
export function extractTextParts(
  messages: any[] | undefined | null,
  opts: ExtractTextPartsOptions = {},
): TextPartEvent[] {
  const skipUser = !opts.includeUser;
  const maxChars = opts.maxCharsPerPart ?? 0;
  const out: TextPartEvent[] = [];
  let turn = -1;

  for (let i = 0; i < (messages?.length ?? 0); i++) {
    const m = messages![i];
    const info = m?.info || m || {};
    if (info.role === 'user') turn += 1;
    const role = String(info.role ?? 'assistant');
    if (role === 'user' && skipUser) continue;

    const createdAt = (info.time || {})?.created ?? (info.time || {})?.start ?? info.created_at ?? null;
    for (const p of m?.parts || []) {
      if (!isTextPart(p)) continue;
      const raw = String((p as any).text ?? '');
      if (!raw.trim()) continue;
      const { text, truncated } = truncateHeadTail(raw, maxChars);
      out.push({
        idx: out.length,
        role,
        text,
        msg_idx: i,
        turn: turn < 0 ? 0 : turn,
        created_at: typeof createdAt === 'number' ? createdAt : null,
        ...(truncated ? { truncated: true } : {}),
      });
    }
  }
  return out;
}

/** 把 parts 拼成单段正文（content-search 等消费方直接可用） */
export function flattenTextParts(events: TextPartEvent[], sep = '\n\n'): string {
  return events.map((e) => e.text).join(sep);
}

/** 导出侧截断（幂等）: 对已物化的 parts 再套一次 --max-chars, 保证 cache-first 与 --live 口径一致 */
export function shapeTextParts(events: TextPartEvent[], maxChars?: number): TextPartEvent[] {
  if (!maxChars || maxChars <= 0) return events;
  return events.map((e) => {
    const { text, truncated } = truncateHeadTail(e.text, maxChars);
    return truncated ? { ...e, text, truncated: true } : e;
  });
}

// ==================== 物化表读写 ====================

/**
 * 全量替换某 session 的物化行（事务内 DELETE + INSERT; session 级一行, 空 part 也写以承载 built_at）。
 * 注: 调用方负责「消息拉取失败 / 拿不到 messages」时不调用本函数, 让下次增量重试（见 cli.ts runTextsBuild）。
 */
export function replaceTexts(
  source: SourceId,
  sessionId: string,
  events: TextPartEvent[],
  builtAt = Date.now(),
): number {
  const db = getStoreDb();
  const chars = events.reduce((n, e) => n + e.text.length, 0);
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM session_texts WHERE source = ? AND session_id = ?').run(source, sessionId);
    db.prepare(
      'INSERT INTO session_texts (source, session_id, part_count, chars, texts, built_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(source, sessionId, events.length, chars, JSON.stringify(events), builtAt);
  });
  tx();
  return events.length;
}

/** 某 session 的物化时间（无行返回 null） */
export function getTextsBuiltAt(source: SourceId, sessionId: string): number | null {
  const db = getStoreDb();
  const row = db
    .prepare('SELECT built_at FROM session_texts WHERE source = ? AND session_id = ?')
    .get(source, sessionId) as { built_at: number | null } | undefined;
  return row?.built_at ?? null;
}

/** 读某 session 的物化记录（JSON 还原为 part 数组） */
export function getSessionTexts(source: SourceId, sessionId: string): SessionTextsRecord | null {
  const db = getStoreDb();
  const row = db
    .prepare('SELECT source, session_id, part_count, chars, texts, built_at FROM session_texts WHERE source = ? AND session_id = ?')
    .get(source, sessionId) as any;
  if (!row) return null;
  let texts: TextPartEvent[] = [];
  try {
    texts = JSON.parse(row.texts);
  } catch {
    /* 理论不会发生: 写入侧 stringify */
  }
  return {
    source: row.source,
    session_id: row.session_id,
    part_count: row.part_count,
    chars: row.chars,
    texts,
    built_at: row.built_at,
  };
}

export interface TextsCoverage {
  sessions: number;
  parts: number;
  chars: number;
  min_built_at: number | null;
  max_built_at: number | null;
}

/** 物化表覆盖快照（--build 后回报, 判断是否补齐窗口 / 是否空表） */
export function textsCoverage(source?: SourceId | 'all'): TextsCoverage {
  const db = getStoreDb();
  const scoped = !!source && source !== 'all';
  const row = db
    .prepare(
      `SELECT COUNT(*) AS sessions, COALESCE(SUM(part_count), 0) AS parts, COALESCE(SUM(chars), 0) AS chars,
              MIN(built_at) AS min_at, MAX(built_at) AS max_at
       FROM session_texts${scoped ? ' WHERE source = ?' : ''}`,
    )
    .get(...(scoped ? [source as string] : [])) as any;
  return {
    sessions: row?.sessions ?? 0,
    parts: row?.parts ?? 0,
    chars: row?.chars ?? 0,
    min_built_at: row?.min_at ?? null,
    max_built_at: row?.max_at ?? null,
  };
}
