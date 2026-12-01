import { describe, expect, it } from 'vitest';

import { MockLlmProvider } from '../src/llm/mock-llm-provider.js';
import type { OneBotMessageEvent } from '../src/onebot/types.js';
import { splitReplyForDelivery } from '../src/services/reply-service.js';
import { createTextTestHarness } from './helpers/test-harness.js';

function privateEvent(messageId: string, text: string, userId = '10001'): OneBotMessageEvent {
  return {
    time: 1,
    self_id: 999,
    post_type: 'message',
    message_type: 'private',
    message_id: messageId,
    user_id: Number(userId),
    message: [{ type: 'text', data: { text } }],
  };
}

describe('长回复分片不丢内容', () => {
  it('短回复原样返回', () => {
    expect(splitReplyForDelivery('在的，你说。')).toEqual(['在的，你说。']);
  });

  it('超长回复切开后拼起来和原文一模一样', () => {
    const source = `${'第一句讲的是分词。'.repeat(200)}最后一句。`;
    const parts = splitReplyForDelivery(source);

    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join('')).toBe(source);
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(1400);
  });

  it('切点尽量落在句号上，不会把一句话劈成两半', () => {
    const sentence = '这是一句完整的话。';
    const parts = splitReplyForDelivery(sentence.repeat(200));

    for (const part of parts.slice(0, -1)) expect(part.endsWith('。')).toBe(true);
  });

  it('实际发送时每片都发出去，且只有第一片带引用', async () => {
    const long = '这句话用来测试分片发送是否完整。'.repeat(90);
    const harness = createTextTestHarness({ llmProvider: new MockLlmProvider(long) });

    await harness.router.handleEvent(privateEvent('long-1', '讲讲第三课'));

    expect(harness.sender.sent.length).toBeGreaterThan(1);
    expect(harness.sender.sent.map((item) => item.text).join('')).toBe(
      splitReplyForDelivery(long).join(''),
    );
    expect(harness.sender.sent[0]?.replyToMessageId).toBe('long-1');
    expect(harness.sender.sent[1]?.replyToMessageId).toBe('');
  });
});

describe('模型给不出内容时学生不会收到空消息', () => {
  it('空回复时退回到一句人话，且不背功能清单', async () => {
    const harness = createTextTestHarness({ llmProvider: new MockLlmProvider('') });

    const result = await harness.processor.process({
      text: '你好',
      userId: 'student-1',
      sourceType: 'private_text',
      messageId: 'empty-1',
    });

    expect(result.reply.trim().length).toBeGreaterThan(0);
    expect(result.reply).not.toMatch(/功能|菜单|以下是我能做的/u);
  });
});

describe('去重按消息 ID，不按内容', () => {
  it('同一个消息 ID 重复投递只处理一次', async () => {
    const harness = createTextTestHarness();
    const event = privateEvent('dup-1', '老师今天讲了什么');

    expect(await harness.router.handleEvent(event)).toBe('handled_text');
    expect(await harness.router.handleEvent(event)).toBe('ignored_duplicate');

    expect(harness.llm.callCount).toBe(1);
    expect(harness.sender.sent).toHaveLength(1);
  });

  it('学生把同一句话发两遍，两次都要答', async () => {
    const harness = createTextTestHarness();

    await harness.router.handleEvent(privateEvent('repeat-1', '你好'));
    await harness.router.handleEvent(privateEvent('repeat-2', '你好'));

    expect(harness.llm.callCount).toBe(2);
    expect(harness.sender.sent).toHaveLength(2);
  });
});
