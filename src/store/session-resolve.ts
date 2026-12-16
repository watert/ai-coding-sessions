/**
 * Session 引用解析 + cwd 过滤（P0 handoff / list --cwd）
 * ref: latest | native id | path | free-text title
 */

import path from 'node:path';
import { resolveHomeDir } from '../lib/home-paths';
import { isSourceId, type SourceId } from './schema';
import type { UnifiedSessionInfo } from '../sources/types';

export type ResolveMatchKind = 'id' | 'latest' | 'title' | 'path';

export interface ResolvedSession {
  ok: true;
  session: UnifiedSessionInfo;
  match: ResolveMatchKind;
}

export interface ResolveAmbiguous {
  ok: false;
  error: 'ambiguous';
  reference: string;
  matches: Array<{
    id: string;
    source: string;
    title: string | null;
    directory: string | null;
    project_name: string | null;
    last_active_at_iso: string | null;
  }>;
  message: string;
}

export interface ResolveNotFound {
  ok: false;
  error: 'not_found';
  reference: string;
  message: string;
}

export type ResolveResult = ResolvedSession | ResolveAmbiguous | ResolveNotFound;

/** 规范化 cwd/路径：expand ~、绝对化、去尾斜杠 */
export function normalizeCwd(input: string, baseCwd: string = process.cwd()): string {
  let s = String(input || '').trim();
  if (!s) return '';
  if (s === '.' || s === './') s = baseCwd;
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    s = path.join(resolveHomeDir(), s.slice(2));
  }
  try {
    s = path.resolve(baseCwd, s);
  } catch {
    // keep
  }
  // 统一分隔符，去尾 /
  s = s.replace(/\\/g, '/');
  while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

/**
 * 会话元数据里存的是「项目路径」而非 CLI 入参：只认绝对路径 / ~/ / 盘符，
 * 不能把相对项目名（如 housipaya、user-docs）按 process.cwd() 补全，
 * 否则 --cwd 结果会随调用方所在目录漂移。
 */
function normalizeStoredPath(input: unknown): string {
  if (typeof input !== 'string') return '';
  const s = input.trim();
  if (!s) return '';
  const pathLike =
    s.startsWith('/') ||
    s.startsWith('~/') ||
    s.startsWith('~\\') ||
    /^[A-Za-z]:[\\/]/.test(s) ||
    s.startsWith('\\\\');
  if (!pathLike) return '';
  // base 用 '/'：绝对路径/展开后的 home 路径不应受 process.cwd() 影响
  return normalizeCwd(s, '/');
}

