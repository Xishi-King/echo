import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { ClassOpsStore } from '../src/class-ops/store.js';
import { ClassOpsService } from '../src/class-ops/service.js';
import { classOpsConfigSchema } from '../src/class-ops/config.js';
import type { OpsInterpreter } from '../src/class-ops/model.js';
import type { OneBotMessageEvent } from '../src/onebot/types.js';

const closes: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closes.splice(0)) await close();
  vi.useRealTimers();
});
const at = (clock: string) => Date.parse(`2026-11-29T${clock}+08:00`) / 1000;
function message(id: number, text: string, clock: string): OneBotMessageEvent {
  return {
    post_type: 'message',
    message_type: 'group',
    self_id: '999',
    group_id: '100',
    user_id: '1',
    message_id: String(id),
    time: at(clock),
    message: [{ type: 'text', data: { text } }],
    sender: { nickname: '虚构甲' },
  };
}
function fixture(messages: OneBotMessageEvent[], online = true) {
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
        staff: [{ qqId: '900', name: '虚构老师', role: '教师' }],
        roster: ['虚构甲', '虚构乙', '虚构丙', '虚构丁'].map((name, i) => ({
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
  const model = {
    admin: vi.fn(async () => ({ action: 'chain_lookup', groupId: '100', view: 'completed' })),
    notice: vi.fn(async () => ({ tasks: [] })),
    submission: vi.fn(async () => ({ isSubmission: false, taskId: null, confidence: 1 })),
    chain: vi.fn(async () => ({ mode: 'snapshot', ids: [], unknown: [] })),
  };
  const send = vi.fn(async (_text: string) => 'synthetic-receipt');
  const history = {
    botId: '999',
    online: vi.fn(async () => online),
    startTimer: false,
    fetch: vi.fn(async (_group: string, cursor: number) => (cursor === 0 ? messages : [])),
  };
  const logger = Fastify({ logger: false }).log;
  const errors = vi.spyOn(logger, 'error');
  const svc = new ClassOpsService({
    store,
    model: model as unknown as OpsInterpreter,
    logger,
    sendOwner: send,
    history,
    quietHours: false,
  });
  closes.push(async () => {
    await svc.close();
    store.close();
  });
  const ask = async (text: string) => {
    const handled = await svc.handleAdmin({
      post_type: 'message',
      message_type: 'private',
      self_id: '999',
      user_id: '800',
      message_id: 'request-synthetic',
      time: at('20:00:00'),
      message: [{ type: 'text', data: { text } }],
    });
    expect(handled).toBe(true);
    expect(send).toHaveBeenCalled();
    // Surface the original implementation error rather than accepting a generic
    // "handled" response as proof that the requested query actually worked.
    for (const call of errors.mock.calls) {
      const record = call[0] as { err?: unknown } | undefined;
      if (record?.err instanceof Error) throw record.err;
    }
    return send.mock.calls.at(-1)![0];
  };
  return { store, model, svc, send, history, ask };
}

describe('rc11 independent on-demand chain experience', () => {
  it('does not replace a complete list with a later unlabelled numbered supplement', async () => {
    const h = fixture([
      message(1001, '周末活动报名接龙\n1. 虚构甲\n2. 虚构乙\n3. 虚构丙', '18:00:00'),
      message(1002, '4. 虚构丁\n5. 未知同学', '18:05:00'),
    ]);
    const reply = await h.ask('今天活动报名接龙谁已经接了？');
    expect(reply).toContain('虚构甲');
    expect(reply).toContain('虚构乙');
    expect(reply).toContain('虚构丙');
    expect(h.store.tasks('100', 'chain')).toHaveLength(0);
  });

  it('clarifies genuinely different topics rather than silently selecting the latest one', async () => {
    const h = fixture([
      message(1001, '周末活动报名接龙\n1. 虚构甲\n2. 虚构乙', '18:00:00'),
      message(1002, '考核预约接龙\n1. 虚构丙\n2. 虚构丁', '18:05:00'),
    ]);
    const reply = await h.ask('今天谁没接龙？');
    expect(reply).toMatch(/哪|多个|两份|主题|选择|分别/u);
    expect(reply).not.toMatch(/未在名单：虚构甲、虚构乙/u);
  });

  it('does not turn the numbered body of a daily reflection into a complete chain', async () => {
    const h = fixture([
      message(1001, '周末活动报名接龙\n1. 虚构甲\n2. 虚构乙', '18:00:00'),
      message(1002, '今天课程日精进\n1. 练习了重音\n2. 学会了连读', '18:05:00'),
    ]);
    const reply = await h.ask('今天活动报名接龙谁已经接了？');
    expect(reply).toContain('虚构甲');
    expect(reply).toContain('虚构乙');
  });

  it('can use a complete list forwarded in the same private chat when QQ history is unavailable', async () => {
    const h = fixture([], false);
    const reply = await h.ask('帮我查这份活动报名接龙谁已经接了\n1. 虚构甲\n2. 虚构乙\n3. 虚构丙');
    expect(reply).toContain('虚构甲');
    expect(reply).toContain('虚构乙');
    expect(reply).toContain('虚构丙');
    expect(h.store.tasks('100', 'chain')).toHaveLength(0);
  });

  it.each(['今晚到课接龙\n请大家接龙报名', '今晚通知请大家回复666'])(
    'does not call collection models for a pure retired notice: %s',
    async (text) => {
      const h = fixture([]);
      await h.svc.drain();
      h.svc.capture(
        {
          ...message(2001, text, '20:00:00'),
          user_id: '900',
          message: [
            { type: 'at', data: { qq: 'all' } },
            { type: 'text', data: { text } },
          ],
        },
        { defer: true },
      );
      await h.svc.drain();
      expect(h.model.notice).not.toHaveBeenCalled();
      expect(h.model.submission).not.toHaveBeenCalled();
      expect(h.model.chain).not.toHaveBeenCalled();
      expect(h.store.tasks('100', 'chain')).toHaveLength(0);
      expect(h.store.tasks('100', 'reply')).toHaveLength(0);
    },
  );
});
