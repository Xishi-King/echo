import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTextTestHarness, defaultKnowledgeChunk } from './helpers/test-harness.js';
import type { OneBotMessageEvent } from '../src/onebot/types.js';
import { buildUserPrompt } from '../src/llm/prompts.js';

afterEach(() => vi.useRealTimers());
function event(
  id: string,
  text: string,
  groupId?: string,
  mention = false,
  userId = '101',
): OneBotMessageEvent {
  return {
    time: Math.floor(Date.now() / 1000),
    self_id: '999',
    post_type: 'message',
    message_type: groupId ? 'group' : 'private',
    group_id: groupId,
    user_id: userId,
    message_id: id,
    message: [
      ...(mention ? [{ type: 'at', data: { qq: '999' } }] : []),
      { type: 'text', data: { text } },
    ],
  };
}
function harness() {
  return createTextTestHarness({
    naturalTurnFlow: true,
    env: { ALLOW_GENERAL_CHAT: 'true', CHAT_BURST_QUIET_MS: '1000' },
    groupParticipation: { schedule: vi.fn(), cancel: vi.fn(), close: vi.fn() },
  });
}

describe('natural chat end-to-end with an in-memory sender', () => {
  it('never merges a quoted question with the next unquoted message', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.api.referencedMessages.set('quoted', { senderUserId: '999', text: 'totally表示完全。' });
    const first = event('quote', '这个词啥意思');
    first.message = [
      { type: 'reply', data: { id: 'quoted' } },
      { type: 'text', data: { text: '这个词啥意思' } },
    ];
    const a = h.router.handleEvent(first);
    await vi.advanceTimersByTimeAsync(50);
    const b = h.router.handleEvent(event('other', '顺便问下你喜欢什么颜色'));
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([a, b]);
    expect(h.llm.inputs).toHaveLength(2);
    expect(h.llm.inputs[0]?.quotedText).toBe('totally表示完全。');
    expect(h.llm.inputs[1]?.quotedText).toBeUndefined();
    expect(h.sender.sent).toHaveLength(2);
    await h.router.close();
  });
  it('keeps every raw message but replies once to a private burst', async () => {
    vi.useFakeTimers();
    const h = harness();
    const a = h.router.handleEvent(event('a', '我跟你说'));
    await vi.advanceTimersByTimeAsync(500);
    const b = h.router.handleEvent(event('b', '我今天好开心'));
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([a, b]);
    expect(h.llm.callCount).toBe(1);
    expect(h.llm.inputs[0]?.studentQuestion).toBe('我跟你说\n我今天好开心');
    expect(h.sender.sent).toHaveLength(1);
    expect(h.repository.messages.get('a')?.originalText).toBe('我跟你说');
    expect(h.repository.messages.get('a')?.replyText).toBe('');
    expect(h.repository.messages.get('b')?.originalText).toBe('我今天好开心');
    const turns = await h.conversation.getRecentTurns('private:101', 8, new Date(0));
    expect(turns).toHaveLength(1);
    expect(turns[0]?.userText).toContain('我跟你说\n我今天好开心');
    await h.router.close();
  });
  it('accepts a supplement after the first @ without requiring a second @', async () => {
    vi.useFakeTimers();
    const h = harness();
    const a = h.router.handleEvent(event('a', '我跟你说', '201', true));
    await vi.advanceTimersByTimeAsync(500);
    const b = h.router.handleEvent(event('b', '我今天好开心', '201'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await Promise.all([a, b])).toEqual(['handled_text', 'handled_text']);
    expect(h.sender.sent).toHaveLength(1);
    expect(h.llm.inputs[0]?.studentQuestion).toContain('我今天好开心');
    await h.router.close();
  });
  it('preserves the original student dialogue when somebody else speaks', async () => {
    vi.useFakeTimers();
    const h = harness();
    const a = h.router.handleEvent(event('a', '你喜欢这个名字吗', '201', true));
    await vi.advanceTimersByTimeAsync(1000);
    await a;
    const b = h.router.handleEvent(event('b', '那你想叫什么', '201'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await b).toBe('handled_text');
    expect(await h.router.handleEvent(event('other', '我们准备上课啦', '201', false, '202'))).toBe(
      'ignored_not_triggered',
    );
    const c = h.router.handleEvent(event('c', '那你想叫什么', '201'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await c).toBe('handled_text');
    expect(h.sender.sent).toHaveLength(3);
    await h.router.close();
  });
  it('does not let ten students share a merged turn or personal history', async () => {
    vi.useFakeTimers();
    const h = harness();
    const requests = Array.from({ length: 10 }, (_, i) =>
      h.router.handleEvent(
        event('m' + i, '我的名字是同学' + i, undefined, false, String(1000 + i)),
      ),
    );
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all(requests);
    expect(h.sender.sent).toHaveLength(10);
    expect(h.llm.inputs).toHaveLength(10);
    for (const input of h.llm.inputs) {
      expect(input.studentQuestion).not.toContain('\n');
      expect(input.conversationHistory).toEqual([]);
    }
    await h.router.close();
  });
  it('does not treat a coincidental knowledge hit as an order to teach English', async () => {
    const h = createTextTestHarness({ env: { ALLOW_GENERAL_CHAT: 'true' } });
    await h.processor.process({
      text: '你喜欢Echo这个名字吗',
      userId: '101',
      messageId: 'casual',
      sourceType: 'private_text',
    });
    const input = h.llm.inputs[0]!;
    expect(input.generalChatAllowed).toBe(true);
    expect(input.courseReferenced).toBe(false);
    expect(
      buildUserPrompt({
        ...input,
        knowledgeChunks: [defaultKnowledgeChunk],
        hasHighRelevance: true,
      }),
    ).toContain('当前为通用/闲聊模式');
  });
  it('keeps shared group context even when the student already has personal chat history', async () => {
    const h = createTextTestHarness({ env: { ALLOW_GENERAL_CHAT: 'true' } });
    await h.conversation.addTurn({
      chatKey: 'group:201:user:101',
      userId: '101',
      groupId: '201',
      userText: '在吗',
      assistantText: '在',
      sourceType: 'group_text',
      messageTime: new Date(),
    });
    await h.groupContextService.pushStudentText('201', {
      userId: '202',
      displayName: '同学B',
      text: '我刚才说的是名字不是课文',
    });
    await h.processor.process({
      text: '哈哈笑死',
      userId: '101',
      groupId: '201',
      messageId: 'context',
      sourceType: 'group_text',
    });
    expect(h.llm.inputs[0]?.groupContext?.[0]?.userId).toBe('202');
    expect(buildUserPrompt(h.llm.inputs[0]!)).toContain('同学B（QQ 202）');
  });
});
