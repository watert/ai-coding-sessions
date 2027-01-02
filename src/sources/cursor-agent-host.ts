/**
 * Grok Build Desktop (prev Cursor, molten v3.32+) agent-host-daemon 本地数据访问
 *
 * 目录：~/.grok/agent-host-daemon/（env: CURSOR_AGENT_HOST_DIR / GROK_HOME）
 *   - sessions/<sid>/meta.json
 *   - sessions/<sid>/session.sqlite（WAL 模式；cursorDiskKV 存 agentHost:prompt:* / turns:* / agentKv:blob:*）
 *   - data.sqlite（execConfig / requestedModel）
 *
 * 无 billed usage；rootBlob.tail.#5 提供 promptTokenBreakdown（末次上下文窗口快照）。
 */

import fs from 'fs';
import path from 'path';
import { resolveDataRoot, resolveHomeDir } from '../lib/home-paths';
import { toReadonlyUri } from '../lib/sqlite';
import type { CursorComposerData, CursorSessionItem } from './cursor-code';
import type { UnifiedMessage } from './types';

// ==================== 路径 ====================

/** ~/.grok/agent-host-daemon ：CURSOR_AGENT_HOST_DIR → GROK_HOME/agent-host-daemon → 默认 */
export function resolveCursorAgentHostRoot(env: NodeJS.ProcessEnv = process.env): string {
  const home = resolveHomeDir(env);
  const direct = env.CURSOR_AGENT_HOST_DIR?.trim();
  const grokHome = !direct ? env.GROK_HOME?.trim() : undefined;
  const normalize = (p: string) => {
    const abs = path.resolve(p);
    if (direct) return abs;
    return path.basename(abs) === 'agent-host-daemon' ? abs : path.join(abs, 'agent-host-daemon');
  };

  return resolveDataRoot({
    envValue: direct || grokHome,
    defaults: [path.join(home, '.grok', 'agent-host-daemon')],
    normalize,
    isOk: (p) => {
      try {
        return fs.existsSync(path.join(p, 'sessions')) || fs.existsSync(path.join(p, 'data.sqlite'));
      } catch {
        return false;
      }
    },
  });
}

// ==================== 类型 ====================

export type AgentHostMeta = {
  schemaVersion?: number;
  sessionId?: string;
  origin?: string;
  createdAtMs?: number;
  updatedAtMs?: number;
  title?: string;
  isArchived?: boolean;
  workspacePaths?: string[];
  latestRootBlobIdHex?: string;
};

export type AgentHostRequestedModel = {
  modelId?: string;
  params: Record<string, string>;
};

export type AgentHostRootHeader = {
  version?: number;
  promptPrefix?: string[];
  summarySlot?: string[];
  body?: [number, number];
  lastTurn?: string;
  turns?: [number, number];
  archives?: [number, number];
  structureId?: string;
};

export type AgentHostRootInfo = {
  header: AgentHostRootHeader;
  promptTokenBreakdown?: CursorComposerData['promptTokenBreakdown'];
  workspacePath?: string;
  createdAtMs?: number;
  lastTurnStatus?: number;
  lastTurnStartMs?: number;
  lastTurnEndMs?: number;
};

export type AgentHostStepTiming = {
  kind: 'reasoning' | 'text' | 'tool';
  toolCallId?: string;
  startMs?: number;
  endMs?: number;
  durationMs?: number;
};

export type AgentHostTurnInfo = {
  turnId?: string;
  status?: number;
  startMs?: number;
  endMs?: number;
  userCreatedMs?: number;
  steps: AgentHostStepTiming[];
};

export type AgentHostPromptMessage = {
  role?: string;
  content?: string | Array<Record<string, any>>;
  id?: string;
  providerOptions?: Record<string, any>;
};

export type AgentHostSessionData = {
  meta: AgentHostMeta;
  root: AgentHostRootInfo | null;
  prompts: AgentHostPromptMessage[];
  turns: AgentHostTurnInfo[];
  requestedModel?: AgentHostRequestedModel | null;
};

// ==================== 轻量 Protobuf Wire Reader ====================

type ProtoFieldHandler = (fieldNo: number, wireType: number, val: bigint | Uint8Array) => void;

