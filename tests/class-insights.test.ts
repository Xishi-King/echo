import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeFixture, experimentRoot } from './helpers/operations-fixture.js';
import {
  ClassInsightsService,
  assistantText,
  insightText,
} from '../src/class-ops/class-insights.js';
import type { AttendanceSource } from '../src/class-ops/attendance-source.js';
import type { TeachingSiteConfig, TeachingSource } from '../src/class-ops/teaching-site-client.js';
import { practiceReport } from '../src/class-ops/teaching-policy.js';
import { filterRoster } from '../src/class-ops/visibility.js';
import type { OpsEvent } from '../src/class-ops/store.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
  vi.restoreAllMocks();
});

const days = [
  '2026-11-18',
  '2026-11-19',
  '2026-11-20',
  '2026-11-21',
  '2026-11-22',
  '2026-11-23',
  '2026-11-24',
];
const now = () => Date.parse('2026-11-25T00:05:00+08:00');

function setup(options: { attendance?: AttendanceSource } = {}) {
  const resultRoot = path.join(experimentRoot, 'results');
  fs.mkdirSync(resultRoot, { recursive: true });
  const directory = fs.mkdtempSync(path.join(resultRoot, 'insights-'));
  const fixture = makeFixture({ directory });
  cleanups.push(async () => fixture.store.close());
  const config: TeachingSiteConfig = {
    enabled: true,
    baseUrl: 'https://synthetic.invalid',
    classId: 1,
    classCode: 'M1-9001',
    groupId: '100',
    ownerQq: '800',
    pythonPath: 'python',
    credentialScript: '',
    artifactNode: process.execPath,
    renderer: '',
    reportDirectory: directory,
    databasePath: fixture.store.file,
  };
  const source: TeachingSource = {
    dataSource: 'mst',
    detail: async () => ({
      class: { id: 1, name: 'M1-9001' },
      exams: [{ id: 9, start: '2026-11-18', end: '2026-11-25', published: true }],
    }),
    slots: async () => [
      {
        id: '11',
        cat: 'text',
        day: '2026-11-19',
        label: '19:00-20:00',
        booked: ['甲同学'],
        staff_name: '王老师',
      },
      {
        id: '12',
        cat: 'text',
        day: '2026-11-19',
        label: '20:30-21:30',
        booked: ['甲同学'],
        staff_name: '王老师',
      },
      {
        id: '13',
        cat: 'show',
        day: '2026-11-21',
        label: '19:00-20:00',
        booked: ['A组'],
        staff_name: '李老师',
      },
    ],
    groups: async () => ({
      groups: [{ name: 'A组', members: [{ name: '乙同学' }, { name: '丙同学' }] }],
    }),
    practice: async () => ({}),
    syncState: async () => ({}),
    pull: async () => undefined,
  };
  const statuses: Record<string, 'pass' | 'fail'> = {
    甲同学: 'pass',
    乙同学: 'fail',
    丙同学: 'pass',
  };
  const snapshotFor = async (day: string, final: boolean) => {
    const roster = filterRoster(fixture.store.students('100'), fixture.store.hiddenNames('100'));
    return practiceReport(
      {
        ok: true,
        day,
        snap: final ? 'final' : 'live',
        students: roster.map((student) => ({
          name: student.name,
          st: statuses[student.name] ?? 'fail',
          practice_min: statuses[student.name] === 'pass' ? 90 : 20,
          record_cnt: statuses[student.name] === 'pass' ? 300 : 50,
          valid_rate: statuses[student.name] === 'pass' ? 90 : 30,
        })),
      },
      roster,
      { day, slot: final ? '最终' : '实时', final, asOf: `${day} 00:01:00` },
      { requireRosterMatch: true },
    );
  };
  const confirmed = new Map<
    string,
    { report: ReturnType<typeof practiceReport>; sentAt: number }
  >();
  const readSnapshot = vi.fn(async (input: { day: string; final: boolean }) =>
    snapshotFor(input.day, input.final),
  );
  const service = new ClassInsightsService({
    config,
    source,
    ops: fixture.store,
    roster: () => fixture.store.students('100'),
    readConfirmedFinal: async (day) => confirmed.get(day),
    readSnapshot,
    now,
    ...(options.attendance ? { attendance: options.attendance } : {}),
  });
  const event = (messageId: string, text: string): OpsEvent => ({
    seq: Number(messageId),
    messageId,
    groupId: '100',
    userId: '900',
    text,
    atAll: false,
    sentAt: '2026-11-18T09:00:00+08:00',
    attempts: 0,
  });
  return { fixture, service, source, snapshotFor, confirmed, readSnapshot, event, directory };
}

