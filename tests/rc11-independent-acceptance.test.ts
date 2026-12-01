import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { ClassOpsStore, type OpsEvent } from '../src/class-ops/store.js';
import { classOpsConfigSchema } from '../src/class-ops/config.js';
import { TeachingStore } from '../src/class-ops/teaching-store.js';
import { ReflectionAutomation } from '../src/class-ops/reflection-automation.js';
import type { TeachingSiteConfig, TeachingSource } from '../src/class-ops/teaching-site-client.js';
import { ClassInsightsSchedule } from '../src/class-ops/insights-schedule.js';
import { ClassInsightsService } from '../src/class-ops/class-insights.js';
import { ClassOpsService } from '../src/class-ops/service.js';
import type { OpsInterpreter } from '../src/class-ops/model.js';

// Independent product oracles. All inputs, accounts and schedules are synthetic.
// No server, OneBot transport, real database or real credentials are loaded.
const closes: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of closes.splice(0)) await close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const cfg = classOpsConfigSchema.parse({
  enabled: true,
  ownerQq: '800',
  groups: ['100', '200'].map((id, i) => ({
    id,
    classCode: `M1-990${i + 1}`,
    name: `虚构验收班${i + 1}`,
    staff: [{ qqId: '900', name: '虚构老师', role: '文本课老师' }],
    roster: [
      { qqId: '1', name: '虚构甲' },
      { qqId: '2', name: '虚构乙' },
    ],
  })),
  integrations: {
    appPractice: { enabled: false, times: [], timezone: 'Asia/Shanghai', reason: 'isolated' },
    assessmentReminders: { enabled: false, leadMinutes: 5, reason: 'isolated' },
  },
});
const teaching: TeachingSiteConfig = {
  enabled: true,
  reflectionRemindersEnabled: true,
  baseUrl: 'http://example.invalid/',
  classId: 1,
  classCode: 'M1-9901',
  groupId: '100',
  ownerQq: '800',
  pythonPath: 'unused',
  credentialScript: 'unused',
  artifactNode: 'unused',
  renderer: 'unused',
  reportDirectory: 'unused',
  databasePath: ':memory:',
};
let seq = 0;
function event(text: string, at: string, userId = '900', groupId = '100'): OpsEvent {
  return {
    seq: 0,
    messageId: `synthetic-${++seq}`,
    groupId,
    userId,
    text,
    sentAt: new Date(at).toISOString(),
    atAll: false,
    attempts: 0,
  };
}
function fixture() {
  const ops = new ClassOpsStore(':memory:', structuredClone(cfg));
  closes.push(() => ops.close());
  return ops;
}
function lifecycle(ops: ClassOpsStore, id: string) {
  return (
    ops as ClassOpsStore & {
      taskLifecycle?: (
        id: string,
      ) => { dueAt: number; anchorDay: string; summarySentAt?: number } | undefined;
    }
  ).taskLifecycle?.(id);
}

