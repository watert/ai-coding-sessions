/**
 * user-prompt-filter：规则匹配 / session 与 detail 口径扣减
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  applyUserPromptFilterToDetail,
  applyUserPromptFilterToSession,
  configureUserPromptFilter,
  isSyntheticUserMessage,
  matchUserPromptFilter,
} from './user-prompt-filter';

const RULES = {
  rules: [
    { id: 'frame', kind: 'reminder', pattern: '^<reminder>[\\s\\S]*</reminder>$' },
    { id: 'auto-task', kind: 'scheduled-task', pattern: '^\\[AUTO\\]', sources: ['opencode'] },
  ],
};

afterEach(() => {
  configureUserPromptFilter(null);
});

describe('user-prompt-filter', () => {
  it('规则可按 pattern / source 匹配，未配置时全不命中', () => {
    expect(matchUserPromptFilter('<reminder>x</reminder>')).toBeNull();

    configureUserPromptFilter(RULES);
    expect(matchUserPromptFilter('<reminder>x</reminder>')).toEqual({ id: 'frame', kind: 'reminder' });
    expect(matchUserPromptFilter('真人输入 <reminder>x</reminder>')).toBeNull();
    expect(matchUserPromptFilter('[AUTO] run', { source: 'opencode' })).toEqual({
      id: 'auto-task',
      kind: 'scheduled-task',
    });
    expect(matchUserPromptFilter('[AUTO] run', { source: 'kimi' })).toBeNull();
  });

  it('非法正则跳过且不影响其它规则', () => {
    configureUserPromptFilter({
      rules: [
        { id: 'broken', pattern: '([' },
        { id: 'ok', kind: 'reminder', pattern: '^<reminder>' },
      ],
    });
    expect(matchUserPromptFilter('<reminder>x')).toEqual({ id: 'ok', kind: 'reminder' });
  });

  it('session：命中项从 userParts / 计数 / 按日统计中剔除，assistant 数保持稳定', () => {
    configureUserPromptFilter(RULES);
    const t = new Date(2026, 0, 2, 10, 0, 0).getTime();
    const session: any = {
      source: 'opencode',
      total_messages: 10,
      total_user_messages: 4,
      user_messages_by_day: { '2026-01-02': 3, '2026-01-03': 1 },
      userParts: [
        { text: '真实问题', startTime: t, origin: 'insert' },
        { text: '<reminder>催一下</reminder>', startTime: t },
        { text: '<reminder>再催一下</reminder>', startTime: t + 86_400_000 },
        { text: '另一个问题', startTime: t + 86_400_000 },
      ],
      insert_count: 1,
    };

    const out = applyUserPromptFilterToSession(session);
    expect(out.userParts?.map((p) => p.text)).toEqual(['真实问题', '另一个问题']);
    expect(out.total_user_messages).toBe(2);
    // total_messages 同步扣 2：assistant = 8 - 2 不变
    expect(out.total_messages).toBe(8);
    expect(out.user_messages_by_day).toEqual({ '2026-01-02': 2 });
    expect(out.insert_count).toBe(1);
    // 原对象不被修改
    expect(session.userParts).toHaveLength(4);

    // 幂等：过滤后的 session 再套一次不再变化
    const twice = applyUserPromptFilterToSession(out);
    expect(twice.total_user_messages).toBe(2);
  });

  it('session：fullPrompts 可补齐被 userParts 采样隐藏的命中项', () => {
    configureUserPromptFilter(RULES);
    const t = new Date(2026, 0, 2, 10, 0, 0).getTime();
    const session: any = {
      source: 'opencode',
      total_messages: 20,
      total_user_messages: 8,
      user_messages_by_day: { '2026-01-02': 8 },
      // 采样后只剩可见部分，其中仅 2 条 reminder；完整 prompts 行里命中 5 条（含 3 条被采样隐藏/去重）
      userParts: [
        { text: '问题一', startTime: t },
        { text: '<reminder>催一下</reminder>', startTime: t },
        { text: '问题二', startTime: t },
        { text: '<reminder>再催一下</reminder>', startTime: t },
      ],
    };
    const out = applyUserPromptFilterToSession(session, [
      { text: '问题一', created_at: t },
      { text: '<reminder>催一下</reminder>', created_at: t },
      { text: '问题二', created_at: t },
      { text: '<reminder>再催一下</reminder>', created_at: t },
      { text: '<reminder>隐藏一</reminder>', created_at: t },
      { text: '<reminder>隐藏二</reminder>', created_at: t },
      { text: '<reminder>隐藏三</reminder>', created_at: t },
      { text: '其他问题', created_at: t },
    ]);
    expect(out.userParts?.map((p) => p.text)).toEqual(['问题一', '问题二']);
    expect(out.total_user_messages).toBe(3);
    expect(out.total_messages).toBe(15);
    expect(out.user_messages_by_day).toEqual({ '2026-01-02': 3 });
  });

  it('session：无 userParts 但 fullPrompts 命中时仍可扣减', () => {
    configureUserPromptFilter(RULES);
    const t = new Date(2026, 0, 2, 10, 0, 0).getTime();
    const session: any = {
      source: 'opencode',
      total_messages: 4,
      total_user_messages: 1,
    };
    const out = applyUserPromptFilterToSession(session, [
      { text: '<reminder>只有注入</reminder>', created_at: t },
    ]);
    expect(out.total_user_messages).toBe(0);
    expect(out.total_messages).toBe(3);
    expect(out.userParts).toBeUndefined();
  });

  it('session：未命中直接返回原对象；源侧 synthetic 不重复扣减', () => {
    configureUserPromptFilter(RULES);
    const plain = { source: 'kimi', total_user_messages: 1, userParts: [{ text: 'hello' }] };
    expect(applyUserPromptFilterToSession(plain)).toBe(plain);

    const withSynthetic = {
      source: 'opencode',
      total_user_messages: 1,
      total_messages: 2,
      userParts: [
        { text: '<reminder>src</reminder>', synthetic: true },
        { text: 'hello' },
      ],
    };
    expect(applyUserPromptFilterToSession(withSynthetic)).toBe(withSynthetic);
  });

  it('detail：命中 user 消息标记 synthetic 并扣减 info 计数', () => {
    configureUserPromptFilter(RULES);
    const t = new Date(2026, 0, 2, 10, 0, 0).getTime();
    const detail: any = {
      info: { source: 'opencode', total_messages: 5, total_user_messages: 2 },
      messages: [
        {
          info: { role: 'user', time: { created: t } },
          parts: [{ type: 'text', text: '<reminder>催</reminder>' }],
        },
        {
          info: { role: 'user', time: { created: t } },
          parts: [{ type: 'text', text: '真实问题' }],
        },
      ],
    };
    const out = applyUserPromptFilterToDetail(detail);
    expect(out.messages?.[0]?.info?.synthetic).toBe(true);
    expect(isSyntheticUserMessage(out.messages?.[0])).toBe(true);
    expect(isSyntheticUserMessage(out.messages?.[1])).toBe(false);
    expect(out.info?.total_user_messages).toBe(1);
    expect(out.info?.total_messages).toBe(4);
    expect(detail.messages[0].info.synthetic).toBeUndefined();
  });
});
