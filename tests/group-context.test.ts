import { describe, expect, it } from 'vitest';

import { InMemoryGroupContextService } from '../src/conversation/group-context-service.js';
import type { OneBotMessageEvent } from '../src/onebot/types.js';
import { createTextTestHarness } from './helpers/test-harness.js';

function groupTextEvent(messageId: string, userId: string, text: string): OneBotMessageEvent {
  return {
    time: 1_754_000_000,
    self_id: 999,
    post_type: 'message',
    message_type: 'group',
    message_id: messageId,
    user_id: userId,
    group_id: 20001,
    message: [
      { type: 'at', data: { qq: '999' } },
      { type: 'text', data: { text } },
    ],
  };
}

describe('group recent context', () => {
  it('keeps only the latest entries per group', async () => {
    const service = new InMemoryGroupContextService(3);
    await service.pushStudentText('g1', { userId: 'u1', text: 'a' });
    await service.pushBotReply('g1', 'b');
    await service.pushStudentText('g1', { userId: 'u2', text: 'c' });
    await service.pushStudentText('g1', { userId: 'u3', text: 'd' });

    expect((await service.getRecent('g1', 10)).map((entry) => entry.text)).toEqual(['b', 'c', 'd']);
    expect(await service.getRecent('g2', 10)).toEqual([]);
  });

  it('feeds the group recent context when another student uses 前者/后者', async () => {
    const harness = createTextTestHarness();

    await harness.router.handleEvent(groupTextEvent('ctx-a', '10001', '助教甲哥和班主任哥谁更帅'));
    expect(harness.llm.callCount).toBe(1);

    await harness.router.handleEvent(
      groupTextEvent('ctx-b', '10002', '那换个问法，你选前者还是后者'),
    );

    const secondInput = harness.llm.inputs[1];
    expect(secondInput?.groupContext?.map((entry) => entry.text)).toEqual(
      expect.arrayContaining(['助教甲哥和班主任哥谁更帅']),
    );
    expect(secondInput?.groupContext?.some((entry) => entry.role === 'bot')).toBe(true);
  });
});
