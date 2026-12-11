/**
 * grok detail 按 id 取单条：不扫全量 updates，subagent parent 走 sidecar
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { mkFixtureDir, writeJson, writeJsonl } from './__fixtures__/tmp';
import * as grokCode from './grok-code';
import { getGrokSessionDetail } from './grok-source';

const T0 = '2026-12-11T09:19:44.000Z';
const T1 = '2026-12-11T09:22:03.000Z';

function withEnv(patch: Record<string, string | undefined>, fn: () => Promise<void>) {
  const prev: Record<string, string | undefined> = {};
  for (const k of Object.keys(patch)) {
    prev[k] = process.env[k];
    const v = patch[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve(fn()).finally(() => {
    for (const k of Object.keys(patch)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });
}

function writeSess(
  sessionsRoot: string,
  cwd: string,
  id: string,
  extra: Record<string, unknown>,
  updates: unknown[] = [],
) {
  const dir = path.join(sessionsRoot, encodeURIComponent(cwd), id);
  writeJson(path.join(dir, 'summary.json'), {
    info: { id, cwd },
    session_summary: id,
    generated_title: id,
    created_at: T0,
    updated_at: T1,
    last_active_at: T1,
    current_model_id: 'grok-4.6',
    ...extra,
  });
  writeJsonl(path.join(dir, 'updates.jsonl'), updates);
  writeJsonl(path.join(dir, 'chat_history.jsonl'), [
    { type: 'user', content: `<user_query>${id}</user_query>` },
    { type: 'assistant', content: 'ok', model_id: 'grok-4.6', tool_calls: [] },
  ]);
  return dir;
}

describe('getGrokSessionDetail by-ids', () => {
  const tmpDirs: string[] = [];
  afterEach(() => {
    for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  test('subagent detail 走 sidecar parent，不读 decoy updates / 不全量 list', async () => {
    const root = mkFixtureDir('acs-grok-detail-');
    tmpDirs.push(root);
    const sessionsRoot = path.join(root, 'sessions');
    const cwd = '/tmp/acs-grok-detail';
    const parentId = '01a26445-cf8e-7e81-a779-aaaaaaaaaaaa';
    const childId = '01a26466-bcb0-7903-9954-bbbbbbbbbbbb';
    const decoyId = '01a26499-decoy-7000-8000-cccccccccccc';

    const parentDir = writeSess(sessionsRoot, cwd, parentId, {});
    writeSess(sessionsRoot, cwd, childId, {
      session_kind: 'subagent',
      agent_name: 'general-purpose',
    });
    writeJson(path.join(parentDir, 'subagents', childId, 'meta.json'), {
      parent_session_id: parentId,
      child_session_id: childId,
      subagent_id: childId,
      tool_calls: 3,
      turns: 1,
      duration_ms: 1200,
    });
    // 全量扫才会命中：把 child 的 parent 错挂到 decoy
    writeSess(sessionsRoot, cwd, decoyId, {}, [
      {
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'subagent_spawned',
            child_session_id: childId,
            parent_session_id: decoyId,
          },
        },
      },
    ]);

    const listSpy = spyOn(grokCode, 'listGrokCodeSessions');
    await withEnv({ GROK_SESSIONS_DIR: sessionsRoot }, async () => {
      const detail = await getGrokSessionDetail(childId);
      expect(detail).toBeTruthy();
      expect(detail!.info.id).toBe(childId);
      expect(detail!.info.parent_id).toBe(parentId);
      expect(detail!.messages.length).toBeGreaterThanOrEqual(2);
    });
    expect(listSpy).not.toHaveBeenCalled();
    listSpy.mockRestore();
  });
});
