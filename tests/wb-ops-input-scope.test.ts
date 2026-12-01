import { afterEach, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { makeFixture } from './helpers/operations-fixture.js';
import { ClassOpsService } from '../src/class-ops/service.js';
import { shanghaiDay } from '../src/class-ops/config.js';
import type { AdminIntent, OpsInterpreter } from '../src/class-ops/model.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
let serial = 0;

/**
 * 管理输入的取材范围与重复携带。
 * 合成班级数据，不读真实学生资料：两个班各一项当天日精进，各有一名学生已交。
 */
function setup() {
  const f = makeFixture();
  const admin = vi.fn(async (_text: string, _context: unknown): Promise<AdminIntent> => ({
    action: 'none',
  }));
  const model: OpsInterpreter = {
    notice: vi.fn(async () => ({ tasks: [] })),
    submission: vi.fn(async () => ({ isSubmission: false, taskId: null, confidence: 1 })),
    admin,
  };
  const svc = new ClassOpsService({
    store: f.store,
    model,
    logger: Fastify({ logger: false }).log,
    sendOwner: vi.fn(async () => 'receipt'),
    sendManager: vi.fn(async () => 'receipt'),
    sendGroup: vi.fn(async () => 'receipt'),
    hasTeachingGroup: () => true,
  });
  cleanups.push(async () => svc.close());
  const dm = (text: string, actor = '900') =>
    svc.handleAdmin({
      post_type: 'message',
      message_type: 'private',
      self_id: '999',
      user_id: actor,
      message_id: String(++serial),
      time: Math.floor(Date.now() / 1000),
      message: [{ type: 'text', data: { text } }],
    });
  const today = shanghaiDay(new Date());
  const daily = (groupId: string, qqId: string, seq: number) => {
    const base = {
      groupId,
      atAll: false,
      sentAt: new Date().toISOString(),
      attempts: 0,
    };
    const id = f.store.upsertTask(
      {
        ...base,
        seq: 1,
        messageId: `notice-${groupId}`,
        userId: '900',
        text: '日精进模板',
      },
      { kind: 'daily', title: `日精进：朗读课文 ${groupId}`, day: today },
    );
    const event = {
      ...base,
      seq,
      messageId: `sub-${groupId}-${seq}`,
      userId: qqId,
      text: '日精进：练习了单词。',
    };
    f.store.capture(event);
    f.store.submit(event, id);
    return id;
  };
  daily('100', '4001', 2);
  daily('200', '4003', 4);
  return { f, svc, admin, dm };
}

type Input = {
  roster: Array<{ groupId: string; students: Array<{ name: string }> }>;
  tasks: Array<{ groupId: string }>;
  collectionMessages: Array<{ groupId: string }>;
  verifiedFacts?: string;
  pending?: unknown;
  previousPractice?: unknown;
};
const facts = (input: Input) =>
  JSON.parse(input.verifiedFacts ?? '{}') as Record<string, unknown> & {
    tasks: Array<{ classCode: string; completed?: number; completedNames?: string[] }>;
  };

it('点到哪个班就只带那个班的任务与名单，另一个班连任务汇总都不带', async () => {
  const f = setup();
  await f.dm('01班日精进谁没交');
  const input = f.admin.mock.lastCall?.[1] as Input;
  const parsed = facts(input);
  expect(parsed.tasks.map((task) => task.classCode)).toEqual(['M1-9001']);
  expect(parsed.tasks[0]!.completedNames).toEqual(['甲同学']);
  // 另一个班仍在授权班号摘要里（跨班能力不丢），但不带任务、计数和名单。
  expect(parsed.authorizedClasses).toEqual(['M1-9001', 'M1-9002']);
});

it('没点名时用唯一本人负责班；没有唯一负责班就只给班号摘要、不猜也不带明细', async () => {
  // 900 只在一班任职 → 默认落在一班，不把两个班的事实一起送。
  const f = setup();
  await f.dm('这两个人目前是什么状态');
  const implicit = f.admin.mock.lastCall?.[1] as Input;
  expect(implicit.roster.map((group) => group.groupId)).toEqual(['100']);
  expect(facts(implicit).tasks.map((task) => task.classCode)).toEqual(['M1-9001']);

  // OWNER 800 管两个班且没有配置教学班 → 不替他挑一个，明细与花名册都为空。
  const g = setup();
  await g.dm('这两个人目前是什么状态', '800');
  const ambiguous = g.admin.mock.lastCall?.[1] as Input;
  expect(ambiguous.roster).toEqual([]);
  expect(facts(ambiguous).tasks).toEqual([]);
  expect(facts(ambiguous).authorizedClasses).toEqual(['M1-9001', 'M1-9002']);
  expect(ambiguous.tasks).toEqual([]);
  expect(ambiguous.collectionMessages).toEqual([]);
  // 范围未定时不给 queue 字段：给 [] 等于告诉模型“队列是空的、没有积压”，
  // 而这里的事实是“还不知道是哪个班”。不夹带其他班队列这一点由
  // “点名后 queue 长度恰为 1”的用例保证，两者不冲突。
  expect(facts(ambiguous)).not.toHaveProperty('queue');
  expect(facts(ambiguous)).not.toHaveProperty('lastGroupSend');
  expect(facts(ambiguous)).not.toHaveProperty('historyRecovery');
  expect((ambiguous as Input & { homeGroupId?: string }).homeGroupId).toBeUndefined();
  // 也不许凭空给一个“当前班”：范围为空时提示必须为空，
  // 否则模型会以为老板问的是某个具体班（DS 担心的“落回上一轮/第一个班”）。
  expect((ambiguous as Input & { currentGroupId?: string }).currentGroupId).toBeUndefined();
});

it('OWNER 点名单班时，顶层任务/原文/队列也只属于该班', async () => {
  const h = setup();
  await h.dm('01班日精进谁没交', '800');
  const input = h.admin.mock.lastCall?.[1] as Input;
  expect(input.tasks.length).toBeGreaterThan(0);
  expect(input.tasks.every((task) => task.groupId === '100')).toBe(true);
  expect(input.collectionMessages.every((message) => message.groupId === '100')).toBe(true);
  expect(facts(input).queue).toEqual([expect.objectContaining({ classCode: 'M1-9001' })]);
});

it('明确多班时，顶层明细与 verifiedFacts 使用同一多班范围，不退回单班', async () => {
  const h = setup();
  await h.dm('01班和02班的日精进各怎么样？');
  const input = h.admin.mock.lastCall?.[1] as Input;
  // 多班点名只看集合，顺序无业务含义（groups 查询无 ORDER BY）。
  expect(input.roster.map((group) => group.groupId).sort()).toEqual(['100', '200']);
  expect([...new Set(input.tasks.map((task) => task.groupId))].sort()).toEqual(['100', '200']);
  expect(facts(input).tasks.map((task) => task.classCode)).toEqual(['M1-9001', 'M1-9002']);
});

it('asOf 排在最后，前一段是跨秒可复用的稳定前缀', async () => {
  const f = setup();
  const first = f.svc.ownerContext('900')!;
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(Date.now() + 2500));
    const second = f.svc.ownerContext('900')!;
    const prefix = (value: string) => value.slice(0, value.indexOf('"asOf"'));
    expect(prefix(second)).toBe(prefix(first));
    expect(prefix(first).length).toBeGreaterThan(first.length * 0.9);
    expect(Object.keys(JSON.parse(first) as Record<string, unknown>).pop()).toBe('asOf');
  } finally {
    vi.useRealTimers();
  }
});

