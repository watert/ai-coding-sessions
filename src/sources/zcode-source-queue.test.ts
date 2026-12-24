/** ZCode 运行中插入 / 排队来源判定单测 */
import { describe, it, expect } from 'bun:test';
import { classifyZcodeUserQueueOrigin, convertZcodeMessage } from './zcode-source';
import type { ZcodeMessageItem } from './zcode-code';

function mkMsg(metadata: any, role = 'user'): ZcodeMessageItem {
  return {
    id: 'msg_1', sessionId: 'sess_1', role,
    timeCreated: 1788062987966, timeUpdated: 1788062987966,
    data: { role, metadata },
    parts: [{ type: 'text', text: 'hello' }],
  };
}

describe('classifyZcodeUserQueueOrigin', () => {
  it('turnSteerDelivery guide → insert；queue → queued', () => {
    expect(classifyZcodeUserQueueOrigin(mkMsg({ turnSteerDelivery: 'guide' }))).toBe('insert');
    expect(classifyZcodeUserQueueOrigin(mkMsg({ turnSteerDelivery: 'queue' }))).toBe('queued');
  });

  it('conversationInputIntent 投递语义: admitted=queue 排队 / guide 插入', () => {
    expect(classifyZcodeUserQueueOrigin(mkMsg({
      conversationInputIntent: {
        delivery: { requested: 'queue', admitted: 'queue' },
        steer: { state: 'notRequested' },
      },
    }))).toBe('queued');
    expect(classifyZcodeUserQueueOrigin(mkMsg({
      conversationInputIntent: {
        delivery: { requested: 'guide', admitted: 'guide' },
        steer: { state: 'guided' },
      },
    }))).toBe('insert');
  });

  it('steer.state guided/steering → insert；fellBack → queued', () => {
    expect(classifyZcodeUserQueueOrigin(mkMsg({
      conversationInputIntent: { steer: { state: 'steering' } },
    }))).toBe('insert');
    expect(classifyZcodeUserQueueOrigin(mkMsg({
      conversationInputIntent: { steer: { state: 'fellBack', reasonCode: 'guide.attachmentsUnsupported' } },
    }))).toBe('queued');
  });

  it('退化到 flat inputIntent（requested/admittedDelivery）', () => {
    expect(classifyZcodeUserQueueOrigin(mkMsg({
      inputIntent: { requestedDelivery: 'queue', admittedDelivery: 'queue' },
    }))).toBe('queued');
    expect(classifyZcodeUserQueueOrigin(mkMsg({
      inputIntent: { requestedDelivery: 'guide', admittedDelivery: 'guide' },
    }))).toBe('insert');
    // 仅 requested=queue（sendQueuedNow 提升为 startNow）仍算排队来源
    expect(classifyZcodeUserQueueOrigin(mkMsg({
      inputIntent: { requestedDelivery: 'queue', admittedDelivery: 'startNow' },
    }))).toBe('queued');
  });

  it('空闲直发 / 无 metadata / assistant 不设 origin', () => {
    expect(classifyZcodeUserQueueOrigin(mkMsg(undefined))).toBeUndefined();
    expect(classifyZcodeUserQueueOrigin(mkMsg({
      inputIntent: { requestedDelivery: 'startNow', admittedDelivery: 'startNow' },
    }))).toBeUndefined();
    expect(classifyZcodeUserQueueOrigin(mkMsg({ turnSteerDelivery: 'guide' }, 'assistant'))).toBeUndefined();
  });

  it('合成注入 (coordinator / task_notification / subagent_reply) 不算用户来源', () => {
    // 本机实测 guide 全出在此类合成输入上 (主控 agent 给运行中 subagent 的注入),
    // 算进 user 来源会给 subagent 会话挂错「插话」badge
    expect(classifyZcodeUserQueueOrigin(mkMsg({
      turnSteerDelivery: 'guide', inputPresentation: 'coordinator_steer',
    }))).toBeUndefined();
    expect(classifyZcodeUserQueueOrigin(mkMsg({
      inputPresentation: 'task_notification_steer',
      conversationInputIntent: { delivery: { requested: 'queue', admitted: 'queue' } },
    }))).toBeUndefined();
    expect(classifyZcodeUserQueueOrigin(mkMsg({
      inputPresentation: 'subagent_reply',
      conversationInputIntent: { delivery: { requested: 'queue', admitted: 'queue' } },
    }))).toBeUndefined();
    // 用户本人 (user_steer) 照样识别
    expect(classifyZcodeUserQueueOrigin(mkMsg({
      inputPresentation: 'user_steer',
      conversationInputIntent: { delivery: { requested: 'guide', admitted: 'guide' }, steer: { state: 'guided' } },
    }))).toBe('insert');
    expect(classifyZcodeUserQueueOrigin(mkMsg({
      inputPresentation: 'user_steer',
      conversationInputIntent: { delivery: { requested: 'queue', admitted: 'queue' } },
    }))).toBe('queued');
  });

  it('convertZcodeMessage 落到 info.user_origin', () => {
    const um = convertZcodeMessage(mkMsg({ turnSteerDelivery: 'guide' }));
    expect((um.info as any).user_origin).toBe('insert');
    const normal = convertZcodeMessage(mkMsg(undefined));
    expect((normal.info as any).user_origin).toBeUndefined();
  });
});