describe('七天学情聚合', () => {
  it('APP 优先用已核实最终快照，不拿实时数据顶替', async () => {
    const f = setup();
    f.confirmed.set('2026-11-23', {
      report: await f.snapshotFor('2026-11-23', true),
      sentAt: Date.parse('2026-11-24T00:01:00+08:00'),
    });
    const report = await f.service.build({
      period: 'recent_7_days',
      metric: 'all',
      format: 'text',
    });
    expect(report.range.days).toEqual(days);
    const column = report.matrix.columns.find((item) => item.key === 'app:2026-11-23')!;
    expect(report.matrix.cells['4001']![column.key]).toMatchObject({
      state: 'completed',
      source: 'app_final',
      asOf: '2026-11-23 00:01:00',
    });
    // 实时快照只用于“今天”，历史日期一律走最终快照或明确失败。
    expect(f.readSnapshot.mock.calls.every(([input]) => input.final)).toBe(true);
  });

  it('最终数据没更新时标待更新，其他读取失败标来源异常，两者都不计入未完成', async () => {
    const f = setup();
    const snapshot = f.readSnapshot.getMockImplementation()!;
    f.readSnapshot.mockImplementation(async (input) => {
      if (input.day === '2026-11-20') throw Error('尚未取得这一时刻的新数据，请先同步');
      if (input.day === '2026-11-21') throw Error('教学网站返回 502');
      return snapshot(input);
    });
    const report = await f.service.build({
      period: 'recent_7_days',
      metric: 'all',
      format: 'text',
    });
    expect(report.matrix.cells['4001']!['app:2026-11-20']?.state).toBe('pending_update');
    expect(report.matrix.cells['4001']!['app:2026-11-21']?.state).toBe('source_error');
    expect(report.matrix.sourceNotes.join('\n')).toContain('最终数据待更新');
    expect(report.analysis.join('\n')).toContain('待更新');
    expect(insightText(report)).toContain('待更新/来源异常/待核对均不计入未完成');
  });

  it('非在读和隐藏名单不进入新统计，也不能靠名单外的人凑列', async () => {
    const f = setup();
    f.fixture.store.setExcludedNames('100', ['丙同学'], 'test');
    f.fixture.store.setActive('100', '4002', false);
    const report = await f.service.build({
      period: 'recent_7_days',
      metric: 'all',
      format: 'text',
    });
    expect(report.matrix.students.map((student) => student.name)).toEqual(['甲同学']);
  });

  it('没有安排任务的日期不生成列，有任务才有格子；接龙已退场不生成列', async () => {
    const f = setup();
    f.fixture.store.upsertTask(f.event('7001', '今天日精进：朗读课文'), {
      kind: 'daily',
      title: '日精进：朗读课文',
      day: '2026-11-23',
    });
    f.fixture.store.upsertTask(f.event('7002', '接龙：周三到场'), {
      kind: 'chain',
      title: '接龙：周三到场',
      day: '2026-11-24',
    });
    const report = await f.service.build({
      period: 'recent_7_days',
      metric: 'all',
      format: 'text',
    });
    const daily = report.matrix.columns.filter((column) => column.metric === 'daily');
    const chain = report.matrix.columns.filter((column) => column.metric === 'chain');
    expect(daily).toHaveLength(1);
    expect(daily[0]!.day).toBe('2026-11-23');
    // rc.11 起接龙不做持续统计：库里即使还有旧任务，也不能再进日报。
    expect(chain).toHaveLength(0);
    expect(report.matrix.cells['4001']![daily[0]!.key]).toMatchObject({ state: 'incomplete' });
    // 11-18 既没有日精进也没有接龙，就没有任何相关列。
    expect(
      report.matrix.columns.some(
        (column) => column.day === '2026-11-18' && column.metric !== 'app',
      ),
    ).toBe(false);
  });

  it('显式查接龙时说明已停用，不返回空表也不把全班算成未完成', async () => {
    const f = setup();
    f.fixture.store.upsertTask(f.event('7002', '接龙：周三到场'), {
      kind: 'chain',
      title: '接龙：周三到场',
      day: '2026-11-24',
    });
    const report = await f.service.build({
      period: 'recent_7_days',
      metric: 'chain',
      format: 'text',
    });
    expect(report.matrix.columns).toHaveLength(0);
    expect(report.matrix.cells).toEqual({});
    expect(report.matrix.sourceNotes.join('\n')).toContain('接龙/口号统计已停用');
    expect(report.analysis.join('\n')).not.toContain('未完成');
  });

  it('到勤来源未核验时整列标来源异常，不说成缺勤也不催助教', async () => {
    const f = setup();
    const report = await f.service.build({
      period: 'recent_7_days',
      metric: 'all',
      format: 'text',
    });
    const attendance = report.matrix.columns.filter((column) =>
      column.metric.endsWith('attendance'),
    );
    expect(attendance.length).toBeGreaterThan(0);
    for (const column of attendance)
      expect(Object.values(report.matrix.cells).map((row) => row[column.key]?.state)).toContain(
        'source_error',
      );
    expect(report.matrix.sourceNotes.join('\n')).toContain('到勤接口尚未核验');
    const text = report.analysis.join('\n');
    expect(text).toContain('来源异常');
    expect(text).not.toContain('缺勤');
    expect(insightText(report)).not.toContain('催');
  });

  it('到勤完整时按真实状态统计，二过单独成列，未登记不算缺勤', async () => {
    const f = setup({
      attendance: {
        name: 'synthetic',
        read: async (input) => ({
          complete: true,
          asOf: '2026-11-25T00:02:00+08:00',
          records: input.bookings.map((booking) => ({
            bookingKey: booking.key,
            status:
              booking.studentQqId === '4001'
                ? 'present'
                : booking.studentQqId === '4002'
                  ? 'leave'
                  : 'unregistered',
          })),
        }),
      },
    });
    const report = await f.service.build({
      period: 'recent_7_days',
      metric: 'all',
      format: 'text',
    });
    const attempts = report.matrix.columns.filter((column) => column.metric === 'text_attendance');
    // 同一天同一学生的两次预约 = 第一次 + 二过，两列并存。
    expect(attempts.map((column) => column.attempt)).toEqual([1, 2]);
    const first = attempts[0]!;
    expect(report.matrix.cells['4001']![first.key]).toMatchObject({
      state: 'completed',
      label: '来了',
    });
    const show = report.matrix.columns.find((column) => column.metric === 'show_attendance')!;
    expect(report.matrix.cells['4002']![show.key]).toMatchObject({
      state: 'incomplete',
      label: '请假',
    });
    expect(report.matrix.cells['4003']![show.key]).toMatchObject({ state: 'unregistered' });
    const text = report.analysis.join('\n');
    expect(text).toContain('未登记');
    expect(text).toContain('不计缺勤');
  });

  it('教学简报只覆盖昨天，写清真实达标与正向变化，不带技术维护内容', async () => {
    const f = setup();
    const digest = await f.service.assistantDigest();
    expect(digest.day).toBe('2026-11-24');
    expect(digest.lines.join('\n')).toContain('APP 达标');
    // 甲同学七天都达标，属于真实可比的正向变化。
    expect(digest.changes.join('\n')).toContain('连续');
    const text = assistantText(digest, 'M1-9001');
    expect(text).toContain('M1-9001班 2026-11-24 教学简报');
    expect(text).toContain('未记录不等于没交');
    expect(text).not.toContain('已自动处理');
    expect(text).not.toContain('仍需人工处理');
    expect(text.length).toBeLessThan(1500);
  });

  describe('统计截止与补交', () => {
    const notice: OpsEvent = {
      seq: 1,
      messageId: 'notice-1',
      groupId: '100',
      userId: '900',
      text: '日精进模板：朗读课文',
      atAll: false,
      sentAt: '2026-11-24T20:00:00+08:00',
      attempts: 0,
    };
    const submitAt = (seq: number, qqId: string, sentAt: string, text: string): OpsEvent => ({
      seq,
      messageId: `sub-${seq}`,
      groupId: '100',
      userId: qqId,
      text,
      atAll: false,
      sentAt,
      attempts: 0,
    });
    function task(setupFixture: ReturnType<typeof setup>) {
      const id = setupFixture.fixture.store.upsertTask(notice, {
        kind: 'daily',
        title: '日精进：朗读课文',
        day: '2026-11-24',
      });
      setupFixture.fixture.store.setReflectionContext(id, notice, 'course', '2026-11-24');
      return id;
    }

    it('00:03 才交的作业不算昨天已完成，也不叫逾期（还在任务期限内）', async () => {
      const f = setup();
      const id = task(f);
      const late = submitAt(2, '4001', '2026-11-25T00:03:00+08:00', '日精进：练习了单词。');
      f.fixture.store.capture(late);
      f.fixture.store.submit(late, id);
      const report = await f.service.build({
        period: 'yesterday',
        metric: 'daily',
        format: 'text',
      });
      const column = report.matrix.columns.find((candidate) => candidate.taskId === id)!;
      expect(column).toBeDefined();
      expect(report.matrix.cells['4001']?.[column.key]).toMatchObject({
        state: 'makeup',
        overdue: false,
        label: '窗口后提交',
      });
      // 交了就不能算未完成，也不能算进“昨天已完成”；D1 尚在任务期限内，不是逾期。
      expect(report.analysis.join('\n')).toContain('统计窗口后提交1人次');
      expect(report.analysis.join('\n')).not.toContain('逾期补交');
    });

    it('截止前已交、截止后只更新正文，仍然算昨天已完成', async () => {
      const f = setup();
      const id = task(f);
      const before = submitAt(2, '4001', '2026-11-24T23:10:00+08:00', '日精进：练习了单词。');
      const after = submitAt(
        3,
        '4001',
        '2026-11-25T00:03:00+08:00',
        '日精进：练习了单词，补充一句朗读。',
      );
      f.fixture.store.capture(before);
      f.fixture.store.capture(after);
      f.fixture.store.submit(before, id);
      f.fixture.store.submit(after, id);
      const report = await f.service.build({
        period: 'yesterday',
        metric: 'daily',
        format: 'text',
      });
      const column = report.matrix.columns.find((candidate) => candidate.taskId === id)!;
      expect(report.matrix.cells['4001']?.[column.key]).toMatchObject({ state: 'completed' });
    });

    it('任务期限与日报窗口各判各的：D1 00:03 不算晚交但算补交，D3 00:03 才算晚交', async () => {
      // 口径定案（DS/WB 2026-11-30）：late 看任务 D3 期限，makeup 只看日报列窗口。
      const f = setup();
      const id = task(f);
      const early = submitAt(2, '4001', '2026-11-25T00:03:00+08:00', '日精进：练习了单词。');
      f.fixture.store.capture(early);
      f.fixture.store.submit(early, id);
      // D1 00:03：任务期限（D3=11-27 00:00）还没到，不是晚交。
      expect(f.fixture.store.summary(id).rows.find((row) => row.qqId === '4001')?.late).toBe(false);
      const report = await f.service.build({
        period: 'day',
        day: '2026-11-24',
        metric: 'daily',
        format: 'text',
      });
      const column = report.matrix.columns.find((c) => c.metric === 'daily')!;
      // 但日报列 11-24 的窗口在 11-25 00:00 截止，所以这一列是补交。
      expect(report.matrix.cells['4001']![column.key]?.state).toBe('makeup');
      // 补交只是报告列口径，不改任务状态。
      expect(f.fixture.store.task(id)?.status).toBe('active');

      const g = setup();
      const lateId = task(g);
      const beyond = submitAt(2, '4001', '2026-11-27T00:03:00+08:00', '日精进：过了期限才交。');
      g.fixture.store.capture(beyond);
      g.fixture.store.submit(beyond, lateId);
      // D3 00:03 已过任务期限，才算晚交；此时报告列才写“逾期补交”。
      expect(g.fixture.store.summary(lateId).rows.find((row) => row.qqId === '4001')?.late).toBe(
        true,
      );
      const beyondReport = await g.service.build({
        period: 'day',
        day: '2026-11-24',
        metric: 'daily',
        format: 'text',
      });
      const beyondColumn = beyondReport.matrix.columns.find((c) => c.metric === 'daily')!;
      expect(beyondReport.matrix.cells['4001']![beyondColumn.key]).toMatchObject({
        state: 'makeup',
        overdue: true,
        label: '逾期补交',
      });
      expect(beyondReport.analysis.join('\n')).toContain('逾期补交1人次');
    });

    it('窗口后提交不进昨日完成也不进未交，任务未到期不叫逾期', async () => {
      const f = setup();
      const id = task(f);
      const late = submitAt(2, '4002', '2026-11-25T00:03:00+08:00', '日精进：补交。');
      f.fixture.store.capture(late);
      f.fixture.store.submit(late, id);
      const digest = await f.service.assistantDigest();
      const row = digest.tasks.find((entry) => entry.title === '日精进：朗读课文')!;
      // 任务期限还在，但昨日统计窗口已结束；不倒算，不点名未交，也不叫逾期。
      expect(row.due).toBe(false);
      expect(row.later).toBe(1);
      expect(row.completed).toBe(0);
      expect(row.missing).toEqual([]);
      const line = digest.lines.find((entry) => entry.includes('日精进：朗读课文'))!;
      expect(line).toContain('已交 0/3 人');
      expect(line).toContain('还没到截止');
      expect(line).toContain('统计后提交 1 人（仍在任务期限内）');
      expect(line).not.toContain('逾期');
      expect(line).not.toContain('乙同学');
      // 报告矩阵仍按“昨天 24:00 截止”统计：这条提交属于窗口之后，不算昨天已完成。
      const counts = digest.report.matrix.columns
        .filter((candidate) => candidate.taskId === id)
        .flatMap((candidate) =>
          Object.values(digest.report.matrix.cells).map((row) => row[candidate.key]?.state),
        );
      expect(counts.filter((state) => state === 'makeup')).toHaveLength(1);
    });

    it('昨天到期的任务才点名未交，待核对的算已交', async () => {
      const f = setup();
      const id = task(f);
      // 明确把期限定在昨日 24:00。
      f.fixture.store.setTaskLifecycleDueAt(id, Date.parse('2026-11-25T00:00:00+08:00'));
      const done = submitAt(2, '4001', '2026-11-24T21:00:00+08:00', '日精进：练习了单词。');
      f.fixture.store.capture(done);
      f.fixture.store.submit(done, id);
      const digest = await f.service.assistantDigest();
      const row = digest.tasks.find((entry) => entry.title === '日精进：朗读课文')!;
      expect(row.due).toBe(true);
      expect(row.completed).toBe(1);
      expect(row.missing).toEqual(['乙同学', '丙同学']);
      const line = digest.lines.find((entry) => entry.includes('日精进：朗读课文'))!;
      // 次日 00:00 按老师的说法写成“前一天 24:00”。
      expect(line).toContain('11-24 24:00 截止');
      expect(line).toContain('未交 2 人：乙同学、丙同学');
    });

    it('确实过了截止才说统计后提交', async () => {
      const f = setup();
      const id = task(f);
      f.fixture.store.setTaskLifecycleDueAt(id, Date.parse('2026-11-25T00:00:00+08:00'));
      const late = submitAt(2, '4002', '2026-11-25T00:03:00+08:00', '日精进：补交。');
      f.fixture.store.capture(late);
      f.fixture.store.submit(late, id);
      const digest = await f.service.assistantDigest();
      const row = digest.tasks.find((entry) => entry.title === '日精进：朗读课文')!;
      expect(row.due).toBe(true);
      expect(row.later).toBe(1);
      expect(row.missing).toEqual(['甲同学', '丙同学']);
      const line = digest.lines.find((entry) => entry.includes('日精进：朗读课文'))!;
      expect(line).toContain('统计后提交 1 人');
      expect(line).toContain('未交 2 人');
      // 补交的人不算没交，也不被点名。
      expect(line).not.toContain('乙同学');
    });
  });
});
