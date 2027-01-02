/**
 * user-prompt-filter：规则匹配 / session 与 detail 口径扣减
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  applyUserPromptFilterToDetail,
  applyUserPromptFilterToSession,
  classifySessionKind,
  configureUserPromptFilter,
  hasSessionKindRules,
  hasUserPromptFilter,
  isHumanRootSession,
  isSyntheticUserMessage,
  matchSessionKindRule,
  matchUserPromptFilter,
  type UserPromptFilterConfig,
} from './user-prompt-filter';

const RULES: UserPromptFilterConfig = {
  rules: [
    { id: 'frame', kind: 'reminder', pattern: '^<reminder>[\\s\\S]*</reminder>$' },
    { id: 'auto-task', kind: 'scheduled-task', pattern: '^\\[AUTO\\]', sources: ['opencode'] },
  ],
};

const SESSION_RULES: UserPromptFilterConfig = {
  rules: [{ id: 'frame', kind: 'reminder', pattern: '^<reminder>[\\s\\S]*</reminder>$' }],
  sessionRules: [
    { id: 'cron-auto', kind: 'scheduled', pattern: '^\\[CRON\\]', flags: 'g' },
    { id: 'eval-any', kind: 'batch-eval', pattern: '#eval-marker', match: 'any', sources: ['opencode'] },
    { id: 'delegate-first', pattern: '^只做本件事' },
    { id: 'reserved-human', kind: 'human', pattern: '^reserved-h' },
    { id: 'reserved-subagent', kind: 'subagent', pattern: '^reserved-s' },
    { id: 'bad-session-rule', kind: 'batch-eval', pattern: '([' },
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

  it('session：无 rules 命中不扣减计数（补齐 session_kind 后幂等返回原对象）；源侧 synthetic 不重复扣减', () => {
    configureUserPromptFilter(RULES);
    const plain: any = { source: 'kimi', total_user_messages: 1, userParts: [{ text: 'hello' }] };
    const classified = applyUserPromptFilterToSession(plain);
    expect(classified).toEqual({ ...plain, session_kind: 'human' });
    // 已有匹配 session_kind 且无噪声命中时直接返回原对象
    expect(applyUserPromptFilterToSession(classified)).toBe(classified);

    const withSynthetic: any = {
      source: 'opencode',
      total_user_messages: 1,
      total_messages: 2,
      session_kind: 'human',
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

  it('sessionRules：支持 first / any / sources 匹配与非法正则跳过', () => {
    expect(hasSessionKindRules()).toBe(false);
    expect(hasUserPromptFilter()).toBe(false);

    configureUserPromptFilter({ rules: [], sessionRules: SESSION_RULES.sessionRules });
    expect(hasSessionKindRules()).toBe(true);
    expect(hasUserPromptFilter()).toBe(true);

    expect(matchSessionKindRule('[CRON] nightly')).toEqual({ id: 'cron-auto', kind: 'scheduled' });
    expect(matchSessionKindRule('#eval-marker', { source: 'opencode' })).toEqual({
      id: 'eval-any',
      kind: 'batch-eval',
    });
    expect(matchSessionKindRule('#eval-marker', { source: 'kimi' })).toBeNull();
    // 缺省 kind 回退 id；内置保留字 human / subagent 规则会被跳过
    expect(matchSessionKindRule('只做本件事：测试')).toEqual({
      id: 'delegate-first',
      kind: 'delegate-first',
    });
    expect(matchSessionKindRule('reserved-h')).toBeNull();
    expect(matchSessionKindRule('reserved-s')).toBeNull();

    // 默认 first：第二条命中 delegate-first 不生效
    expect(
      classifySessionKind({
        source: 'opencode',
        userParts: [{ text: '真人开场' }, { text: '只做本件事' }],
      }),
    ).toEqual({ kind: 'human' });

    // any：第二条命中 eval-any 生效（限 source=opencode）
    expect(
      classifySessionKind({
        source: 'opencode',
        userParts: [{ text: '普通开场' }, { text: '带上 #eval-marker' }],
      }),
    ).toEqual({ kind: 'batch-eval', ruleId: 'eval-any' });
    expect(
      classifySessionKind({
        source: 'kimi',
        userParts: [{ text: '普通开场' }, { text: '带上 #eval-marker' }],
      }),
    ).toEqual({ kind: 'human' });

    // parent_id 非空优先判 subagent
    expect(
      classifySessionKind({
        source: 'opencode',
        parent_id: 'parent-1',
        userParts: [{ text: '[CRON] nightly' }],
      }),
    ).toEqual({ kind: 'subagent' });
  });

  it('session：噪声前置不影响首条 sessionRules 判定，仅配 sessionRules 也可写出 session_kind', () => {
    configureUserPromptFilter(SESSION_RULES);
    const t = new Date(2026, 0, 2, 10, 0, 0).getTime();
    const session: any = {
      source: 'opencode',
      total_messages: 4,
      total_user_messages: 2,
      userParts: [
        { text: '<reminder>前置噪声</reminder>', startTime: t },
        { text: '只做本件事：检查日志', startTime: t + 1000 },
      ],
    };
    const out = applyUserPromptFilterToSession(session);
    expect(out.total_user_messages).toBe(1);
    expect(out.session_kind).toBe('delegate-first');
    expect(out.session_kind_rule).toBe('delegate-first');

    // 无 rules 命中但分类未写入时仍返回新对象（不改统计）
    configureUserPromptFilter({ rules: [], sessionRules: SESSION_RULES.sessionRules });
    const plain: any = {
      source: 'opencode',
      total_messages: 2,
      total_user_messages: 1,
      userParts: [{ text: '[CRON] sync' }],
    };
    const classified = applyUserPromptFilterToSession(plain);
    expect(classified).not.toBe(plain);
    expect(classified.session_kind).toBe('scheduled');
    expect(classified.session_kind_rule).toBe('cron-auto');
    expect(classified.total_user_messages).toBe(1);
    expect(plain.session_kind).toBeUndefined();

    // 幂等：已有相同 session_kind / session_kind_rule 且无噪声命中时返回原对象
    expect(applyUserPromptFilterToSession(classified)).toBe(classified);
  });

  it('session：fullPrompts 补齐被采样隐藏的 any 规则与噪声前置', () => {
    configureUserPromptFilter(SESSION_RULES);
    const session: any = {
      source: 'opencode',
      total_messages: 6,
      total_user_messages: 3,
      userParts: [{ text: '普通开场' }],
    };
    const out = applyUserPromptFilterToSession(session, [
      { text: '<reminder>噪声</reminder>' },
      { text: '普通开场' },
      { text: '隐藏的 #eval-marker' },
    ]);
    expect(out.total_user_messages).toBe(2);
    expect(out.session_kind).toBe('batch-eval');
    expect(out.session_kind_rule).toBe('eval-any');
  });

  it('detail：排除噪声后判定 session_kind 并尊重 parent_id', () => {
    configureUserPromptFilter(SESSION_RULES);
    const t = new Date(2026, 0, 2, 10, 0, 0).getTime();
    const detail: any = {
      info: { source: 'opencode', total_messages: 3, total_user_messages: 2 },
      messages: [
        {
          info: { role: 'user', time: { created: t } },
          parts: [{ type: 'text', text: '<reminder>噪声</reminder>' }],
        },
        {
          info: { role: 'user', time: { created: t + 1000 } },
          parts: [{ type: 'text', text: '[CRON] daily job' }],
        },
      ],
    };
    const out = applyUserPromptFilterToDetail(detail);
    expect(out.info?.session_kind).toBe('scheduled');
    expect(out.info?.session_kind_rule).toBe('cron-auto');
    expect(out.info?.total_user_messages).toBe(1);

    const subDetail: any = {
      info: { source: 'opencode', parent_id: 'p-1', total_messages: 1, total_user_messages: 0 },
      messages: [
        {
          info: { role: 'user', synthetic: true, time: { created: t } },
          parts: [{ type: 'text', text: '[CRON] ignored' }],
        },
      ],
    };
    const subOut = applyUserPromptFilterToDetail(subDetail);
    expect(subOut.info?.session_kind).toBe('subagent');
    expect(subOut.info?.session_kind_rule).toBeUndefined();
  });

  it('isHumanRootSession：优先用 session_kind，未分类按 parent_id 回落', () => {
    expect(isHumanRootSession({})).toBe(true);
    expect(isHumanRootSession({ parent_id: 'p-1' })).toBe(false);
    expect(isHumanRootSession({ session_kind: 'human' })).toBe(true);
    expect(isHumanRootSession({ session_kind: 'scheduled' })).toBe(false);
    expect(isHumanRootSession({ session_kind: 'custom-kind' })).toBe(false);
    expect(isHumanRootSession({ session_kind: 'subagent' })).toBe(false);
  });
});