/** session 上可能代表「项目/工作目录」的路径候选 */
export function sessionPathCandidates(s: UnifiedSessionInfo): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [s.project_worktree, s.project_name, s.project_id, s.directory]) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    // 仅保留像路径的（绝对路径 / ~/ / 盘符 / UNC）
    const n = normalizeStoredPath(raw);
    if (!n || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

/**
 * cwd 匹配：exact 或互为祖先（repo 与 worktree / 子目录）
 * 默认匹配 project_worktree / project_name / project_id；
 * directory 多为 session 存储路径，仅 exact 时计入（避免 kimi 内部 dir 误伤）
 */
export function matchesCwd(
  session: UnifiedSessionInfo,
  cwd: string,
  opts?: { baseCwd?: string; includeDirectoryPrefix?: boolean },
): boolean {
  const target = normalizeCwd(cwd, opts?.baseCwd);
  if (!target) return true;

  const projectish = [session.project_worktree, session.project_name, session.project_id]
    .map((v) => normalizeStoredPath(v))
    .filter(Boolean);

  for (const n of projectish) {
    if (n === target) return true;
    if (n.startsWith(`${target}/`) || target.startsWith(`${n}/`)) return true;
  }

  const d = normalizeStoredPath(session.directory);
  if (d) {
    if (d === target) return true;
    if (opts?.includeDirectoryPrefix && (d.startsWith(`${target}/`) || target.startsWith(`${d}/`))) {
      return true;
    }
  }

  return false;
}

export function filterSessionsByCwd(
  sessions: UnifiedSessionInfo[],
  cwd: string | undefined | null,
  opts?: { baseCwd?: string; includeDirectoryPrefix?: boolean },
): UnifiedSessionInfo[] {
  if (!cwd || !String(cwd).trim()) return sessions;
  return sessions.filter((s) => matchesCwd(s, cwd, opts));
}

function titleNorm(s?: string | null): string {
  return String(s || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** display + custom + 源标题，供 resolve 子串匹配 */
function sessionTitleHaystack(s: UnifiedSessionInfo): string {
  return [s.title, s.custom_title, s.source_title].map(titleNorm).filter(Boolean).join('\n');
}

function compactMatch(s: UnifiedSessionInfo) {
  return {
    id: s.id,
    source: String(s.source || ''),
    title: s.title ?? null,
    directory: s.directory || null,
    project_name: (s.project_name as string) || null,
    last_active_at_iso: s.last_active_at_iso ?? null,
  };
}

function activityMs(s: UnifiedSessionInfo): number {
  if (s.last_active_at_iso) {
    const t = Date.parse(s.last_active_at_iso);
    if (Number.isFinite(t)) return t;
  }
  return s.time_updated || s.time_created || 0;
}

/** 从路径 basename 猜 session id */
export function sessionIdFromPath(ref: string): string | null {
  const base = path.basename(ref).replace(/\.jsonl(\.zstd?)?$/i, '');
  // uuid
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(base)) {
    return base;
  }
  // rollout-...-uuid
  const m = base.match(
    /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i,
  );
  if (m) return m[1];
  // ses_ / session_ / DSH session-<uuid>
  if (/^(ses_|session[_-])/i.test(base) && base.length >= 8) return base;
  // 豆包 Desktop conversationId(纯数字 15-20 位)
  if (/^\d{15,20}$/.test(base)) return base;
  // MiniMax Code mvs_<hex>
  if (/^mvs_/i.test(base) && base.length >= 8) return base;
  // grok-like 019f...
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(base)) {
    return base;
  }
  if (/^[0-9a-f]{8}-[0-9a-f-]{20,}$/i.test(base) && base.length >= 20) return base;
  return null;
}

function looksLikePath(ref: string): boolean {
  return (
    ref.includes('/') ||
    ref.includes('\\') ||
    ref.endsWith('.jsonl') ||
    ref.endsWith('.jsonl.zst') ||
    ref.endsWith('.jsonl.zstd') ||
    /^[A-Za-z]:/.test(ref)
  );
}

/**
 * 解析会话引用输入：支持 Web URL、`<id>?source=...` 片段与本地 session 文件路径。
 * 本地 `.jsonl` / `.jsonl.zst` 路径完整保留，避免被剥成 basename 破坏后续路径识别。
 */
export function parseSessionRefInput(raw: string): { ref: string; sourceHint?: SourceId } {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { ref: '' };

  const qIdx = trimmed.indexOf('?');
  let pathPart = (qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed).trim();
  let sourceHint: SourceId | undefined;

  if (qIdx >= 0) {
    const rawQuery = trimmed.slice(qIdx + 1).split('#')[0];
    const params = new URLSearchParams(rawQuery);
    const src = params.get('source')?.trim();
    if (src && isSourceId(src)) {
      sourceHint = src;
    }
  } else if (/^https?:\/\//i.test(pathPart)) {
    pathPart = pathPart.split('#')[0].trim();
  }

  // 保留真实本地 .jsonl / .jsonl.zst 文件路径
  if (/\.jsonl(\.zstd?)?$/i.test(pathPart) && !/^https?:\/\//i.test(pathPart)) {
    return { ref: pathPart, sourceHint };
  }

  // 完整 http(s) URL：取最后一个非空 path segment
  if (/^https?:\/\//i.test(pathPart)) {
    try {
      const u = new URL(pathPart);
      const segs = u.pathname.split('/').filter(Boolean);
      const last = segs[segs.length - 1] ?? '';
      return { ref: decodeURIComponent(last), sourceHint };
    } catch {
      const segs = pathPart.split('/').filter(Boolean);
      return { ref: segs[segs.length - 1] ?? pathPart, sourceHint };
    }
  }

  // Web 相对路径（如 /myboard/coding-sessions/<id>、/dev/...、/coding-sessions/<id>）
  if (
    /^\/?(myboard|dev|coding-sessions)\//i.test(pathPart) ||
    pathPart.includes('/coding-sessions/')
  ) {
    const segs = pathPart.split('/').filter(Boolean);
    const last = segs[segs.length - 1] ?? '';
    let decoded = last;
    try {
      decoded = decodeURIComponent(last);
    } catch {
      // 保留原始片段
    }
    return { ref: decoded, sourceHint };
  }

  return { ref: pathPart, sourceHint };
}

/**
 * 在已过滤的 session 列表上解析 ref。
 * - 空 / latest → 最近一条
 * - 路径 → 抽 id
 * - 精确 id（不区分大小写）
 * - id 前缀（>=6 字符且非路径）
 * - 其余 → title 子串（歧义返回 candidates）
 */
export function resolveSessionRef(
  sessions: UnifiedSessionInfo[],
  ref?: string | null,
  opts?: { preferRoots?: boolean },
): ResolveResult {
  const { ref: raw, sourceHint } = parseSessionRefInput(ref ?? '');

  let scopedAll = sessions.slice().sort((a, b) => activityMs(b) - activityMs(a));
  let pool = scopedAll.slice();
  if (opts?.preferRoots) {
    const roots = pool.filter((s) => s.parent_id == null || s.parent_id === '');
    if (roots.length) pool = roots;
  }

  // 若 URL/片段带有有效 sourceHint 且对应集合内有记录，优先收窄池子
  if (sourceHint) {
    const hintedPool = pool.filter((s) => s.source === sourceHint);
    if (hintedPool.length > 0) pool = hintedPool;
    const hintedAll = scopedAll.filter((s) => s.source === sourceHint);
    if (hintedAll.length > 0) scopedAll = hintedAll;
  }

  if (!raw || raw.toLowerCase() === 'latest') {
    if (!pool.length) {
      return {
        ok: false,
        error: 'not_found',
        reference: raw || 'latest',
        message: 'no session matched filters (cwd/source/window)',
      };
    }
    return { ok: true, session: pool[0], match: 'latest' };
  }

  // path → id
  const isPathRef = looksLikePath(raw);
  if (isPathRef) {
    const id = sessionIdFromPath(raw);
    if (id) {
      const hit = pool.find((s) => s.id.toLowerCase() === id.toLowerCase());
      if (hit) return { ok: true, session: hit, match: 'path' };
      // 也在未 preferRoots 的全集再找一次
      const hit2 = scopedAll.find((s) => s.id.toLowerCase() === id.toLowerCase());
      if (hit2) return { ok: true, session: hit2, match: 'path' };
      return {
        ok: false,
        error: 'not_found',
        reference: raw,
        message: `no session for path id ${id}`,
      };
    }
  }

  // exact id
  const exact = pool.filter((s) => s.id.toLowerCase() === raw.toLowerCase());
  if (exact.length === 1) return { ok: true, session: exact[0], match: 'id' };
  if (exact.length > 1) {
    // 跨 source 同 id 极少；仍按 ambiguous
    return {
      ok: false,
      error: 'ambiguous',
      reference: raw,
      matches: exact.map(compactMatch),
      message: `id ${raw} matched ${exact.length} sessions; pass --source=`,
    };
  }
  // 全集 id（含 subagent）
  const exactAll = scopedAll.filter((s) => s.id.toLowerCase() === raw.toLowerCase());
  if (exactAll.length === 1) return { ok: true, session: exactAll[0], match: 'id' };
  if (exactAll.length > 1) {
    return {
      ok: false,
      error: 'ambiguous',
      reference: raw,
      matches: exactAll.slice(0, 20).map(compactMatch),
      message: `id ${raw} matched ${exactAll.length} sessions; pass --source=`,
    };
  }

  // id prefix（>=6 字符且非路径）
  if (raw.length >= 6 && !isPathRef) {
    const prefixLower = raw.toLowerCase();
    const prefixHits = pool.filter((s) => s.id.toLowerCase().startsWith(prefixLower));
    if (prefixHits.length === 1) return { ok: true, session: prefixHits[0], match: 'id' };
    if (prefixHits.length > 1) {
      return {
        ok: false,
        error: 'ambiguous',
        reference: raw,
        matches: prefixHits.slice(0, 20).map(compactMatch),
        message: `id prefix ${raw} matched ${prefixHits.length} sessions; pass more characters or --source=`,
      };
    }
    const prefixAll = scopedAll.filter((s) => s.id.toLowerCase().startsWith(prefixLower));
    if (prefixAll.length === 1) return { ok: true, session: prefixAll[0], match: 'id' };
    if (prefixAll.length > 1) {
      return {
        ok: false,
        error: 'ambiguous',
        reference: raw,
        matches: prefixAll.slice(0, 20).map(compactMatch),
        message: `id prefix ${raw} matched ${prefixAll.length} sessions; pass more characters or --source=`,
      };
    }
  }

  // title substring（display / custom / 源标题）
  const q = raw.toLowerCase().replace(/\s+/g, ' ').trim();
  const titleHits = pool.filter((s) => sessionTitleHaystack(s).includes(q));
  if (titleHits.length === 1) return { ok: true, session: titleHits[0], match: 'title' };
  if (titleHits.length > 1) {
    return {
      ok: false,
      error: 'ambiguous',
      reference: raw,
      matches: titleHits.slice(0, 20).map(compactMatch),
      message: `title ${JSON.stringify(raw)} matched ${titleHits.length} sessions; pick --id= or refine --ref=`,
    };
  }

  return {
    ok: false,
    error: 'not_found',
    reference: raw,
    message: `no session matched ${JSON.stringify(raw)}`,
  };
}
