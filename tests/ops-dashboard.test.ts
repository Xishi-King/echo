import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { Script } from 'node:vm';
import { classOpsConfigSchema, shanghaiDay } from '../src/class-ops/config.js';
import { ClassOpsStore, type OpsEvent } from '../src/class-ops/store.js';
import { CLASS_OPS_SCRIPT, registerClassOpsRoutes } from '../src/admin/class-ops-routes.js';
import { ECHO_VERSION } from '../src/version.js';

const cleanup: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
function fixture(scoped = false) {
  const config = classOpsConfigSchema.parse({
    enabled: true,
    ownerQq: '800',
    groups: ['100', '200'].map((id) => ({
      id,
      classCode: 'M1-9' + id,
      name: '演练班',
      staff: [],
      roster: ['演练甲', '演练乙', '演练丙', '演练丁'].map((name, i) => ({
        name,
        qqId: String(4000 + i),
        active: i !== 3,
      })),
    })),
    integrations: {
      appPractice: { enabled: false, times: [], timezone: 'Asia/Shanghai', reason: '' },
      assessmentReminders: { enabled: false, leadMinutes: 5, reason: '' },
    },
  });
  const store = new ClassOpsStore(':memory:', config),
    app = Fastify();
  cleanup.push(
    () => store.close(),
    () => app.close(),
  );
  registerClassOpsRoutes(app, store, undefined, scoped ? () => ['100'] : undefined);
  const raw = (messageId: string, userId = '4000'): OpsEvent => ({
    seq: Number(messageId),
    messageId,
    groupId: '100',
    userId,
    text: '课后日精进：今天练习连读，明天继续。',
    atAll: false,
    sentAt: new Date().toISOString(),
    attempts: 0,
  });
  const id = store.upsertTask(raw('1'), {
    title: '课后日精进',
    kind: 'daily',
    day: shanghaiDay(new Date()),
  });
  return { app, store, raw, id };
}
describe('assistant-first dashboard', () => {
  it('puts actionable originals before long operational tables', async () => {
    const { app } = fixture();
    const html = (await app.inject('/admin/ops')).body;
    expect(html.indexOf('id="workSection"')).toBeLessThan(html.indexOf('今日运营'));
    expect(html.indexOf('id="reviewSection"')).toBeLessThan(html.indexOf('id="tasksSection"'));
    expect(html).not.toContain('接龙使用最后一条有效完整名单');
    for (const id of [
      'reviewSearch',
      'taskSearch',
      'studentSearch',
      'studentState',
      'refreshState',
    ])
      expect(html).toContain('id="' + id + '"');
  });
  it('returns received, review and missing counts as disjoint students', async () => {
    const { app, store, raw, id } = fixture();
    store.submit(raw('2'), id);
    store.capture(raw('3', '4001'));
    const source = store.next()!;
    store.recordCollection(source, {
      taskId: id,
      kind: 'daily',
      status: 'review',
      action: 'submit',
      reason: '主题待确认',
    });
    const overview = (await app.inject('/admin/api/class-ops/overview?groupId=100')).json<{
      tasks: Array<{
        active: number;
        completed: number;
        reviewCount: number;
        missingCount: number;
      }>;
    }>();
    expect(overview.tasks[0]).toMatchObject({
      active: 3,
      completed: 1,
      reviewCount: 1,
      missingCount: 1,
    });
    const summary = store.summary(id);
    expect(summary.missing).toEqual(['演练丙']);
    expect(summary.review).toEqual(['演练乙']);
  });
  it('does not double count a pending review for a student with a confirmed submission', async () => {
    const { app, store, raw, id } = fixture();
    store.submit(raw('2'), id);
    store.capture(raw('3'));
    store.recordCollection(store.next()!, {
      taskId: id,
      kind: 'daily',
      status: 'review',
      action: 'submit',
      reason: '另条原文待确认',
    });
    expect(
      (await app.inject('/admin/api/class-ops/overview?groupId=100')).json<{ tasks: unknown[] }>()
        .tasks[0],
    ).toMatchObject({ completed: 1, reviewCount: 0, missingCount: 2 });
  });
  it('keeps the class boundary for new counts and source material', async () => {
    const { app } = fixture(true);
    expect((await app.inject('/admin/api/class-ops/overview?groupId=200')).statusCode).toBe(403);
    expect((await app.inject('/admin/ops')).body).not.toContain('← 学生档案看板');
  });
  it('serves valid client code without HTML injection and keeps automatic refresh separate', () => {
    expect(() => new Script(CLASS_OPS_SCRIPT)).not.toThrow();
    expect(CLASS_OPS_SCRIPT).not.toContain('innerHTML');
    expect(CLASS_OPS_SCRIPT).toContain('hasDashboardDraft()');
    expect(CLASS_OPS_SCRIPT).toContain('regionKeys.get(id)===key');
    expect(CLASS_OPS_SCRIPT).toContain("operation.dataset.draftKey='operation:'+messageId");
  });
  it('keeps each operations region and adds accessible workspace navigation and drawers', async () => {
    const { app } = fixture();
    const html = (await app.inject('/admin/ops')).body;
    for (const id of [
      'workspaceMenu',
      'taskDrawer',
      'studentDrawer',
      'rosterSearch',
      'rosterFilter',
    ])
      expect(html).toContain(`id="${id}"`);
    expect(html).toContain('data-workspace-nav="students"');
    expect(html).toContain('prefers-reduced-motion');
    expect(html).toContain('Echo v' + ECHO_VERSION);
    expect(html).not.toContain('fonts.googleapis.com');
    expect((await app.inject('/admin/updates')).statusCode).toBe(200);
  });
  it('returns student task status only inside the requested authorized class', async () => {
    const { app, store, raw } = fixture(true);
    const summary = store.tasks('100')[0]!;
    store.submit(raw('2'), summary.id);
    const reply = await app.inject('/admin/api/class-ops/student?groupId=100&qqId=4000');
    expect(reply.statusCode).toBe(200);
    expect(reply.json()).toMatchObject({
      groupId: '100',
      student: { name: '演练甲' },
      tasks: [{ completed: true }],
      limit: 60,
    });
    expect(JSON.stringify(reply.json())).not.toContain('课后日精进：今天练习');
    expect(
      (await app.inject('/admin/api/class-ops/student?groupId=200&qqId=4000')).statusCode,
    ).toBe(403);
    expect(
      (await app.inject('/admin/api/class-ops/student?groupId=100&qqId=99999')).statusCode,
    ).toBe(404);
    expect((await app.inject('/admin/api/class-ops/student?groupId=100')).statusCode).toBe(403);
  });
  it('shows an inactive student history without reactivating that student or another class', async () => {
    const { app, store } = fixture();
    expect(
      (await app.inject('/admin/api/class-ops/student?groupId=100&qqId=4003')).json<{
        student: { active: number };
      }>().student.active,
    ).toBe(0);
    expect(store.students('200').find((s) => s.qqId === '4003')?.active).toBe(0);
  });
});
