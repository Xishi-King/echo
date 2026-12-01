import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { ClassOpsStore, type OpsStudent } from '../src/class-ops/store.js';
import { classOpsConfigSchema } from '../src/class-ops/config.js';
import {
  practiceReport,
  practiceSync,
  reminders,
  reminderText,
  type PracticeReport,
} from '../src/class-ops/teaching-policy.js';
import { TeachingStore } from '../src/class-ops/teaching-store.js';
import { readTeachingConfigs, TeachingAutomation } from '../src/class-ops/teaching-automation.js';
import type { TeachingSource, TeachingSiteConfig } from '../src/class-ops/teaching-site-client.js';
const roster: OpsStudent[] = [
  { groupId: '100', qqId: '1', name: '测试甲', displayName: '甲', active: 1 },
  { groupId: '100', qqId: '2', name: '测试乙', displayName: '乙', active: 1 },
  { groupId: '100', qqId: '3', name: '测试丙', displayName: '丙', active: 1 },
];
const config: TeachingSiteConfig = {
  enabled: true,
  baseUrl: 'http://example.invalid/',
  classId: 13,
  classCode: 'M1-9001',
  groupId: '100',
  ownerQq: '800',
  pythonPath: 'not-used',
  credentialScript: 'not-used',
  artifactNode: 'not-used',
  renderer: 'not-used',
  reportDirectory: './data/test-render',
  databasePath: ':memory:',
};
const closes: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0)) await close();
});
function primaryRecipientConfig(ownerName?: unknown, staffQq = '800') {
  const dir = mkdtempSync(path.join(tmpdir(), 'echo-recipient-name-'));
  const integration = path.join(dir, 'integration.json');
  closes.push(() => {
    rmSync(integration, { force: true });
    rmdirSync(dir);
  });
  const content = JSON.stringify({ ...config, ownerName });
  writeFileSync(integration, content, 'utf8');
  const ops = classOpsConfigSchema.parse({
    enabled: true,
    ownerQq: config.ownerQq,
    groups: [
      {
        id: config.groupId,
        name: '测试班',
        classCode: config.classCode,
        staff: [{ qqId: staffQq, name: 'King', role: '班级助教' }],
        roster: [],
      },
    ],
    integrations: {
      appPractice: { enabled: false, times: [], timezone: 'Asia/Shanghai', reason: 'test' },
      assessmentReminders: { enabled: false, leadMinutes: 5, reason: 'test' },
    },
  });
  const originalOps = structuredClone(ops);
  const loaded = readTeachingConfigs(integration, ops)[0]!;
  expect(ops).toEqual(originalOps);
  expect(readFileSync(integration, 'utf8')).toBe(content);
  expect(loaded.ownerQq).toBe(config.ownerQq);
  return loaded;
}
describe('primary teaching recipient name', () => {
  it.each([undefined, null, '', '   '])(
    'resolves a missing name (%s) from the exact QQ-bound staff, not their role',
    (ownerName) => {
      expect(primaryRecipientConfig(ownerName).ownerName).toBe('King');
    },
  );
  it('preserves an explicitly configured recipient name', () => {
    expect(primaryRecipientConfig('King老师').ownerName).toBe('King老师');
  });
  it('does not borrow a name from a different QQ identity', () => {
    expect(primaryRecipientConfig(undefined, '801').ownerName).toBeUndefined();
  });
});
it.each([
  ['文本课老师兼表演课老师', undefined, true],
  ['文本课老师', undefined, false],
  ['表演课老师', undefined, false],
  ['表演课老师', true, true],
  ['表演课老师', 'true', false],
  ['文本课老师', true, false],
  ['文本课老师兼表演课老师', true, false],
] as const)(
  'validates a single additional-class teacher with role %s and outside flag %s',
  (role, outside, accepted) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'echo-teaching-roles-'));
    const integration = path.join(dir, 'integration.json');
    closes.push(() => {
      rmSync(integration, { force: true });
      rmdirSync(dir);
    });
    const another = { classId: 74, classCode: 'M1-2099', groupId: '101' };
    writeFileSync(
      integration,
      JSON.stringify({
        ...config,
        additionalClasses: [{ ...another, textTeacherOutsideGroup: outside }],
      }),
      'utf8',
    );
    const ops = classOpsConfigSchema.parse({
      enabled: true,
      ownerQq: '800',
      groups: [
        { id: '100', name: '测试班甲', classCode: config.classCode, staff: [], roster: [] },
        {
          id: '101',
          name: '测试班乙',
          classCode: another.classCode,
          managerQq: '802',
          staff: [
            { qqId: '801', name: '兼课测试', role },
            { qqId: '802', name: '助教测试', role: '班级助教' },
          ],
          roster: [],
        },
      ],
      integrations: {
        appPractice: { enabled: false, times: [], timezone: 'Asia/Shanghai', reason: '' },
        assessmentReminders: { enabled: false, leadMinutes: 5, reason: '' },
      },
    });
    const read = () => readTeachingConfigs(integration, ops);
    if (accepted) {
      expect(read()[1]).toMatchObject({
        ...another,
        ownerQq: '802',
        staffNames: ['兼课测试老师', '助教测试助教'],
      });
    } else {
      expect(read).toThrow('新增教学班级');
    }
  },
);
function practice(day = '2026-11-04', snap = 'live') {
  return {
    ok: true,
    day,
    snap,
    students: [
      { name: '测试甲', st: 'pass', practice_min: 70, record_cnt: 260, valid_rate: 75 },
      { name: '测试乙', st: 'fail', practice_min: 1000, record_cnt: 259, valid_rate: 99 },
      { name: '测试丙', st: 'nodata', practice_min: null, record_cnt: null, valid_rate: null },
      { name: '不在名单的人', st: 'pass', practice_min: 9999, record_cnt: 9999, valid_rate: 100 },
    ],
  };
}
function rosterWarning(overrides: Record<string, unknown> = {}) {
  return {
    day: '2026-11-04',
    snap: 'live',
    status: 'warn',
    at: '2026-11-04 14:00',
    msg: '',
    n_rows: 4,
    n_added: 1,
    n_updated: 2,
    n_unmatched: 1,
    unmatched: [{ name: '不在名单的人' }],
    ...overrides,
  };
}
function slot(extra: Record<string, unknown> = {}) {
  return {
    id: 10,
    cat: 'text',
    day: '2026-11-04',
    label: '21:20-21:40',
    booked: ['测试甲'],
    staff_name: '测试老师',
    place_kind: '腾讯会议',
    place_account: '123-456-789',
    place_secret: '',
    ...extra,
  };
}
it('uses class-specific rules and annotates only a confirmed duplicate while it persists', () => {
  const binding = { name: '测试甲', boundUid: '20747', unmatchedUid: '20744' };
  const day = '2026-11-04';
  const warning = rosterWarning({ unmatched: [{ name: '测试甲', uid: 20744 }] });
  expect(() => practiceSync({ rows: [warning] }, roster, day, false)).toThrow('花名册');
  const sync = practiceSync({ rows: [warning] }, roster, day, false, binding);
  expect(sync.approvedBinding).toEqual(binding);
  const input = practice();
  const data = {
    ...input,
    rule: { min_practice: 40, min_record: 260, min_valid: 70, from_day: day },
    students: input.students.map((row) =>
      row.name === binding.name ? { ...row, uid: 20747 } : row,
    ),
  };
  const context = { day, slot: '14:00', final: false, asOf: sync.at };
  const checked = practiceReport(data, roster, context, {
    useWebsiteRule: true,
    approvedBinding: sync.approvedBinding,
  });
  expect(checked.thresholds).toEqual({ minutes: 40, recordings: 260, validRate: 70 });
  expect(checked.note).toContain(binding.name);
  expect(() => practiceReport(input, roster, context, { approvedBinding: binding })).toThrow(
    '绑定账号',
  );
  const normal = practiceSync(
    { rows: [{ ...warning, status: 'ok' }] },
    roster,
    day,
    false,
    binding,
  );
  expect(
    practiceReport(data, roster, context, {
      useWebsiteRule: true,
      approvedBinding: normal.approvedBinding,
    }).note,
  ).toBeUndefined();
});
function harness(
  start = '2026-11-04T21:14:59+08:00',
  opsStore?: ClassOpsStore,
  teachingConfig: TeachingSiteConfig = config,
) {
  let clock = Date.parse(start);
  let currentSlots: unknown[] = [slot()];
  const store = new TeachingStore(':memory:');
  const source = {
    detail: vi.fn<TeachingSource['detail']>(async () => ({
      class: { id: 13, name: '测试M1-9001' },
      exams: [{ id: 16, start: '2026-11-04', end: '2026-11-08', published: true }],
    })),
    slots: vi.fn<TeachingSource['slots']>(async () => currentSlots),
    groups: vi.fn(async () => ({
      groups: [{ name: '1组', members: [{ name: '测试甲' }, { name: '测试乙' }] }],
    })),
    practice: vi.fn<TeachingSource['practice']>(async (day, final) =>
      practice(day, final ? 'final' : 'live'),
    ),
    syncState: vi.fn<TeachingSource['syncState']>(async () => ({
      rows: [
        {
          day: new Date(clock + 8 * 3600000).toISOString().slice(0, 10),
          snap: 'live',
          status: 'ok',
          at: new Date(clock + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' '),
        },
      ],
    })),
    pull: vi.fn<TeachingSource['pull']>(async () => {}),
  } satisfies TeachingSource;
  const sendGroup = vi.fn(async (_segments: unknown[]) => {}),
    sendOwner = vi.fn(async (_segments: unknown[]): Promise<void | readonly string[]> => {}),
    onFinalReportDelivered = vi.fn(),
    render = vi.fn(async (_report: PracticeReport) => ({
      png: 'D:/test.png',
      xlsx: 'D:/test.xlsx',
    }));
  const service = new TeachingAutomation(teachingConfig, {
    store,
    opsStore,
    source,
    roster: () => roster,
    logger: Fastify({ logger: false }).log,
    sendGroup,
    sendOwner,
    onFinalReportDelivered,
    render,
    online: async () => true,
    now: () => clock,
    startTimer: false,
  });
  closes.push(() => service.close());
  return {
    service,
    store,
    source,
    sendGroup,
    sendOwner,
    onFinalReportDelivered,
    render,
    set: (at: string) => {
      clock = Date.parse(at);
    },
    slots: (rows: unknown[]) => {
      currentSlots = rows;
    },
  };
}
function meetingOps() {
  const ops = new ClassOpsStore(
    ':memory:',
    classOpsConfigSchema.parse({
      enabled: true,
      ownerQq: '800',
      groups: [
        {
          id: '100',
          name: '测试班',
          classCode: 'M1-9001',
          staff: [{ qqId: '900', name: '测试老师', role: '教师' }],
          roster: roster.map(({ qqId, name }) => ({ qqId, name })),
        },
      ],
      integrations: {
        appPractice: { enabled: false, times: [], timezone: 'Asia/Shanghai', reason: 'test' },
        assessmentReminders: { enabled: false, leadMinutes: 5, reason: 'test' },
      },
    }),
  );
  closes.push(() => ops.close());
  return {
    ops,
    notice: (text: string, at = '21:10', id = '11', userId = '900') =>
      ops.capture({
        groupId: '100',
        messageId: id,
        userId,
        text,
        atAll: false,
        sentAt: new Date('2026-11-04T' + at + ':00+08:00').toISOString(),
      }),
  };
}
describe('practice report policy', () => {
  it('manual refresh checks the latest sync, reads data, and renders only the requested student', async () => {
    const h = harness();
    const result = await h.service.practiceData({
      day: '2026-11-04',
      refresh: true,
      image: true,
      studentIds: [roster[0]!.qqId],
    });
    expect(h.source.pull).toHaveBeenCalledWith('2026-11-04');
    expect(h.source.syncState.mock.invocationCallOrder[0]).toBeGreaterThan(
      h.source.pull.mock.invocationCallOrder[0]!,
    );
    expect(h.source.practice).toHaveBeenCalledWith('2026-11-04', false);
    expect(result.png).toBe('D:/test.png');
    expect(h.render.mock.calls[0]?.[0].rows.map((row) => row.qqId)).toEqual([roster[0]!.qqId]);
    expect(h.sendGroup).not.toHaveBeenCalled();
  });

  it('does not present old snapshot data as refreshed and reports the stage of website failures', async () => {
    const h = harness();
    h.source.syncState.mockResolvedValue({
      rows: [{ day: '2026-11-04', snap: 'live', status: 'ok', at: '2026-11-04 20:00' }],
    });
    await expect(
      h.service.practiceData({ day: '2026-11-04', refresh: true, image: true }),
    ).rejects.toThrow('不使用旧快照');
    expect(h.render).not.toHaveBeenCalled();
    h.source.detail.mockRejectedValueOnce(new TypeError('private response body'));
    await h.service.tick();
    expect(h.store.get('lastError')).toMatchObject({
      message: '读取教学网站班级与考核列表：网络连接或响应读取失败',
    });
    expect(JSON.stringify(h.sendOwner.mock.calls)).not.toContain('private response body');
  });
  it('holds reports when server conclusions or states disagree instead of publishing misleading zero results', () => {
    const context = { day: '2026-11-04', slot: '14:00', final: false, asOf: 'x' };
    const p = practice();
    p.students[0]!.st = 'fail';
    expect(() => practiceReport(p, roster, context)).toThrow('不一致');
    const empty = { ...practice(), students: [] };
    expect(() => practiceReport(empty, roster, context)).toThrow('全班');
  });
  it('uses the exact 70/260/75 inclusive thresholds, excludes outsiders, and retains no-data separately from zero', () => {
    const report = practiceReport(practice(), roster, {
      day: '2026-11-04',
      slot: '14:00',
      final: false,
      asOf: '2026-11-04 14:00',
    });
    expect(report.rows).toHaveLength(3);
    expect(report.counts).toEqual({ pass: 1, fail: 1, nodata: 1 });
    expect(report.rows[0]?.name).toBe('测试甲');
    expect(report.rows[1]?.status).toBe('fail');
    expect(report.rows[2]?.minutes).toBeNull();
    expect(report.rankings.minutes).toEqual([]);
  });
  it('final top places exclude an individually first-place student with any failed metric', () => {
    const report = practiceReport({ ...practice(), snap: 'final' }, roster, {
      day: '2026-11-04',
      slot: '00:01',
      final: true,
      asOf: '2026-11-05 00:01',
    });
    expect(report.rankings.minutes).toEqual(['1']);
    expect(report.rankings.recordings).toEqual(['1']);
    expect(report.rankings.validRate).toEqual(['1']);
  });
  it('rejects mismatched dates, snapshots and ambiguous student names', () => {
    const ctx = { day: '2026-11-04', slot: '14:00', final: false, asOf: 'x' };
    expect(() => practiceReport(practice('2026-11-03'), roster, ctx)).toThrow('日期');
    expect(() => practiceReport(practice('2026-11-04', 'final'), roster, ctx)).toThrow('快照');
    const p = practice();
    p.students.push(p.students[0]!);
    expect(() => practiceReport(p, roster, ctx)).toThrow('不唯一');
  });
  it('does not turn empty/invalid metrics into zero or success', () => {
    const p = practice();
    p.students[0]!.valid_rate = 101;
    expect(() =>
      practiceReport(p, roster, { day: p.day, slot: '14:00', final: false, asOf: 'x' }),
    ).toThrow('百分数');
  });
});
describe('appointment policy', () => {
  it('maps show groups to individual roster QQ identities, including a 第 prefix', () => {
    const result = reminders(
      [slot({ cat: 'show', booked: ['第1组'] })],
      { groups: [{ name: '1组', members: [{ name: '测试甲' }, { name: '测试乙' }] }] },
      roster,
    );
    expect(result.issues).toEqual([]);
    expect(result.items[0]?.recipientIds).toEqual(['1', '2']);
    expect(result.items[0]!.startAt - result.items[0]!.dueAt).toBe(300000);
  });
  it('stops on unknown names and inactive students instead of guessing', () => {
    expect(reminders([slot({ booked: ['陌生人'] })], { groups: [] }, roster).items).toHaveLength(0);
    expect(
      reminders(
        [slot()],
        { groups: [] },
        roster.map((s) => ({ ...s, active: 0 })),
      ).items,
    ).toHaveLength(0);
  });
  it('keeps verified recipients in order while skipping unknown, inactive, ambiguous and unbound students', () => {
    const people = [
      ...roster,
      { ...roster[0]!, qqId: 'site:44', name: '未绑定' },
      { ...roster[0]!, qqId: '4', name: '已停用', active: 0 },
      { ...roster[0]!, qqId: '8', name: '同名' },
      { ...roster[0]!, qqId: '9', name: '同名', active: 0 },
    ];
    const slots = [slot({ booked: ['测试乙', '未绑定', '未知', '已停用', '同名', '测试甲'] })];
    const result = reminders(slots, undefined, people);
    expect(result.items[0]?.recipientIds).toEqual(['2', '1']);
    expect(result.items[0]?.recipientNames).toEqual(['测试乙', '测试甲']);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        '预约学生尚未核实QQ群账号',
        '预约学生不在授权花名册中',
        '预约学生在花名册中有重名',
      ]),
    );
    expect(result.details.some((detail) => detail.name === '已停用')).toBe(false);
    expect(reminders([slot()], undefined, people).items[0]?.studentKey[0]).toBe(
      result.items[0]?.studentKey[1],
    );
    expect(reminders(slots, undefined, people, false).items).toHaveLength(0);
  });
  it('matches task-suffixed show groups and members without changing roster names', () => {
    const result = reminders(
      [slot({ cat: 'show', booked: ['第1组《周总结》'] })],
      {
        groups: [
          {
            name: '1组',
            members: [{ name: '测试甲《周总结》' }, { name: '测试乙（L4 周末怎么约）' }],
          },
        ],
      },
      roster,
    );
    expect(result.issues).toEqual([]);
    expect(result.items[0]?.recipientIds).toEqual(['1', '2']);
    expect(result.items[0]?.recipientNames).toEqual(['测试甲', '测试乙']);
    expect(result.issues.join('|')).not.toContain('测试');
    expect(result.issues.join('|')).not.toContain('《');
  });
  it('matches ordinary and task-suffixed individual bookings against the same roster name', () => {
    const ordinary = reminders([slot({ booked: ['测试甲'] })], undefined, roster);
    const suffixed = reminders([slot({ booked: ['测试甲《周总结》'] })], undefined, roster);
    expect(ordinary.items[0]?.recipientIds).toEqual(['1']);
    expect(ordinary.items[0]?.recipientNames).toEqual(['测试甲']);
    expect(suffixed.items[0]?.recipientIds).toEqual(['1']);
    expect(suffixed.items[0]?.recipientNames).toEqual(['测试甲']);
    expect(suffixed.issues).toEqual([]);
  });
  it('does not guess when normalization leaves an ambiguous roster name and keeps names out of issues', () => {
    const people = [
      ...roster,
      { ...roster[0]!, qqId: '8', name: '同名' },
      { ...roster[0]!, qqId: '9', name: '同名' },
    ];
    const result = reminders([slot({ booked: ['同名《周总结》'] })], undefined, people);
    expect(result.items).toHaveLength(0);
    expect(result.issues).toContain('预约学生在花名册中有重名');
    expect(result.issues.join('|')).not.toContain('同名');
    expect(result.issues.join('|')).not.toContain('《');
  });
  it('keeps verified recipients when another normalized booking is unbound and logs no names', () => {
    const people = [...roster, { ...roster[0]!, qqId: 'site:44', name: '未绑定' }];
    const result = reminders(
      [slot({ booked: ['未绑定《周总结》', '测试甲《L4 周末怎么约》'] })],
      undefined,
      people,
    );
    expect(result.items[0]?.recipientIds).toEqual(['1']);
    expect(result.items[0]?.recipientNames).toEqual(['测试甲']);
    expect(result.issues).toContain('预约学生尚未核实QQ群账号');
    expect(result.issues.join('|')).not.toContain('未绑定');
    expect(result.issues.join('|')).not.toContain('测试甲');
    expect(result.issues.join('|')).not.toContain('《');
  });
  it('skips missing and duplicate show groups without silencing an independently verified group', () => {
    const slots = [slot({ cat: 'show', booked: ['未建组', '第1组', '重名组'] })];
    const groups = {
      groups: [
        { name: '重名组', members: [{ name: '测试乙' }] },
        { name: '重名组', members: [{ name: '测试甲' }] },
        { name: '1组', members: [{ name: '测试甲' }] },
      ],
    };
    expect(reminders(slots, groups, roster)).toMatchObject({
      items: [{ recipientIds: ['1'] }],
      issues: ['预约分组未找到', '预约分组存在重名'],
    });
    expect(reminders(slots, groups, roster, false).items).toHaveLength(0);
  });
  it.each([
    [
      { staff_name: '', place_account: '', place_secret: '不要单独发' },
      '联系老师或助教确认',
      '密码',
    ],
    [{ staff_name: '测试老师', place_account: '待定' }, '向测试老师或助教确认', '腾讯会议'],
    [{ staff_name: '—', place_account: '123-456-789' }, '123-456-789', '找老师'],
    [
      { staff_name: '测试老师', place_account: '123-456-789', place_secret: '1234' },
      '密码：1234',
      '老师老师',
    ],
  ])(
    'includes whatever verified meeting details exist without blocking a booking (%j)',
    (fields, expected, forbidden) => {
      const result = reminders([slot(fields)], undefined, roster);
      expect(result.issues).toEqual([]);
      expect(result.items[0]?.recipientIds).toEqual(['1']);
      const text = reminderText(result.items[0]!);
      expect(text).toContain('21:20 的文本考核快开始啦');
      expect(text).toContain(expected);
      expect(text).not.toContain(forbidden);
    },
  );
  it('end-time-only edits do not create a duplicate per-student reminder identity', () => {
    const a = reminders([slot()], { groups: [] }, roster).items[0]!;
    const b = reminders([slot({ label: '21:20-21:50' })], { groups: [] }, roster).items[0]!;
    expect(a.studentKey).toEqual(b.studentKey);
    expect(reminderText(a)).toContain('腾讯会议');
    expect(reminderText(a)).not.toContain('密码');
  });
  it('formats legacy platform prefixes with a single colon', () => {
    const meeting = reminders([slot({ place_kind: '#腾讯会议：: ' })], undefined, roster).items[0]!;
    expect(reminderText(meeting)).toContain('#腾讯会议：123-456-789');
    expect(reminderText(meeting)).not.toContain('：：');
  });
});
describe('teaching scheduler safety', () => {
  it('reminds the confirmed student once and retains unmatched incidents without unsolicited alerts', async () => {
    const h = harness();
    h.slots([slot({ booked: ['测试甲', '未匹配学生'] })]);
    h.set('2026-11-04T21:15:00+08:00');
    await h.service.tick();
    h.set('2026-11-04T21:15:30+08:00');
    await h.service.tick();
    h.set('2026-11-04T21:32:00+08:00');
    h.slots([slot({ label: '22:45-23:05', booked: ['测试甲', '另一位未匹配学生'] })]);
    await h.service.tick();
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
    expect(h.sendGroup.mock.calls[0]?.[0][0]).toEqual({ type: 'at', data: { qq: '1' } });
    expect(h.sendOwner).not.toHaveBeenCalled();
    expect(h.store.get('appointmentIssue')).toMatchObject({
      checks: 3,
      reasons: ['预约学生不在授权花名册中'],
    });
    h.source.slots.mockRejectedValueOnce(new Error('offline'));
    await h.service.tick();
    expect(h.store.get('appointmentIssue')).not.toHaveProperty('resolvedAt');
    h.slots([]);
    await h.service.tick();
    expect(h.store.get('appointmentIssue')).toHaveProperty('resolvedAt');
    expect(h.sendOwner).not.toHaveBeenCalled();
    h.slots([slot({ label: '22:45-23:05', booked: ['测试甲', '未匹配学生'] })]);
    await h.service.tick();
    expect(h.sendOwner).not.toHaveBeenCalled();
    expect(h.store.get('appointmentIssue')).toMatchObject({ checks: 1 });
  });
  it('only removes the canceled recipient when the pre-send booking changes', async () => {
    const h = harness();
    h.source.slots
      .mockResolvedValueOnce([slot({ booked: ['测试乙', '测试甲'] })])
      .mockResolvedValueOnce([slot({ booked: ['测试甲'] })]);
    h.slots([slot({ booked: ['测试甲'] })]);
    h.set('2026-11-04T21:15:00+08:00');
    await h.service.tick();
    await h.service.tick();
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
    expect(h.sendGroup.mock.calls[0]?.[0]).toEqual([
      { type: 'at', data: { qq: '1' } },
      expect.objectContaining({ type: 'text' }),
    ]);
    expect(h.store.recent()).toEqual([
      expect.objectContaining({
        summary: expect.stringContaining('测试甲') as unknown,
      }),
    ]);
    expect(JSON.stringify(h.store.recent())).not.toContain('测试乙');
  });
  it('sends the verified individual reminder without teacher or room, even if show grouping is unavailable', async () => {
    const h = harness();
    h.slots([
      slot({ staff_name: null, place_account: null }),
      slot({ id: 11, cat: 'show', booked: ['1组'] }),
    ]);
    vi.mocked(h.source.groups).mockRejectedValue(
      new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }),
    );
    h.set('2026-11-04T21:15:00+08:00');
    await h.service.tick();
    await h.service.tick();
    expect(h.sendGroup).toHaveBeenCalledExactlyOnceWith([
      { type: 'at', data: { qq: '1' } },
      {
        type: 'text',
        data: { text: ' 21:20 的文本考核快开始啦，记得提前准备，具体安排可以联系老师或助教确认。' },
      },
    ]);
    expect(h.sendOwner).not.toHaveBeenCalled();
    expect(JSON.stringify(h.store.get('lastError'))).toContain('连接中途断开');
  });
  it('does not query show groups or report a missing teacher/room for an individual booking', async () => {
    const h = harness();
    h.slots([slot({ staff_name: '', place_account: '' })]);
    h.set('2026-11-04T21:15:00+08:00');
    await h.service.tick();
    expect(h.source.groups).not.toHaveBeenCalled();
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
    expect(h.sendOwner).not.toHaveBeenCalled();
  });
  it('keeps ordinary website room details when there is no applicable staff update', async () => {
    const events = meetingOps();
    const h = harness(undefined, events.ops);
    events.notice('21:40 改用 Zoom：987654321');
    events.notice('21:20 改用 Zoom：987654321', '21:13', '12', '2');
    h.slots([slot({ place_account: '123456789', place_secret: '9999' })]);
    h.set('2026-11-04T21:15:00+08:00');
    await h.service.tick();
    const sent = JSON.stringify(h.sendGroup.mock.calls);
    expect(sent).toContain('腾讯会议：123456789');
    expect(sent).toContain('密码：9999');
    expect(sent).not.toContain('987654321');
  });
  it.each([
    ['21:20 改用 Zoom：987 654 321，密码 Ab12', '21:10 发的通知为准：Zoom 987654321，密码 Ab12'],
    ['21:20 改用 Zoom：987654321 或 222333444，密码 Ab12', '最近一条通知为准'],
  ])(
    'uses the latest in-scope staff notice without including website credentials',
    async (text, expected) => {
      const events = meetingOps();
      const h = harness(undefined, events.ops);
      events.notice(text);
      h.slots([slot({ place_account: '123456789', place_secret: '9999' })]);
      h.set('2026-11-04T21:15:00+08:00');
      await h.service.tick();
      const sent = JSON.stringify(h.sendGroup.mock.calls);
      expect(sent).toContain('测试老师');
      expect(sent).toContain(expected);
      expect(sent).not.toMatch(/123456789|9999|222333444/);
      if (expected.startsWith('最近')) expect(sent).not.toMatch(/987654321|Ab12/);
      expect(JSON.stringify(h.store.recent())).not.toMatch(/123456789|9999|987654321|Ab12/);
    },
  );
  it.each(['21:20 的文本考核取消', '21:20 的文本考核改到晚上十点'])(
    'does not send a countdown for a clearly cancelled or moved appointment: %s',
    async (text) => {
      const events = meetingOps();
      const h = harness(undefined, events.ops);
      events.notice(text);
      h.set('2026-11-04T21:15:00+08:00');
      await h.service.tick();
      expect(h.sendGroup).not.toHaveBeenCalled();
      expect(h.store.recent()).toHaveLength(0);
    },
  );
  it('keeps the reminder once the website confirms the same-day new time', async () => {
    const events = meetingOps();
    const h = harness(undefined, events.ops);
    events.notice('今天我的文本考核改到晚上十点');
    h.slots([slot({ label: '22:00-22:20' })]);
    h.set('2026-11-04T21:55:00+08:00');
    await h.service.tick();
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(h.sendGroup.mock.calls)).toContain('22:00 的文本考核快开始啦');
  });
  it('uses all published exams in the class when matching a teacher’s time-scoped change', async () => {
    const events = meetingOps();
    const h = harness(undefined, events.ops);
    events.notice('21:20 改用 Zoom：987654321');
    h.source.detail.mockResolvedValue({
      exams: [16, 17].map((id) => ({
        id,
        start: '2026-11-04',
        end: '2026-11-04',
        published: true,
      })),
    });
    h.source.slots.mockImplementation(async (id) =>
      id === 16
        ? [slot()]
        : [slot({ staff_name: '测试乙老师', booked: ['测试乙'], place_account: '333444555' })],
    );
    h.set('2026-11-04T21:15:00+08:00');
    await h.service.tick();
    const sent = h.sendGroup.mock.calls.map(([segments]) => JSON.stringify(segments));
    expect(sent).toHaveLength(2);
    expect(sent[0]).toContain('Zoom 987654321');
    expect(sent[1]).toContain('333444555');
    expect(sent[1]).not.toContain('987654321');
  });
  it.each([
    ['下午的会都取消', '900', false],
    ['今天下午全部取消', '800', true],
    ['今天下午所有课取消', '800', true],
    ['今天下午的课全部取消', '800', true],
    ['今天下午全部取消，收到请回复', '800', true],
    ['今天下午的课全部都取消', '800', true],
    ['今天下午的课全取消', '800', true],
    ['今天下午的课不上了', '800', true],
    ['今天下午停课', '800', true],
  ])(
    'suppresses both afternoon appointments across two exams for %s',
    async (text, userId, differentTeacher) => {
      const events = meetingOps();
      const h = harness('2026-11-04T14:00:00+08:00', events.ops);
      events.notice(text, '15:00', '11', userId);
      h.source.detail.mockResolvedValue({
        exams: [16, 17].map((id) => ({
          id,
          start: '2026-11-04',
          end: '2026-11-04',
          published: true,
        })),
      });
      h.source.slots.mockImplementation(async (id) =>
        id === 16
          ? [slot({ label: '16:00-16:20' })]
          : [
              slot({
                label: '17:00-17:20',
                booked: ['测试乙'],
                ...(differentTeacher ? { staff_name: '测试乙老师' } : {}),
              }),
            ],
      );
      h.set('2026-11-04T15:55:00+08:00');
      await h.service.tick();
      h.set('2026-11-04T16:55:00+08:00');
      await h.service.tick();
      expect(h.sendGroup).not.toHaveBeenCalled();
      expect(h.store.recent()).toHaveLength(0);
    },
  );
  it.each([
    '今天下午的课全部取消',
    '今天下午的课不上了',
    '今天下午的课停课',
    '下午的课取消，改到明天',
    '下午的课取消，改到后天',
    '今天下午的课改到明天',
  ])(
    'does not suppress another teacher’s reminder for a teacher’s announcement: %s',
    async (text) => {
      const events = meetingOps();
      const h = harness('2026-11-04T14:00:00+08:00', events.ops);
      events.notice(text, '15:00');
      h.slots([
        slot({ id: 1, label: '16:00-16:20' }),
        slot({ id: 2, label: '17:00-17:20' }),
        slot({ id: 3, label: '16:00-16:20', staff_name: '测试乙老师', booked: ['测试乙'] }),
      ]);
      h.set('2026-11-04T15:55:00+08:00');
      await h.service.tick();
      h.set('2026-11-04T16:55:00+08:00');
      await h.service.tick();
      expect(h.sendGroup).toHaveBeenCalledTimes(1);
      expect(h.sendGroup.mock.calls[0]?.[0]).toEqual(
        expect.arrayContaining([{ type: 'at', data: { qq: '2' } }]),
      );
      expect(JSON.stringify(h.sendGroup.mock.calls[0])).toContain('测试乙老师');
    },
  );
  it.each([
    ['今天下午的课取消，改到明天', '2026-11-05'],
    ['今天下午的课取消，改到后天', '2026-11-06'],
    ['今天下午的课改到明天', '2026-11-05'],
  ])(
    'requires a fresh confirmed website booking after a multi-teacher owner notice: %s',
    async (text, day) => {
      const events = meetingOps();
      const h = harness('2026-11-04T14:00:00+08:00', events.ops);
      events.notice(text, '15:50', '11', '800');
      h.slots([
        slot({ id: 1, label: '16:00-16:20' }),
        slot({ id: 2, label: '17:00-17:20', staff_name: '测试乙老师', booked: ['测试乙'] }),
      ]);
      h.set('2026-11-04T15:55:00+08:00');
      await h.service.tick();
      expect(h.sendGroup).not.toHaveBeenCalled();
      h.set('2026-11-04T16:55:00+08:00');
      await h.service.tick();
      expect(h.sendGroup).not.toHaveBeenCalled();
      h.slots([]);
      h.set(day + 'T14:55:00+08:00');
      await h.service.tick();
      expect(h.sendGroup).not.toHaveBeenCalled();
      h.slots([slot({ day, label: '15:00-15:20' })]);
      h.set(day + 'T14:55:05+08:00');
      await h.service.tick();
      expect(h.sendGroup).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(h.sendGroup.mock.calls[0])).toContain('15:00 的文本考核快开始啦');
    },
  );
  it.each([
    ['下午的会取消一场', '900', 2],
    ['课取消一场', '900', 2],
    ['今天下午的课取消一场', '900', 2],
    ['今天下午的课时间有调整', '900', 2],
    ['今天下午的课取消一场', '800', 3],
  ] as const)(
    'sends scoped neutral reminders for an unspecified single cancellation: %s (%s)',
    async (text, author, expected) => {
      const events = meetingOps();
      const h = harness('2026-11-04T14:00:00+08:00', events.ops);
      events.notice(text, '15:00', '11', author);
      h.slots([
        slot({ id: 1, label: '16:00-16:20', place_account: '123456789', place_secret: '9999' }),
        slot({ id: 2, label: '17:00-17:20' }),
        slot({ id: 3, label: '16:00-16:20', staff_name: '测试乙老师', booked: ['测试乙'] }),
      ]);
      h.set('2026-11-04T15:55:00+08:00');
      await h.service.tick();
      h.set('2026-11-04T16:55:00+08:00');
      await h.service.tick();
      const sent = h.sendGroup.mock.calls.map((call) => JSON.stringify(call));
      expect(sent).toHaveLength(3);
      const neutral = sent.filter((message) => message.includes('可能有调整'));
      expect(neutral).toHaveLength(expected);
      for (const message of neutral) {
        expect(message).not.toMatch(/快开始啦|16:00|17:00|123456789|9999/);
        const parsed = JSON.parse(message) as unknown[][];
        expect(parsed[0]?.[0]).toEqual({ type: 'reply', data: { id: '11' } });
      }
      if (author !== '800')
        expect(sent.find((message) => message.includes('测试乙老师'))).toContain(
          '16:00 的文本考核快开始啦',
        );
    },
  );
  it.each([
    ['21:20 改用 Zoom：987654321，密码 Ab12', '123456789', 'Zoom 987654321', 'Ab12'],
    ['21:20 腾讯会议：123456789，密码 Ab12', '123456789', '腾讯会议：123456789', '8888'],
    ['21:20 密码改成Ab12', '333444555', '腾讯会议：333444555', '8888'],
  ])(
    'applies a website change only to the fields it supersedes: %s',
    async (text, siteRoom, room, password) => {
      const events = meetingOps();
      const h = harness('2026-11-04T20:55:00+08:00', events.ops);
      events.notice(text, '21:00');
      h.slots([slot({ place_account: '123456789', place_secret: '9999' })]);
      h.set('2026-11-04T21:11:00+08:00');
      await h.service.tick();
      h.slots([slot({ place_account: siteRoom, place_secret: '8888' })]);
      h.set('2026-11-04T21:12:00+08:00');
      await h.service.tick();
      h.set('2026-11-04T21:15:00+08:00');
      await h.service.tick();
      expect(h.sendGroup).toHaveBeenCalledTimes(1);
      const sent = JSON.stringify(h.sendGroup.mock.calls);
      expect(sent).toContain(room);
      expect(sent).toContain(password);
      expect(sent).not.toContain('9999');
      expect(sent).not.toContain(password === '8888' ? 'Ab12' : '8888');
    },
  );
  it.each([
    '密码改成Ab12',
    '会议号不变，密码改成Ab12',
    '会议号还是原来的，密码改成Ab12',
    '旧密码不用，新密码Ab12',
  ])('pairs only the updated password from %s with the verified website room', async (text) => {
    const events = meetingOps();
    const h = harness(undefined, events.ops);
    events.notice('21:20 ' + text);
    h.slots([slot({ place_account: '123456789', place_secret: '9999' })]);
    h.set('2026-11-04T21:15:00+08:00');
    await h.service.tick();
    const sent = JSON.stringify(h.sendGroup.mock.calls);
    expect(sent).toContain('腾讯会议：123456789');
    expect(sent).toContain('密码：Ab12');
    expect(sent).not.toContain('9999');
  });
  it.each([
    ['21:20 旧会议号不用，新号稍后发', '会议信息更新中'],
    ['21:20 改用 Zoom：987654321', '会议室信息还需核对'],
    ['21:20 腾讯会议：123456789', '密码：Ab12'],
  ])(
    'checks the prior room notice %s before pairing a separate password update',
    async (prior, expected) => {
      const events = meetingOps();
      const h = harness(undefined, events.ops);
      events.notice(prior, '21:10');
      events.notice('21:20 旧密码不用，新密码Ab12', '21:12', '12');
      h.slots([slot({ place_account: '123456789', place_secret: '9999' })]);
      h.set('2026-11-04T21:15:00+08:00');
      await h.service.tick();
      const sent = JSON.stringify(h.sendGroup.mock.calls);
      expect(sent).toContain(expected);
      expect(sent).not.toContain('9999');
      if (expected !== '密码：Ab12') expect(sent).not.toMatch(/123456789|Ab12/);
    },
  );
  it('does not reopen a canceled appointment after a password-only message', async () => {
    const events = meetingOps();
    const h = harness(undefined, events.ops);
    events.notice('21:20 的文本考核取消', '21:10');
    events.notice('21:20 会议号不变，密码改成Ab12', '21:12', '12');
    h.set('2026-11-04T21:15:00+08:00');
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
  });
  it('does not reuse an old number or send an unsolicited second notification while the teacher replaces it', async () => {
    const events = meetingOps();
    const h = harness(undefined, events.ops);
    events.notice('21:20 旧会议号不用，新号稍后发');
    h.slots([slot({ place_account: '123456789', place_secret: '9999' })]);
    h.set('2026-11-04T21:15:00+08:00');
    await h.service.tick();
    expect(JSON.stringify(h.sendGroup.mock.calls)).toContain('会议信息更新中，旧信息先不用');
    expect(JSON.stringify(h.sendGroup.mock.calls)).not.toMatch(/123456789|9999/);
    events.notice('21:20 改用 Zoom：987654321', '21:16', '12');
    h.set('2026-11-04T21:16:00+08:00');
    await h.service.tick();
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['21:00', '21:11:00', '333444555'],
    ['21:13', '21:11:00', '987654321'],
    ['21:10', '21:08:00', '会议室信息还需核对'],
  ])(
    'compares the notice (%s) with the observed website change window (%s)',
    async (posted, observedOld, expected) => {
      const events = meetingOps();
      const h = harness('2026-11-04T20:55:00+08:00', events.ops);
      events.notice('21:20 改用 Zoom：987654321', posted);
      h.slots([slot({ place_account: '123456789', place_secret: '9999' })]);
      h.set('2026-11-04T' + observedOld + '+08:00');
      await h.service.tick();
      h.slots([slot({ place_account: '333444555', place_secret: '8888' })]);
      h.set('2026-11-04T21:12:00+08:00');
      await h.service.tick();
      h.set('2026-11-04T21:15:00+08:00');
      await h.service.tick();
      expect(h.sendGroup).toHaveBeenCalledTimes(1);
      const sent = JSON.stringify(h.sendGroup.mock.calls);
      expect(sent).toContain(expected);
      expect(sent).not.toContain('123456789');
      if (expected !== '333444555') expect(sent).not.toMatch(/333444555|8888/);
      if (expected !== '987654321') expect(sent).not.toContain('987654321');
    },
  );
  it('keeps website details when they agree with the applicable teacher notice', async () => {
    const events = meetingOps();
    const h = harness(undefined, events.ops);
    events.notice('21:20 腾讯会议：123 456 789');
    h.slots([slot({ place_secret: '9999' })]);
    h.set('2026-11-04T21:15:00+08:00');
    await h.service.tick();
    expect(JSON.stringify(h.sendGroup.mock.calls)).toContain('腾讯会议：123-456-789');
    expect(JSON.stringify(h.sendGroup.mock.calls)).toContain('密码：9999');
  });
  it.each([
    ['今天我的文本考核都用 Zoom：987654321', true, '987654321'],
    ['今天我的文本考核都用 Zoom：987654321', false, '会议室信息还需核对'],
    ['今天 21:20 这场考核改用 Zoom：987654321', true, '987654321'],
    ['今天 21:20 这场考核改用 Zoom：987654321', false, '会议室信息还需核对'],
  ])(
    'uses a same-day instruction %s if there is evidence the website has not changed (%s)',
    async (text, observed, expected) => {
      const events = meetingOps();
      const h = harness('2026-11-04T08:30:00+08:00', events.ops);
      events.notice(text, '09:00');
      h.slots([slot({ place_account: '123456789', place_secret: '9999' })]);
      if (observed) await h.service.tick();
      h.set('2026-11-04T21:15:00+08:00');
      await h.service.tick();
      const sent = JSON.stringify(h.sendGroup.mock.calls);
      expect(sent).toContain(expected);
      expect(sent).not.toMatch(/123456789|9999/);
      if (!observed) expect(sent).not.toContain('987654321');
    },
  );
  it('sends to the intended student at five minutes before, and never duplicates on subsequent ticks', async () => {
    const h = harness();
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
    h.set('2026-11-04T21:15:00+08:00');
    await h.service.tick();
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
    expect(h.sendGroup.mock.calls[0]?.[0]).toEqual(
      expect.arrayContaining([{ type: 'at', data: { qq: '1' } }]),
    );
    expect(h.store.lastGroupReminderAt()).toBe(Date.parse('2026-11-04T21:15:00+08:00'));
    await h.service.tick();
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
  });
  it('does not replay pre-start or already expired reservations', async () => {
    const h = harness('2026-11-04T21:15:10+08:00');
    await h.service.tick();
    h.set('2026-11-04T21:30:00+08:00');
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
  });
  it('rechecks cancellation immediately before sending', async () => {
    const h = harness();
    h.set('2026-11-04T21:15:00+08:00');
    vi.mocked(h.source.slots).mockResolvedValueOnce([slot()]).mockResolvedValueOnce([]);
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
  });
  it('rechecks a changed appointment start and does not send the obsolete time', async () => {
    const h = harness();
    h.set('2026-11-04T21:15:00+08:00');
    vi.mocked(h.source.slots)
      .mockResolvedValueOnce([slot()])
      .mockResolvedValueOnce([slot({ label: '22:20-22:40' })]);
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
  });
  it('does not retry an uncertain group send and retains an audit record without unsolicited alerts', async () => {
    const h = harness();
    h.sendGroup.mockRejectedValue(Error('timeout'));
    h.set('2026-11-04T21:15:00+08:00');
    await h.service.tick();
    await h.service.tick();
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
    expect(h.sendOwner).not.toHaveBeenCalled();
    expect(h.store.get('lastError')).toBeDefined();
    expect(h.store.lastGroupReminderAt()).toBe(0);
    expect(h.store.recent()).toEqual(
      expect.arrayContaining([expect.objectContaining({ state: 'uncertain' })]),
    );
  });
  it('fetches new data for a scheduled progress image and sends it only once', async () => {
    const h = harness('2026-11-04T13:59:00+08:00');
    h.slots([]);
    h.set('2026-11-04T14:00:00+08:00');
    await h.service.tick();
    expect(h.source.pull).toHaveBeenCalledWith('2026-11-04');
    expect(h.render).toHaveBeenCalledTimes(1);
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
    expect(h.sendOwner).not.toHaveBeenCalled();
    await h.service.tick();
    expect(h.source.pull).toHaveBeenCalledTimes(1);
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
  });
  it.each([
    [
      '14:00',
      '下午好呀家人们～今天已经过半啦，英语记得练起来哟！还没开始的动起来，今天咱们一起全员达标💪',
    ],
    ['18:00', '到傍晚啦，家人们提提速！看看自己还差哪项，抓紧补起来，今天的目标是三项全部达标💪'],
    [
      '20:00',
      '家人们继续加把劲！不想把英语留到深夜，就趁现在把缺的那项补齐，早点全部达标、早点收工😎',
    ],
    [
      '22:00',
      '家人们，最后冲一冲！今天的三项数据都要达标，还差哪项就抓紧补齐，咱们全员过线，一个不落💪',
    ],
  ])(
    'uses the approved all-students-pass caption for %s with the report image',
    async (time, text) => {
      const h = harness(`2026-11-04T${time}:00+08:00`);
      h.slots([]);
      await h.service.tick();
      expect(h.source.pull).toHaveBeenCalledWith('2026-11-04');
      expect(h.render).toHaveBeenCalledTimes(1);
      expect(h.sendGroup).toHaveBeenCalledExactlyOnceWith([
        { type: 'text', data: { text } },
        { type: 'image', data: { file: 'file:///D:/test.png' } },
      ]);
      expect(h.sendOwner).not.toHaveBeenCalled();
    },
  );
  it('withholds stale data and records the problem without a QQ alert', async () => {
    const h = harness('2026-11-04T13:59:00+08:00');
    h.slots([]);
    h.set('2026-11-04T14:00:00+08:00');
    vi.mocked(h.source.syncState).mockResolvedValue({
      rows: [{ day: '2026-11-04', snap: 'live', status: 'ok', at: '2026-11-04 12:00' }],
    });
    await h.service.tick();
    expect(h.render).not.toHaveBeenCalled();
    expect(h.sendGroup).not.toHaveBeenCalled();
    expect(h.sendOwner).not.toHaveBeenCalled();
    expect(h.store.get('lastError')).toBeDefined();
  });
  it('uses a fresh warning containing only non-roster rows without counting them in the report', async () => {
    const h = harness('2026-11-04T14:00:00+08:00');
    h.slots([]);
    vi.mocked(h.source.syncState).mockResolvedValue({ rows: [rosterWarning()] });
    await h.service.tick();
    expect(h.render).toHaveBeenCalledTimes(1);
    const report = h.render.mock.calls[0]?.[0];
    expect(report?.counts).toEqual({ pass: 1, fail: 1, nodata: 1 });
    expect(report?.rows.map((row) => row.name)).toEqual(roster.map((s) => s.name));
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
    expect(h.sendOwner).not.toHaveBeenCalled();
  });
  it.each([
    ['名单内未匹配', { unmatched: [{ name: '测 试甲 Alice' }] }],
    ['未知警告', { msg: '同步中断' }],
    ['漏报未匹配行', { unmatched: [] }],
    ['计数不完整', { n_rows: 5 }],
    ['过期快照', { at: '2026-11-04 12:00' }],
  ])('withholds the newest warning: %s', async (_name, overrides) => {
    const h = harness('2026-11-04T14:00:00+08:00');
    h.slots([]);
    vi.mocked(h.source.syncState).mockResolvedValue({
      rows: [
        rosterWarning(overrides),
        { day: '2026-11-04', snap: 'live', status: 'ok', at: '2026-11-04 13:59' },
      ],
    });
    await h.service.tick();
    expect(h.render).not.toHaveBeenCalled();
    expect(h.sendGroup).not.toHaveBeenCalled();
    expect(h.sendOwner).not.toHaveBeenCalled();
    expect(h.store.get('lastError')).toBeDefined();
  });
  it('does not turn a missing active roster row into no data when accepting a warning', async () => {
    const h = harness('2026-11-04T14:00:00+08:00');
    h.slots([]);
    vi.mocked(h.source.syncState).mockResolvedValue({ rows: [rosterWarning()] });
    const snapshot = practice();
    snapshot.students = snapshot.students.filter((student) => student.name !== '测试丙');
    vi.mocked(h.source.practice).mockResolvedValue(snapshot);
    await h.service.tick();
    expect(h.render).not.toHaveBeenCalled();
    expect(h.sendGroup).not.toHaveBeenCalled();
    expect(h.sendOwner).not.toHaveBeenCalled();
    expect(h.store.get('lastError')).toBeDefined();
  });
  it('00:01 greets the QQ-bound primary recipient by name when ownerName is missing', async () => {
    const loaded = primaryRecipientConfig();
    const h = harness('2026-11-05T00:00:00+08:00', undefined, loaded);
    h.slots([]);
    h.set('2026-11-05T00:01:00+08:00');
    vi.mocked(h.source.syncState).mockResolvedValue({
      rows: [{ day: '2026-11-04', snap: 'final', status: 'ok', at: '2026-11-05 00:01' }],
    });
    await h.service.tick();
    expect(h.sendOwner).toHaveBeenCalledExactlyOnceWith([
      {
        type: 'text',
        data: { text: 'King，这是2026-11-04M1-9001班最终练习数据。' },
      },
      expect.objectContaining({ type: 'image' }),
    ]);
    expect(h.sendGroup).not.toHaveBeenCalled();
  });
  it('00:01 uses yesterday final snapshot and privately sends owner, never the class group', async () => {
    const h = harness('2026-11-05T00:00:00+08:00');
    h.slots([]);
    h.set('2026-11-05T00:01:00+08:00');
    vi.mocked(h.source.syncState).mockResolvedValue({
      rows: [{ day: '2026-11-04', snap: 'final', status: 'ok', at: '2026-11-05 00:01' }],
    });
    h.sendOwner.mockResolvedValue(['800', '801']);
    await h.service.tick();
    expect(h.onFinalReportDelivered).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ day: '2026-11-04', final: true }),
      Date.parse('2026-11-05T00:01:00+08:00'),
      ['800', '801'],
    );
    expect(h.onFinalReportDelivered.mock.invocationCallOrder[0]).toBeGreaterThan(
      h.sendOwner.mock.invocationCallOrder[0]!,
    );
    expect(h.source.practice).toHaveBeenCalledWith('2026-11-04', true);
    expect(h.source.pull).not.toHaveBeenCalled();
    expect(h.sendOwner).toHaveBeenCalledTimes(1);
    expect(h.sendGroup).not.toHaveBeenCalled();
  });
  it('unpublished weeks are not read or announced', async () => {
    const h = harness();
    vi.mocked(h.source.detail).mockResolvedValue({
      exams: [{ id: 16, start: '2026-11-04', end: '2026-11-08', published: false }],
    });
    h.set('2026-11-04T21:15:00+08:00');
    await h.service.tick();
    expect(h.source.slots).not.toHaveBeenCalled();
    expect(h.sendGroup).not.toHaveBeenCalled();
  });
});

