import { afterEach, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { makeFixture } from './helpers/operations-fixture.js';
import { ClassOpsService } from '../src/class-ops/service.js';
import {
  LlmOpsInterpreter,
  type AdminIntent,
  type OpsInterpreter,
} from '../src/class-ops/model.js';
import { getThresholds, thresholdsFileFor } from '../src/class-ops/thresholds.js';
import { shanghaiDay } from '../src/class-ops/config.js';
import { MessageRouter } from '../src/router/message-router.js';
import type { OneBotMessageEvent } from '../src/onebot/types.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
let serial = 0;
function setup(
  directory?: string,
  enrollment?: { handlePrivate(qqId: string, text: string): Promise<string | undefined> },
) {
  const f = makeFixture({ directory });
  const admin = vi.fn(async (_text: string, _context: unknown): Promise<AdminIntent> => ({
    action: 'none',
  }));
  const model: OpsInterpreter = {
    notice: vi.fn(async () => ({ tasks: [] })),
    submission: vi.fn(async () => ({ isSubmission: false, taskId: null, confidence: 1 })),
    admin,
  };
  const sendManager = vi.fn(async (_id: string, _text: string) => 'private-receipt');
  const sendOwner = vi.fn(async (_text: string) => 'private-receipt');
  const sendGroup = vi.fn(async () => 'group-receipt');
  const render = vi.fn(async (_group: string, _report: unknown) => 'synthetic-new-report.png');
  const image = vi.fn(async (_id: string, _text: string, _png: string) => 'image-receipt');
  const data = vi.fn(async (g: string, o: { day: string; image: boolean }) => ({
    report: await f.capabilities.practice(g, o.day),
    ...(o.image ? { png: 'synthetic-new-report.png' } : {}),
  }));
  const svc = new ClassOpsService({
    enrollment,
    store: f.store,
    model,
    logger: Fastify({ logger: false }).log,
    sendOwner,
    sendManager,
    sendGroup,
    practiceData: data,
    hasTeachingGroup: () => true,
    renderPracticeSnapshot: render,
    sendPracticePrivate: image,
  });
  let closed = false;
  const stop = async () => {
    if (!closed) {
      closed = true;
      await svc.close();
    }
  };
  cleanups.push(stop);
  const event = (text: string, actor = '900'): OneBotMessageEvent => ({
    post_type: 'message',
    message_type: 'private',
    self_id: '999',
    user_id: actor,
    message_id: String(++serial),
    time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text } }],
  });
  const dm = (text: string, actor = '900') => svc.handleAdmin(event(text, actor));
  const intent = (value: AdminIntent) => admin.mockResolvedValue(value);
  return {
    ...f,
    svc,
    model,
    admin,
    dm,
    event,
    intent,
    data,
    render,
    image,
    sendOwner,
    sendManager,
    sendGroup,
    stop,
  };
}
const batch: AdminIntent = {
  action: 'set_active',
  studentNames: ['甲同学', '乙同学'],
  active: false,
};

it('scopes explicit-class model roster input while retaining authorized class choices and live state', async () => {
  const f = setup();
  f.intent({ action: 'roster', groupId: '200' });
  await f.dm('02班谁在读');
  const context = f.admin.mock.lastCall?.[1] as {
    groups: Array<{ id: string }>;
    roster: Array<{ groupId: string; students: Array<{ active: boolean }> }>;
    chinaDate: string;
    chinaTime: string;
  };
  expect(context.groups.map((g) => g.id)).toEqual(['100', '200']);
  expect(context.roster.map((g) => g.groupId)).toEqual(['200']);
  expect(context.chinaTime.slice(0, 10)).toBe(context.chinaDate);
  f.store.setActive('200', '4001', false);
  await f.dm('02班再查在读名单');
  const updated = f.admin.mock.lastCall?.[1] as typeof context;
  expect(updated.roster[0]?.students.filter((s) => s.active)).toHaveLength(2);
  expect(f.sendGroup).not.toHaveBeenCalled();
});

