import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { ClassOpsStore, type OpsEvent } from '../src/class-ops/store.js';
import { ClassOpsService } from '../src/class-ops/service.js';
import { classOpsConfigSchema } from '../src/class-ops/config.js';
import type { OpsInterpreter } from '../src/class-ops/model.js';
import type { OneBotMessageEvent } from '../src/onebot/types.js';

const closes: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of closes.splice(0)) await close();
  vi.useRealTimers();
});
let serial = 0;
function fixture() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-29T20:00:00+08:00'));
  const config = classOpsConfigSchema.parse({
    enabled: true,
    ownerQq: '800',
    groups: [
      {
        id: '100',
        name: '虚构班',
        classCode: 'M1-9901',
        staff: [
          { qqId: '900', name: '虚构老师', role: '教师' },
          { qqId: '902', name: '虚构助教', role: '助教' },
        ],
        roster: ['虚构甲', '虚构乙', '虚构丙'].map((name, i) => ({
          qqId: String(i + 1),
          name,
          active: true,
        })),
      },
    ],
    integrations: {
      appPractice: { enabled: false, times: [], timezone: 'Asia/Shanghai', reason: 'isolated' },
      assessmentReminders: { enabled: false, leadMinutes: 5, reason: 'isolated' },
    },
  });
  const store = new ClassOpsStore(':memory:', config);
  closes.push(() => store.close());
  const e: OpsEvent = {
    seq: 0,
    attempts: 0,
    groupId: '100',
    userId: '900',
    messageId: `synthetic-notice-${++serial}`,
    text: '第二次三人秀考核日精进模板',
    sentAt: new Date().toISOString(),
    atAll: false,
  };
  const taskId = store.upsertTask(e, {
    kind: 'daily',
    title: '第二次三人秀考核日精进',
    day: '2026-11-29',
  });
  const send = vi.fn(async (_text: string) => `synthetic-receipt-${serial++}`);
  const model = {
    notice: vi.fn(async () => ({ tasks: [] })),
    submission: vi.fn(async () => ({ isSubmission: false, taskId: null, confidence: 1 })),
    admin: vi.fn(async () => ({ action: 'none' })),
  } as unknown as OpsInterpreter;
  const start = () => {
    const service = new ClassOpsService({
      store,
      model,
      logger: Fastify({ logger: false }).log,
      sendOwner: send,
      sendManager: async (_qq, text) => send(text),
      sendAssistant: async (_qq, text) => send(text),
      quietHours: true,
    });
    closes.unshift(() => service.close());
    return service;
  };
  const review = () => {
    const source: OpsEvent = {
      ...e,
      userId: '1',
      messageId: `synthetic-source-${++serial}`,
      text: '文本考核日精进\n收获：练习了重音和连读。',
    };
    store.capture(source);
    const saved = store.collectionEvent('100', source.messageId)!;
    store.markReview(saved.seq, '文本与秀考核类型不符');
    store.recordReviewCase(saved, '文本与秀考核类型不符', [taskId]);
    return saved;
  };
  return { store, send, start, review, model, taskId };
}

describe('rc11 independent review-notification contract', () => {
  it('does not repeat an unchanged already-notified issue the next morning', async () => {
    const h = fixture();
    h.review();
    const service = h.start();
    await service.drain();
    expect(h.send).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date('2026-11-30T08:01:00+08:00'));
    await service.drain();
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it('tells the responsible recipient the actual student, source and reason, not merely a dashboard redirect', async () => {
    const h = fixture();
    const source = h.review();
    const service = h.start();
    await service.drain();
    const body = h.send.mock.calls.map((call) => call[0]).join('\n');
    expect(body).toContain('虚构甲');
    expect(body).toContain(source.messageId);
    expect(body).toContain('类型不符');
  });

  it('coalesces new daytime issues by class instead of sending one message for every student', async () => {
    const h = fixture();
    const service = h.start();
    await service.drain();
    for (const userId of ['1', '2', '3']) {
      const event: OneBotMessageEvent = {
        post_type: 'message',
        message_type: 'group',
        self_id: '999',
        group_id: '100',
        user_id: userId,
        message_id: `synthetic-review-${++serial}`,
        time: Date.now() / 1000,
        message: [
          { type: 'text', data: { text: '柜台点餐文本考核日精进\n收获：学会了连读，继续练习。' } },
        ],
      };
      service.capture(event, { defer: true });
    }
    await service.drain();
    expect(h.send.mock.calls.length).toBeLessThanOrEqual(1);
    vi.setSystemTime(new Date('2026-11-29T20:16:00+08:00'));
    await service.drain();
    expect(h.send.mock.calls.length).toBeGreaterThan(0);
    expect(h.send.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('finishes a quoted review in the same DM with one confirmation and real readback', async () => {
    const h = fixture();
    const source = h.review();
    const service = h.start();
    await service.drain();
    const alert = h.store.openReviewCases();
    expect(alert).toHaveLength(0);
    const linked = h.store.queueInfo('100');
    expect(linked).toBeDefined();
    const receipt = String(h.send.mock.results[0] && (await h.send.mock.results[0].value));
    expect(h.store.reviewCasesByAlert(receipt)).toHaveLength(1);
    vi.spyOn(h.model, 'admin')
      .mockResolvedValueOnce({
        action: 'correct_collection',
        taskId: h.taskId,
        messageId: source.messageId,
        collectionOperation: 'submit',
      })
      .mockResolvedValue({ action: 'confirm' });
    const ask = (text: string, quote?: string): OneBotMessageEvent => ({
      post_type: 'message',
      message_type: 'private',
      self_id: '999',
      user_id: '800',
      message_id: `synthetic-admin-${++serial}`,
      time: Date.now() / 1000,
      message: [
        ...(quote ? [{ type: 'reply' as const, data: { id: quote } }] : []),
        { type: 'text', data: { text } },
      ],
    });
    await service.handleAdmin(ask('归到第二次三人秀考核', receipt));
    expect(h.store.summary(h.taskId).completed).toBe(0);
    expect(h.send.mock.calls.at(-1)?.[0]).toContain('确认');
    await service.handleAdmin(ask('确认'));
    expect(h.store.summary(h.taskId).completed).toBe(1);
    expect(h.store.reviewCasesByAlert(receipt)).toHaveLength(0);
    const completed = h.store.summary(h.taskId);
    await service.handleAdmin(ask('确认'));
    expect(h.store.summary(h.taskId)).toEqual(completed);
  });
});