it('顶层已给的 pending / previousPractice 不在 verifiedFacts 里重复第二遍', async () => {
  const h = setup();
  h.f.store.config.outboundGroupNotificationsEnabled = true;
  h.admin.mockResolvedValueOnce({
    action: 'group_send',
    groupId: '100',
    audience: 'plain',
    messageText: '合成通知',
  });
  await h.dm('给本班发一个通知');
  await h.dm('01班日精进谁没交');
  const input = h.admin.mock.lastCall?.[1] as Input;
  expect(input.pending).toBeDefined();
  expect(facts(input)).not.toHaveProperty('pending');
  expect(input.verifiedFacts!.length).toBeLessThan(h.svc.ownerContext('900')!.length);
  // 其余已核验事实一个不少，权限判断仍靠它们。
  const parsed = facts(input);
  expect(parsed).toHaveProperty('authorizedClasses');
  expect(parsed).toHaveProperty('capabilities');
  expect(parsed).toHaveProperty('tasks');
  expect(input.verifiedFacts).not.toContain('previousPractice');
});

it('连续追问换班时，点名班的范围与当前班提示都要跟上（多轮 none 失败的现行缺口）', async () => {
  const h = setup();
  // 第 1 轮：01 班；模型给一个真实 query 意图，服务据此记下上一轮班级。
  h.admin.mockResolvedValueOnce({ action: 'query', taskId: 'first' });
  await h.dm('01班日精进谁没交');
  // 第 2 轮：只说“那02班呢”，换到 02 班。
  await h.dm('那02班呢');
  const second = h.admin.mock.lastCall?.[1] as Input & { currentGroupId?: string };
  expect(second.roster.map((group) => group.groupId)).toEqual(['200']);
  expect(facts(second).tasks.find((task) => task.classCode === 'M1-9002')?.completedNames).toEqual([
    '丙同学',
  ]);
  // 当前班提示必须跟用户说出的班一致，否则模型只能靠猜。
  expect(second.currentGroupId).toBe('200');
});

