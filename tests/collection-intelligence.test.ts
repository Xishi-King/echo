import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { Script } from 'node:vm';
import { ClassOpsStore, type OpsEvent } from '../src/class-ops/store.js';
import { ClassOpsService } from '../src/class-ops/service.js';
import { classOpsConfigSchema, shanghaiDay } from '../src/class-ops/config.js';
import { parseChain } from '../src/class-ops/rules.js';
import { LlmOpsInterpreter, type OpsInterpreter } from '../src/class-ops/model.js';
import { CLASS_OPS_SCRIPT, registerClassOpsRoutes } from '../src/admin/class-ops-routes.js';
import type { OneBotMessageEvent } from '../src/onebot/types.js';
import type { LlmProvider } from '../src/llm/llm-provider.js';

let serial = 100;
const config = () =>
  classOpsConfigSchema.parse({
    enabled: true,
    ownerQq: '800',
    integrations: {
      appPractice: { enabled: false, times: [], timezone: 'Asia/Shanghai', reason: 'synthetic' },
      assessmentReminders: { enabled: false, leadMinutes: 5, reason: 'synthetic' },
    },
    groups: ['100', '200'].map((id, i) => ({
      id,
      classCode: 'M1-' + (9001 + i),
      name: '虚构班',
      managerQq: '900',
      staff: [{ qqId: '900', name: '虚构助教', role: '助教' }],
      roster: ['甲同学', '乙同学', '丙同学'].map((name, j) => ({
        name,
        qqId: String(4000 + j),
        displayName: name,
        active: true,
      })),
    })),
  });
const raw = (text: string, userId = '4000', extra: Partial<OpsEvent> = {}): OpsEvent => ({
  seq: ++serial,
  messageId: String(serial),
  groupId: '100',
  userId,
  text,
  atAll: false,
  sentAt: new Date().toISOString(),
  attempts: 0,
  ...extra,
});
const event = (text: string, userId = '4000', reply?: string): OneBotMessageEvent => ({
  post_type: 'message',
  message_type: 'group',
  group_id: '100',
  self_id: '999',
  user_id: userId,
  message_id: String(++serial),
  time: Math.floor(Date.now() / 1000),
  message: [
    ...(reply ? [{ type: 'reply', data: { id: reply } }] : []),
    { type: 'text', data: { text } },
  ],
});
const cleanups: Array<() => Promise<void> | void> = [];
function setup(settings = config()) {
  const store = new ClassOpsStore(':memory:', settings);
  const model = {
    notice: vi.fn<OpsInterpreter['notice']>(async () => ({ tasks: [] })),
    submission: vi.fn<OpsInterpreter['submission']>(async (e, t) => ({
      isSubmission: true,
      taskId: t[0]?.id ?? null,
      confidence: 0.99,
      evidence: e.text.slice(-100),
    })),
    chain: vi.fn<NonNullable<OpsInterpreter['chain']>>(async () => ({
      isChain: true,
      taskId: null,
      operation: 'add' as const,
      members: [],
      confidence: 0.5,
      reason: '需要核对',
    })),
    admin: vi.fn<OpsInterpreter['admin']>(async () => ({ action: 'none' as const })),
  };
  const sendOwner = vi.fn(async () => {}),
    sendGroup = vi.fn(async () => 'unreachable');
  const svc = new ClassOpsService({
    store,
    model,
    logger: Fastify({ logger: false }).log,
    sendOwner,
    sendGroup,
  });
  cleanups.push(() => svc.close());
  return { store, model, svc, sendOwner, sendGroup };
}
const task = (
  store: ClassOpsStore,
  title = '周末接龙',
  kind: 'chain' | 'daily' = 'chain',
  groupId = '100',
) =>
  store.upsertTask(raw(title, '900', { groupId }), { kind, title, day: shanghaiDay(new Date()) });
afterEach(async () => {
  for (const f of cleanups.splice(0)) await f();
});

