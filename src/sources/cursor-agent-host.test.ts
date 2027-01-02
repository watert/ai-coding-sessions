import { describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Database } from 'bun:sqlite';
import {
  resolveCursorAgentHostRoot,
  decodeRequestedModel,
  decodeRootBlob,
  decodeTurnBlob,
} from './cursor-agent-host';
import { closeCursorDb, listCursorSessions } from './cursor-code';
import { convertCursorSession, getCursorSessionDetail } from './cursor-source';

// ==================== Protobuf 编码辅助（仅测试用） ====================

function encodeVarint(n: number | bigint): Uint8Array {
  let v = BigInt(n);
  const bytes: number[] = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    bytes.push(b);
  } while (v > 0n);
  return new Uint8Array(bytes);
}

function pbVarint(field: number, n: number | bigint): Uint8Array {
  return Buffer.concat([encodeVarint((BigInt(field) << 3n) | 0n), encodeVarint(n)]);
}

function pbBytes(field: number, payload: Uint8Array | string): Uint8Array {
  const b = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  return Buffer.concat([encodeVarint((BigInt(field) << 3n) | 2n), encodeVarint(b.length), b]);
}

function sha256(buf: Uint8Array): { hex: string; raw: Uint8Array } {
  const raw = createHash('sha256').update(buf).digest();
  return { hex: raw.toString('hex'), raw: new Uint8Array(raw) };
}

