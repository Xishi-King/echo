import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { classOpsConfigSchema } from '../src/class-ops/config.js';
import { ClassOpsStore, type OpsEvent } from '../src/class-ops/store.js';
import { ClassOpsService } from '../src/class-ops/service.js';
import type { OpsInterpreter } from '../src/class-ops/model.js';

const closes: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closes.splice(0)) await close();
  vi.useRealTimers();
});
function fixture(publishedAt = '2026-11-30T09:00:00+08:00') {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-30T12:00:00+08:00'));
  const config = classOpsConfigSchema.parse({
    enabled: true,
    ownerQq: '800',
    groups: [
      {
        id: '100',
        name: '虚构班',
        classCode: 'M1-9901',
        staff: [{ qqId: '900', name: '虚构教师', role: '教师' }],
        roster: [
          { qqId: '1', name: '虚构甲' },
          { qqId: '2', name: '虚构乙' },
        ],
      },
    ],
    integrations: {
      appPractice: { enabled: false, times: [], timezone: 'Asia/Shanghai', reason: 'isolated' },
      assessmentReminders: { enabled: false, leadMinutes: 5, reason: 'isolated' },
    },
  });
  const store = new ClassOpsStore(':memory:', config);
  const model = {
    notice: vi.fn(),
    submission: vi.fn(),
    admin: vi.fn(),
  } as unknown as OpsInterpreter;
  const send = vi.fn(async (_text: string) => 'synthetic-receipt');
  const service = new ClassOpsService({
    store,
    model,
    sendOwner: send,
    logger: Fastify({ logger: false }).log,
  });
  closes.push(() => service.close());
  const notice: OpsEvent = {
    seq: 0,
    attempts: 0,
    groupId: '100',
    userId: '900',
    messageId: 'synthetic-notice',
    text: '11月29日文本课日精进模板',
    sentAt: publishedAt,
    atAll: false,
  };
  const taskId = store.upsertTask(notice, {
    kind: 'daily',
    title: '11月29日文本课日精进',
    day: '2026-11-29',
  });
  store.setReflectionContext(taskId, notice, 'course', '2026-11-29');
  const ask = (text: string) =>
    service.handleAdmin({
      post_type: 'message',
      message_type: 'private',
      self_id: '999',
      user_id: '800',
      message_id: 'synthetic-ask',
      time: Date.now() / 1000,
      message: [{ type: 'text', data: { text } }],
    });
  return { store, model, send, notice, taskId, ask };
}
describe('rc11 explicit date basis (synthetic actual service)', () => {
  it('queries tasks actually published today even when the lesson date is yesterday', async () => {
    const h = fixture();
    vi.spyOn(h.model, 'admin').mockResolvedValue({
      action: 'query',
      kind: 'daily',
      date: '2026-11-30',
      view: 'missing',
    });
    await h.ask('今天布置的日精进谁还没交？');
    const reply = h.send.mock.calls.map((call) => call[0]).join('\n');
    expect(reply).toContain('虚构甲');
    expect(reply).toContain('虚构乙');
  });
  it('distinguishes submitted-today from the accumulated completion list', async () => {
    const h = fixture('2026-11-29T20:00:00+08:00');
    h.store.submit(
      {
        ...h.notice,
        userId: '1',
        messageId: 'synthetic-before',
        text: '昨天的提交',
        sentAt: '2026-11-29T21:00:00+08:00',
      },
      h.taskId,
    );
    h.store.submit(
      {
        ...h.notice,
        userId: '2',
        messageId: 'synthetic-today',
        text: '今天的提交',
        sentAt: '2026-11-30T10:00:00+08:00',
      },
      h.taskId,
    );
    vi.spyOn(h.model, 'admin').mockResolvedValue({
      action: 'query',
      kind: 'daily',
      date: '2026-11-30',
      view: 'completed',
    });
    await h.ask('今天提交日精进的有哪些？');
    const reply = h.send.mock.calls.map((call) => call[0]).join('\n');
    expect(reply).toContain('虚构乙');
    expect(reply).not.toContain('虚构甲');
  });

  it('uses preserved submission evidence for a specified day even after a later body update', async () => {
    const h = fixture('2026-11-29T20:00:00+08:00');
    const submit = (userId: string, messageId: string, sentAt: string) => {
      const source = {
        ...h.notice,
        userId,
        messageId,
        text: '11月29日文本课日精进\n收获：练习了重音与连读。',
        sentAt,
      };
      // Real group processing captures the event before assigning a submission.
      h.store.capture(source);
      h.store.submit(h.store.collectionEvent('100', messageId)!, h.taskId);
    };
    submit('1', 'submitted-yesterday', '2026-11-30T10:00:00+08:00');
    submit('1', 'updated-today', '2026-12-01T10:00:00+08:00');
    submit('2', 'only-old', '2026-11-29T21:00:00+08:00');
    vi.setSystemTime(new Date('2026-12-01T12:00:00+08:00'));
    vi.spyOn(h.model, 'admin').mockResolvedValue({
      action: 'query',
      kind: 'daily',
      date: '2026-11-30',
      dateBasis: 'submitted',
      view: 'completed',
    });
    await h.ask('昨天交了日精进的同学有哪些？');
    const reply = h.send.mock.calls.map((call) => call[0]).join('\n');
    expect(reply).toContain('虚构甲');
    expect(reply).not.toContain('虚构乙');
    expect(reply).toContain('2026-11-30');
  });
});
