import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ClassOpsStore, type OpsEvent } from '../src/class-ops/store.js';
import { classOpsConfigSchema } from '../src/class-ops/config.js';
import { TeachingStore } from '../src/class-ops/teaching-store.js';
import { ReflectionAutomation } from '../src/class-ops/reflection-automation.js';
import { TeachingAutomation } from '../src/class-ops/teaching-automation.js';
import {
  assessmentReflectionJob,
  courseReflectionJob,
} from '../src/class-ops/reflection-policy.js';
import { reminders } from '../src/class-ops/teaching-policy.js';
import type { TeachingSiteConfig, TeachingSource } from '../src/class-ops/teaching-site-client.js';
import type { ReflectionScene } from '../src/class-ops/daily-task-policy.js';
import { ClassOpsService } from '../src/class-ops/service.js';
import type { OpsInterpreter } from '../src/class-ops/model.js';

const closes: Array<() => Promise<void> | void> = [];
let serial = 0;
afterEach(async () => {
  for (const close of closes.splice(0)) await close();
  vi.restoreAllMocks();
});
const opsConfig = classOpsConfigSchema.parse({
  enabled: true,
  ownerQq: '800',
  groups: [
    {
      id: '100',
      name: '测试9001',
      classCode: 'M1-9001',
      staff: [{ qqId: '900', name: '老师', role: '教师' }],
      roster: [
        { qqId: '1', name: '测试甲' },
        { qqId: '2', name: '测试乙' },
        { qqId: '3', name: '测试丙' },
      ],
    },
  ],
  integrations: {
    appPractice: { enabled: false, times: [], timezone: 'Asia/Shanghai', reason: 'test' },
    assessmentReminders: { enabled: false, leadMinutes: 5, reason: 'test' },
  },
});
const config: TeachingSiteConfig = {
  enabled: true,
  reflectionRemindersEnabled: true,
  baseUrl: 'http://example.invalid/',
  classId: 13,
  classCode: 'M1-9001',
  groupId: '100',
  ownerQq: '800',
  pythonPath: 'unused',
  credentialScript: 'unused',
  artifactNode: 'unused',
  renderer: 'unused',
  reportDirectory: 'unused',
  databasePath: ':memory:',
};
const exam = { id: 16, start: '2026-11-02', end: '2026-11-08', published: true };
function fixture(
  start = '2026-11-05T17:20:00+08:00',
  file = ':memory:',
  weeklyAssessments = false,
) {
  let now = Date.parse(start);
  const ops = new ClassOpsStore(':memory:', opsConfig),
    store = new TeachingStore(file);
  let slots: unknown[] = [
    {
      id: 10,
      cat: 'text',
      day: '2026-11-05',
      label: '17:30-17:50',
      booked: ['测试甲', '测试乙'],
      staff_name: '测试老师',
      place_account: '123',
    },
  ];
  const source: TeachingSource = {
    detail: vi.fn(async () => ({ exams: [exam] })),
    slots: vi.fn(async () => slots),
    groups: vi.fn(async () => ({
      groups: [{ name: '1组', members: [{ name: '测试甲' }, { name: '测试乙' }] }],
    })),
    practice: vi.fn(),
    pull: vi.fn(),
    syncState: vi.fn(),
  };
  const sendGroup = vi.fn(async (_segments: unknown[]) => {}),
    sendOwner = vi.fn(async (_segments: unknown[]) => {});
  const online = vi.fn(async () => true),
    beforeCheck = vi.fn(async () => {});
  const options = {
    config: { ...config, databasePath: file },
    store,
    ops,
    source,
    sendGroup,
    sendOwner,
    online,
    beforeCheck,
    logger: Fastify({ logger: false }).log,
    now: () => now,
    startTimer: false,
    weeklyAssessments,
  };
  const service = new ReflectionAutomation(options);
  closes.push(async () => {
    await service.close();
    ops.close();
    store.close();
  });
  function event(text: string, qq = '900', at = now): OpsEvent {
    return {
      seq: 0,
      messageId: String(++serial),
      groupId: '100',
      userId: qq,
      text,
      sentAt: new Date(at).toISOString(),
      atAll: false,
      attempts: 0,
    };
  }
  const task = (
    title = '第二次文本考核日精进',
    scene: ReflectionScene = 'text',
    day = '2026-11-05',
  ) => {
    const e = event(title);
    const id = ops.upsertTask(e, { kind: 'daily', title, day });
    ops.setReflectionContext(id, e, scene, day);
    return id;
  };
  const submit = (
    taskId: string,
    qq = '1',
    text = '第二次文本考核日精进\n今天复测了重音，接下来练习连读。',
    at = now,
  ) => {
    const e = event(text, qq, at);
    ops.submit(e, taskId);
  };
  const track = () => {
    const reminder = reminders(
      slots,
      { groups: [{ name: '1组', members: [{ name: '测试甲' }, { name: '测试乙' }] }] },
      ops.students('100'),
    ).items[0]!;
    service.track(reminder, exam, reminder.recipientIds);
    return reminder;
  };
  return {
    ops,
    store,
    source,
    service,
    options,
    sendGroup,
    sendOwner,
    beforeCheck,
    online,
    task,
    submit,
    track,
    event,
    set: (at: string) => {
      now = Date.parse(at);
    },
    slots: (s: unknown[]) => {
      slots = s;
    },
  };
}
describe('reflection scheduling policy', () => {
  it.each([false, true])(
    'keeps all-exempt students out of group chasing and in the true owner report (weekly=%s)',
    async (weekly) => {
      const dir = mkdtempSync(path.join(tmpdir(), 'echo-exempt-'));
      const h = fixture('2026-11-05T17:20:00+08:00', path.join(dir, 'teaching.db'), weekly);
      closes.push(() => rmSync(dir, { recursive: true, force: true }));
      writeFileSync(
        path.join(dir, 'class-exemptions.json'),
        JSON.stringify({ '100': ['测试甲', '测试乙', '测试丙'] }),
      );
      h.task();
      if (!weekly) h.track();
      h.set('2026-11-05T18:20:00+08:00');
      await h.service.tick();
      expect(h.sendGroup).not.toHaveBeenCalled();
      h.set('2026-11-06T12:00:00+08:00');
      await h.service.tick();
      const paper = JSON.stringify(h.sendOwner.mock.calls);
      expect(paper).toContain('测试甲');
      expect(paper).toContain('测试乙');
      expect(paper).not.toContain('免催');
    },
  );
  it('explicit 秀总结 heading is a meeting even if model metadata says show', () => {
    const h = fixture(),
      id = h.task('第二次秀总结日精进', 'show');
    expect(h.ops.reflectionContext(h.ops.task(id)!)?.scene).toBe('meeting');
  });
  it('never reuses a prior course task across lesson dates even if the model supplies its old id', () => {
    const h = fixture('2026-11-06T22:00:00+08:00'),
      old = h.task('课程日精进', 'course', '2026-11-06');
    h.set('2026-11-08T17:00:00+08:00');
    const id = h.ops.upsertTask(h.event('本次课程日精进'), {
      kind: 'daily',
      title: '课程日精进',
      day: '2026-11-08',
      existingTaskId: old,
    });
    expect(id).not.toBe(old);
  });
  it('uses end+30min and next-day noon even for a 17:50 finish', () => {
    const h = fixture(),
      r = h.track();
    const job = assessmentReflectionJob('100', r, exam, r.recipientIds)!;
    expect(new Date(job.groupAt).toISOString()).toBe('2026-11-05T10:20:00.000Z');
    expect(new Date(job.ownerAt).toISOString()).toBe('2026-11-06T04:00:00.000Z');
  });
  it('requires a real valid end and never invents duration or crosses midnight silently', () => {
    const h = fixture();
    for (const label of ['17:30', '17:30-99:99', '17:30-17:00', '23:50-00:10']) {
      h.slots([
        {
          id: 10,
          cat: 'text',
          day: '2026-11-05',
          label,
          booked: ['测试甲'],
          staff_name: '师',
          place_account: '1',
        },
      ]);
      const r = h.track();
      expect(r.endAt).toBeUndefined();
    }
    expect(h.store.reflections()).toHaveLength(0);
  });
  it.each(['2026-11-06', '2026-11-08'])('course %s has next-day noon group, 18:00 owner', (day) => {
    const job = courseReflectionJob('100', 'a', '课后日精进', day)!;
    expect(job.ownerAt - job.groupAt).toBe(6 * 3600000);
    expect(new Date(job.groupAt + 8 * 3600000).getUTCHours()).toBe(12);
  });
});
describe('assessment reflection reminders', () => {
  it('defers an existing assessment group job without claiming it, then retries at the ten-minute boundary', async () => {
    const h = fixture();
    h.task();
    h.track();
    h.store.markGroupReminder(Date.parse('2026-11-05T18:15:00+08:00'));
    h.set('2026-11-05T18:20:00+08:00');
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
    expect(h.store.recent()).toHaveLength(0);
    h.set('2026-11-05T18:24:59+08:00');
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
    h.set('2026-11-05T18:25:00+08:00');
    await h.service.tick();
    await h.service.tick();
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
    expect(h.store.lastGroupReminderAt()).toBe(Date.parse('2026-11-05T18:25:00+08:00'));
  });
  it.each([
    ['2026-11-06T00:19:00+08:00', 1],
    ['2026-11-06T00:20:00+08:00', 0],
  ])(
    'preserves an existing assessment group job only inside its expiry window (%s)',
    async (at, sends) => {
      const h = fixture();
      h.task();
      h.track();
      h.store.markGroupReminder(Date.parse('2026-11-06T00:15:00+08:00'));
      h.set(at);
      await h.service.tick();
      expect(h.sendGroup).toHaveBeenCalledTimes(sends);
    },
  );
  it('sends at now + 10 minutes = expiry even if the previous reminder gap would end sooner', async () => {
    const h = fixture();
    h.task();
    h.track();
    h.store.markGroupReminder(Date.parse('2026-11-06T00:05:00+08:00'));
    h.set('2026-11-06T00:09:59+08:00');
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
    expect(h.store.recent()).toHaveLength(0);
    h.set('2026-11-06T00:10:00+08:00');
    await h.service.tick();
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
    expect(h.store.recent()).toEqual([expect.objectContaining({ state: 'sent' })]);
    expect(h.store.lastGroupReminderAt()).toBe(Date.parse('2026-11-06T00:10:00+08:00'));
  });
  it('only @s individually missing students, mentions 助教 and never changes APP reporting', async () => {
    const h = fixture(),
      id = h.task();
    h.track();
    h.set('2026-11-05T18:10:00+08:00');
    h.submit(id, '1');
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
    h.set('2026-11-05T18:20:00+08:00');
    await h.service.tick();
    const message = h.sendGroup.mock.calls[0]![0];
    expect(message).toEqual(expect.arrayContaining([{ type: 'at', data: { qq: '2' } }]));
    expect(JSON.stringify(message)).not.toContain('"qq":"1"');
    expect(JSON.stringify(message)).toContain('班主任、助教和授课老师');
    expect(JSON.stringify(message)).not.toContain('成长后台');
    await h.service.tick();
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
    expect(h.source.practice).not.toHaveBeenCalled();
  });
  it('never tracks appointments just because they exist or because an uncertain pre-reminder was attempted', async () => {
    const h = fixture();
    h.task();
    h.set('2026-11-05T18:20:00+08:00');
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
    expect(h.store.reflections()).toEqual([]);
  });
  it('tracks show participants individually, not the whole class', async () => {
    const h = fixture();
    h.slots([
      {
        id: 10,
        cat: 'show',
        day: '2026-11-05',
        label: '17:30-17:50',
        booked: ['第1组'],
        staff_name: '师',
        place_account: '1',
      },
    ]);
    const id = h.task('第二次三人秀考核日精进', 'show');
    h.track();
    h.set('2026-11-05T18:00:00+08:00');
    h.submit(id, '2', '第二次三人秀考核日精进\n加强互动和表情。');
    h.set('2026-11-05T18:20:00+08:00');
    await h.service.tick();
    expect(JSON.stringify(h.sendGroup.mock.calls)).toContain('"qq":"1"');
    expect(JSON.stringify(h.sendGroup.mock.calls)).not.toMatch(/"qq":"[23]"/u);
  });
  it('previous attempt or wrong reflection type does not satisfy this assessment', async () => {
    const h = fixture(),
      id = h.task();
    h.track();
    h.submit(id, '1', undefined, Date.parse('2026-11-04T18:00:00+08:00'));
    h.task('第二次三人秀考核日精进', 'show');
    h.set('2026-11-05T18:20:00+08:00');
    await h.service.tick();
    expect(JSON.stringify(h.sendGroup.mock.calls)).toContain('"qq":"1"');
  });
  it('removes a subsequent submission from the next-day owner report, with no same-day 18:00 escalation', async () => {
    const h = fixture(),
      id = h.task();
    h.track();
    h.set('2026-11-05T18:20:00+08:00');
    await h.service.tick();
    expect(h.sendOwner).not.toHaveBeenCalled();
    h.set('2026-11-06T11:58:00+08:00');
    h.submit(id, '1');
    await h.service.tick();
    expect(h.sendOwner).not.toHaveBeenCalled();
    h.set('2026-11-06T12:00:00+08:00');
    await h.service.tick();
    expect(JSON.stringify(h.sendOwner.mock.calls)).toContain('测试乙');
    expect(JSON.stringify(h.sendOwner.mock.calls)).not.toContain('测试甲');
    await h.service.tick();
    expect(h.sendOwner).toHaveBeenCalledTimes(1);
  });
  it('cancellation, changed start, removed recipients, and unpublished weeks suppress obsolete reminders', async () => {
    for (const mode of ['cancel', 'move', 'removed', 'unpublish']) {
      const h = fixture();
      h.task();
      const old = h.track();
      if (mode === 'cancel') h.slots([]);
      if (mode === 'move')
        h.slots([
          {
            id: old.slotId,
            cat: 'text',
            day: old.day,
            label: '19:30-19:50',
            booked: ['测试甲'],
            staff_name: '师',
            place_account: '1',
          },
        ]);
      if (mode === 'removed') {
        h.ops.setActive('100', '1', false);
        h.ops.setActive('100', '2', false);
      }
      if (mode === 'unpublish') vi.mocked(h.source.detail).mockResolvedValue({ exams: [] });
      h.set('2026-11-05T18:20:00+08:00');
      await h.service.tick();
      expect(h.sendGroup).not.toHaveBeenCalled();
    }
  });
  it('end-time edits reschedule rather than nagging early', async () => {
    const h = fixture();
    h.task();
    h.track();
    h.slots([
      {
        id: 10,
        cat: 'text',
        day: '2026-11-05',
        label: '17:30-18:10',
        booked: ['测试甲'],
        staff_name: '师',
        place_account: '1',
      },
    ]);
    h.set('2026-11-05T18:20:00+08:00');
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
    h.set('2026-11-05T18:40:00+08:00');
    await h.service.tick();
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
  });
  it('unmatched/ambiguous tasks do not falsely accuse students, and are reported privately for review', async () => {
    const h = fixture();
    h.task('主题甲文本考核日精进');
    h.task('主题乙文本考核日精进');
    h.track();
    h.set('2026-11-05T18:20:00+08:00');
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
    h.set('2026-11-06T12:00:00+08:00');
    await h.service.tick();
    expect(JSON.stringify(h.sendOwner.mock.calls)).toContain('无法唯一对应');
    expect(JSON.stringify(h.sendOwner.mock.calls)).not.toContain('测试甲');
  });
  it('queued matching reflections are not treated as missing', async () => {
    const h = fixture();
    h.task();
    h.track();
    h.set('2026-11-05T18:19:00+08:00');
    const e = h.event('第二次文本考核日精进\n今天学会了连读，还需要练习弱读。', '1');
    h.ops.capture(e);
    h.set('2026-11-05T18:20:00+08:00');
    await h.service.tick();
    expect(JSON.stringify(h.sendGroup.mock.calls)).not.toContain('"qq":"1"');
    h.set('2026-11-06T12:00:00+08:00');
    await h.service.tick();
    expect(JSON.stringify(h.sendOwner.mock.calls)).toContain('已有原文待核对');
  });
  it('rechecks after awaiting history; a submission arriving during the check is not nagged', async () => {
    const h = fixture(),
      id = h.task();
    h.track();
    h.beforeCheck.mockImplementation(async () => {
      h.submit(id, '1');
      h.submit(id, '2');
    });
    h.set('2026-11-05T18:20:00+08:00');
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
  });
  it('incomplete history never produces group accusations and produces an explicit owner uncertainty report', async () => {
    const h = fixture();
    h.task();
    h.track();
    h.beforeCheck.mockRejectedValue(Error('partial'));
    h.set('2026-11-05T18:20:00+08:00');
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
    h.set('2026-11-06T12:00:00+08:00');
    await h.service.tick();
    expect(JSON.stringify(h.sendOwner.mock.calls)).toContain('无法完整核对');
  });
});
describe('course follow-ups and persistence', () => {
  it.each([
    ['2026-11-06', '2026-11-07'],
    ['2026-11-08', '2026-11-09'],
  ])('uses actual %s notice, next-day noon then 18:00', async (day, next) => {
    const h = fixture(`${day}T16:00:00+08:00`);
    const id = h.task('本次课程日精进', 'course', day);
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
    h.set(`${next}T12:00:00+08:00`);
    await h.service.tick();
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
    h.set(`${next}T17:50:00+08:00`);
    h.submit(id, '1', '本次课程日精进\n今天课程收获很多。');
    h.set(`${next}T18:00:00+08:00`);
    await h.service.tick();
    expect(JSON.stringify(h.sendOwner.mock.calls)).not.toContain('测试甲');
    expect(JSON.stringify(h.sendOwner.mock.calls)).toContain('测试乙');
  });
  it('does not invent classes from the weekday, old notices, or closed tasks', async () => {
    const h = fixture('2026-11-06T22:00:00+08:00');
    h.set('2026-11-07T12:00:00+08:00');
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
    const id = h.task('课程日精进', 'course', '2026-11-06');
    h.ops.setTaskStatus(id, 'closed');
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
  });
  it('all submitted means no group and no owner reminder', async () => {
    const h = fixture('2026-11-06T22:00:00+08:00'),
      id = h.task('课后日精进', 'course', '2026-11-06');
    h.set('2026-11-06T22:10:00+08:00');
    for (const qq of ['1', '2', '3']) h.submit(id, qq, '课后日精进\n今天收获很大，继续练习。');
    h.set('2026-11-07T12:00:00+08:00');
    await h.service.tick();
    h.set('2026-11-07T18:00:00+08:00');
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
    expect(h.sendOwner).not.toHaveBeenCalled();
  });
  it('course reminders still work if the teaching website is unavailable', async () => {
    const h = fixture('2026-11-06T22:00:00+08:00');
    h.task('课程日精进', 'course', '2026-11-06');
    vi.mocked(h.source.detail).mockRejectedValue(Error('offline'));
    h.set('2026-11-07T12:00:00+08:00');
    await h.service.tick();
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
    expect(h.source.detail).not.toHaveBeenCalled();
  });
  it('persists jobs and uncertain-send claims across a real SQLite reopen; no replay after expiry', async () => {
    const base = './data/test-reflection';
    mkdirSync(base, { recursive: true });
    const file = path.join(mkdtempSync(path.join(base, 'restart-')), 'test.db');
    const h = fixture(undefined, file);
    h.task();
    h.track();
    h.sendGroup.mockRejectedValue(Error('timeout'));
    h.set('2026-11-05T18:20:00+08:00');
    await h.service.tick();
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
    await h.service.close();
    const secondStore = new TeachingStore(file),
      second = new ReflectionAutomation({ ...h.options, store: secondStore });
    closes.push(async () => {
      await second.close();
      secondStore.close();
    });
    await second.tick();
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
    h.set('2026-11-09T13:00:00+08:00');
    await second.tick();
    expect(h.sendOwner).not.toHaveBeenCalled();
  });
  it('does not replay the noon group reminder at 18:00; only the owner gets the current missing report', async () => {
    const h = fixture('2026-11-06T22:00:00+08:00');
    h.task('课后日精进', 'course', '2026-11-06');
    await h.service.tick();
    h.set('2026-11-07T18:00:00+08:00');
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
    expect(h.sendOwner).toHaveBeenCalledTimes(1);
  });
});
describe('pre-reminder integration', () => {
  it.each([true, false])(
    'the pre-reminder never creates a per-slot follow-up, even with send success=%s',
    async (success) => {
      const h = fixture('2026-11-05T17:24:00+08:00');
      const store = new TeachingStore(':memory:');
      const automation = new TeachingAutomation(config, {
        ...h.options,
        opsStore: h.ops,
        store,
        roster: () => h.ops.students('100'),
        startTimer: false,
      });
      closes.unshift(() => automation.close());
      if (!success) h.sendGroup.mockRejectedValue(Error('unknown'));
      h.set('2026-11-05T17:25:00+08:00');
      await automation.tick();
      expect(store.reflections()).toHaveLength(0);
    },
  );
});
describe('one assessment reflection per class, week and category', () => {
  const weekly = () => fixture('2026-11-05T17:20:00+08:00', ':memory:', true);
  function slot(id: number, cat: string, label: string, booked: string[] = [], day = '2026-11-05') {
    return { id, cat, day, label, booked };
  }
  it('holds the 16:00 weekly group reminder until 16:05 after a 15:55 meeting reminder', async () => {
    const h = fixture('2026-11-05T14:50:00+08:00', ':memory:', true);
    h.slots([slot(1, 'text', '15:00-15:30', ['测试甲', '测试乙'])]);
    h.store.markGroupReminder(Date.parse('2026-11-05T15:55:00+08:00'));
    h.set('2026-11-05T16:00:00+08:00');
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
    expect(h.store.recent()).toHaveLength(0);
    const task = h.ops.tasks('100', 'daily')[0]!;
    h.set('2026-11-05T16:04:30+08:00');
    h.submit(task.id, '1');
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
    h.set('2026-11-05T16:05:00+08:00');
    await h.service.tick();
    await h.service.tick();
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
    expect(
      h.sendGroup.mock.calls[0]![0].filter(
        (segment: unknown) => (segment as { type: string }).type === 'at',
      ),
    ).toEqual([{ type: 'at', data: { qq: '2' } }]);
    expect(h.store.lastGroupReminderAt()).toBe(Date.parse('2026-11-05T16:05:00+08:00'));
  });
  it.each([false, true])(
    'sends one batch at the earliest deadline regardless of roster order (late first: %s)',
    async (lateFirst) => {
      const h = fixture('2026-11-05T14:50:00+08:00', ':memory:', true);
      h.slots([
        slot(1, 'text', '15:00-15:30', [lateFirst ? '测试乙' : '测试甲']),
        slot(2, 'text', '15:15-15:40', [lateFirst ? '测试甲' : '测试乙']),
      ]);
      h.store.markGroupReminder(Date.parse('2026-11-05T21:45:00+08:00'));
      h.set('2026-11-05T21:49:59+08:00');
      await h.service.tick();
      expect(h.sendGroup).not.toHaveBeenCalled();
      expect(h.store.recent()).toHaveLength(0);

      h.set('2026-11-05T21:50:00+08:00');
      await h.service.tick();
      expect(h.sendGroup).toHaveBeenCalledTimes(1);
      expect(
        h.sendGroup.mock.calls[0]![0].filter(
          (segment: unknown) => (segment as { type: string }).type === 'at',
        ),
      ).toEqual([
        { type: 'at', data: { qq: '1' } },
        { type: 'at', data: { qq: '2' } },
      ]);
      expect(h.store.recent()).toEqual([
        expect.objectContaining({ state: 'sent' }),
        expect.objectContaining({ state: 'sent' }),
      ]);

      h.set('2026-11-05T22:00:00+08:00');
      await h.service.tick();
      expect(h.sendGroup).toHaveBeenCalledTimes(1);
    },
  );
  it('does not include a student whose deadline passes during the history check', async () => {
    const h = fixture('2026-11-05T14:50:00+08:00', ':memory:', true);
    h.slots([
      slot(1, 'text', '15:00-15:30', ['测试乙']),
      slot(2, 'text', '15:15-15:40', ['测试甲']),
    ]);
    h.store.markGroupReminder(Date.parse('2026-11-05T21:55:00+08:00'));
    h.set('2026-11-05T21:59:50+08:00');
    h.beforeCheck.mockImplementationOnce(async () => h.set('2026-11-05T22:00:05+08:00'));
    await h.service.tick();
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
    expect(
      h.sendGroup.mock.calls[0]![0].filter(
        (segment: unknown) => (segment as { type: string }).type === 'at',
      ),
    ).toEqual([{ type: 'at', data: { qq: '1' } }]);
    expect(h.store.recent()).toHaveLength(1);
  });
  it.each([
    ['2026-11-05T21:59:00+08:00', 1],
    ['2026-11-05T22:00:00+08:00', 0],
  ])(
    'keeps a weekly group reminder inside the window without replaying an expired one (%s)',
    async (at, sends) => {
      const h = fixture('2026-11-05T14:50:00+08:00', ':memory:', true);
      h.slots([slot(1, 'text', '15:00-15:30', ['测试甲'])]);
      h.store.markGroupReminder(Date.parse('2026-11-05T21:55:00+08:00'));
      h.set(at);
      await h.service.tick();
      expect(h.sendGroup).toHaveBeenCalledTimes(sends);
      h.set('2026-11-05T22:05:00+08:00');
      await h.service.tick();
      expect(h.sendGroup).toHaveBeenCalledTimes(sends);
    },
  );
  it('creates only scheduled whole-class categories before the first booking or a QQ notice', async () => {
    const h = weekly();
    const next = { ...exam, id: 17, start: '2026-11-09', end: '2026-11-15' };
    vi.mocked(h.source.detail).mockResolvedValue({
      exams: [exam, next, { ...exam, id: 18, published: false }],
    });
    vi.mocked(h.source.slots).mockImplementation(async (id) =>
      id === 17
        ? [slot(17, 'text', '18:00-18:10', [], '2026-11-09')]
        : [
            slot(1, 'text', '17:30-17:50'),
            slot(2, 'text', '18:00-18:20'),
            slot(3, 'show', '19:00-19:20'),
            slot(4, 'guide', '20:00-20:20'),
            slot(5, 'meet', '20:30-20:50'),
            slot(6, 'guide', '00:00-00:00'),
          ],
    );
    await h.service.tick();
    await h.service.tick();
    const tasks = h.ops.tasks('100', 'daily');
    expect(tasks.map((t) => t.id).sort()).toEqual([
      'assessment-week:100:16:meeting',
      'assessment-week:100:16:show',
      'assessment-week:100:16:text',
      'assessment-week:100:17:text',
    ]);
    expect(h.ops.summary('assessment-week:100:16:text').active).toBe(3);
    expect(h.store.reflections()).toEqual([]);
    expect(h.sendGroup).not.toHaveBeenCalled();
    expect(h.sendOwner).not.toHaveBeenCalled();
  });
  it('uses captured group submissions, not a teacher notice; rematches a submission received before schedule sync', async () => {
    const h = weekly();
    const target = 'assessment-week:100:16:text';
    const model = {
      notice: vi.fn(async () => ({
        tasks: [
          {
            kind: 'daily',
            title: '第二次文本考核日精进',
            confidence: 0.99,
            reflectionScene: 'text',
          },
        ],
      })),
      submission: vi.fn(async () => ({ isSubmission: true, confidence: 0.99, taskId: target })),
    } as unknown as OpsInterpreter;
    const svc = new ClassOpsService({
      store: h.ops,
      model,
      logger: h.options.logger,
      sendOwner: vi.fn(async () => {}),
    });
    closes.pop();
    closes.push(async () => {
      await h.service.close();
      await svc.close();
      h.store.close();
    });
    h.ops.capture(h.event('第二次文本考核日精进\n今天对照录音纠正了重音，下一次练习弱读。', '1'));
    await svc.drain();
    expect(h.ops.queueInfo('100').failed).toBe(1);
    await h.service.tick();
    h.ops.capture(h.event('第二次文本考核日精进，老师提醒大家写。'));
    await svc.drain();
    expect(h.ops.tasks('100', 'daily').map((t) => t.id)).toEqual([target]);
    expect(h.ops.summary(target).rows.find((r) => r.qqId === '1')?.completed).toBe(true);
  });
  it('reschedules changed bookings, reports once, and keeps closed daily work until graduation', async () => {
    const h = weekly();
    h.slots([
      slot(1, 'text', '17:30-17:50', ['测试甲']),
      slot(2, 'text', '19:00-19:20', ['测试乙']),
    ]);
    await h.service.tick();
    const id = h.ops.tasks('100', 'daily')[0]!.id;
    h.set('2026-11-05T18:20:00+08:00');
    h.submit(id, '1');
    h.slots([
      slot(1, 'text', '17:30-17:50', ['测试甲']),
      slot(2, 'text', '20:00-20:20', ['测试乙']),
    ]);
    await h.service.tick();
    h.set('2026-11-05T19:50:00+08:00');
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
    h.set('2026-11-05T20:50:00+08:00');
    await h.service.tick();
    await h.service.tick();
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(h.sendGroup.mock.calls)).toContain('"qq":"2"');
    expect(JSON.stringify(h.sendGroup.mock.calls)).not.toMatch(/"qq":"[13]"|成长后台/u);
    h.set('2026-11-06T12:00:00+08:00');
    await h.service.tick();
    await h.service.tick();
    expect(h.sendOwner).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(h.sendOwner.mock.calls)).toContain('考完后群里未收到：测试乙');
    expect(JSON.stringify(h.sendOwner.mock.calls)).toContain('未算作欠交：测试丙');
    expect(h.ops.task(id)?.status).toBe('closed');
    h.set('2026-11-13T11:59:59+08:00');
    await h.service.tick();
    expect(h.ops.task(id)).toBeDefined();
    h.set('2026-11-13T12:00:00+08:00');
    await h.service.tick();
    expect(h.ops.task(id)?.status).toBe('closed');
    expect(h.ops.summary(id).completed).toBe(1);
  });
  it('does not mistake an incomplete QQ history for a missing reflection', async () => {
    const h = weekly();
    h.beforeCheck.mockRejectedValue(Error('partial'));
    await h.service.tick();
    h.set('2026-11-05T18:20:00+08:00');
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
    h.set('2026-11-06T12:00:00+08:00');
    await h.service.tick();
    expect(h.sendOwner).not.toHaveBeenCalled();
    expect(h.store.get('reflectionLastHold')).toMatchObject({
      reason: expect.stringContaining('未完整核对'),
    });
  });
});
