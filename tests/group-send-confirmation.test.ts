import { describe, expect, it, vi } from 'vitest';
import { sendGroupNoticeWithConfirmation } from '../src/class-ops/group-send-confirmation.js';

const groupId = '12345';
const botId = '67890';
const segments = [
  { type: 'at', data: { qq: '10001' } },
  { type: 'text', data: { text: ' ' } },
  { type: 'at', data: { qq: '10002' } },
  { type: 'text', data: { text: '\nAPP 数据未达标，请尽快完成' } },
];
const second = 1793889740;
const record = {
  group_id: 12345,
  user_id: 67890,
  sender: { user_id: 67890 },
  message_id: -1713055163,
  message_type: 'group',
  time: second + 2,
  message: [
    { type: 'at', data: { qq: 10002 } },
    { type: 'at', data: { qq: 10001 } },
    { type: 'text', data: { text: '  APP 数据未达标，请尽快完成' } },
  ],
};

function setup() {
  let now = second * 1000 + 125;
  const wait = vi.fn(async (ms: number) => {
    now += ms;
  });
  const send = vi
    .fn<() => Promise<{ messageId?: string }>>()
    .mockRejectedValue(new Error('QQ returned no message receipt'));
  const history = vi.fn<() => Promise<unknown[]>>().mockResolvedValue([]);
  return {
    send,
    history,
    wait,
    run: () =>
      sendGroupNoticeWithConfirmation({
        groupId,
        botId,
        segments,
        send,
        history,
        wait,
        now: () => now,
      }),
  };
}

describe('manual group notice confirmation', () => {
  it('returns the immediate receipt without reading history', async () => {
    const h = setup();
    h.send.mockResolvedValue({ messageId: '-2525' });
    await expect(h.run()).resolves.toBe('-2525');
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.history).not.toHaveBeenCalled();
  });

  it('confirms a late identical message after a missing receipt without sending again', async () => {
    const h = setup();
    h.history.mockResolvedValueOnce([]).mockResolvedValueOnce([record, record]);
    await expect(h.run()).resolves.toBe('-1713055163');
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.history).toHaveBeenCalledTimes(2);
  });

  it('falls back to history when the gateway returns an empty receipt', async () => {
    const h = setup();
    h.send.mockResolvedValue({});
    h.history.mockResolvedValue([record]);
    await expect(h.run()).resolves.toBe('-1713055163');
    expect(h.send).toHaveBeenCalledOnce();
  });

  it('rejects old, misaddressed, future, and otherwise unrelated messages', async () => {
    const h = setup();
    h.history.mockResolvedValue([
      { ...record, time: second },
      { ...record, time: second + 100 },
      { ...record, group_id: 24680 },
      { ...record, user_id: 11111 },
      { ...record, sender: { user_id: 11111 } },
      { ...record, message: segments.slice(2) },
      { ...record, message: [...segments, { type: 'text', data: { text: '！' } }] },
    ]);
    await expect(h.run()).rejects.toThrow('群发送未确认');
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.history).toHaveBeenCalledTimes(2);
  });

  it('does not guess when distinct messages both match', async () => {
    const h = setup();
    h.history.mockResolvedValue([record, { ...record, message_id: 42 }]);
    await expect(h.run()).rejects.toThrow('群发送未确认');
    expect(h.send).toHaveBeenCalledOnce();
  });

  it('does not resend even if reading history fails', async () => {
    const h = setup();
    h.history.mockRejectedValue(new Error('history timeout'));
    await expect(h.run()).rejects.toThrow('群发送未确认');
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.history).toHaveBeenCalledTimes(2);
  });
});
