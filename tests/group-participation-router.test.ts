import { describe, expect, it, vi } from 'vitest';
import { createTextTestHarness } from './helpers/test-harness.js';
import type { OneBotMessageEvent } from '../src/onebot/types.js';

function groupEvent(messageId: string, mention = false): OneBotMessageEvent {
  return {
    time: Math.floor(Date.now() / 1000),
    self_id: '999',
    post_type: 'message',
    message_type: 'group',
    user_id: '101',
    group_id: '201',
    message_id: messageId,
    message: [
      ...(mention ? [{ type: 'at', data: { qq: '999' } }] : []),
      { type: 'text', data: { text: 'Echo最近怎么一直在潜水呀' } },
    ],
  };
}
describe('selective group routing integration', () => {
  it('observes ordinary messages without replying immediately and deduplicates before scheduling', async () => {
    const coordinator = { schedule: vi.fn(), cancel: vi.fn(), close: vi.fn() };
    const h = createTextTestHarness({
      groupParticipation: coordinator,
      env: { GROUP_TEXT_REPLY_WITHOUT_AT: 'all' },
    });
    const e = groupEvent('p1');
    expect(await h.router.handleEvent(e)).toBe('ignored_not_triggered');
    expect(await h.router.handleEvent(e)).toBe('ignored_duplicate');
    expect(coordinator.schedule).toHaveBeenCalledOnce();
    expect(h.sender.sent).toHaveLength(0);
    expect(await h.groupContextService.getRecent('201', 5)).toHaveLength(1);
  });
  it('does not route a private message or direct mention through proactive judgment', async () => {
    const coordinator = { schedule: vi.fn(), cancel: vi.fn(), close: vi.fn() };
    const h = createTextTestHarness({ groupParticipation: coordinator });
    expect(await h.router.handleEvent(groupEvent('d1', true))).toBe('handled_text');
    const p = groupEvent('d2');
    p.message_type = 'private';
    delete p.group_id;
    expect(await h.router.handleEvent(p)).toBe('handled_text');
    expect(coordinator.schedule).not.toHaveBeenCalled();
    expect(h.sender.sent).toHaveLength(2);
  });
  it('cancels pending work when the bot leaves and closes worker timers on shutdown', async () => {
    const coordinator = { schedule: vi.fn(), cancel: vi.fn(), close: vi.fn() };
    const onBotLeaveGroup = vi.fn(async () => undefined);
    const h = createTextTestHarness({ groupParticipation: coordinator, onBotLeaveGroup });
    await h.router.handlePayload({
      time: Math.floor(Date.now() / 1000),
      post_type: 'notice',
      notice_type: 'group_decrease',
      self_id: '999',
      user_id: '999',
      group_id: '201',
    });
    expect(coordinator.cancel).toHaveBeenCalledWith('201');
    expect(onBotLeaveGroup).toHaveBeenCalledWith('201');
    await h.router.close();
    expect(coordinator.close).toHaveBeenCalledOnce();
  });
});