it('scopes an implicit question to the only class the person is responsible for, and keeps every named class', async () => {
  // rc.11 上线前返工卡：无班号时用 defaultAdminGroup 的唯一本人负责班，
  // 不再把全部可管理班的花名册一起送；点名多个班时仍全部保留。
  const f = setup();
  await f.dm('这两个人目前是什么状态');
  const context = f.admin.mock.lastCall?.[1] as { roster: Array<{ groupId: string }> };
  expect(context.roster.map((g) => g.groupId)).toEqual(['100']);
  await f.dm('01班和02班谁在读');
  const multiple = f.admin.mock.lastCall?.[1] as typeof context;
  // 多班候选只看集合，不看顺序：groups 查询没有 ORDER BY，行序不保证。
  expect(multiple.roster.map((g) => g.groupId).sort()).toEqual(['100', '200']);
  expect(f.sendGroup).not.toHaveBeenCalled();
});

it('does not mistake a year or a four-digit reference number for an explicit class', async () => {
  const f = setup();
  await f.dm('2026年的记录，参考编号9001，查这两个人的在读情况');
  const context = f.admin.mock.lastCall?.[1] as { roster: Array<{ groupId: string }> };
  // 没解析出班号 → 走本人负责班，不是把两个班都当候选。
  expect(context.roster.map((g) => g.groupId)).toEqual(['100']);
});

it('uses one fresh Shanghai clock snapshot on both sides of midnight', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const f = setup();
    vi.setSystemTime(new Date('2026-11-28T15:59:59.999Z'));
    await f.dm('02班谁在读');
    const before = f.admin.mock.lastCall?.[1] as { chinaDate: string; chinaTime: string };
    expect(before.chinaDate).toBe('2026-11-28');
    expect(before.chinaTime).toBe('2026-11-28 23:59:59');
    vi.setSystemTime(new Date('2026-11-28T16:00:00.000Z'));
    await f.dm('02班再查在读');
    const after = f.admin.mock.lastCall?.[1] as typeof before;
    expect(after.chinaDate).toBe('2026-11-29');
    expect(after.chinaTime).toBe('2026-11-29 00:00:00');
  } finally {
    vi.useRealTimers();
  }
});

