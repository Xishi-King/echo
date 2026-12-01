import { afterEach, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { makeFixture } from './helpers/operations-fixture.js';
import { registerClassOpsRoutes, CLASS_OPS_SCRIPT } from '../src/admin/class-ops-routes.js';
import { ClassOpsService } from '../src/class-ops/service.js';
import type { OpsEvent } from '../src/class-ops/store.js';
import type { OpsInterpreter } from '../src/class-ops/model.js';
import { shanghaiDay } from '../src/class-ops/config.js';
import { ConfirmedOperations } from '../src/class-ops/confirmed-operations.js';
import { Script } from 'node:vm';

const closes: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
let serial = 0;
function fixture() {
  const f = makeFixture();
  let delegated = false;
  closes.push(() => {
    if (!delegated) f.store.close();
  });
  return {
    ...f,
    delegateClose: () => {
      delegated = true;
    },
  };
}
function capture(f: ReturnType<typeof fixture>, text: string, extra: Partial<OpsEvent> = {}) {
  const raw: OpsEvent = {
    seq: ++serial,
    messageId: String(serial),
    groupId: '100',
    userId: '4001',
    text,
    atAll: false,
    sentAt: new Date().toISOString(),
    attempts: 0,
    ...extra,
  };
  f.store.capture(raw);
  return f.store.collectionEvent(raw.groupId, raw.messageId)!;
}
function task(f: ReturnType<typeof fixture>, kind: 'daily' | 'chain' = 'daily', groupId = '100') {
  return f.store.upsertTask(
    {
      seq: ++serial,
      messageId: String(serial),
      groupId,
      userId: '900',
      text: '课后日精进通知',
      atAll: false,
      sentAt: new Date().toISOString(),
      attempts: 0,
    },
    { kind, title: kind === 'daily' ? '课后日精进' : '周末活动接龙', day: shanghaiDay(new Date()) },
  );
}
function appFor(f: ReturnType<typeof fixture>, scope?: readonly string[], actor?: string) {
  const app = Fastify();
  registerClassOpsRoutes(
    app,
    f.store,
    undefined,
    () => scope,
    undefined,
    false,
    undefined,
    () => actor,
  );
  closes.push(() => app.close());
  return app;
}
it('searches beyond the first 100 entries and returns stable pages with exact count', () => {
  const f = fixture();
  const target = capture(f, '很早之前的唯一原文 needle');
  f.store.finish(target.seq);
  for (let i = 0; i < 140; i++)
    capture(f, '普通原文' + i, { sentAt: new Date(Date.now() + 1000 + i).toISOString() });
  const found = f.store.searchCollection({ groupId: '100', query: 'needle' });
  expect(found.total).toBe(1);
  expect(found.items[0]!.messageId).toBe(target.messageId);
  const a = f.store.searchCollection({ groupId: '100', limit: 25 }),
    b = f.store.searchCollection({ groupId: '100', limit: 25, offset: 25 });
  expect(a.total).toBe(141);
  expect(a.hasMore).toBe(true);
  expect(a.items.some((row) => b.items.some((other) => other.messageId === row.messageId))).toBe(
    false,
  );
});
it('supports literal wildcards, message IDs, QQ and names without SQL interpolation', () => {
  const f = fixture(),
    a = capture(f, '有效率80% _标记'),
    b = capture(f, '不含特殊字符', { userId: '4002' });
  expect(
    f.store.searchCollection({ groupId: '100', query: '%' }).items.map((m) => m.messageId),
  ).toEqual([a.messageId]);
  expect(f.store.searchCollection({ groupId: '100', query: "' OR 1=1 --" }).total).toBe(0);
  expect(
    f.store.searchCollection({
      groupId: '100',
      messageId: b.messageId,
      qqId: '4002',
      student: '乙同学',
    }).total,
  ).toBe(1);
});
it('uses Beijing calendar boundaries and applies date filters before pagination', () => {
  const f = fixture();
  capture(f, 'before', { sentAt: '2026-11-23T15:59:59.000Z' });
  const inside = capture(f, 'inside', { sentAt: '2026-11-23T16:00:00.000Z' });
  capture(f, 'after', { sentAt: '2026-11-24T16:00:00.000Z' });
  expect(
    f.store
      .searchCollection({ groupId: '100', from: '2026-11-24', to: '2026-11-24' })
      .items.map((m) => m.messageId),
  ).toEqual([inside.messageId]);
  expect(() => f.store.searchCollection({ groupId: '100', from: '2026-02-30' })).toThrow();
});
it('filters task association, state and cause, retaining processed evidence and manual flags', () => {
  const f = fixture(),
    id = task(f),
    e = capture(f, '今天学习了连读，明天继续完整朗读。');
  f.store.markReview(e.seq, '归属待核对');
  f.store.recordCollection(e, {
    taskId: id,
    kind: 'daily',
    status: 'review',
    action: 'unresolved',
    reason: '归属待核对',
  });
  expect(
    f.store.searchCollection({ groupId: '100', taskId: id, state: 'review', reason: '归属' }).total,
  ).toBe(1);
  f.store.correctCollection('100', e.messageId, id, 'submit', '900');
  const result = f.store.searchCollection({ groupId: '100', taskId: id, state: 'processed' });
  expect(result.items[0]).toMatchObject({
    messageId: e.messageId,
    manuallyCorrected: true,
    tasks: [{ id }],
  });
  expect(f.store.searchCollection({ groupId: '100', state: 'unresolved' }).total).toBe(0);
});
it('HTTP searches enforce scopes, reject bad filters, and cannot cross-bind a foreign task', async () => {
  const f = fixture(),
    app = appFor(f, ['100']);
  capture(f, 'private other', { groupId: '200' });
  expect((await app.inject('/admin/api/class-ops/messages?groupId=200')).statusCode).toBe(403);
  expect(
    (await app.inject('/admin/api/class-ops/messages?groupId=100&limit=100000')).statusCode,
  ).toBe(400);
  expect(
    (await app.inject('/admin/api/class-ops/messages?groupId=100&from=2026-11-25&to=2026-11-20'))
      .statusCode,
  ).toBe(400);
  const foreign = task(f, 'daily', '200');
  expect(
    (
      await app.inject(
        '/admin/api/class-ops/messages?groupId=100&taskId=' + encodeURIComponent(foreign),
      )
    ).statusCode,
  ).toBe(409);
});
it('correction HTTP previews do not write and reject changed evidence or replayed tokens', async () => {
  const f = fixture(),
    app = appFor(f),
    id = task(f),
    e = capture(f, '今天练习连读和情感表达，明天继续。');
  f.store.finish(e.seq);
  const post = (body: object) =>
    app.inject({
      method: 'POST',
      url: '/admin/api/class-ops/collection-correction',
      payload: body,
    });
  const args = { groupId: '100', messageId: e.messageId, taskId: id, operation: 'submit' };
  const preview = (await post({ ...args, preview: true })).json<{
    token: string;
    issuedAt: number;
  }>();
  expect(f.store.summary(id).completed).toBe(0);
  f.store.markReview(e.seq, 'new evidence');
  expect(
    (await post({ ...args, token: preview.token, issuedAt: preview.issuedAt })).statusCode,
  ).toBe(409);
  const next = (await post({ ...args, preview: true })).json<{ token: string; issuedAt: number }>();
  expect((await post({ ...args, token: next.token, issuedAt: next.issuedAt })).statusCode).toBe(
    200,
  );
  expect(f.store.summary(id).completed).toBe(1);
  expect((await post({ ...args, token: next.token, issuedAt: next.issuedAt })).statusCode).toBe(
    409,
  );
});
it('a read-only shared actor cannot preview or execute correction', async () => {
  const f = fixture(),
    app = appFor(f, ['100']),
    id = task(f),
    e = capture(f, '今天练习连读和情感表达。');
  expect(
    (
      await app.inject({
        method: 'POST',
        url: '/admin/api/class-ops/collection-correction',
        payload: {
          groupId: '100',
          messageId: e.messageId,
          taskId: id,
          operation: 'submit',
          preview: true,
        },
      })
    ).statusCode,
  ).toBe(403);
});
it('correction uses the durable coordinator, validates drift and reconciles post-commit interruption', async () => {
  const f = fixture(),
    id = task(f),
    e = capture(f, '今天练习连读和情感表达，明天继续。');
  f.store.finish(e.seq);
  const operations = new ConfirmedOperations(f.store, {
    ...f.capabilities,
    afterEffect: () => {
      throw Error('synthetic journal interruption');
    },
  });
  const draft = operations.prepare(
    {
      groupId: '100',
      steps: [
        { kind: 'correct_collection', messageId: e.messageId, taskId: id, operation: 'submit' },
      ],
    },
    '900',
    'correction',
  );
  expect(f.store.summary(id).completed).toBe(0);
  expect((await operations.confirm(draft.id, '900', '确认')).status).toBe('uncertain');
  const spy = vi.spyOn(f.store, 'correctCollection');
  const resumed = await new ConfirmedOperations(f.store, f.capabilities).resume(draft.id, '900');
  expect(resumed.status).toBe('completed');
  expect(spy).not.toHaveBeenCalled();
  const changed = capture(f, '另一份需要核对的连读练习。', { userId: '4002' });
  f.store.finish(changed.seq);
  const stale = f.operations.prepare(
    {
      groupId: '100',
      steps: [
        {
          kind: 'correct_collection',
          messageId: changed.messageId,
          taskId: id,
          operation: 'submit',
        },
      ],
    },
    '900',
    'stale',
  );
  f.store.markReview(changed.seq, 'changed');
  expect((await f.operations.confirm(stale.id, '900', '确认')).status).toBe('failed');
});
it('manual chain corrections keep unmatched people in review without losing confirmed members', () => {
  const f = fixture(),
    id = task(f, 'chain'),
    e = capture(f, '周末活动接龙\n1. 甲同学\n2. 未知人物', { userId: '900' });
  const result = f.store.correctCollection('100', e.messageId, id, 'add', '900');
  expect(result.status).toBe('partial');
  expect(result.unmatched.length).toBe(1);
  expect(f.store.summary(id).completed).toBe(1);
  expect(
    f.store.searchCollection({ groupId: '100', messageId: e.messageId }).items[0],
  ).toMatchObject({ state: 'review', manuallyCorrected: true });
});
it('automatically backs off transient failures but never retries business ambiguity or manual corrections', () => {
  const f = fixture(),
    network = capture(f, '原始提交必须保留'),
    business = capture(f, '待确定任务', { userId: '4002' });
  f.store.fail(network.seq, 'LLM timeout');
  f.store.fail(network.seq, 'LLM timeout');
  f.store.markReview(business.seq, '任务不唯一');
  const now = Date.now();
  expect(f.store.requeueTransientFailures(now)).toBe(0);
  expect(f.store.requeueTransientFailures(now + 300001)).toBe(1);
  expect(
    f.store.searchCollection({ groupId: '100', messageId: network.messageId }).items[0]!.state,
  ).toBe('pending');
  expect(
    f.store.searchCollection({ groupId: '100', messageId: business.messageId }).items[0]!.state,
  ).toBe('review');
  expect(f.store.collectionEvent('100', network.messageId)?.text).toBe('原始提交必须保留');
});
it('retry cycles are bounded automatically and explicit manual retries still work after recovery', () => {
  const f = fixture(),
    e = capture(f, '网络原文');
  let now = Date.now();
  for (let i = 0; i < 4; i++) {
    f.store.fail(e.seq, 'temporary model failure');
    f.store.fail(e.seq, 'temporary model failure');
    f.store.requeueTransientFailures(now);
    now += 3000000;
    expect(f.store.requeueTransientFailures(now)).toBe(i < 3 ? 1 : 0);
  }
  expect(f.store.requeueTransientFailures(now, '100', true)).toBe(1);
});
it('browser script remains valid and exposes server-backed pagination, stale-response guard and original links', () => {
  expect(() => new Script(CLASS_OPS_SCRIPT)).not.toThrow();
  expect(CLASS_OPS_SCRIPT).toContain("api('/messages?'");
  expect(CLASS_OPS_SCRIPT).toContain('version!==evidenceVersion');
  expect(CLASS_OPS_SCRIPT).toContain('showStudentEvidence(s,d.task)');
});
function collector(f: ReturnType<typeof fixture>) {
  const submission = vi.fn<OpsInterpreter['submission']>(async () => ({
    isSubmission: false,
    taskId: null,
    confidence: 1,
  }));
  const admin = vi.fn<OpsInterpreter['admin']>(async () => ({ action: 'none' }));
  const model: OpsInterpreter = {
    notice: vi.fn(async () => ({ tasks: [] })),
    submission,
    admin,
  };
  const svc = new ClassOpsService({
    store: f.store,
    model,
    logger: Fastify({ logger: false }).log,
    sendOwner: async () => {},
    sendManager: async () => {},
  });
  f.delegateClose();
  closes.push(() => svc.close());
  const message = (text: string, seconds = 0) => ({
    post_type: 'message' as const,
    message_type: 'group' as const,
    group_id: '100',
    self_id: '999',
    user_id: '4001',
    message_id: String(++serial),
    time: Math.floor(Date.now() / 1000) + seconds,
    message: [{ type: 'text' as const, data: { text } }],
  });
  return { svc, model, message, submission, admin };
}
it('a later title recovers the same student body even after more than 20 intervening group messages', async () => {
  const f = fixture(),
    id = task(f),
    c = collector(f),
    body = '今天练习了连读，并尝试用不同的感情朗读句子，明天继续练习。';
  const original = c.message(body, -2);
  c.svc.capture(original, { historical: true });
  await c.svc.drain();
  for (let i = 0; i < 40; i++) {
    const e = capture(f, '别人的普通聊天' + i, { userId: '4002' });
    f.store.finish(e.seq);
  }
  c.submission.mockImplementation(async (e, t) => ({
    isSubmission: true,
    taskId: t[0]?.id ?? null,
    confidence: 0.99,
    evidence: body,
  }));
  c.svc.capture(c.message('课后日精进'));
  await c.svc.drain();
  expect(f.store.summary(id).completed).toBe(1);
  expect(f.store.summary(id).rows.find((s) => s.qqId === '4001')?.content).toContain(body);
  expect(f.store.collectionEvent('100', original.message_id)?.text).toBe(body);
  expect(f.store.sourceTasks('100', original.message_id)).toContain(id);
});
it('ambiguous later headings stay review and never overwrite a manually corrected source', async () => {
  const f = fixture(),
    a = task(f),
    c = collector(f),
    body = '今天学习了连读和感情表达，我将继续认真练习。';
  const original = c.message(body, -2);
  c.svc.capture(original, { historical: true });
  await c.svc.drain();
  f.store.upsertTask(
    {
      ...f.store.collectionEvent('100', original.message_id)!,
      messageId: 'other-task',
      userId: '900',
    },
    { kind: 'daily', title: '另一项课后日精进', day: shanghaiDay(new Date()) },
  );
  c.submission.mockImplementation(async (e, t) => ({
    isSubmission: true,
    taskId: t[0]?.id ?? null,
    confidence: 0.99,
    evidence: body,
  }));
  c.svc.capture(c.message('课后日精进'));
  await c.svc.drain();
  expect(f.store.summary(a).completed).toBe(0);
  f.store.correctCollection('100', original.message_id, a, 'submit', '900');
  c.svc.capture(c.message('课后日精进', 1));
  await c.svc.drain();
  expect(f.store.collectionWasCorrected(f.store.collectionEvent('100', original.message_id)!)).toBe(
    true,
  );
  expect(f.store.summary(a).completed).toBe(1);
});
it('roster queries use actual read-only data and let a later modification inherit both names', async () => {
  const f = fixture(),
    c = collector(f);
  const dm = (text: string, actor = '900') =>
    c.svc.handleAdmin({
      ...c.message(text),
      message_type: 'private',
      group_id: undefined,
      user_id: actor,
    });
  c.admin.mockResolvedValue({
    action: 'roster',
    groupId: '100',
    studentNames: ['甲同学', '乙同学'],
  });
  await dm('查一下甲同学和乙同学的在读状态');
  expect(f.store.students('100').every((s) => s.active)).toBe(true);
  c.admin.mockResolvedValue({ action: 'set_active', active: false });
  await dm('把这两个人停用');
  await dm('确认');
  expect(f.store.students('100').map((s) => s.active)).toEqual([0, 0, 1]);
  const calls = c.admin.mock.calls.length;
  expect(await dm('查全班名单', '4001')).toBe(false);
  expect(c.admin).toHaveBeenCalledTimes(calls);
});
it('a manual chain correction with an unusable source clock rolls back instead of claiming success', () => {
  const f = fixture(),
    id = task(f, 'chain');
  const future = capture(f, '周末活动接龙\n1. 甲同学', { sentAt: '2099-01-01T00:00:00.000Z' });
  f.store.chain(future, id, ['4001']);
  const change = capture(f, '周末活动接龙\n1. 乙同学', { userId: '900' });
  expect(() => f.store.correctCollection('100', change.messageId, id, 'snapshot', '900')).toThrow(
    '未核实',
  );
  expect(f.store.summary(id).completed).toBe(1);
  expect(f.store.summary(id).rows.find((s) => s.qqId === '4001')?.completed).toBe(true);
  expect(f.store.collectionWasCorrected(change)).toBe(false);
});