it('追问里不再出现班号时，当前班提示回落到本次范围的唯一目标班而不是丢掉', async () => {
  const h = setup();
  h.admin.mockResolvedValueOnce({ action: 'query', taskId: 'first' });
  await h.dm('01班日精进谁没交');
  // 这句不含任何班号：taskGroups 会退化成“全部可管理班”，
  // 若拿它判单班就会得到 undefined，模型只能靠猜。
  await h.dm('这个班还有谁没交');
  const second = h.admin.mock.lastCall?.[1] as Input & { currentGroupId?: string };
  expect(second.roster.map((group) => group.groupId)).toEqual(['100']);
  expect(second.currentGroupId).toBe('100');
});

it('范围还没定下来时，队列与待提醒不出空数组，避免被当成“没有积压”', async () => {
  // OWNER 管两个班又没有配置教学班 → detailGroupIds 为空。
  // 这时 queue 若给 []，模型会答“没有积压”，而事实是“还不知道是哪个班”。
  const g = setup();
  await g.dm('现在有什么积压', '800');
  const input = g.admin.mock.lastCall?.[1] as Input;
  const parsed = facts(input);
  expect(parsed).not.toHaveProperty('queue');
  expect(parsed).not.toHaveProperty('automaticReflectionReminders');
  // 授权班摘要仍在，模型据此发起澄清。
  expect(parsed.authorizedClasses).toEqual(['M1-9001', 'M1-9002']);

  // 点名一个班后必须正常给出该班队列，不能一路省掉。
  await g.dm('01班现在有什么积压', '800');
  const scoped = facts(g.admin.mock.lastCall?.[1] as Input);
  expect(scoped.queue).toHaveLength(1);
});

it('不变量：当前班提示必须与本次事实范围同源，不能提示一个范围外的班', async () => {
  // 这就是 DS 担心的“提示说 100、事实是 200”的根本防线：
  // 提示要么为空，要么必须落在 roster 里；roster 只有一个班时必须给出提示。
  const check = (input: Input & { currentGroupId?: string }) => {
    const ids = input.roster.map((group) => group.groupId);
    if (input.currentGroupId !== undefined) expect(ids).toContain(input.currentGroupId);
    if (ids.length === 1) expect(input.currentGroupId).toBe(ids[0]);
  };

  // 点名单班
  const a = setup();
  await a.dm('01班日精进谁没交');
  check(a.admin.mock.lastCall?.[1] as Input & { currentGroupId?: string });

  // 无班号追问（先有点名轮，才有上一轮可参照）
  const b = setup();
  b.admin.mockResolvedValueOnce({ action: 'query', taskId: 'first' });
  await b.dm('01班日精进谁没交');
  await b.dm('这个班还有谁没交');
  check(b.admin.mock.lastCall?.[1] as Input & { currentGroupId?: string });

  // 多班点名
  const c = setup();
  await c.dm('01班和02班谁没交');
  check(c.admin.mock.lastCall?.[1] as Input & { currentGroupId?: string });

  // OWNER 多班无目标
  const d = setup();
  await d.dm('这两个人目前是什么状态', '800');
  check(d.admin.mock.lastCall?.[1] as Input & { currentGroupId?: string });
});