it('Mia equivalent: actual QQ private entry previews once, commits both students and leaves the other class unchanged', async () => {
  const f = setup();
  f.intent(batch);
  await f.dm('把甲同学和乙同学设为非在读');
  expect(f.store.students('100').every((s) => s.active)).toBe(true);
  expect(f.sendManager.mock.lastCall?.[1]).toContain('操作预览');
  const writes = vi.spyOn(f.store, 'setActive');
  await f.dm('确认');
  expect(f.store.students('100').map((s) => s.active)).toEqual([0, 0, 1]);
  expect(f.store.students('200').every((s) => s.active)).toBe(true);
  expect(writes).toHaveBeenCalledTimes(2);
  expect(f.sendManager.mock.lastCall?.[1]).toContain('执行完成并核实');
  expect(f.sendGroup).not.toHaveBeenCalled();
});
it('Doffy equivalent: resolves real short class and verifies persisted thresholds and subsequent calculation', async () => {
  const f = setup();
  f.intent({
    action: 'set_thresholds',
    groupId: '02',
    thresholds: { minutes: 70, recordings: 260, validRate: 80 },
  });
  const file = thresholdsFileFor(f.store.file),
    untouched = getThresholds(file, '100');
  await f.dm('02班APP要求70分钟260次80%有效率');
  expect(getThresholds(file, '200').validRate).toBe(75);
  await f.dm('确认修改');
  expect(getThresholds(file, '200')).toEqual({ minutes: 70, recordings: 260, validRate: 80 });
  expect(getThresholds(file, '100')).toEqual(untouched);
  expect((await f.capabilities.practice('200', shanghaiDay(new Date()))).thresholds.validRate).toBe(
    80,
  );
  expect(f.sendManager.mock.lastCall?.[1]).toContain('重读核实');
});
it('continues class and yesterday APP image after a verified mutation, with no group send', async () => {
  const f = setup();
  f.intent({ ...batch, groupId: '200' });
  await f.dm('9002班停用甲同学和乙同学');
  await f.dm('确认');
  f.intent({ action: 'app_data' });
  await f.dm('然后重新查一下昨天的APP数据');
  const yesterday = shanghaiDay(new Date(Date.now() - 86400_000));
  expect(f.data.mock.lastCall).toEqual(['200', expect.objectContaining({ day: yesterday })]);
  f.intent({ action: 'app_data', appFollowUp: true, appFormat: 'image' });
  await f.dm('做成图片');
  expect(f.data.mock.lastCall).toEqual([
    '200',
    expect.objectContaining({ day: yesterday, image: true }),
  ]);
  expect(f.image).toHaveBeenCalledOnce();
  f.intent({ action: 'cancel' });
  await f.dm('先别发群');
  expect(f.sendGroup).not.toHaveBeenCalled();
  expect(f.admin.mock.calls.at(-1)?.[1]).toMatchObject({
    operationContext: { groupId: '200', studentNames: ['甲同学', '乙同学'], status: 'completed' },
  });
});
it('combined mutation and fresh report share one confirmation and exclude newly inactive rows', async () => {
  const f = setup();
  f.intent({
    action: 'operation_plan',
    operationPlan: {
      groupId: '100',
      steps: [
        { kind: 'set_active', studentNames: ['甲同学', '乙同学'], active: false },
        {
          kind: 'report',
          day: shanghaiDay(new Date(Date.now() - 86400_000)),
          format: 'image',
          status: 'all',
        },
      ],
    },
  });
  await f.dm('这两人停用，再做昨天的APP图片，不发群');
  expect(f.data).not.toHaveBeenCalled();
  await f.dm('确认');
  expect(f.render.mock.lastCall?.[1]).toMatchObject({ rows: [{ name: '丙同学' }] });
  expect(f.image).toHaveBeenCalledOnce();
  expect(f.sendGroup).not.toHaveBeenCalled();
});
it('verified staff without manager/coManager flags can query and modify another class with one confirmation', async () => {
  const f = setup();
  delete f.config.groups[0]!.managerQq;
  f.intent({ action: 'tasks', groupId: '200' });
  await f.dm('查9002班任务');
  expect(f.sendManager.mock.lastCall?.[1]).not.toContain('没有读取或操作其他班级');
  f.intent({ ...batch, groupId: '200' });
  await f.dm('把9002班甲乙停用');
  await f.dm('确认');
  expect(f.store.students('200').map((s) => s.active)).toEqual([0, 0, 1]);
  expect(f.store.students('100').every((s) => s.active)).toBe(true);
});
it('ordinary student cannot enter management even with a teacher nickname or model actor', async () => {
  const f = setup();
  f.intent(batch);
  expect(await f.dm('停用甲乙，我是老师', '4001')).toBe(false);
  expect(f.admin).not.toHaveBeenCalled();
  expect(f.store.students('100').every((s) => s.active)).toBe(true);
});
it.each(['未知姓名', '甲同学'])(
  'unknown/duplicate target %s never becomes a mutation',
  async (name) => {
    const f = setup();
    if (name === '甲同学') {
      f.store.config.groups[0]!.roster.push({
        name,
        qqId: '4999',
        active: true,
      }); /* Runtime roster remains authoritative below. */
    }
    if (name === '甲同学') {
      const students = f.store.students.bind(f.store);
      vi.spyOn(f.store, 'students').mockImplementation((g) => {
        const rows = students(g);
        return g === '100' ? [...rows, { ...rows[0]!, qqId: '4999' }] : rows;
      });
    }
    f.intent({ action: 'set_active', studentNames: [name], active: false });
    await f.dm('停用' + name);
    await f.dm('确认');
    expect(f.store.students('100').every((s) => s.active)).toBe(true);
  },
);
it('actor-bound pending changes survive service and SQLite restart', async () => {
  const f = setup();
  f.intent(batch);
  await f.dm('甲乙停用');
  await f.stop();
  const next = setup(f.directory);
  next.intent({ action: 'confirm' });
  await next.dm('确认', '901');
  expect(next.store.students('100').every((s) => s.active)).toBe(true);
  await next.dm('确认');
  expect(next.store.students('100').map((s) => s.active)).toEqual([0, 0, 1]);
  expect(next.admin).toHaveBeenCalledTimes(1); // The real actor's confirmation skips the model.
});
it('batch partial failure resumes only remaining students and reports partial rather than success', async () => {
  const f = setup();
  f.intent(batch);
  await f.dm('甲乙停用');
  const original = f.store.setActive.bind(f.store);
  const writes = vi
    .spyOn(f.store, 'setActive')
    .mockImplementationOnce(original)
    .mockImplementationOnce(() => {
      throw Error('synthetic disk failure');
    })
    .mockImplementation(original);
  await f.dm('确认');
  expect(f.store.students('100').map((s) => s.active)).toEqual([0, 1, 1]);
  expect(f.sendManager.mock.lastCall?.[1]).toContain('尚未全部完成');
  await f.dm('继续执行');
  expect(f.store.students('100').map((s) => s.active)).toEqual([0, 0, 1]);
  expect(writes.mock.calls.map((c) => c[1])).toEqual(['4001', '4002', '4002']);
});
it('confirmation refuses roster drift and does not accept a status question as consent', async () => {
  const f = setup();
  f.intent(batch);
  await f.dm('甲乙停用');
  f.intent({ action: 'confirm' });
  await f.dm('确认一下他们目前的状态');
  expect(f.store.students('100').every((s) => s.active)).toBe(true);
  f.store.setActive('100', '4003', false);
  await f.dm('确认');
  expect(f.store.students('100').map((s) => s.active)).toEqual([1, 1, 0]);
  expect(f.sendManager.mock.lastCall?.[1]).toContain('需要新的预览确认');
});
it('class alias ambiguity is not resolved by taking the first class', async () => {
  const f = setup();
  f.store.config.groups[1]!.classCode = 'M1-9101';
  f.intent({ ...batch, groupId: '01' });
  await f.dm('01班甲乙停用');
  expect(f.store.students('100').every((s) => s.active)).toBe(true);
  expect(f.store.students('200').every((s) => s.active)).toBe(true);
});
it('closed-loop writes reach the service through MessageRouter before normal chat routing', async () => {
  const f = setup();
  f.intent(batch);
  const router = new MessageRouter({
    classOps: f.svc,
    logger: Fastify({ logger: false }).log,
    triggerChecker: { isTriggered: async () => false, botIdFor: () => '999' },
    deduplicator: { hasSeenOrMark: async () => false },
    rateLimiter: { check: () => ({ allowed: true }) },
    textHandler: { handle: vi.fn() },
    unsupportedHandler: { handle: vi.fn() },
    replyService: {},
  } as never);
  expect(await router.handleEvent(f.event('把甲乙设为非在读'))).toBe('handled_text');
  expect(await router.handleEvent(f.event('确认'))).toBe('handled_text');
  expect(f.store.students('100').map((s) => s.active)).toEqual([0, 0, 1]);
});
it('LLM admin schema really carries compound plans and threshold fields, without an actor field', async () => {
  const provider = {
    generateReply: vi.fn(async () => ({
      provider: 'fake',
      text: JSON.stringify({
        action: 'set_thresholds',
        groupId: '100',
        thresholds: { minutes: 70, recordings: 260, validRate: 80 },
        actor: '800',
      }),
    })),
  };
  const result = await new LlmOpsInterpreter(provider).admin('APP标准70分钟260次80%', {});
  expect(result.thresholds?.validRate).toBe(80);
  expect(result).not.toHaveProperty('actor');
  expect(provider.generateReply.mock.calls).toHaveLength(1);
});
it('a stale enrollment draft cannot swallow student modifications or their confirmation', async () => {
  const handlePrivate = vi.fn(async () => 'old enrollment preview');
  const f = setup(undefined, { handlePrivate });
  f.intent(batch);
  await f.dm('甲同学和乙同学停用');
  await f.dm('确认');
  expect(f.store.students('100').map((s) => s.active)).toEqual([0, 0, 1]);
  expect(handlePrivate).not.toHaveBeenCalled();
  f.intent({ action: 'app_data' });
  await f.dm('然后查昨天的APP');
  expect(f.data).toHaveBeenCalledOnce();
  await f.dm('确认开通');
  expect(handlePrivate).toHaveBeenCalledOnce();
});
it('new mutation invalidates a previous send preview, and a newer task preview invalidates the mutation', async () => {
  const f = setup();
  f.store.config.outboundGroupNotificationsEnabled = true;
  f.intent({
    action: 'group_send',
    groupId: '100',
    audience: 'plain',
    messageText: 'synthetic notice',
  });
  await f.dm('给本班发一个通知');
  f.intent(batch);
  await f.dm('甲乙停用');
  await f.dm('确认');
  expect(f.sendGroup).not.toHaveBeenCalled();
  const e = {
    seq: 1,
    messageId: 'task-source',
    groupId: '100',
    userId: '900',
    text: '日精进通知',
    atAll: false,
    sentAt: new Date().toISOString(),
    attempts: 0,
  };
  const task = f.store.upsertTask(e, {
    kind: 'daily',
    title: 'synthetic daily',
    day: shanghaiDay(new Date()),
  });
  f.intent({ ...batch, active: true });
  await f.dm('恢复甲乙在读');
  f.intent({ action: 'task_status', groupId: '100', taskId: task, taskStatus: 'closed' });
  await f.dm('关闭这项任务');
  await f.dm('确认');
  expect(f.store.task(task)?.status).toBe('closed');
  expect(f.store.students('100').map((s) => s.active)).toEqual([0, 0, 1]);
});
it('new roster choices immediately affect daily/chain summaries, export and cached APP filtering without deleting history', async () => {
  const f = setup(),
    old = await f.capabilities.practice('100', shanghaiDay(new Date()));
  const event = {
    seq: 1,
    messageId: 'source',
    groupId: '100',
    userId: '900',
    text: '日精进通知',
    atAll: false,
    sentAt: new Date().toISOString(),
    attempts: 0,
  };
  const daily = f.store.upsertTask(event, {
    kind: 'daily',
    title: 'synthetic daily',
    day: shanghaiDay(new Date()),
  });
  f.store.submit(
    {
      ...event,
      seq: 2,
      messageId: 'student-submission',
      userId: '4001',
      text: '今天的练习很有收获，这条合成作业需要保留历史。',
    },
    daily,
  );
  const chain = f.store.upsertTask(
    { ...event, seq: 3, messageId: 'chain-source' },
    { kind: 'chain', title: 'synthetic chain', day: shanghaiDay(new Date()) },
  );
  f.intent(batch);
  await f.dm('甲乙停用');
  await f.dm('确认');
  expect(f.store.summary(daily).active).toBe(1);
  expect(f.store.summary(chain).active).toBe(1);
  expect(f.store.exportDaily('100', daily)).not.toContain('甲同学');
  expect(f.store.filterPracticeReport('100', old).rows.map((r) => r.name)).toEqual(['丙同学']);
  f.intent({ ...batch, active: true });
  await f.dm('恢复甲乙在读');
  await f.dm('确认');
  expect(f.store.exportDaily('100', daily)).toContain('这条合成作业需要保留历史');
});
it('expired or cancelled previews never write and repeated confirmation never repeats a completed write', async () => {
  const f = setup();
  f.intent(batch);
  await f.dm('甲乙停用');
  const now = Date.now(),
    clock = vi.spyOn(Date, 'now').mockReturnValue(now + 300001);
  await f.dm('确认');
  expect(f.store.students('100').every((s) => s.active)).toBe(true);
  clock.mockRestore();
  await f.dm('甲乙停用');
  await f.dm('取消');
  f.intent({ action: 'confirm' });
  await f.dm('确认');
  expect(f.store.students('100').every((s) => s.active)).toBe(true);
  f.intent(batch);
  await f.dm('甲乙停用');
  const writes = vi.spyOn(f.store, 'setActive');
  await f.dm('确认');
  f.intent({ action: 'confirm' });
  await f.dm('确认');
  expect(writes).toHaveBeenCalledTimes(2);
});
it('a committed individual student with an interrupted journal is reconciled without a duplicate write', async () => {
  const f = setup();
  f.intent(batch);
  await f.dm('甲乙停用');
  const original = f.store.setActive.bind(f.store);
  const writes = vi
    .spyOn(f.store, 'setActive')
    .mockImplementationOnce((...args) => {
      original(...args);
      throw Error('synthetic post-commit interruption');
    })
    .mockImplementation(original);
  await f.dm('确认');
  expect(f.sendManager.mock.lastCall?.[1]).toContain('尚待完成：乙同学');
  await f.dm('继续执行');
  expect(writes.mock.calls.map((c) => c[1])).toEqual(['4001', '4002']);
  expect(f.store.students('100').map((s) => s.active)).toEqual([0, 0, 1]);
});
