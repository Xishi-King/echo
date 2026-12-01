import { describe, expect, it, vi } from 'vitest';
import {
  DailyShareSchedule,
  dailyShareOccurrence,
  dispatchDailyShare,
  formatDailyShare,
  type DailySharePlan,
} from '../src/class-ops/daily-share.js';
import { TeachingStore } from '../src/class-ops/teaching-store.js';

const plan: DailySharePlan = {
  startDay: '2026-11-06',
  groups: ['9001', '9002', '2654', '2661'].map((number) => ({
    classCode: 'M1-' + number,
    id: '555' + number,
  })),
  previewGroup: { id: '55555555', name: '机器人测试' },
  issues: Array.from({ length: 101 }, (_, i) => ({
    heading: `第${i + 1}篇｜原题`,
    paragraphs: ['原文', '1. 动作', '最后一句。'],
  })),
};

describe('08:00 Beijing time class shares', () => {
  it('maps all 101 calendar days, respects the morning window, and then stops', () => {
    expect(dailyShareOccurrence(plan, new Date('2026-11-05T08:00:00+08:00'))).toBeUndefined();
    expect(dailyShareOccurrence(plan, new Date('2026-11-06T07:59:59+08:00'))).toBeUndefined();
    expect(dailyShareOccurrence(plan, new Date('2026-11-06T00:00:00Z'))?.text).toBe(
      '11月6日｜第1份分享交付报告\n\n第1篇｜原题\n\n原文\n1. 动作\n最后一句。',
    );
    expect(dailyShareOccurrence(plan, new Date('2026-11-06T08:10:00+08:00'))).toBeUndefined();
    expect(dailyShareOccurrence(plan, new Date('2027-02-14T08:00:00+08:00'))?.index).toBe(100);
    expect(dailyShareOccurrence(plan, new Date('2027-02-15T08:00:00+08:00'))).toBeUndefined();
  });

  it('previews only to the test recipient; sends exactly the same share to four classes', async () => {
    const store = new TeachingStore(':memory:');
    const send = vi.fn(async (_groupId: string, _body: string) => 'received');
    let online = false;
    let clock = new Date('2026-11-06T08:00:00+08:00');
    const scheduler = new DailyShareSchedule(plan, {
      store,
      send,
      allowed: (id) => plan.groups.some((g) => g.id === id),
      online: async () => online,
      result: vi.fn(),
      onError: vi.fn(),
      now: () => clock,
      startTimer: false,
    });
    const first = formatDailyShare(plan.startDay, 0, plan.issues[0]!);
    try {
      await dispatchDailyShare(
        store,
        'preview',
        plan.previewGroup.id,
        plan.startDay,
        0,
        first,
        send,
      );
      await scheduler.tick();
      expect(send.mock.calls).toEqual([[plan.previewGroup.id, first]]);
      online = true;
      clock = new Date('2026-11-06T08:02:00+08:00');
      await Promise.all([scheduler.tick(), scheduler.tick()]);
      await scheduler.tick();
      expect(send.mock.calls.slice(1)).toEqual(plan.groups.map(({ id }) => [id, first]));
      clock = new Date('2026-11-07T08:00:00+08:00');
      await scheduler.tick();
      expect(send.mock.calls.slice(5)).toEqual(
        plan.groups.map(({ id }) => [id, formatDailyShare('2026-11-07', 1, plan.issues[1]!)]),
      );
    } finally {
      await scheduler.close();
    }
  });

  it('never resends a gateway attempt with no reliable receipt', async () => {
    const store = new TeachingStore(':memory:');
    const send = vi.fn(async () => {
      throw new Error('timeout');
    });
    try {
      expect(
        (await dispatchDailyShare(store, 'scheduled', '5559001', plan.startDay, 0, 'content', send))
          .status,
      ).toBe('uncertain');
      expect(
        (await dispatchDailyShare(store, 'scheduled', '5559001', plan.startDay, 0, 'content', send))
          .status,
      ).toBe('already-claimed');
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      store.close();
    }
  });
});
