import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GroupParticipationService } from '../src/conversation/group-participation-service.js';
import { InMemoryGroupContextService } from '../src/conversation/group-context-service.js';
import { CapturingMessageSender } from '../src/onebot/message-sender.js';
import { ReplyService } from '../src/services/reply-service.js';
import { RateLimiter } from '../src/safety/rate-limiter.js';
import { loadConfig } from '../src/config/env.js';
import { createLogger } from '../src/logging/logger.js';
import type { OneBotMessageEvent } from '../src/onebot/types.js';
import type { LlmInput } from '../src/llm/llm-provider.js';
import { extractText, normalizeMessageSegments } from '../src/onebot/event-parser.js';

const yes = { shouldReply: true, confidence: 0.96, reply: '我是在潜水，不是在冬眠。' };
function event(
  text = 'Echo 怎么潜水这么久，鱼都比它活跃',
  id = 'p-1',
  groupId = '201',
): OneBotMessageEvent {
  return {
    time: Math.floor(Date.now() / 1000),
    self_id: '999',
    user_id: '101',
    group_id: groupId,
    post_type: 'message',
    message_type: 'group',
    message_id: id,
    message: [{ type: 'text', data: { text } }],
  };
}
function setup(
  options: {
    decision?: unknown;
    context?: InMemoryGroupContextService;
    limit?: number;
    throws?: boolean;
  } = {},
) {
  const config = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    GROUP_PARTICIPATION_DEBOUNCE_MS: '100',
    GROUP_PARTICIPATION_CHECK_INTERVAL_MS: '1000',
    GROUP_PARTICIPATION_COOLDOWN_MS: '60000',
    GROUP_PARTICIPATION_DAILY_LIMIT: String(options.limit ?? 6),
  });
  const sender = new CapturingMessageSender();
  const provider = {
    generateReply: vi.fn(async (_input: LlmInput) => {
      if (options.throws) throw new Error('private provider error');
      return { text: JSON.stringify(options.decision ?? yes), provider: 'mock' };
    }),
  };
  const context = options.context ?? new InMemoryGroupContextService(80);
  const service = new GroupParticipationService({
    config,
    provider,
    context,
    replies: new ReplyService(sender),
    rateLimiter: new RateLimiter(100, 100),
    logger: createLogger(config),
  });
  return { service, context, sender, provider };
}