describe('rc11 independent product acceptance', () => {
  it('does not mark a closing summary sent without a real receipt, or resend an unknown delivery after 15 minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-28T08:00:00+08:00'));
    const ops = fixture();
    const notice = event('日精进模板', '2026-11-25T20:00:00+08:00');
    const id = ops.upsertTask(notice, {
      kind: 'daily',
      title: '文本课日精进',
      day: '2026-11-25',
    });
    ops.setReflectionContext(id, notice, 'course', '2026-11-25');
    ops.closeTaskLifecycle(id, Date.parse('2026-11-28T00:00:00+08:00'));
    const send = vi.fn(async () => undefined);
    const model = {
      notice: vi.fn(async () => ({ tasks: [] })),
      submission: vi.fn(async () => ({ isSubmission: false, taskId: null, confidence: 1 })),
      admin: vi.fn(async () => ({ action: 'none' })),
    } as unknown as OpsInterpreter;
    const service = new ClassOpsService({
      store: ops,
      model,
      logger: Fastify({ logger: false }).log,
      sendOwner: send,
    });
    closes.unshift(() => service.close());
    await service.drain();
    expect(send).toHaveBeenCalledTimes(1);
    expect(lifecycle(ops, id)?.summarySentAt).toBeFalsy();
    vi.setSystemTime(new Date('2026-11-28T08:16:00+08:00'));
    await service.drain();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('never counts a new 00:03 submission in a yesterday report cut off at midnight', async () => {
    const ops = fixture();
    const notice = event('日精进模板', '2026-11-28T20:00:00+08:00');
    const id = ops.upsertTask(notice, {
      kind: 'daily',
      title: '文本课日精进',
      day: '2026-11-28',
    });
    ops.setReflectionContext(id, notice, 'course', '2026-11-28');
    ops.submit(event('文本课日精进：练习了单词和朗读。', '2026-11-29T00:03:00+08:00', '1'), id);
    const noSourceCall = async () => {
      throw Error('unexpected external source call');
    };
    const source: TeachingSource = {
      detail: noSourceCall,
      slots: noSourceCall,
      groups: noSourceCall,
      practice: noSourceCall,
      pull: noSourceCall,
      syncState: noSourceCall,
    };
    const service = new ClassInsightsService({
      config: teaching,
      source,
      ops,
      roster: () => ops.students('100'),
      readConfirmedFinal: async () => undefined,
      readSnapshot: noSourceCall,
      now: () => Date.parse('2026-11-29T00:05:00+08:00'),
    });
    const report = await service.build({ period: 'yesterday', metric: 'daily', format: 'text' });
    const column = report.matrix.columns.find((column) => column.taskId === id);
    expect(column).toBeDefined();
    const cell = report.matrix.cells['1']?.[column!.key];
    expect(cell?.state).not.toBe('completed');
    // A report cutoff is not the task deadline. D1 is still on time and must
    // not tell the teacher that this student submitted late.
    expect(ops.summary(id).rows.find((row) => row.qqId === '1')?.late).toBe(false);
    expect(cell?.label).not.toMatch(/补交|逾期/u);
    if (cell?.asOf)
      expect(Date.parse(cell.asOf)).toBeLessThan(Date.parse('2026-11-29T00:00:00+08:00'));
    // The live task, on the other hand, must show that the same submission is received.
    expect(ops.summary(id).rows.find((row) => row.qqId === '1')?.completed).toBe(true);
  });

  function digestFixture(staff: Array<{ qqId: string; name: string; role: string }>) {
    const store = new TeachingStore(':memory:');
    const report = {
      range: {
        from: '2026-11-28',
        to: '2026-11-28',
        days: ['2026-11-28'],
        label: '昨天',
        live: false,
      },
      query: { period: 'yesterday', metric: 'all', format: 'text' },
      matrix: {
        classCode: 'M1-9901',
        groupId: '100',
        from: '2026-11-28',
        to: '2026-11-28',
        generatedAt: '2026-11-29T00:05:00+08:00',
        students: [],
        columns: [],
        cells: {},
        thresholds: { minutes: 70, recordings: 260, validRate: 80 },
        sourceNotes: [],
        issues: [],
      },
      analysis: [],
    };
    const digest = vi.fn(async () => ({
      day: '2026-11-28',
      lines: ['虚构昨日汇总'],
      issues: [],
      report,
    }));
    const service = {
      build: vi.fn(async () => report),
      assistantDigest: digest,
    } as unknown as ClassInsightsService;
    const send = vi.fn(async () => 'synthetic-receipt');
    const render = vi.fn(async () => ['unused-synthetic.png']);
    const schedule = new ClassInsightsSchedule({
      store,
      service,
      staff: () => staff,
      classCode: 'M1-9901',
      groupId: '100',
      sendStaff: send,
      render,
      now: () => Date.parse('2026-11-29T00:05:00+08:00'),
      startTimer: false,
    });
    closes.push(async () => {
      await schedule.close();
      store.close();
    });
    return { store, service, digest, send, render, schedule };
  }

  it('does not drop a verified teacher whose configured role is 教师', async () => {
    const h = digestFixture([{ qqId: '900', name: '虚构老师', role: '教师' }]);
    await h.schedule.tick();
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.render).not.toHaveBeenCalled();
  });

  it('sends one yesterday digest to a person with two roles, never the automatic seven-day pictures', async () => {
    const h = digestFixture([
      { qqId: '900', name: '虚构老师', role: '文本课老师' },
      { qqId: '900', name: '虚构老师', role: '助教' },
    ]);
    await h.schedule.tick();
    await h.schedule.tick();
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.render).not.toHaveBeenCalled();
    expect(h.digest).toHaveBeenCalled();
    expect(JSON.stringify(h.send.mock.calls)).toContain('虚构昨日汇总');
  });

  it('anchors course collection to the actual first template publication, not a previous lesson date', () => {
    const ops = fixture();
    const notice = event('昨天文本课日精进模板', '2026-11-29T20:00:00+08:00');
    const id = ops.upsertTask(notice, {
      kind: 'daily',
      title: '文本课日精进',
      day: '2026-11-28',
    });
    ops.setReflectionContext(id, notice, 'course', '2026-11-28');
    expect(lifecycle(ops, id)?.dueAt).toBe(Date.parse('2026-12-02T00:00:00+08:00'));
  });

  it('treats the D3 midnight instant as late and keeps another class active', () => {
    const ops = fixture();
    const notice = event('日精进模板', '2026-11-29T20:00:00+08:00');
    const id = ops.upsertTask(notice, {
      kind: 'daily',
      title: '课程日精进',
      day: '2026-11-29',
    });
    ops.setReflectionContext(id, notice, 'course', '2026-11-29');
    ops.submit(event('课程日精进：重新练习了单词与朗读。', '2026-12-02T00:00:00+08:00', '1'), id);
    expect(ops.summary(id).rows.find((row) => row.qqId === '1')?.late).toBe(true);
    ops.setActive('100', '2', false);
    expect(ops.summary(id).active).toBe(1);
    // Existing SQLite adapter returns 0/1 here; verify business truth without
    // imposing a new representation change on the unrelated class.
    expect(Boolean(ops.students('200').find((row) => row.qqId === '2')?.active)).toBe(true);
  });

  it('does not close a course task after its intermediate owner report', async () => {
    const ops = fixture(),
      store = new TeachingStore(':memory:');
    let now = Date.parse('2026-11-27T21:50:00+08:00');
    const source: TeachingSource = {
      detail: vi.fn(async () => ({ exams: [] })),
      slots: vi.fn(async () => []),
      groups: vi.fn(async () => ({})),
      practice: vi.fn(),
      pull: vi.fn(),
      syncState: vi.fn(),
    };
    const sendOwner = vi.fn(async () => {});
    const service = new ReflectionAutomation({
      config: teaching,
      ops,
      store,
      source,
      now: () => now,
      online: async () => true,
      beforeCheck: async () => {},
      sendOwner,
      sendGroup: vi.fn(async () => {}),
      logger: Fastify({ logger: false }).log,
      startTimer: false,
    });
    closes.unshift(async () => {
      await service.close();
      store.close();
    });
    const e = event('11月27日文本课日精进模板', '2026-11-27T22:00:00+08:00');
    const id = ops.upsertTask(e, { kind: 'daily', title: '文本课日精进', day: '2026-11-27' });
    ops.setReflectionContext(id, e, 'course', '2026-11-27');
    now = Date.parse('2026-11-28T18:00:00+08:00');
    await service.tick();
    await service.tick();
    expect(sendOwner).toHaveBeenCalledTimes(1);
    expect(ops.task(id)?.status).toBe('active');
  });

  it('anchors each assessment category to its last valid slot, not the entire exam-week end', async () => {
    const ops = fixture(),
      store = new TeachingStore(':memory:');
    const now = Date.parse('2026-11-23T08:00:00+08:00');
    const source: TeachingSource = {
      detail: vi.fn(async () => ({
        exams: [{ id: 91, start: '2026-11-23', end: '2026-11-29', published: true }],
      })),
      slots: vi.fn(async () => [
        {
          id: 101,
          cat: 'text',
          day: '2026-11-27',
          label: '17:30-17:50',
          booked: ['虚构甲'],
          staff_name: '虚构老师',
          place_account: '1',
        },
        {
          id: 102,
          cat: 'show',
          day: '2026-11-29',
          label: '17:30-17:50',
          booked: [],
          staff_name: '虚构老师',
          place_account: '1',
        },
      ]),
      groups: vi.fn(async () => ({})),
      practice: vi.fn(),
      pull: vi.fn(),
      syncState: vi.fn(),
    };
    const service = new ReflectionAutomation({
      config: teaching,
      ops,
      store,
      source,
      now: () => now,
      online: async () => false,
      sendOwner: vi.fn(async () => {}),
      sendGroup: vi.fn(async () => {}),
      logger: Fastify({ logger: false }).log,
      startTimer: false,
      weeklyAssessments: true,
    });
    closes.unshift(async () => {
      await service.close();
      store.close();
    });
    await service.tick();
    const text = ops
      .tasks('100', 'daily')
      .find((task) => ops.assessmentTaskContext(task.id)?.scene === 'text');
    const show = ops
      .tasks('100', 'daily')
      .find((task) => ops.assessmentTaskContext(task.id)?.scene === 'show');
    expect(text).toBeDefined();
    expect(show).toBeDefined();
    expect(lifecycle(ops, text!.id)?.dueAt).toBe(Date.parse('2026-11-30T00:00:00+08:00'));
    expect(lifecycle(ops, show!.id)?.dueAt).toBe(Date.parse('2026-12-02T00:00:00+08:00'));
    vi.spyOn(source, 'slots').mockResolvedValue([
      {
        id: 101,
        cat: 'text',
        day: '2026-11-28',
        label: '17:30-17:50',
        booked: ['虚构甲'],
        staff_name: '虚构老师',
        place_account: '1',
      },
      {
        id: 102,
        cat: 'show',
        day: '2026-11-29',
        label: '17:30-17:50',
        booked: [],
        staff_name: '虚构老师',
        place_account: '1',
      },
    ]);
    await service.tick();
    expect(lifecycle(ops, text!.id)?.dueAt).toBe(Date.parse('2026-12-01T00:00:00+08:00'));
    expect(lifecycle(ops, show!.id)?.dueAt).toBe(Date.parse('2026-12-02T00:00:00+08:00'));
  });
});
