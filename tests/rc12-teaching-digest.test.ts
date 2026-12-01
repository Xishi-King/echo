import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeFixture, experimentRoot } from './helpers/operations-fixture.js';
import {
  ClassInsightsService,
  assistantText,
  digestChanges,
} from '../src/class-ops/class-insights.js';
import type { TeachingSiteConfig, TeachingSource } from '../src/class-ops/teaching-site-client.js';
import { practiceReport } from '../src/class-ops/teaching-policy.js';
import { filterRoster } from '../src/class-ops/visibility.js';
import type { OpsEvent } from '../src/class-ops/store.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

const endDay = '2026-11-24';
const now = () => Date.parse('2026-11-25T00:05:00+08:00');

function setup(
  options: { snapshot?: (day: string) => 'ok' | 'pending' | 'error'; pass?: string[] } = {},
) {
  const resultRoot = path.join(experimentRoot, 'results');
  fs.mkdirSync(resultRoot, { recursive: true });
  const directory = fs.mkdtempSync(path.join(resultRoot, 'rc12-digest-'));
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
  const passed = new Set(options.pass ?? ['甲同学']);
  const source: TeachingSource = {
    dataSource: 'mst',
    detail: async () => ({ class: { id: 1, name: 'M1-9001' }, exams: [] }),
    slots: async () => [],
    groups: async () => ({ groups: [] }),
    practice: async () => ({}),
    syncState: async () => ({}),
    pull: async () => undefined,
  };
  const service = new ClassInsightsService({
    config,
    source,
    ops: fixture.store,
    roster: () => fixture.store.students('100'),
    readConfirmedFinal: async () => undefined,
    readSnapshot: async ({ day }) => {
      const mode = options.snapshot?.(day) ?? 'ok';
      if (mode === 'pending') throw Error('尚未取得这一时刻的新数据，请先同步');
      if (mode === 'error') throw Error('教学网站返回 502');
      const roster = filterRoster(fixture.store.students('100'), fixture.store.hiddenNames('100'));
      return practiceReport(
        {
          ok: true,
          day,
          snap: 'final',
          students: roster.map((student) => ({
            name: student.name,
            st: passed.has(student.name) ? 'pass' : 'fail',
            practice_min: passed.has(student.name) ? 90 : 20,
            record_cnt: passed.has(student.name) ? 300 : 50,
            valid_rate: passed.has(student.name) ? 90 : 30,
          })),
        },
        roster,
        { day, slot: '最终', final: true, asOf: `${day} 00:01:00` },
        { requireRosterMatch: true },
      );
    },
    now,
  });
  const event = (seq: number, qqId: string, sentAt: string, text: string): OpsEvent => ({
    seq,
    messageId: `m-${seq}`,
    groupId: '100',
    userId: qqId,
    text,
    atAll: false,
    sentAt,
    attempts: 0,
  });
  return { fixture, service, event };
}

function dailyTask(f: ReturnType<typeof setup>, day = endDay) {
  const notice = f.event(1, '900', `${day}T20:00:00+08:00`, '日精进模板：朗读课文');
  const id = f.fixture.store.upsertTask(notice, {
    kind: 'daily',
    title: '日精进：朗读课文',
    day,
  });
  f.fixture.store.setReflectionContext(id, notice, 'course', day);
  return id;
}

