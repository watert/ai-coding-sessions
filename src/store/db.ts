/**
 * 缓存库初始化：mkdirp + schema + WAL + 版本
 */

import fs from 'node:fs';
import path from 'node:path';
import { initSqliteDb, getSqliteDb, closeSqliteDb, hasSqliteDb } from '../lib/sqlite';
import { SCHEMA_SQL, SCHEMA_VERSION } from './schema';
import { resolveStorePaths, type StorePaths } from './paths';

export const STORE_INSTANCE_ID = 'ai-coding-sessions-cache';

let currentPaths: StorePaths | null = null;

export function getStorePaths(): StorePaths {
  if (!currentPaths) currentPaths = resolveStorePaths();
  return currentPaths;
}

export async function initStoreDb(opts?: {
  dbPath?: string;
  metaPath?: string;
}): Promise<StorePaths> {
  const paths = resolveStorePaths(opts);
  currentPaths = paths;

  const dir = path.dirname(paths.dbPath);
  fs.mkdirSync(dir, { recursive: true });

  await initSqliteDb(STORE_INSTANCE_ID, () => paths.dbPath, false);
  const db = getSqliteDb(STORE_INSTANCE_ID);

  // WAL + 忙等待，兼顾 PM2 / CLI 并发
  try {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA synchronous = NORMAL;');
  } catch (e) {
    console.warn('[store] pragma 设置失败:', e);
  }

  db.exec(SCHEMA_SQL);
  migrateIfNeeded(db);

  return paths;
}

function tableColumns(db: any, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function migrateIfNeeded(db: any): void {
  const row = db.prepare('SELECT value FROM schema_meta WHERE key = ?').get('schema_version') as
    | { value: string }
    | undefined;
  const cur = row ? Number(row.value) : 0;

  // v1 → v2：Agent/用户覆盖标题（sync 不碰）
  if (cur < 2) {
    const cols = tableColumns(db, 'sessions');
    if (!cols.has('custom_title')) {
      db.exec('ALTER TABLE sessions ADD COLUMN custom_title TEXT');
    }
    if (!cols.has('custom_title_at')) {
      db.exec('ALTER TABLE sessions ADD COLUMN custom_title_at INTEGER');
    }
  }

  // v2 → v3：tool_calls 物化表（SCHEMA_SQL 先行且 IF NOT EXISTS 已覆盖，此处仅记版本）

  // v3 → v4：sessions.meta 源侧附加数据（WorkBuddy credits 明细等）
  // 注意：不能依赖 `cur < 4` 判定——watch 热更可能先写版本号再补迁移，
  // 版本已为 4 时 `cur < 4` 恒 false 导致列永不补上。以列存在性为准（幂等）。
  {
    const cols = tableColumns(db, 'sessions');
    if (!cols.has('meta')) {
      db.exec('ALTER TABLE sessions ADD COLUMN meta JSON');
    }
  }

  // v4 → v5：skill_reads 物化表（SCHEMA_SQL 先行且 IF NOT EXISTS 已覆盖，此处仅记版本）

  // v5 → v6：prompts.origin（insert / queued / interrupt）；以列存在性为准
  {
    const cols = tableColumns(db, 'prompts');
    if (!cols.has('origin')) {
      db.exec('ALTER TABLE prompts ADD COLUMN origin TEXT');
    }
  }

  // v6 → v7：删 usage_by_day.messages 死列（历史遗留，从未写入过值）；以列存在性为准
  {
    const cols = tableColumns(db, 'usage_by_day');
    if (cols.has('messages')) {
      db.exec('ALTER TABLE usage_by_day DROP COLUMN messages');
    }
  }

  // v7 → v8：session_texts 物化表（SCHEMA_SQL 先行且 IF NOT EXISTS 已覆盖，此处仅记版本）

  // v8 → v9：tool_calls.dur_ms（tool 耗时；老行留 NULL，需 tool-calls --build --full 重建）；以列存在性为准
  {
    const cols = tableColumns(db, 'tool_calls');
    if (!cols.has('dur_ms')) {
      db.exec('ALTER TABLE tool_calls ADD COLUMN dur_ms INTEGER');
    }
  }

  // v9 → v10：tool_calls.details（advisor 等工具结构化明细；老行留 NULL，可 --build --full 重建）；以列存在性为准
  {
    const cols = tableColumns(db, 'tool_calls');
    if (!cols.has('details')) {
      db.exec('ALTER TABLE tool_calls ADD COLUMN details JSON');
    }
  }

  // v10 → v11：prompts.synthetic / synthetic_kind（harness 注入标记，真人输入为 NULL）；以列存在性为准
  {
    const cols = tableColumns(db, 'prompts');
    if (!cols.has('synthetic')) {
      db.exec('ALTER TABLE prompts ADD COLUMN synthetic INTEGER');
    }
    if (!cols.has('synthetic_kind')) {
      db.exec('ALTER TABLE prompts ADD COLUMN synthetic_kind TEXT');
    }
  }

  // v11 → v12：opencode payload 此前丢了 user_messages_by_day（列表 hidden 计数退化成采样条数）
  // 清 dirty_mark 触发下次同步重 convert 补字段
  if (cur < 12) {
    db.exec("UPDATE sessions SET dirty_mark = NULL WHERE source = 'opencode'");
  }

  if (cur >= SCHEMA_VERSION) return;

  db.prepare(
    `INSERT INTO schema_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run('schema_version', String(SCHEMA_VERSION));
}

export function isStoreDbReady(): boolean {
  return hasSqliteDb(STORE_INSTANCE_ID);
}

export function getStoreDb(): any {
  return getSqliteDb(STORE_INSTANCE_ID);
}

export function closeStoreDb(): void {
  closeSqliteDb(STORE_INSTANCE_ID);
  currentPaths = null;
}
