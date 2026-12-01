import { describe, expect, it } from 'vitest';

import type { FollowUpDecision } from '../src/conversation/follow-up-judge.js';
import type { OneBotMessageEvent } from '../src/onebot/types.js';
import { detectTurnKinds } from '../src/services/student-utility-responses.js';
import { createTextTestHarness } from './helpers/test-harness.js';

function groupEvent(
  messageId: string,
  text: string,
  options: { atBot?: boolean; atOther?: boolean; userId?: string } = {},
): OneBotMessageEvent {
  const message: OneBotMessageEvent['message'] = [];
  if (options.atBot) message.push({ type: 'at', data: { qq: '999' } });
  if (options.atOther) message.push({ type: 'at', data: { qq: '10002' } });
  message.push({ type: 'text', data: { text } });
  return {
    time: 1,
    self_id: 999,
    post_type: 'message',
    message_type: 'group',
    message_id: messageId,
    user_id: Number(options.userId ?? '10001'),
    group_id: 20001,
    message,
  };
}

describe('阶段四：群聊触发与不刷屏', () => {
  it('群里没 @ 的普通聊天不回复，也不调用模型', async () => {
    const harness = createTextTestHarness();

    expect(await harness.router.handleEvent(groupEvent('g-quiet-1', '今天食堂好难吃'))).toBe(
      'ignored_not_triggered',
    );
    expect(harness.llm.callCount).toBe(0);
    expect(harness.sender.sent).toHaveLength(0);
  });

  it('群里没 @ 的寒暄同样默认不接话', async () => {
    const harness = createTextTestHarness();

    expect(await harness.router.handleEvent(groupEvent('g-quiet-2', '你好'))).toBe(
      'ignored_not_triggered',
    );
    expect(harness.llm.callCount).toBe(0);
  });

  it('显式 @ 才回复，并且只回一条', async () => {
    const harness = createTextTestHarness();

    expect(await harness.router.handleEvent(groupEvent('g-at-1', '你好', { atBot: true }))).toBe(
      'handled_text',
    );
    expect(harness.llm.callCount).toBe(1);
    expect(harness.sender.sent).toHaveLength(1);
    expect(harness.sender.sent[0]).toMatchObject({ groupId: '20001', replyToMessageId: 'g-at-1' });
  });

  it('@ 了别人时默认不抢话', async () => {
    const harness = createTextTestHarness();

    expect(
      await harness.router.handleEvent(groupEvent('g-other-1', '我们几点集合', { atOther: true })),
    ).toBe('ignored_not_triggered');
    expect(harness.llm.callCount).toBe(0);
  });

  it('@ 了别人但句尾是问号，仍交给收件判断而不是直接静音', async () => {
    const seen: string[] = [];
    const harness = createTextTestHarness({
      naturalTurnFlow: true,
      followUpJudge: {
        judge: async (input) => {
          seen.push(input.text);
          return {
            addressed: false,
            ending: false,
            reason: 'other_person',
          } satisfies FollowUpDecision;
        },
      },
    });

    // 先让 Echo 和这个学生建立一轮对话
    await harness.router.handleEvent(groupEvent('g-ctx-1', '帮我看看这句话', { atBot: true }));
    const status = await harness.router.handleEvent(
      groupEvent('g-other-2', '你们说的是哪一句？', { atOther: true }),
    );

    expect(status).toBe('ignored_not_triggered');
    expect(seen).toContain('你们说的是哪一句？');
    // 判断为“在跟别人说话”就不再回复，避免刷屏。
    expect(harness.sender.sent.filter((row) => row.replyToMessageId === 'g-other-2')).toHaveLength(
      0,
    );
  });

  it('追问被判定为对 Echo 说时正常接上，不额外 @ 也能继续', async () => {
    const harness = createTextTestHarness({
      naturalTurnFlow: true,
      followUpJudge: {
        judge: async () => ({ addressed: true, ending: false, reason: 'follow_up' }),
      },
    });

    await harness.router.handleEvent(
      groupEvent('g-chain-1', '帮我改一下这句英语', { atBot: true }),
    );
    const status = await harness.router.handleEvent(groupEvent('g-chain-2', '那第二句呢？'));

    expect(status).toBe('handled_text');
    expect(harness.sender.sent.some((row) => row.replyToMessageId === 'g-chain-2')).toBe(true);
  });

  it('限速生效时不回复，避免同一个人连发把群刷满', async () => {
    const harness = createTextTestHarness({ userRateLimit: 2 });

    await harness.router.handleEvent(groupEvent('g-limit-1', '第一句', { atBot: true }));
    await harness.router.handleEvent(groupEvent('g-limit-2', '第二句', { atBot: true }));
    const third = await harness.router.handleEvent(
      groupEvent('g-limit-3', '第三句', { atBot: true }),
    );

    expect(third).toBe('rate_limited');
  });

  it('群里的寒暄识别与私聊共用一套判定，不额外造关键词', () => {
    expect(detectTurnKinds('早上好')).toContain('greeting');
    expect(detectTurnKinds('加油')).toContain('cheer');
    expect(detectTurnKinds('第一课第二句怎么读')).toEqual([]);
  });
});