describe('rc.12 教学日报正文', () => {
  it('概况只写真实达标与未达标姓名，不写技术过程', async () => {
    const f = setup({ pass: ['甲同学'] });
    const digest = await f.service.assistantDigest();
    const text = assistantText(digest, 'M1-9001');
    expect(text).toContain('M1-9001班 2026-11-24 教学简报');
    expect(text).toContain('APP 达标 1/3 人');
    expect(text).toContain('未达标 2 人：乙同学、丙同学');
    for (const technical of ['来源异常', '待更新', '修复', '队列', '维护', '七天'])
      expect(text).not.toContain(technical);
  });

  it('数据缺失只留一句教学说明，技术清单留在 issues 里给后台', async () => {
    const f = setup({ snapshot: (day) => (day === endDay ? 'error' : 'ok') });
    const digest = await f.service.assistantDigest();
    const text = assistantText(digest, 'M1-9001');
    expect(digest.issues.length).toBeGreaterThan(0);
    expect(text).toContain('APP 昨天没有可判断的记录');
    expect(text).not.toContain('502');
    expect(text).not.toContain('来源异常');
  });

  it('已有原文待核对的人不算没交，未到期不点名', async () => {
    const f = setup({ pass: ['甲同学'] });
    const id = dailyTask(f);
    f.fixture.store.setTaskLifecycleDueAt(id, Date.parse('2026-11-25T00:00:00+08:00'));
    const done = f.event(2, '4001', '2026-11-24T21:00:00+08:00', '日精进：练习了单词。');
    f.fixture.store.capture(done);
    f.fixture.store.submit(done, id);
    const pending = f.event(3, '4002', '2026-11-24T21:30:00+08:00', '我读了，老师看下对不对');
    f.fixture.store.capture(pending);
    const saved = f.fixture.store.collectionEvent('100', 'm-3')!;
    f.fixture.store.recordCollection(saved, {
      taskId: id,
      kind: 'daily',
      status: 'review',
      action: 'review',
      reason: '原文没有写明任务名',
    });
    const digest = await f.service.assistantDigest();
    const row = digest.tasks.find((task) => task.title === '日精进：朗读课文')!;
    expect(row.pending).toBe(1);
    expect(row.missing).toEqual(['丙同学']);
    const line = digest.lines.find((entry) => entry.includes('日精进：朗读课文'))!;
    expect(line).toContain('未交 1 人：丙同学');
    expect(line).toContain('待核对 1 人，不算没交');
    expect(line).not.toContain('乙同学');
  });

  it('今日事项只引用真实截止与已核实排期，不凭预约编到勤', async () => {
    const f = setup({ pass: ['甲同学'] });
    const notice = f.event(1, '900', '2026-11-25T09:00:00+08:00', '今天日精进：朗读课文');
    const id = f.fixture.store.upsertTask(notice, {
      kind: 'daily',
      title: '今日日精进：朗读课文',
      day: '2026-11-25',
    });
    f.fixture.store.setReflectionContext(id, notice, 'course', '2026-11-25');
    f.fixture.store.setTaskLifecycleDueAt(id, Date.parse('2026-11-25T22:00:00+08:00'));
    const digest = await f.service.assistantDigest();
    expect(digest.today.join('\n')).toContain('今天 22:00 截止');
    const text = assistantText(digest, 'M1-9001');
    for (const invented of ['缺勤', '请假', '没来', '到勤率'])
      expect(text).not.toContain(invented);
  });

  it('正向变化只在有真实可比记录时出现', async () => {
    const f = setup({ pass: ['甲同学'] });
    const digest = await f.service.assistantDigest();
    expect(digest.changes.join('\n')).toContain('连续 7 天达标：甲同学');
    // 只有一天记录时不编“连续”之外的结论。
    const single = digestChanges(
      {
        ...digest.report.matrix,
        columns: digest.report.matrix.columns.filter((column) => column.day === endDay),
      },
      endDay,
    );
    expect(single).toEqual([]);
  });

  it('未到任务截止的00:03提交仍不能倒算昨天完成，也不能叫逾期补交', async () => {
    const f = setup({ pass: ['甲同学'] });
    const id = dailyTask(f);
    // 截止在今天 22:00，日报只统计到昨天 24:00，所以这条任务“还没到期”。
    f.fixture.store.setTaskLifecycleDueAt(id, Date.parse('2026-11-25T22:00:00+08:00'));
    const early = f.event(2, '4001', '2026-11-25T00:03:00+08:00', '日精进：先交了。');
    f.fixture.store.capture(early);
    f.fixture.store.submit(early, id);

    const digest = await f.service.assistantDigest();
    const row = digest.tasks.find((task) => task.title === '日精进：朗读课文')!;
    expect(row.due).toBe(false);
    // 任务期限与日报窗口独立：今天00:03是真实已交，但不能改写昨日24点的事实。
    expect(row.later).toBe(1);
    expect(row.completed).toBe(0);
    expect(row.missing).toEqual([]);

    const line = digest.lines.find((entry) => entry.includes('日精进：朗读课文'))!;
    expect(line).toContain('已交 0/3 人');
    expect(line).toContain('还没到截止');
    expect(line).toContain('统计后提交 1 人');
    expect(line).not.toContain('逾期');
    expect(line).not.toContain('未交');
  });

  it('今天才实际发布的模板不进入昨日任务统计，即使课次日期是昨天', async () => {
    const f = setup();
    const notice = f.event(20, '900', '2026-11-25T00:02:00+08:00', '昨天文本课日精进今天发布');
    f.fixture.store.capture(notice);
    const id = f.fixture.store.upsertTask(notice, {
      kind: 'daily', title: '昨日课次的新通知', day: endDay,
    });
    f.fixture.store.setReflectionContext(id, notice, 'course', endDay);
    const digest = await f.service.assistantDigest();
    expect(digest.tasks.some((task) => task.title === '昨日课次的新通知')).toBe(false);
  });

  it('降低达标标准不能被描述成结束连续未达标的正向学习变化', async () => {
    const f = setup();
    const digest = await f.service.assistantDigest();
    const matrix = digest.report.matrix;
    for (const column of matrix.columns.filter((item) => item.metric === 'app')) {
      column.thresholds = { minutes: column.day === endDay ? 70 : 90, recordings: 260, validRate: 80 };
      if (column.day !== endDay) {
        const cell = matrix.cells['4001']?.[column.key];
        if (cell) cell.state = 'incomplete';
      }
    }
    expect(digestChanges(matrix, endDay).join('\n')).not.toContain('甲同学');
  });
});
