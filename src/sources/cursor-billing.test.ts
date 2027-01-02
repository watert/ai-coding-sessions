import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  billingMonthKey,
  billingMonthKeysForRange,
  resolveCursorBillingDir,
  resolveCursorBillingPath,
  parseGrokBillingApiItems,
  parseGrokBillingCsv,
  upsertCursorBillingEvents,
  loadCursorBillingEvents,
  loadCursorBillingEventsForRange,
  getLatestCursorBillingIds,
  clearCursorBillingCache,
  applyCursorBillingToMessages,
  getCursorBillingFingerprintForSession,
  normalizeBillingModelBase,
  billingModelsCompatible,
} from './cursor-billing';
import type { UnifiedMessage } from './types';

describe('cursor billing supplemental usage (monthly shards)', () => {
  test('resolves monthly shard dir and computes UTC month keys across boundaries', () => {
    expect(resolveCursorBillingDir({ HOME: '/tmp/u' } as any)).toBe(
      path.join('/tmp/u', 'data', 'cursor-billing-events'),
    );
    expect(resolveCursorBillingDir({ CURSOR_BILLING_DIR: '/tmp/custom-dir' } as any)).toBe(
      path.resolve('/tmp/custom-dir'),
    );
    expect(resolveCursorBillingPath({ CURSOR_BILLING_PATH: '/tmp/legacy.jsonl' } as any)).toBe(
      path.resolve('/tmp/legacy.jsonl'),
    );
    expect(billingMonthKey(Date.parse('2027-01-02T12:01:53.172Z'))).toBe('2027-01');
    expect(
      billingMonthKeysForRange(
        Date.parse('2026-12-31T23:59:50.000Z'),
        Date.parse('2027-01-01T00:05:00.000Z'),
      ),
    ).toEqual(['2026-12', '2027-01']);
  });

  test('parses API/CSV identically, shards by YYYY-MM.jsonl, and loads by range', () => {
    const apiEvents = parseGrokBillingApiItems([
      {
        billingItemId: 'bi-dec',
        eventTime: '2026-12-28T10:00:00.000Z',
        product: 'cursor',
        usageType: 'credits',
        usage: {
          'prompt-text-tokens': '10',
          'cache-write-text-tokens': '100',
          'cached-prompt-text-tokens': '200',
          'completion-text-tokens': '50',
        },
        displayExtras: { model: 'grok-4.6-high' },
      },
      {
        billingItemId: 'bi-jan',
        eventTime: '2027-01-02T12:01:53.172Z',
        product: 'cursor',
        usageType: 'credits',
        usage: {
          'prompt-text-tokens': '4',
          'cache-write-text-tokens': '23890',
          'cached-prompt-text-tokens': '10513',
          'completion-text-tokens': '337',
        },
        pricing: { currency: 'USD', contracted: '0.0000000000' },
        displayExtras: { model: 'claude-opus-5-6-high' },
        totalTokens: '34744',
      },
    ]);

    const csv = [
      'Billing Item ID,Event Time,Product,Charge Category,Usage Type,Principal Type,Principal ID,Usage,Pricing Currency,Pricing Contracted,Model,User Email',
      'bi-jan,2027-01-02T12:01:53.172Z,cursor,usage,credits,user,u1,"{""cache-write-text-tokens"":""23890"",""cached-prompt-text-tokens"":""10513"",""completion-text-tokens"":""337"",""prompt-text-tokens"":""4""}",USD,0.0000000000,claude-opus-5-6-high,a@b.com',
      'bi-bot,2027-01-02T12:01:57.493Z,grok-bot,usage,included,user,u1,"{""prompt-text-tokens"":""100"",""completion-text-tokens"":""50""}",USD,0.0000000000,grok-bot-default,a@b.com',
    ].join('\n');
    const csvEvents = parseGrokBillingCsv(csv);
    expect(csvEvents).toHaveLength(2);
    expect(csvEvents[0]).toEqual(apiEvents[1]);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-billing-dir-'));
    try {
      const r1 = upsertCursorBillingEvents(apiEvents, tmp);
      expect(r1.added).toBe(2);
      expect(r1.total).toBe(2);
      expect(fs.existsSync(path.join(tmp, '2026-12.jsonl'))).toBe(true);
      expect(fs.existsSync(path.join(tmp, '2027-01.jsonl'))).toBe(true);

      const r2 = upsertCursorBillingEvents(csvEvents, tmp);
      expect(r2.added).toBe(1); // bi-jan deduped, bi-bot added
      expect(r2.total).toBe(3);

      clearCursorBillingCache();
      expect(loadCursorBillingEvents(tmp).map((e) => e.billingItemId)).toEqual([
        'bi-dec',
        'bi-jan',
        'bi-bot',
      ]);

      // 按范围只读 2027-01 分片，不含 2026-12
      const janOnly = loadCursorBillingEventsForRange(
        Date.parse('2027-01-02T12:00:00.000Z'),
        Date.parse('2027-01-02T12:10:00.000Z'),
        tmp,
      );
      expect(janOnly.map((e) => e.billingItemId)).toEqual(['bi-jan', 'bi-bot']);

      // 最新 IDs 倒序返回
      expect(getLatestCursorBillingIds(2, tmp)).toEqual(['bi-bot', 'bi-jan']);

      const fpHash = getCursorBillingFingerprintForSession(
        {
          startMs: Date.parse('2027-01-02T12:01:46.000Z'),
          endMs: Date.parse('2027-01-02T12:02:00.000Z'),
          modelHint: 'claude-opus-5-6',
        },
        tmp,
      );
      expect(fpHash).toBe('b1:34744');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('normalizes model names and aligns billing events to assistant steps even with trailing shell tools', () => {
    expect(normalizeBillingModelBase('cursor/claude-opus-5-6-high')).toBe('claude-opus-5-6');
    expect(billingModelsCompatible('claude-opus-5-6', 'claude-opus-5-6-high')).toBe(true);
    expect(billingModelsCompatible('grok-4.6', 'claude-opus-5-6-high')).toBe(false);

    const t0 = Date.parse('2027-01-02T12:07:49.645Z');
    const messages: UnifiedMessage[] = [
      {
        info: { id: 'u1', sessionID: 's1', role: 'user', time: { created: t0 - 1000 } } as any,
        parts: [{ id: 'u1-t', type: 'text', text: 'run test' } as any],
      },
      {
        info: {
          id: 'a1',
          sessionID: 's1',
          role: 'assistant',
          modelID: 'claude-opus-5-6',
          providerID: 'cursor',
          time: { created: t0, completed: Date.parse('2027-01-02T12:07:57.149Z') },
        } as any,
        parts: [
          {
            id: 'a1-r',
            type: 'reasoning',
            text: 'running shell',
            time: { start: t0, end: Date.parse('2027-01-02T12:07:52.000Z') },
          } as any,
          {
            id: 'a1-tool',
            type: 'tool',
            tool: 'Bash',
            state: {
              status: 'completed',
              time: {
                start: Date.parse('2027-01-02T12:07:52.100Z'),
                end: Date.parse('2027-01-02T12:07:57.149Z'),
              },
            },
          } as any,
        ],
      },
      {
        info: {
          id: 'a2',
          sessionID: 's1',
          role: 'assistant',
          modelID: 'default',
          providerID: 'cursor',
          time: {
            created: Date.parse('2027-01-02T12:08:05.511Z'),
            completed: Date.parse('2027-01-02T12:08:08.340Z'),
          },
          cursorContextEstimate: { used: 123475 },
        } as any,
        parts: [{ id: 'a2-t', type: 'text', text: 'done' } as any],
      },
    ];

    const events = parseGrokBillingApiItems([
      {
        billingItemId: 'ev-1',
        eventTime: '2027-01-02T12:07:53.017Z',
        product: 'cursor',
        usage: {
          'prompt-text-tokens': '4',
          'cache-write-text-tokens': '1389',
          'cached-prompt-text-tokens': '91883',
          'completion-text-tokens': '665',
        },
        displayExtras: { model: 'claude-opus-5-6-high' },
      },
      {
        billingItemId: 'ev-2',
        eventTime: '2027-01-02T12:08:09.205Z',
        product: 'cursor',
        usage: {
          'prompt-text-tokens': '2',
          'cache-write-text-tokens': '29169',
          'cached-prompt-text-tokens': '93272',
          'completion-text-tokens': '1032',
        },
        displayExtras: { model: 'claude-opus-5-6-high' },
      },
      {
        billingItemId: 'ev-bot',
        eventTime: '2027-01-02T12:08:00.000Z',
        product: 'grok-bot',
        usage: { 'prompt-text-tokens': '9999' },
        displayExtras: { model: 'grok-bot-default' },
      },
    ]);

    const res = applyCursorBillingToMessages(messages, {
      sessionStartMs: t0 - 1000,
      sessionEndMs: Date.parse('2027-01-02T12:08:10.000Z'),
      modelHint: 'claude-opus-5-6',
      events,
    });

    expect(res.matchedCount).toBe(2);
    expect(res.messages[1].info.tokens).toEqual({
      total: 93941,
      input: 4,
      output: 665,
      reasoning: 0,
      cache: { read: 91883, write: 1389 },
      context: { total: 93276, input: 1393, cacheRead: 91883 },
    });
    expect(res.messages[2].info.tokens?.cache?.write).toBe(29169);
    expect((res.messages[2].info as any).cursorContextEstimate).toBeUndefined();
    expect(res.messages[2].info.modelID).toBe('claude-opus-5-6');
  });
});