function readVarint(buf: Uint8Array, pos: number): [bigint, number] | null {
  let result = 0n;
  let shift = 0n;
  let i = pos;
  while (i < buf.length && shift < 70n) {
    const b = buf[i++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [result, i];
    shift += 7n;
  }
  return null;
}

function forEachProtoField(buf: Uint8Array, fn: ProtoFieldHandler): void {
  let i = 0;
  while (i < buf.length) {
    const tagRes = readVarint(buf, i);
    if (!tagRes) break;
    const [tag, nextPos] = tagRes;
    i = nextPos;
    const fieldNo = Number(tag >> 3n);
    const wireType = Number(tag & 7n);
    if (fieldNo <= 0) break;

    if (wireType === 0) {
      const vRes = readVarint(buf, i);
      if (!vRes) break;
      i = vRes[1];
      fn(fieldNo, wireType, vRes[0]);
    } else if (wireType === 1) {
      if (i + 8 > buf.length) break;
      fn(fieldNo, wireType, buf.subarray(i, i + 8));
      i += 8;
    } else if (wireType === 2) {
      const lenRes = readVarint(buf, i);
      if (!lenRes) break;
      const len = Number(lenRes[0]);
      i = lenRes[1];
      if (len < 0 || i + len > buf.length) break;
      fn(fieldNo, wireType, buf.subarray(i, i + len));
      i += len;
    } else if (wireType === 5) {
      if (i + 4 > buf.length) break;
      fn(fieldNo, wireType, buf.subarray(i, i + 4));
      i += 4;
    } else {
      break;
    }
  }
}

function bytesToUtf8(b: Uint8Array): string {
  return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('utf8');
}

function bytesToHex(b: Uint8Array): string {
  return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('hex');
}

function toSafeMs(v: bigint): number | undefined {
  const n = Number(v);
  // 合理毫秒时间窗：2020-01-01 ~ 2100-01-01
  if (Number.isFinite(n) && n > 1_577_836_800_000 && n < 4_102_444_800_000) return n;
  return undefined;
}

function fileUriToPath(raw: string): string {
  if (!raw) return '';
  if (!raw.startsWith('file://')) return raw;
  try {
    return decodeURIComponent(raw.slice('file://'.length));
  } catch {
    return raw.slice('file://'.length);
  }
}

// ==================== Protobuf 解码 ====================

/** 解码 data.sqlite cursorDiskKV 中的 agentHostDaemon:requestedModel:<sid> */
export function decodeRequestedModel(buf: Uint8Array): AgentHostRequestedModel {
  const out: AgentHostRequestedModel = { params: {} };
  forEachProtoField(buf, (f, w, v) => {
    if (f === 1 && w === 2 && v instanceof Uint8Array) {
      const s = bytesToUtf8(v).trim();
      if (s) out.modelId = s;
    } else if (f === 3 && w === 2 && v instanceof Uint8Array) {
      let k = '';
      let val = '';
      forEachProtoField(v, (sf, sw, sv) => {
        if (sf === 1 && sw === 2 && sv instanceof Uint8Array) k = bytesToUtf8(sv).trim();
        else if (sf === 2 && sw === 2 && sv instanceof Uint8Array) val = bytesToUtf8(sv).trim();
      });
      if (k) out.params[k] = val;
    }
  });
  return out;
}

function decodePromptTokenBreakdown(
  buf: Uint8Array,
): CursorComposerData['promptTokenBreakdown'] | undefined {
  let totalUsedTokens = 0;
  let maxTokens = 0;
  const categories: Array<{ id?: string; label?: string; estimatedTokens?: number }> = [];

  forEachProtoField(buf, (f, w, v) => {
    if (f === 1 && w === 0 && typeof v === 'bigint') {
      totalUsedTokens = Number(v);
    } else if (f === 2 && w === 0 && typeof v === 'bigint') {
      maxTokens = Number(v);
    } else if (f === 3 && w === 2 && v instanceof Uint8Array) {
      forEachProtoField(v, (sf, sw, sv) => {
        if (sf === 1 && sw === 0 && typeof sv === 'bigint' && !totalUsedTokens) {
          totalUsedTokens = Number(sv);
        } else if (sf === 2 && sw === 0 && typeof sv === 'bigint' && !maxTokens) {
          maxTokens = Number(sv);
        } else if (sf === 3 && sw === 2 && sv instanceof Uint8Array) {
          let id = '';
          let label = '';
          let tokens = 0;
          forEachProtoField(sv, (cf, cw, cv) => {
            if (cf === 1 && cw === 2 && cv instanceof Uint8Array) id = bytesToUtf8(cv);
            else if (cf === 2 && cw === 2 && cv instanceof Uint8Array) label = bytesToUtf8(cv);
            else if (cf === 3 && cw === 0 && typeof cv === 'bigint') tokens = Number(cv);
          });
          if (id || label || tokens > 0) {
            categories.push({ id: id || undefined, label: label || undefined, estimatedTokens: tokens });
          }
        }
      });
    }
  });

  if (totalUsedTokens <= 0 && !categories.length) return undefined;
  return { totalUsedTokens, maxTokens, categories };
}

/** 解码 session.sqlite 中的 rootBlob: [4B LE jsonLen][JSON header][protobuf tail] */
export function decodeRootBlob(buf: Uint8Array): AgentHostRootInfo | null {
  if (buf.length < 6) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const jsonLen = dv.getUint32(0, true);
  if (jsonLen <= 0 || 4 + jsonLen > buf.length || buf[4] !== 0x7b) return null;

  let header: AgentHostRootHeader;
  try {
    header = JSON.parse(bytesToUtf8(buf.subarray(4, 4 + jsonLen))) as AgentHostRootHeader;
  } catch {
    return null;
  }

  const out: AgentHostRootInfo = { header };
  const tail = buf.subarray(4 + jsonLen);
  if (!tail.length) return out;

  forEachProtoField(tail, (f, w, v) => {
    if (f === 5 && w === 2 && v instanceof Uint8Array) {
      out.promptTokenBreakdown = decodePromptTokenBreakdown(v);
    } else if (f === 9 && w === 2 && v instanceof Uint8Array) {
      const p = fileUriToPath(bytesToUtf8(v).trim());
      if (p) out.workspacePath = p;
    } else if (f === 26 && w === 0 && typeof v === 'bigint') {
      out.createdAtMs = toSafeMs(v);
    } else if (f === 52 && w === 2 && v instanceof Uint8Array) {
      forEachProtoField(v, (sf, sw, sv) => {
        if (sf === 2 && sw === 0 && typeof sv === 'bigint') out.lastTurnStatus = Number(sv);
        else if (sf === 3 && sw === 0 && typeof sv === 'bigint') out.lastTurnStartMs = toSafeMs(sv);
        else if (sf === 4 && sw === 0 && typeof sv === 'bigint') out.lastTurnEndMs = toSafeMs(sv);
      });
    }
  });
  return out;
}

function decodeStepTiming(stepBuf: Uint8Array): AgentHostStepTiming | null {
  let result: AgentHostStepTiming | null = null;
  forEachProtoField(stepBuf, (f, w, v) => {
    if (w !== 2 || !(v instanceof Uint8Array)) return;
    if (f === 3) {
      let startMs: number | undefined;
      let endMs: number | undefined;
      let durationMs: number | undefined;
      forEachProtoField(v, (sf, sw, sv) => {
        if (sw !== 0 || typeof sv !== 'bigint') return;
        if (sf === 2) durationMs = Number(sv);
        else if (sf === 3) startMs = toSafeMs(sv);
        else if (sf === 4) endMs = toSafeMs(sv);
      });
      result = { kind: 'reasoning', startMs, endMs, durationMs };
    } else if (f === 1) {
      let startMs: number | undefined;
      let endMs: number | undefined;
      forEachProtoField(v, (sf, sw, sv) => {
        if (sw !== 0 || typeof sv !== 'bigint') return;
        if (sf === 2) startMs = toSafeMs(sv);
        else if (sf === 3) endMs = toSafeMs(sv);
      });
      result = { kind: 'text', startMs, endMs };
    } else if (f === 2) {
      let toolCallId: string | undefined;
      let startMs: number | undefined;
      let endMs: number | undefined;
      forEachProtoField(v, (sf, sw, sv) => {
        if (sf === 57 && sw === 2 && sv instanceof Uint8Array) toolCallId = bytesToUtf8(sv).trim();
        else if (sf === 59 && sw === 0 && typeof sv === 'bigint') startMs = toSafeMs(sv);
        else if (sf === 60 && sw === 0 && typeof sv === 'bigint') endMs = toSafeMs(sv);
      });
      result = { kind: 'tool', toolCallId, startMs, endMs };
    }
  });
  return result;
}

/** 解码 turn protobuf（agentHost:turns:* 或 rootBlob.header.lastTurn） */
export function decodeTurnBlob(
  buf: Uint8Array,
  getBlob: (hex: string) => Uint8Array | null,
): AgentHostTurnInfo {
  const out: AgentHostTurnInfo = { steps: [] };
  let inner: Uint8Array | null = null;
  forEachProtoField(buf, (f, w, v) => {
    if (f === 1 && w === 2 && v instanceof Uint8Array && !inner) inner = v;
  });
  if (!inner) return out;

  forEachProtoField(inner, (f, w, v) => {
    if (f === 1 && w === 2 && v instanceof Uint8Array && v.length === 32) {
      const userBlob = getBlob(bytesToHex(v));
      if (userBlob) {
        forEachProtoField(userBlob, (uf, uw, uv) => {
          if ((uf === 25 || uf === 26) && uw === 0 && typeof uv === 'bigint') {
            const ms = toSafeMs(uv);
            if (ms && (!out.userCreatedMs || ms < out.userCreatedMs)) out.userCreatedMs = ms;
          }
        });
      }
    } else if (f === 2 && w === 2 && v instanceof Uint8Array && v.length === 32) {
      const stepBlob = getBlob(bytesToHex(v));
      if (stepBlob) {
        const st = decodeStepTiming(stepBlob);
        if (st) out.steps.push(st);
      }
    } else if (f === 3 && w === 2 && v instanceof Uint8Array) {
      out.turnId = bytesToUtf8(v).trim();
    } else if (f === 17 && w === 2 && v instanceof Uint8Array) {
      forEachProtoField(v, (sf, sw, sv) => {
        if (sf === 1 && sw === 2 && sv instanceof Uint8Array && !out.turnId) out.turnId = bytesToUtf8(sv).trim();
        else if (sf === 2 && sw === 0 && typeof sv === 'bigint') out.status = Number(sv);
        else if (sf === 3 && sw === 0 && typeof sv === 'bigint') out.startMs = toSafeMs(sv);
        else if (sf === 4 && sw === 0 && typeof sv === 'bigint') out.endMs = toSafeMs(sv);
      });
    }
  });
  return out;
}

// ==================== SQLite 只读访问 ====================

async function withReadonlySqlite<T>(dbPath: string, fn: (db: any) => T): Promise<T | null> {
  if (!fs.existsSync(dbPath)) return null;
  let db: any = null;
  try {
    if (globalThis.Bun) {
      const { Database } = await import('bun:sqlite');
      try {
        db = new Database(toReadonlyUri(dbPath), { readonly: true });
        db.prepare('SELECT 1').get();
      } catch {
        try { db?.close(); } catch {}
        db = new Database(dbPath, { readwrite: true, create: false });
      }
    } else {
      const Database = (await import('better-sqlite3')).default;
      db = new Database(dbPath, { readonly: true });
    }
    return fn(db);
  } catch (e) {
    console.warn(`[cursor-agent-host] SQLite 读取失败: ${dbPath}`, e);
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

function toUint8Array(raw: unknown): Uint8Array | null {
  if (raw == null) return null;
  if (raw instanceof Uint8Array) return raw;
  if (Buffer.isBuffer(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  if (typeof raw === 'string') return Buffer.from(raw, 'utf8');
  return null;
}

function cleanCwd(p?: string): string {
  if (!p) return '';
  const trimmed = p.trim();
  if (!trimmed) return '';
  if (trimmed.length > 1 && (trimmed.endsWith('/') || trimmed.endsWith('\\'))) {
    return trimmed.slice(0, -1);
  }
  return trimmed;
}

type DaemonAuxMap = {
  execCwd: Map<string, string>;
  requestedModel: Map<string, AgentHostRequestedModel>;
};

async function readDaemonAuxMap(rootDir: string): Promise<DaemonAuxMap> {
  const execCwd = new Map<string, string>();
  const requestedModel = new Map<string, AgentHostRequestedModel>();
  const dbPath = path.join(rootDir, 'data.sqlite');
  if (!fs.existsSync(dbPath)) return { execCwd, requestedModel };

  await withReadonlySqlite(dbPath, (db) => {
    try {
      const rows = db
        .prepare(`SELECT key, value FROM ItemTable WHERE key LIKE 'agentHostDaemon:execConfig:%'`)
        .all() as Array<{ key: string; value: unknown }>;
      for (const r of rows) {
        const sid = r.key.slice('agentHostDaemon:execConfig:'.length);
        const bytes = toUint8Array(r.value);
        if (!sid || !bytes) continue;
        try {
          const obj = JSON.parse(bytesToUtf8(bytes));
          const wp = Array.isArray(obj?.workspacePaths) ? obj.workspacePaths[0] : '';
          if (wp) execCwd.set(sid, cleanCwd(String(wp)));
        } catch {}
      }
    } catch {}

    try {
      const rows = db
        .prepare(`SELECT key, value FROM cursorDiskKV WHERE key LIKE 'agentHostDaemon:requestedModel:%'`)
        .all() as Array<{ key: string; value: unknown }>;
      for (const r of rows) {
        const sid = r.key.slice('agentHostDaemon:requestedModel:'.length);
        const bytes = toUint8Array(r.value);
        if (!sid || !bytes) continue;
        const decoded = decodeRequestedModel(bytes);
        if (decoded.modelId || Object.keys(decoded.params).length) {
          requestedModel.set(sid, decoded);
        }
      }
    } catch {}
  });

  return { execCwd, requestedModel };
}

function readMetaJson(sessionDir: string): AgentHostMeta | null {
  const mp = path.join(sessionDir, 'meta.json');
  if (!fs.existsSync(mp)) return null;
  try {
    return JSON.parse(fs.readFileSync(mp, 'utf8')) as AgentHostMeta;
  } catch {
    return null;
  }
}

function computeAgentHostDirtyMark(sessionDir: string, meta: AgentHostMeta): string {
  const updatedAt = Number(meta.updatedAtMs) || 0;
  const rootShort = (meta.latestRootBlobIdHex || '').slice(0, 12);
  let walSize = 0;
  try {
    const st = fs.statSync(path.join(sessionDir, 'session.sqlite-wal'));
    walSize = st.size;
  } catch {}
  return `ahd:${updatedAt}:${rootShort}:${walSize}`;
}

function buildAgentHostSessionItem(
  sessionId: string,
  sessionDir: string,
  meta: AgentHostMeta,
  aux: DaemonAuxMap,
): CursorSessionItem {
  const createdAt = Number(meta.createdAtMs) || 0;
  const updatedAt = Math.max(Number(meta.updatedAtMs) || 0, createdAt);
  const metaCwd = Array.isArray(meta.workspacePaths) ? cleanCwd(meta.workspacePaths[0]) : '';
  const cwd = metaCwd || aux.execCwd.get(sessionId) || '';
  const reqModel = aux.requestedModel.get(sessionId);
  const title = (typeof meta.title === 'string' && meta.title.trim()) || sessionId.slice(0, 8);
  const effort = reqModel?.params.reasoning_effort || reqModel?.params.effort;

  return {
    sessionId,
    title,
    cwd,
    createdAt,
    updatedAt,
    isSubagent: false,
    isArchived: Boolean(meta.isArchived),
    isDraft: false,
    unifiedMode: 'agent',
    storage: 'agent-host',
    origin: meta.origin,
    dirtyMark: computeAgentHostDirtyMark(sessionDir, meta),
    modelId: reqModel?.modelId,
    reasoningEffort: effort,
    header: {
      composerId: sessionId,
      name: title,
      createdAt,
      lastUpdatedAt: updatedAt,
      isArchived: Boolean(meta.isArchived),
    },
  };
}

// ==================== 列表 & 读取 ====================

export async function listAgentHostSessions(
  env: NodeJS.ProcessEnv = process.env,
): Promise<CursorSessionItem[]> {
  const rootDir = resolveCursorAgentHostRoot(env);
  const sessionsDir = path.join(rootDir, 'sessions');
  if (!fs.existsSync(sessionsDir)) return [];

  const aux = await readDaemonAuxMap(rootDir);
  const out: CursorSessionItem[] = [];

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
    const sdir = path.join(sessionsDir, ent.name);
    const meta = readMetaJson(sdir);
    if (!meta) continue;
    if (meta.isArchived) continue;
    const sid = meta.sessionId || ent.name;
    out.push(buildAgentHostSessionItem(sid, sdir, meta, aux));
  }

  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out;
}

export async function getAgentHostSession(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CursorSessionItem | null> {
  const rootDir = resolveCursorAgentHostRoot(env);
  const sdir = path.join(rootDir, 'sessions', sessionId);
  const meta = readMetaJson(sdir);
  if (!meta) return null;
  const aux = await readDaemonAuxMap(rootDir);
  return buildAgentHostSessionItem(meta.sessionId || sessionId, sdir, meta, aux);
}

export async function readAgentHostSessionData(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AgentHostSessionData | null> {
  const rootDir = resolveCursorAgentHostRoot(env);
  const sdir = path.join(rootDir, 'sessions', sessionId);
  const meta = readMetaJson(sdir);
  if (!meta) return null;

  const aux = await readDaemonAuxMap(rootDir);
  const dbPath = path.join(sdir, 'session.sqlite');
  if (!fs.existsSync(dbPath)) {
    return {
      meta,
      root: null,
      prompts: [],
      turns: [],
      requestedModel: aux.requestedModel.get(sessionId) || null,
    };
  }

  const loaded = await withReadonlySqlite(dbPath, (db) => {
    const blobStmt = db.prepare(`SELECT value FROM cursorDiskKV WHERE key = ?`);
    const getBlob = (hex: string): Uint8Array | null => {
      if (!hex) return null;
      const r = blobStmt.get(`agentKv:blob:${hex}`) as { value?: unknown } | undefined;
      return toUint8Array(r?.value);
    };

    let rootHex = meta.latestRootBlobIdHex || '';
    if (!rootHex) {
      try {
        const mRow = db
          .prepare(`SELECT value FROM ItemTable WHERE key = 'agentHost:sessionManifest'`)
          .get() as { value?: unknown } | undefined;
        const mBytes = toUint8Array(mRow?.value);
        if (mBytes) {
          const manifest = JSON.parse(bytesToUtf8(mBytes));
          if (typeof manifest?.latestRootBlobIdHex === 'string') {
            rootHex = manifest.latestRootBlobIdHex;
          }
        }
      } catch {}
    }

    const rootBuf = rootHex ? getBlob(rootHex) : null;
    const root = rootBuf ? decodeRootBlob(rootBuf) : null;

    const promptRows = db
      .prepare(`SELECT key, value FROM cursorDiskKV WHERE key LIKE 'agentHost:prompt:%' ORDER BY key ASC`)
      .all() as Array<{ key: string; value: unknown }>;
    const prompts: AgentHostPromptMessage[] = [];
    for (const row of promptRows) {
      const hashBytes = toUint8Array(row.value);
      if (!hashBytes || hashBytes.length !== 32) continue;
      const msgBuf = getBlob(bytesToHex(hashBytes));
      if (!msgBuf || msgBuf[0] !== 0x7b) continue;
      try {
        prompts.push(JSON.parse(bytesToUtf8(msgBuf)) as AgentHostPromptMessage);
      } catch {}
    }

    const turnRows = db
      .prepare(`SELECT key, value FROM cursorDiskKV WHERE key LIKE 'agentHost:turns:%' ORDER BY key ASC`)
      .all() as Array<{ key: string; value: unknown }>;
    const turns: AgentHostTurnInfo[] = [];
    for (const row of turnRows) {
      const hashBytes = toUint8Array(row.value);
      if (!hashBytes || hashBytes.length !== 32) continue;
      const tBuf = getBlob(bytesToHex(hashBytes));
      if (tBuf) turns.push(decodeTurnBlob(tBuf, getBlob));
    }
    if (root?.header.lastTurn) {
      const lastBuf = getBlob(root.header.lastTurn);
      if (lastBuf) turns.push(decodeTurnBlob(lastBuf, getBlob));
    }

    return { root, prompts, turns };
  });

  return {
    meta,
    root: loaded?.root || null,
    prompts: loaded?.prompts || [],
    turns: loaded?.turns || [],
    requestedModel: aux.requestedModel.get(sessionId) || null,
  };
}

// ==================== 转换 → UnifiedMessage + CursorComposerData ====================

function extractAgentHostUserText(content: AgentHostPromptMessage['content']): string {
  const rawChunks: string[] = [];
  if (typeof content === 'string') {
    rawChunks.push(content);
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (part?.type === 'text' && typeof part.text === 'string') rawChunks.push(part.text);
    }
  }
  const combined = rawChunks.join('\n').trim();
  if (!combined) return '';

  const re = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/gi;
  const queries: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(combined)) !== null) {
    const t = (m[1] || '').trim();
    if (t) queries.push(t);
  }
  if (queries.length) return queries.join('\n\n');

  // 无 <user_query> 且以系统注入标签起头（如 migrated 首条 <user_info>...<rules>...）直接跳过
  if (/^<(?:user_info|agent_transcripts|rules|system_reminder)\b/i.test(combined)) {
    return '';
  }

  // 剥离纯上下文注入块（<user_info> / <system_reminder> / <timestamp> / <message_address>）
  const stripped = combined
    .replace(/<user_info>[\s\S]*?<\/user_info>/gi, '')
    .replace(/<agent_transcripts>[\s\S]*?<\/agent_transcripts>/gi, '')
    .replace(/<rules>[\s\S]*?<\/rules>/gi, '')
    .replace(/<system_reminder>[\s\S]*?<\/system_reminder>/gi, '')
    .replace(/<timestamp>[\s\S]*?<\/timestamp>/gi, '')
    .replace(/<message_address>[\s\S]*?<\/message_address>/gi, '')
    .trim();
  return stripped;
}

function normalizeAgentHostToolInput(
  toolName: string,
  rawArgs: unknown,
): Record<string, any> {
  const obj = rawArgs && typeof rawArgs === 'object' ? { ...(rawArgs as Record<string, any>) } : {};
  if (toolName === 'Read' && obj.targetFile && !obj.path) obj.path = obj.targetFile;
  if (toolName === 'Glob' && obj.globPattern && !obj.pattern) obj.pattern = obj.globPattern;
  if (toolName === 'Edit') {
    if (obj.file_path && !obj.path) obj.path = obj.file_path;
    if (obj.old_string && !obj.oldString) obj.oldString = obj.old_string;
    if (obj.new_string && !obj.newString) obj.newString = obj.new_string;
  }
  return obj;
}

function resolveToolResultStatus(
  part: Record<string, any>,
  msg: AgentHostPromptMessage,
): 'completed' | 'error' {
  if (part.isError === true) return 'error';
  const hlOut = (msg.providerOptions as any)?.cursor?.highLevelToolCallResult?.output;
  if (hlOut && (hlOut.error || hlOut.rejected)) return 'error';
  const res = part.result;
  if (typeof res === 'string') {
    try {
      const p = JSON.parse(res);
      if (p?.error || p?.rejected) return 'error';
    } catch {}
  } else if (res && typeof res === 'object') {
    if ((res as any).error || (res as any).rejected) return 'error';
  }
  return 'completed';
}

function resolveToolResultText(
  part: Record<string, any>,
  formatToolResult?: (res: unknown) => string,
): string {
  const primary = formatToolResult
    ? formatToolResult(part.result)
    : typeof part.result === 'string'
      ? part.result
      : part.result != null
        ? JSON.stringify(part.result)
        : '';
  if (primary) return primary;
  if (Array.isArray(part.experimental_content)) {
    const texts = part.experimental_content
      .filter((c: any) => c?.type === 'text' && typeof c.text === 'string')
      .map((c: any) => c.text);
    if (texts.length) return texts.join('\n');
  }
  return '';
}

function normalizeAgentHostModel(raw?: string | null): { providerID: string; modelID: string } {
  const id = (raw || 'default').trim() || 'default';
  if (id.includes('/')) {
    const [providerID, ...rest] = id.split('/');
    return { providerID: providerID || 'cursor', modelID: rest.join('/') || id };
  }
  return { providerID: 'cursor', modelID: id };
}

function mapAgentHostTurnStatus(code?: number): string | undefined {
  if (code === 2) return 'completed';
  if (code === 1) return 'running';
  if (code === 3) return 'aborted';
  if (code === 4) return 'error';
  return undefined;
}

export function convertAgentHostSessionData(
  sessionId: string,
  data: AgentHostSessionData,
  opts?: {
    fallbackCwd?: string;
    fallbackModel?: string;
    normalizeToolName?: (name: string | undefined) => string;
    formatToolResult?: (res: unknown) => string;
  },
): { messages: UnifiedMessage[]; composer: CursorComposerData } {
  const normTool = opts?.normalizeToolName || ((n?: string) => (n || 'unknown').trim() || 'unknown');
  const cwd =
    opts?.fallbackCwd ||
    (Array.isArray(data.meta.workspacePaths) ? cleanCwd(data.meta.workspacePaths[0]) : '') ||
    cleanCwd(data.root?.workspacePath) ||
    '';
  const modelName = data.requestedModel?.modelId || opts?.fallbackModel || 'default';
  const model = normalizeAgentHostModel(modelName);
  const baseCreated = Number(data.meta.createdAtMs) || data.root?.createdAtMs || 0;

  const messages: UnifiedMessage[] = [];
  const toolPartByCallId = new Map<string, any>();
  const editFiles = new Set<string>();
  let totalLinesAdded = 0;
  let totalLinesRemoved = 0;

  let turnIdx = -1;
  let currentTurn: AgentHostTurnInfo | undefined;
  let turnToolTimings = new Map<string, AgentHostStepTiming>();
  let turnReasoningCursor = 0;
  let turnTextCursor = 0;
  let turnReasoningSteps: AgentHostStepTiming[] = [];
  let turnTextSteps: AgentHostStepTiming[] = [];
  let lastUserId: string | undefined;
  let lastTs = baseCreated;

  const enterTurn = (idx: number) => {
    turnIdx = idx;
    currentTurn = data.turns[idx];
    turnToolTimings = new Map();
    turnReasoningSteps = [];
    turnTextSteps = [];
    turnReasoningCursor = 0;
    turnTextCursor = 0;
    if (!currentTurn) return;
    for (const st of currentTurn.steps) {
      if (st.kind === 'tool' && st.toolCallId) turnToolTimings.set(st.toolCallId, st);
      else if (st.kind === 'reasoning') turnReasoningSteps.push(st);
      else if (st.kind === 'text') turnTextSteps.push(st);
    }
  };

  for (let i = 0; i < data.prompts.length; i++) {
    const rawMsg = data.prompts[i];
    const role = rawMsg?.role;

    if (role === 'user') {
      const text = extractAgentHostUserText(rawMsg.content);
      if (!text) continue;
      enterTurn(turnIdx + 1);
      const ts = currentTurn?.userCreatedMs || currentTurn?.startMs || lastTs || baseCreated;
      if (ts > lastTs) lastTs = ts;
      const id =
        (rawMsg.providerOptions as any)?.cursor?.requestId ||
        rawMsg.id ||
        `ahd-u-${sessionId.slice(0, 8)}-${messages.length}`;
      messages.push({
        info: {
          id,
          sessionID: sessionId,
          role: 'user',
          time: { created: ts },
          path: { cwd, root: '' },
        } as any,
        parts: [{ id: `${id}-text`, type: 'text', text, sessionID: sessionId, messageID: id } as any],
      });
      lastUserId = id;
      continue;
    }

    if (role === 'assistant') {
      const id = rawMsg.id || `ahd-a-${sessionId.slice(0, 8)}-${messages.length}`;
      const parts: any[] = [];
      let pi = 0;
      let minStart = 0;
      let maxEnd = 0;
      const recordSpan = (s?: number, e?: number) => {
        if (s && (!minStart || s < minStart)) minStart = s;
        const end = e || s;
        if (end && end > maxEnd) maxEnd = end;
      };

      const contentArr = Array.isArray(rawMsg.content)
        ? rawMsg.content
        : typeof rawMsg.content === 'string' && rawMsg.content.trim()
          ? [{ type: 'text', text: rawMsg.content }]
          : [];

      for (const c of contentArr) {
        if (!c || typeof c !== 'object') continue;
        if (c.type === 'reasoning') {
          const text = typeof c.text === 'string' ? c.text.trim() : '';
          if (!text) continue;
          const timing = turnReasoningSteps[turnReasoningCursor++];
          recordSpan(timing?.startMs, timing?.endMs);
          parts.push({
            id: `${id}-r${pi++}`,
            type: 'reasoning',
            text,
            sessionID: sessionId,
            messageID: id,
            ...(timing?.startMs
              ? { time: { start: timing.startMs, end: timing.endMs || timing.startMs } }
              : {}),
          });
        } else if (c.type === 'text') {
          const text = typeof c.text === 'string' ? c.text.trim() : '';
          if (!text) continue;
          const timing = turnTextSteps[turnTextCursor++];
          recordSpan(timing?.startMs, timing?.endMs);
          parts.push({
            id: `${id}-t${pi++}`,
            type: 'text',
            text,
            sessionID: sessionId,
            messageID: id,
            ...(timing?.startMs
              ? { time: { start: timing.startMs, end: timing.endMs || timing.startMs } }
              : {}),
          });
        } else if (c.type === 'tool-call') {
          const callId = String(c.toolCallId || `${id}-call-${pi}`);
          const toolName = normTool(c.toolName);
          const timing = turnToolTimings.get(callId);
          recordSpan(timing?.startMs, timing?.endMs);
          const toolPart: any = {
            id: callId,
            type: 'tool',
            tool: toolName,
            callID: callId,
            sessionID: sessionId,
            messageID: id,
            state: {
              status: 'completed',
              input: normalizeAgentHostToolInput(toolName, c.args ?? c.input),
              output: '',
              title: toolName,
              ...(timing?.startMs
                ? { time: { start: timing.startMs, end: timing.endMs || timing.startMs } }
                : {}),
            },
          };
          parts.push(toolPart);
          toolPartByCallId.set(callId, toolPart);
        }
      }

      if (!parts.length) continue;
      const created = minStart || currentTurn?.startMs || lastTs || baseCreated;
      const completed = maxEnd || currentTurn?.endMs || created;
      if (completed > lastTs) lastTs = completed;

      messages.push({
        info: {
          id,
          sessionID: sessionId,
          role: 'assistant',
          parentID: lastUserId,
          time: { created, completed },
          path: { cwd, root: '' },
          model,
          providerID: model.providerID,
          modelID: model.modelID,
        } as any,
        parts,
      });
      continue;
    }

    if (role === 'tool') {
      const contentArr = Array.isArray(rawMsg.content) ? rawMsg.content : [];
      const hlSuccess = (rawMsg.providerOptions as any)?.cursor?.highLevelToolCallResult?.output?.success;
      if (hlSuccess && typeof hlSuccess === 'object') {
        if (typeof hlSuccess.path === 'string' && hlSuccess.path) editFiles.add(hlSuccess.path);
        if (typeof hlSuccess.linesAdded === 'number') totalLinesAdded += hlSuccess.linesAdded;
        if (typeof hlSuccess.linesRemoved === 'number') totalLinesRemoved += hlSuccess.linesRemoved;
      }
      for (const c of contentArr) {
        if (c?.type !== 'tool-result' || !c.toolCallId) continue;
        const target = toolPartByCallId.get(String(c.toolCallId));
        if (!target) continue;
        target.state.output = resolveToolResultText(c, opts?.formatToolResult);
        target.state.status = resolveToolResultStatus(c, rawMsg);
      }
    }
  }

  const ptb = data.root?.promptTokenBreakdown;
  const pct =
    ptb && ptb.totalUsedTokens && ptb.maxTokens
      ? Number(((ptb.totalUsedTokens / ptb.maxTokens) * 100).toFixed(2))
      : undefined;
  const lastTurn = data.turns[data.turns.length - 1];
  const statusCode = data.root?.lastTurnStatus ?? lastTurn?.status;

  const composer: CursorComposerData = {
    composerId: sessionId,
    name: data.meta.title,
    status: mapAgentHostTurnStatus(statusCode),
    createdAt: Number(data.meta.createdAtMs) || undefined,
    lastUpdatedAt: Number(data.meta.updatedAtMs) || undefined,
    unifiedMode: 'agent',
    isAgentic: true,
    agentBackend: 'grok-build-desktop',
    modelConfig: { modelName },
    promptTokenBreakdown: ptb,
    contextUsagePercent: pct,
    totalLinesAdded: totalLinesAdded || undefined,
    totalLinesRemoved: totalLinesRemoved || undefined,
    filesChangedCount: editFiles.size || undefined,
  };

  return { messages, composer };
}