describe('rare group participation', () => {
  const services: GroupParticipationService[] = [];
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-04T04:00:00Z'));
  });
  afterEach(() => {
    services.forEach((service) => service.close());
    services.length = 0;
    vi.useRealTimers();
  });
  function make(options: Parameters<typeof setup>[0] = {}) {
    const h = setup(options);
    services.push(h.service);
    return h;
  }
  async function offer(h: ReturnType<typeof setup>, e = event()) {
    await h.context.pushStudentText(String(e.group_id), {
      userId: String(e.user_id),
      text: extractText(normalizeMessageSegments(e.message)),
    });
    h.service.schedule(e, e.message as Array<{ type: string; data: Record<string, unknown> }>);
    await vi.advanceTimersByTimeAsync(105);
  }
  it('debounces a burst and sends at most one short text line', async () => {
    const h = make();
    const onReply = vi.fn();
    h.service.setReplyObserver(onReply);
    const first = event('我的猫把我的闹钟叼走了', 'burst1');
    h.service.schedule(first, first.message as []);
    const second = event();
    await offer(h, second);
    expect(h.provider.generateReply).toHaveBeenCalledOnce();
    expect(h.sender.sent).toHaveLength(1);
    expect(h.sender.voiceSent).toHaveLength(0);
    expect(h.sender.sent[0]).toMatchObject({ groupId: '201', text: yes.reply });
    expect(h.sender.sent[0]?.text).not.toContain('\n');
    expect((await h.context.getRecent('201', 1))[0]?.proactive).toBe(true);
    expect(onReply).toHaveBeenCalledWith('201', '101', expect.any(String), yes.reply);
  });
  it.each([
    { shouldReply: false },
    { shouldReply: true, confidence: 0.5, reply: '路过。' },
    { shouldReply: true, confidence: 1, reply: 'x'.repeat(91) },
    { shouldReply: true, confidence: 1, reply: '看这个 https://example.com' },
    { shouldReply: true, confidence: 1, reply: '@全体 起床' },
  ])('remains quiet when the decision is unsuitable', async (decision) => {
    const h = make({ decision });
    await offer(h);
    expect(h.sender.sent).toHaveLength(0);
  });
  it('ignores replayed, addressed-to-others, voice-only, and noise messages without a model call', async () => {
    const h = make();
    const old = event();
    old.time -= 120;
    h.service.schedule(old, old.message as []);
    const addressed = event();
    h.service.schedule(addressed, [
      { type: 'at', data: { qq: '202' } },
      { type: 'text', data: { text: '你今天怎么过得怎么样' } },
    ]);
    h.service.schedule(event('哈哈'), [{ type: 'text', data: { text: '哈哈' } }]);
    h.service.schedule(event(), [{ type: 'record', data: { file: 'mock.wav' } }]);
    await vi.advanceTimersByTimeAsync(110);
    expect(h.provider.generateReply).not.toHaveBeenCalled();
    expect(h.sender.sent).toHaveLength(0);
  });
  it('only sees public context from the current group, never private or other-group memories', async () => {
    const h = make();
    await h.context.pushStudentText('202', { text: '这是另一群不该出现的秘密' });
    await h.context.pushStudentText('201', { displayName: '同学A', text: '这里是当前群公开发言' });
    await offer(h);
    const input = h.provider.generateReply.mock.calls[0]?.[0];
    expect(input?.conversationHistory).toEqual([]);
    expect(input?.memoryNotes).toBeUndefined();
    expect(input?.personHints).toBeUndefined();
    expect(input?.userPromptOverride).toContain('当前群公开发言');
    expect(input?.userPromptOverride).not.toContain('另一群');
  });
  it('keeps cooldown and daily quota through a service restart using persisted context stats', async () => {
    const h = make({ limit: 1 });
    await offer(h);
    await offer(h, event('我的猫还把我的午饭也叼走了', 'p2'));
    expect(h.sender.sent).toHaveLength(1);
    h.service.close();
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    const restarted = make({ limit: 1, context: h.context });
    await offer(restarted, event('Echo还在潜水吗，大家都在等你呢', 'p3'));
    expect(restarted.provider.generateReply).not.toHaveBeenCalled();
    expect(restarted.sender.sent).toHaveLength(0);
  });
  it('does not compete with a recent direct answer', async () => {
    const h = make();
    await h.context.pushBotReply('201', '刚刚已经回应过了。');
    await offer(h);
    expect(h.provider.generateReply).not.toHaveBeenCalled();
  });
  it('fails quietly and throttles judgments even when no message is sent', async () => {
    const h = make({ throws: true });
    await offer(h);
    await offer(h, event('还有人觉得Echo像只潜水鱼吗', 'p2'));
    expect(h.provider.generateReply).toHaveBeenCalledOnce();
    expect(h.sender.sent).toHaveLength(0);
  });
  it('cancels pending participation after a direct mention, group exit, or shutdown', async () => {
    const h = make();
    const e = event();
    h.service.schedule(e, e.message as []);
    h.service.cancel('201');
    await vi.advanceTimersByTimeAsync(110);
    expect(h.provider.generateReply).not.toHaveBeenCalled();
    h.service.schedule(e, e.message as []);
    h.service.close();
    await vi.advanceTimersByTimeAsync(110);
    expect(h.provider.generateReply).not.toHaveBeenCalled();
  });
  it('drops a model reply if the conversation changes while the judgment is running', async () => {
    const h = make();
    let finish!: (value: { text: string; provider: string }) => void;
    h.provider.generateReply.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const e = event();
    h.service.schedule(e, e.message as []);
    await vi.advanceTimersByTimeAsync(105);
    expect(h.provider.generateReply).toHaveBeenCalledOnce();
    h.service.cancel('201');
    finish({ text: JSON.stringify(yes), provider: 'mock' });
    await vi.advanceTimersByTimeAsync(1);
    expect(h.sender.sent).toHaveLength(0);
  });
});