describe('class enrollment at report delivery time', () => {
  it('keeps a teacher-selected participant with missing MST data as no-data without blocking classmates', async () => {
    const { ops } = meetingOps(),
      h = harness(undefined, ops);
    Object.assign(h.source, { dataSource: 'mst' });
    h.source.practice.mockImplementation(async (day, final) => {
      const result = practice(day, final ? 'final' : 'live');
      return { ...result, students: result.students.filter((s) => s.name !== '测试甲') };
    });
    const result = await h.service.practiceData({
      day: '2026-11-04',
      refresh: false,
      image: false,
    });
    expect(result.report.rows.find((s) => s.name === '测试甲')?.status).toBe('nodata');
    expect(result.report.rows.some((s) => s.name === '测试乙')).toBe(true);
  });
  it('does not send a scheduled image if enrollment changes during rendering, and retries with the new roster', async () => {
    const { ops } = meetingOps();
    const h = harness('2026-11-04T13:59:59+08:00', ops);
    h.render.mockImplementationOnce(async () => {
      ops.setActive('100', '1', false);
      return { png: 'D:/test.png', xlsx: 'D:/test.xlsx' };
    });
    h.set('2026-11-04T14:00:00+08:00');
    await h.service.tick();
    expect(h.sendGroup).not.toHaveBeenCalled();
    h.set('2026-11-04T14:00:31+08:00');
    await h.service.tick();
    expect(h.render.mock.lastCall?.[0].rows.some((s) => s.qqId === '1')).toBe(false);
    expect(h.sendGroup).toHaveBeenCalledOnce();
  });
  it('rejects a manually rendered stale image instead of attaching the latest revision to an old picture', async () => {
    const { ops } = meetingOps(),
      h = harness(undefined, ops);
    h.render.mockImplementationOnce(async () => {
      ops.setActive('100', '1', false);
      return { png: 'D:/test.png', xlsx: 'D:/test.xlsx' };
    });
    await expect(
      h.service.practiceData({ day: '2026-11-04', refresh: false, image: true }),
    ).rejects.toThrow('名单刚刚调整');
    expect(h.sendGroup).not.toHaveBeenCalled();
  });
  it('does not produce empty reports or technical alerts when the class has no active participants', async () => {
    const { ops } = meetingOps();
    for (const s of ops.students('100')) ops.setActive('100', s.qqId, false);
    const h = harness('2026-11-04T13:59:59+08:00', ops);
    h.set('2026-11-04T14:00:00+08:00');
    await h.service.tick();
    expect(h.render).not.toHaveBeenCalled();
    expect(h.sendGroup).not.toHaveBeenCalled();
    expect(h.source.practice).not.toHaveBeenCalled();
    expect(
      (await h.service.practiceData({ day: '2026-11-04', refresh: false, image: false })).report
        .counts,
    ).toEqual({ pass: 0, fail: 0, nodata: 0 });
  });
});