async function withEnv(patch: Record<string, string | undefined>, fn: () => Promise<void>) {
  const prev: Record<string, string | undefined> = {};
  for (const k of Object.keys(patch)) {
    prev[k] = process.env[k];
    if (patch[k] === undefined) delete process.env[k];
    else process.env[k] = patch[k];
  }
  try {
    await fn();
  } finally {
    for (const k of Object.keys(patch)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

describe('cursor agent-host-daemon (Grok Build Desktop)', () => {
  test('resolveCursorAgentHostRoot honors env and defaults', () => {
    const home = '/tmp/acs-ahd-none';
    expect(resolveCursorAgentHostRoot({ HOME: home } as any)).toBe(
      path.join(home, '.grok', 'agent-host-daemon'),
    );
    expect(resolveCursorAgentHostRoot({ GROK_HOME: '/tmp/my-grok' } as any)).toBe(
      path.resolve('/tmp/my-grok', 'agent-host-daemon'),
    );
    expect(resolveCursorAgentHostRoot({ CURSOR_AGENT_HOST_DIR: '/tmp/custom-ahd' } as any)).toBe(
      path.resolve('/tmp/custom-ahd'),
    );
  });

  test('decodes requestedModel, rootBlob, and turnBlob protobufs', () => {
    const reqBuf = Buffer.concat([
      pbBytes(1, 'claude-opus-5-6'),
      pbBytes(3, Buffer.concat([pbBytes(1, 'context'), pbBytes(2, '300k')])),
      pbBytes(3, Buffer.concat([pbBytes(1, 'reasoning_effort'), pbBytes(2, 'high')])),
    ]);
    expect(decodeRequestedModel(reqBuf)).toEqual({
      modelId: 'claude-opus-5-6',
      params: { context: '300k', reasoning_effort: 'high' },
    });

    const ptbBuf = Buffer.concat([
      pbVarint(1, 143969),
      pbVarint(2, 300000),
      pbBytes(
        3,
        Buffer.concat([
          pbBytes(3, Buffer.concat([pbBytes(1, 'tools'), pbBytes(2, 'Tools'), pbVarint(3, 10586)])),
          pbBytes(3, Buffer.concat([pbBytes(1, 'conversation'), pbBytes(2, 'Conversation'), pbVarint(3, 109721)])),
        ]),
      ),
    ]);
    const tail = Buffer.concat([
      pbBytes(5, ptbBuf),
      pbBytes(9, 'file:///Users/demo/my%20docs'),
      pbVarint(26, 1798891308376),
      pbBytes(52, Buffer.concat([pbVarint(2, 2), pbVarint(3, 1798891664993), pbVarint(4, 1798891765165)])),
    ]);
    const hdrBytes = Buffer.from(JSON.stringify({ version: 1, body: [0, 4], turns: [0, 0] }), 'utf8');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32LE(hdrBytes.length, 0);
    const rootInfo = decodeRootBlob(Buffer.concat([lenBuf, hdrBytes, tail]));

    expect(rootInfo?.workspacePath).toBe('/Users/demo/my docs');
    expect(rootInfo?.createdAtMs).toBe(1798891308376);
    expect(rootInfo?.lastTurnStatus).toBe(2);
    expect(rootInfo?.promptTokenBreakdown?.totalUsedTokens).toBe(143969);
    expect(rootInfo?.promptTokenBreakdown?.maxTokens).toBe(300000);
    expect(rootInfo?.promptTokenBreakdown?.categories).toHaveLength(2);

    const blobs = new Map<string, Uint8Array>();
    const put = (b: Uint8Array) => {
      const h = sha256(b);
      blobs.set(h.hex, b);
      return h.raw;
    };
    const userStepHash = put(pbVarint(25, 1798891306200));
    const reasonStepHash = put(pbBytes(3, Buffer.concat([pbVarint(2, 500), pbVarint(3, 1798891307000), pbVarint(4, 1798891307500)])));
    const toolStepHash = put(pbBytes(2, Buffer.concat([pbBytes(57, 'call-1'), pbVarint(59, 1798891308000), pbVarint(60, 1798891308900)])));
    const turnBuf = pbBytes(
      1,
      Buffer.concat([
        pbBytes(1, userStepHash),
        pbBytes(2, reasonStepHash),
        pbBytes(2, toolStepHash),
        pbBytes(3, 'turn-1'),
        pbBytes(17, Buffer.concat([pbVarint(2, 2), pbVarint(3, 1798891306500), pbVarint(4, 1798891310000)])),
      ]),
    );
    const turn = decodeTurnBlob(turnBuf, (hex) => blobs.get(hex) || null);
    expect(turn.turnId).toBe('turn-1');
    expect(turn.userCreatedMs).toBe(1798891306200);
    expect(turn.status).toBe(2);
    expect(turn.steps).toHaveLength(2);
    expect(turn.steps[1]).toMatchObject({ kind: 'tool', toolCallId: 'call-1', startMs: 1798891308000, endMs: 1798891308900 });
  });

  test('end-to-end: merges agent-host + legacy vscdb and converts full trajectory', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-ahd-e2e-'));
    try {
      const ahdRoot = path.join(tmp, 'agent-host-daemon');
      const sid = '5623223c-fe40-43f1-bdd5-6929ba24ac64';
      const oldOnlySid = 'old-only-1111';
      const sdir = path.join(ahdRoot, 'sessions', sid);
      fs.mkdirSync(sdir, { recursive: true });

      // 1) data.sqlite (execConfig + requestedModel)
      const dataDb = new Database(path.join(ahdRoot, 'data.sqlite'));
      dataDb.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
      dataDb.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
      dataDb.prepare('INSERT INTO ItemTable VALUES (?, ?)').run(
        `agentHostDaemon:execConfig:${sid}`,
        JSON.stringify({ workspacePaths: ['/tmp/my-repo'] }),
      );
      dataDb.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)').run(
        `agentHostDaemon:requestedModel:${sid}`,
        Buffer.concat([pbBytes(1, 'claude-opus-5-6'), pbBytes(3, Buffer.concat([pbBytes(1, 'reasoning_effort'), pbBytes(2, 'high')]))]),
      );
      dataDb.close();

      // 2) sessions/<sid>/session.sqlite
      const sdb = new Database(path.join(sdir, 'session.sqlite'));
      sdb.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
      sdb.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
      const putBlob = (buf: Uint8Array) => {
        const h = sha256(buf);
        sdb.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)').run(`agentKv:blob:${h.hex}`, buf);
        return h;
      };

      const pMsgs = [
        // 纯注入 user_info（应被过滤）
        { role: 'user', content: '<user_info>\nOS: darwin\n</user_info>' },
        // 真实 user（含 system_reminder + timestamp + message_address + user_query）
        {
          role: 'user',
          content: [
            { type: 'text', text: '<system_reminder>rules</system_reminder>' },
            { type: 'text', text: '<timestamp>Sat</timestamp>\n<message_address>t0u</message_address>\n<user_query>\n帮我改个文件\n</user_query>' },
          ],
          providerOptions: { cursor: { requestId: 'req-u0' } },
        },
        // assistant: reasoning + text + 2 tool calls
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: '先修改再跑检查' },
            { type: 'text', text: '我来改一下。' },
            { type: 'tool-call', toolCallId: 'c-edit', toolName: 'StrReplace', args: { file_path: '/tmp/my-repo/a.ts', old_string: 'a', new_string: 'b\nc' } },
            { type: 'tool-call', toolCallId: 'c-sh', toolName: 'Shell', args: { command: 'bun test' } },
          ],
        },
        // tool results
        {
          role: 'tool',
          content: [{ type: 'tool-result', toolCallId: 'c-edit', toolName: 'StrReplace', result: 'updated' }],
          providerOptions: { cursor: { highLevelToolCallResult: { output: { success: { path: '/tmp/my-repo/a.ts', linesAdded: 2, linesRemoved: 1 } } } } },
        },
        {
          role: 'tool',
          content: [{ type: 'tool-result', toolCallId: 'c-sh', toolName: 'Shell', result: 'failed', isError: true }],
        },
        // final assistant
        {
          role: 'assistant',
          content: [{ type: 'text', text: '改好了，测试有一处报错。' }],
        },
      ];
      pMsgs.forEach((m, idx) => {
        const h = putBlob(Buffer.from(JSON.stringify(m), 'utf8'));
        sdb.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)').run(
          `agentHost:prompt:${String(idx).padStart(12, '0')}`,
          h.raw,
        );
      });

      const uStep = putBlob(pbVarint(25, 1798891306100));
      const rStep = putBlob(pbBytes(3, Buffer.concat([pbVarint(3, 1798891307000), pbVarint(4, 1798891307400)])));
      const tStep1 = putBlob(pbBytes(2, Buffer.concat([pbBytes(57, 'c-edit'), pbVarint(59, 1798891308000), pbVarint(60, 1798891308500)])));
      const tStep2 = putBlob(pbBytes(2, Buffer.concat([pbBytes(57, 'c-sh'), pbVarint(59, 1798891308600), pbVarint(60, 1798891309200)])));
      const lastTurnHash = putBlob(
        pbBytes(
          1,
          Buffer.concat([
            pbBytes(1, uStep.raw),
            pbBytes(2, rStep.raw),
            pbBytes(2, tStep1.raw),
            pbBytes(2, tStep2.raw),
            pbBytes(17, Buffer.concat([pbVarint(2, 2), pbVarint(3, 1798891306500), pbVarint(4, 1798891310000)])),
          ]),
        ),
      );
      const ptbBuf = Buffer.concat([pbVarint(1, 50000), pbVarint(2, 300000)]);
      const tail = Buffer.concat([pbBytes(5, ptbBuf), pbBytes(52, pbVarint(2, 2))]);
      const hdr = Buffer.from(JSON.stringify({ version: 1, body: [0, pMsgs.length], turns: [0, 0], lastTurn: lastTurnHash.hex }), 'utf8');
      const lenBuf = Buffer.alloc(4);
      lenBuf.writeUInt32LE(hdr.length, 0);
      const rootHash = putBlob(Buffer.concat([lenBuf, hdr, tail]));
      sdb.close();

      fs.writeFileSync(
        path.join(sdir, 'meta.json'),
        JSON.stringify({
          schemaVersion: 1,
          sessionId: sid,
          origin: 'host-native',
          createdAtMs: 1798891306000,
          updatedAtMs: 1798891310500,
          title: 'Test Grok Build Desktop',
          isArchived: false,
          workspacePaths: ['/tmp/my-repo/'],
          latestRootBlobIdHex: rootHash.hex,
        }),
      );

      // 3) 旧 state.vscdb：包含重复 sid（应被 agent-host 覆盖）+ 独有老会话 oldOnlySid
      const vscdbPath = path.join(tmp, 'state.vscdb');
      const vdb = new Database(vscdbPath);
      vdb.exec('CREATE TABLE composerHeaders (composerId TEXT, workspaceId TEXT, createdAt INTEGER, lastUpdatedAt INTEGER, isArchived INTEGER, isSubagent INTEGER, recency INTEGER, value BLOB)');
      vdb.exec('CREATE TABLE cursorDiskKV (key TEXT, value BLOB)');
      vdb.prepare('INSERT INTO composerHeaders VALUES (?, ?, ?, ?, 0, 0, ?, ?)').run(
        sid, 'ws1', 1798891306000, 1798891306000, 1798891306000, JSON.stringify({ name: 'Legacy dup' }),
      );
      vdb.prepare('INSERT INTO composerHeaders VALUES (?, ?, ?, ?, 0, 0, ?, ?)').run(
        oldOnlySid, 'ws1', 1780000000000, 1780000001000, 1780000001000, JSON.stringify({ name: 'Old Cursor' }),
      );
      vdb.close();

      await withEnv(
        {
          CURSOR_AGENT_HOST_DIR: ahdRoot,
          CURSOR_STATE_DB: vscdbPath,
          CURSOR_HOME: path.join(tmp, 'empty-cursor-home'),
        },
        async () => {
          closeCursorDb();
          const list = await listCursorSessions();
          expect(list.map((s) => s.sessionId)).toEqual([sid, oldOnlySid]);

          const newer = list[0];
          expect(newer.storage).toBe('agent-host');
          expect(newer.cwd).toBe('/tmp/my-repo');
          expect(newer.dirtyMark?.startsWith('ahd:')).toBe(true);
          expect(newer.modelId).toBe('claude-opus-5-6');

          const info = await convertCursorSession(newer);
          expect(info.source).toBe('cursor');
          expect(info.version).toBe('grok-build-desktop');
          expect(info.models_used).toBe('claude-opus-5-6');
          expect(info.session_status).toBe('done');
          expect(info.total_user_messages).toBe(1);
          expect(info.total_messages).toBe(3); // 1 user + 2 assistant
          expect(info.total_tool_calls).toBe(2);
          expect(info.total_tool_calls_success).toBe(1);
          expect(info.total_tool_calls_failed).toBe(1);
          expect(info.usage_source).toBe('estimate');
          expect(info.total_tokens).toBe(0);
          expect(info.max_context_tokens).toBe(50000);
          expect(info.pricing?.usd).toBe(0);
          expect(info.usage_by_day?.[0]?.tokens).toBe(0);
          expect(info.usage_by_day?.[0]?.usd).toBe(0);
          expect(info.editDiffs?.additions).toBe(2);
          expect(info.editDiffs?.deletions).toBe(1);
          expect(info.editDiffs?.filesChanged).toBe(1);

          const detail = await getCursorSessionDetail(sid);
          expect(detail?.messages).toHaveLength(3);
          const uText = (detail!.messages[0].parts[0] as any).text;
          expect(uText).toBe('帮我改个文件');
          const toolParts = detail!.messages[1].parts.filter((p: any) => p.type === 'tool') as any[];
          expect(toolParts.map((p) => p.tool)).toEqual(['Edit', 'Bash']);
          expect(toolParts[0].state.status).toBe('completed');
          expect(toolParts[0].state.time).toEqual({ start: 1798891308000, end: 1798891308500 });
          expect(toolParts[1].state.status).toBe('error');
          closeCursorDb();
        },
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