describe('contextual collection and reversible corrections', () => {
  it('recognizes space numbering and status-before-name without fuzzy student binding', () => {
    const roster = config().groups[0]!.roster.map((s) => ({
      ...s,
      displayName: s.displayName ?? s.name,
      groupId: '100',
      active: 1,
    }));
    expect(parseChain('1 甲同学\n2. 已完成：乙同学', roster).ids).toEqual(['4000', '4001']);
    expect(parseChain('1. 甲同\n2. 不存在的人', roster).ids).toEqual([]);
  });
  it('does not auto-apply a named continuation to a legacy chain after retirement', async () => {
    const { store, svc, model } = setup(),
      id = task(store);
    svc.capture(event('周末接龙\n1. 甲同学\n2. 乙同学'));
    await svc.drain();
    svc.capture(event('周末接龙，补上我\n1. 丙同学', '4002'));
    await svc.drain();
    expect(store.summary(id).completed).toBe(0);
    expect(model.chain).not.toHaveBeenCalled();
  });
  it('does not auto-apply a lone legacy short list after retirement', async () => {
    const { store, svc } = setup(),
      id = task(store);
    svc.capture(event('周末接龙\n1. 甲同学\n2. 乙同学'));
    await svc.drain();
    svc.capture(event('周末接龙\n1. 乙同学', '4001'));
    await svc.drain();
    expect(store.summary(id).completed).toBe(0);
  });
  it('does not auto-apply an explicit legacy chain correction after retirement', async () => {
    const { store, svc } = setup(),
      id = task(store);
    svc.capture(event('周末接龙\n1. 甲同学\n2. 乙同学'));
    await svc.drain();
    svc.capture(event('更正完整名单：周末接龙\n1. 乙同学', '900'));
    await svc.drain();
    expect(store.summary(id).completed).toBe(0);
    svc.capture(event('周末接龙，取消报名\n1. 乙同学', '4001'));
    await svc.drain();
    expect(store.summary(id).completed).toBe(0);
  });
  it('does not auto-process legacy chain cancellation for another student after retirement', async () => {
    const { store, svc } = setup(),
      id = task(store);
    svc.capture(event('周末接龙\n1. 甲同学\n2. 乙同学'));
    await svc.drain();
    svc.capture(event('周末接龙，取消报名\n1. 乙同学', '4000'));
    await svc.drain();
    expect(store.summary(id).completed).toBe(0);
    expect(store.reviewEvents()).toHaveLength(0);
  });
  it('does not auto-select a legacy chain by semantic context after retirement', async () => {
    const { store, svc, model, sendGroup } = setup(),
      a = task(store, '周六活动接龙'),
      b = task(store, '周日出勤接龙');
    const text = '#接龙 周六的活动，算我一个';
    vi.mocked(model.chain).mockResolvedValue({
      isChain: true,
      taskId: a,
      operation: 'add',
      members: [{ name: '我', evidence: '算我一个' }],
      confidence: 0.96,
      evidence: '周六的活动',
    });
    svc.capture(event(text));
    await svc.drain();
    expect(store.summary(a).completed).toBe(0);
    expect(store.summary(b).completed).toBe(0);
    expect(sendGroup).not.toHaveBeenCalled();
  });
  it('passes actual quoted source text and not just a reply ID', async () => {
    const { store, svc, model } = setup(),
      notice = raw('课后请把练习连读的收获发到群里。', '900');
    store.capture(notice);
    const saved = store.next()!;
    const id = store.upsertTask(saved, {
      kind: 'daily',
      title: '课后日精进',
      day: shanghaiDay(new Date()),
    });
    store.finish(saved.seq);
    svc.capture(event('我今天学会了连读，接下来每天练习十分钟。', '4000', notice.messageId));
    await svc.drain();
    expect(vi.mocked(model.submission).mock.calls[0]?.[2]?.quoted?.text).toBe(notice.text);
    expect(store.summary(id).completed).toBe(1);
  });
  it('combines only the same student’s consecutive reflection parts', async () => {
    const { store, svc, model } = setup(),
      id = task(store, '课后日精进', 'daily');
    vi.mocked(model.submission).mockImplementation(async (e, t) => ({
      isSubmission: !e.text.endsWith('姓名：甲同学'),
      taskId: t[0]!.id,
      confidence: 0.99,
      evidence: e.text.slice(-50),
    }));
    const first = event('课后日精进\n姓名：甲同学');
    svc.capture(first);
    await svc.drain();
    svc.capture(event('我学会了连读，明天继续练习完整输出。'));
    await svc.drain();
    expect(store.summary(id).rows[0]?.content).toContain('姓名：甲同学');
    expect(store.summary(id).rows[0]?.content).toContain('明天继续');
    expect(store.sourceTasks('100', String(first.message_id))).toContain(id);
  });
  it('keeps unresolved work out of both missing lists and reminder previews', async () => {
    const { store, svc, model } = setup(),
      id = task(store, '文本课日精进', 'daily');
    vi.mocked(model.submission).mockResolvedValue({
      isSubmission: false,
      taskId: null,
      confidence: 0.5,
    });
    svc.capture(event('文本课日精进：这次我发现需要更多练习连读。'));
    await svc.drain();
    const summary = store.summary(id);
    expect(summary.review).toContain('甲同学');
    expect(summary.missing).not.toContain('甲同学');
    expect(summary.rows[0]?.collectionStatus).toBe('review');
  });
  it('does not auto-trust a fabricated legacy chain member after retirement', async () => {
    const { store, svc, model } = setup(),
      id = task(store);
    vi.mocked(model.chain).mockResolvedValue({
      isChain: true,
      taskId: id,
      operation: 'add',
      members: [{ name: '乙同学', evidence: '算我一个' }],
      confidence: 0.99,
      evidence: '算我一个',
    });
    svc.capture(event('接龙算我一个'));
    await svc.drain();
    expect(store.summary(id).completed).toBe(0);
    expect(store.reviewEvents()).toHaveLength(0);
  });
  it('does not create a review item for an ordinary participation question', async () => {
    const { store, svc, model } = setup();
    task(store);
    vi.mocked(model.chain).mockResolvedValue({
      isChain: false,
      taskId: null,
      operation: 'add',
      members: [],
      confidence: 0.99,
    });
    svc.capture(event('大家明天参加什么活动呢？'));
    await svc.drain();
    expect(store.queueInfo()).toEqual({ pending: 0, failed: 0 });
  });
  it('accepts a teacher’s natural assignment without magic notice keywords', async () => {
    const { store, svc, model } = setup();
    vi.mocked(model.notice).mockResolvedValue({
      tasks: [{ kind: 'daily', title: '连读课收获', confidence: 0.97 }],
    });
    svc.capture(event('把刚才练连读的收获和明天的行动安排发到群里吧。', '900'));
    await svc.drain();
    expect(store.tasks('100', 'daily')).toHaveLength(1);
    expect(vi.mocked(model.notice).mock.calls[0]?.[2]).toBeDefined();
  });
  it('corrects a real source to another same-class task and preserves the original', () => {
    const { store } = setup(),
      a = task(store, '旧课后日精进', 'daily'),
      b = task(store, '新的课后日精进', 'daily'),
      e = raw('今天我学会了连读，明天准备多练习。');
    store.capture(e);
    const source = store.next()!;
    store.submit(source, a);
    store.finish(source.seq);
    store.correctCollection('100', source.messageId, b, 'submit', '900');
    expect(store.summary(a).completed).toBe(0);
    expect(store.summary(b).completed).toBe(1);
    expect(store.collectionEvent('100', source.messageId)?.text).toBe(e.text);
    expect(() => store.correctCollection('200', source.messageId, b, 'submit', '900')).toThrow();
  });
  it('rejects cross-class correction, unauthenticated write shape and shared read-only actors', async () => {
    const { store } = setup(),
      id = task(store, '日精进', 'daily'),
      e = raw('日精进：我今天练习了完整的英文句子。');
    store.capture(e);
    const app = Fastify();
    registerClassOpsRoutes(app, store, undefined, () => ['100']);
    cleanups.push(() => app.close());
    const r = await app.inject({
      method: 'POST',
      url: '/admin/api/class-ops/collection-correction',
      headers: { 'content-type': 'application/json' },
      payload: { groupId: '100', messageId: e.messageId, taskId: id, operation: 'submit' },
    });
    expect(r.statusCode).toBe(403);
  });
  it('the real interpreter sends context and returns an evidence-bearing chain plan', async () => {
    const generateReply = vi.fn(async (_input: Parameters<LlmProvider['generateReply']>[0]) => ({
      text: JSON.stringify({
        isChain: true,
        taskId: 't',
        operation: 'add',
        members: [{ name: '我', evidence: '算我一个' }],
        confidence: 0.96,
        evidence: '算我一个',
      }),
    }));
    const model = new LlmOpsInterpreter({ generateReply } as unknown as LlmProvider);
    await model.chain(raw('算我一个'), [], [], {
      recent: [],
      authorParts: [],
      quoted: {
        messageId: 'notice',
        userId: '900',
        role: 'staff',
        text: '周六活动报名',
        sentAt: new Date().toISOString(),
        taskIds: ['t'],
      },
    });
    const input = JSON.parse(generateReply.mock.calls[0]![0].userPromptOverride!) as {
      context: { quoted?: { text: string } };
    };
    expect(input.context.quoted?.text).toBe('周六活动报名');
  });
  it('accepts a synonymous topic only with actual notice and submission evidence', async () => {
    const { store, svc, model } = setup();
    const id = store.upsertTask(raw('交友：练习认识新朋友，请完成本次日精进。', '900'), {
      kind: 'daily',
      title: '交友文本考核日精进',
      day: shanghaiDay(new Date()),
    });
    vi.mocked(model.submission).mockResolvedValue({
      isSubmission: true,
      taskId: id,
      confidence: 0.97,
      evidence: '学会主动介绍自己',
      taskEvidence: '交友：练习认识新朋友',
    });
    svc.capture(event('结交新朋友文本考核日精进\n这次我学会主动介绍自己，明天继续练习。'));
    await svc.drain();
    expect(store.summary(id).completed).toBe(1);
  });
  it('will not force a different topic into a task without verified notice evidence', async () => {
    const { store, svc, model } = setup(),
      id = task(store, '点餐文本考核日精进', 'daily');
    vi.mocked(model.submission).mockResolvedValue({
      isSubmission: true,
      taskId: id,
      confidence: 0.99,
      evidence: '学会主动介绍自己',
      taskEvidence: '不存在的通知证据',
    });
    svc.capture(event('交友文本考核日精进\n这次我学会主动介绍自己，明天继续练习。'));
    await svc.drain();
    expect(store.summary(id).completed).toBe(0);
    expect(store.queueInfo().failed).toBe(1);
  });
  it('allows the owner correction endpoint and keeps the dashboard script syntactically valid', async () => {
    const { store, svc } = setup(),
      id = task(store, '课后日精进', 'daily'),
      e = raw('课后日精进：今天我练习了情感表达，明天继续。');
    await svc.drain();
    store.capture(e);
    const app = Fastify();
    registerClassOpsRoutes(app, store);
    cleanups.push(() => app.close());
    const args = { groupId: '100', messageId: e.messageId, taskId: id, operation: 'submit' };
    const preview = await app.inject({
      method: 'POST',
      url: '/admin/api/class-ops/collection-correction',
      payload: { ...args, preview: true },
    });
    expect(store.summary(id).completed).toBe(0);
    const r = await app.inject({
      method: 'POST',
      url: '/admin/api/class-ops/collection-correction',
      headers: { 'content-type': 'application/json' },
      payload: {
        ...args,
        token: preview.json<{ token: string }>().token,
        issuedAt: preview.json<{ issuedAt: number }>().issuedAt,
      },
    });
    expect(r.statusCode).toBe(200);
    expect(store.summary(id).completed).toBe(1);
    expect(() => new Script(CLASS_OPS_SCRIPT)).not.toThrow();
  });
  it('supports a natural private correction without a magic command', async () => {
    const { store, svc, model } = setup(),
      id = task(store, '课后日精进', 'daily'),
      e = raw('今天练习了连读，明天继续。');
    store.capture(e);
    store.finish(store.next()!.seq);
    vi.mocked(model.admin).mockResolvedValue({
      action: 'correct_collection',
      groupId: '100',
      taskId: id,
      messageId: e.messageId,
      collectionOperation: 'submit',
    });
    await svc.handleAdmin({
      ...event('9001班这份算刚才的课后日精进，帮我纠正一下', '800'),
      message_type: 'private',
      group_id: undefined,
    });
    expect(store.summary(id).completed).toBe(0);
    await svc.handleAdmin({
      ...event('确认', '800'),
      message_type: 'private',
      group_id: undefined,
    });
    expect(store.summary(id).completed).toBe(1);
  });
  it('keeps another student moving when one model request fails', async () => {
    const { store, svc, model } = setup(),
      id = task(store, '课后日精进', 'daily');
    model.submission.mockImplementation(async (e, t) => {
      if (e.text.includes('网络异常样例')) throw Error('temporary model failure');
      return {
        isSubmission: true,
        taskId: t[0]!.id,
        confidence: 0.98,
        evidence: e.text.slice(-80),
      };
    });
    svc.capture(event('课后日精进：网络异常样例，今天练习了连读。'));
    svc.capture(event('课后日精进：我今天练习了语调，明天继续加油。', '4001'));
    await svc.drain();
    expect(store.summary(id).rows.find((r) => r.qqId === '4001')?.completed).toBe(true);
    expect(store.queueInfo().pending).toBe(1);
  });
  it('restores the prior valid submission when a newer misfiled one is moved away', () => {
    const { store } = setup(),
      a = task(store, '课后日精进', 'daily'),
      b = task(store, '另一课后日精进', 'daily');
    const original = raw('课后日精进：我学会了连读，明天继续完整输出。', '4000', {
      sentAt: new Date(Date.now() - 3000).toISOString(),
    });
    store.capture(original);
    const first = store.next()!;
    store.submit(first, a);
    store.finish(first.seq);
    const wrong = raw('今天学会了另一个句子的语调，明天也继续练习。');
    store.capture(wrong);
    const second = store.next()!;
    store.submit(second, a);
    store.finish(second.seq);
    store.correctCollection('100', second.messageId, b, 'submit', '900');
    expect(store.summary(a).rows[0]?.content).toBe(original.text);
    expect(store.summary(b).rows[0]?.content).toBe(wrong.text);
  });
  it('never counts numbered reflection paragraphs as a chain just because they mention participation', async () => {
    const { store, svc } = setup(),
      chain = task(store),
      daily = task(store, '课后日精进', 'daily');
    svc.capture(event('课后日精进\n1. 甲同学今天参加了分享，学会了连读。\n2. 明天继续练习。'));
    await svc.drain();
    expect(store.summary(chain).completed).toBe(0);
    expect(store.summary(daily).completed).toBe(1);
  });
  it('keeps non-keyword fragments and teacher notices in statistics-only classes', async () => {
    const settings = config();
    settings.groups[0]!.statisticsOnly = true;
    const { store, svc, model } = setup(settings);
    model.notice.mockResolvedValue({
      tasks: [{ kind: 'daily', title: '连读课收获', confidence: 0.96 }],
    });
    svc.capture(event('把刚才练习的收获和明天的行动安排发出来吧。', '900'));
    await svc.drain();
    svc.capture(event('我今天学会了连读，明天会每天练十分钟。'));
    await svc.drain();
    expect(store.summary(store.tasks('100', 'daily')[0]!.id).completed).toBe(1);
  });
  it('does not auto-use parsed members for a legacy chain after retirement', async () => {
    const { store, svc, model } = setup(),
      a = task(store, '周六活动接龙');
    task(store, '周日出勤接龙');
    model.chain.mockResolvedValue({
      isChain: true,
      taskId: a,
      operation: 'add',
      members: [],
      confidence: 0.96,
      evidence: '周六的活动',
    });
    svc.capture(event('#接龙 周六的活动\n1. 甲同学'));
    await svc.drain();
    expect(store.summary(a).completed).toBe(0);
  });
  it('does not auto-replace legacy chain membership after retirement', async () => {
    const { store, svc } = setup(),
      id = task(store);
    svc.capture(event('周末接龙\n1. 甲同学\n2. 乙同学\n3. 丙同学'));
    await svc.drain();
    store.setActive('100', '4002', false);
    svc.capture(event('周末接龙\n1. 甲同学\n2. 丙同学'));
    await svc.drain();
    expect(store.chainSize(id)).toBe(0);
    expect(store.summary(id).completed).toBe(0);
  });
});
