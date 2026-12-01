import { describe, expect, it } from 'vitest';
import {
  appStreak,
  beijingWeekday,
  countStates,
  isCalendarDay,
  listDays,
  resolveInsightRange,
  selectMetrics,
  setCell,
  shiftDay,
  type InsightMatrix,
} from '../src/class-ops/insights-model.js';

const matrix = (
  days: string[],
  states: Record<string, Array<InsightMatrix['cells'][string][string]['state']>>,
) => {
  const value: InsightMatrix = {
    classCode: 'M1-9001',
    groupId: '100',
    from: days[0]!,
    to: days.at(-1)!,
    generatedAt: '2026-11-25T00:05:00.000Z',
    students: Object.keys(states).map((qqId) => ({ qqId, name: '学生' + qqId })),
    columns: days.map((day) => ({ key: `app:${day}`, day, metric: 'app', title: day })),
    cells: {},
    thresholds: { minutes: 70, recordings: 260, validRate: 75 },
    sourceNotes: [],
    issues: [],
  };
  for (const [qqId, row] of Object.entries(states))
    row.forEach((state, index) => {
      const column = value.columns[index];
      if (!column) return;
      setCell(value, qqId, column.key, { state, label: state, source: 'app_final' });
    });
  return value;
};

describe('北京时间的学情区间', () => {
  it('最近7天不含当天，按北京时间而不是 UTC 切日', () => {
    // 2026-11-24T16:30Z 已经是北京时间 11-25 00:30。
    const range = resolveInsightRange(
      { period: 'recent_7_days', metric: 'all', format: 'text' },
      new Date('2026-11-24T16:30:00Z'),
    );
    expect(range.from).toBe('2026-11-18');
    expect(range.to).toBe('2026-11-24');
    expect(range.days).toHaveLength(7);
    expect(range.live).toBe(false);
    expect(range.label).toContain('最近7天');
  });

  it('昨天与今天各自单独成段，今天才是实时', () => {
    const now = new Date('2026-11-25T00:05:00+08:00');
    expect(
      resolveInsightRange({ period: 'yesterday', metric: 'all', format: 'text' }, now),
    ).toMatchObject({
      from: '2026-11-24',
      to: '2026-11-24',
      live: false,
    });
    expect(
      resolveInsightRange({ period: 'today', metric: 'all', format: 'text' }, now),
    ).toMatchObject({
      from: '2026-11-25',
      to: '2026-11-25',
      live: true,
    });
  });

  it('上周是上一个完整自然周（周一到周日）', () => {
    expect(beijingWeekday(new Date('2026-11-25T09:00:00+08:00'))).toBe(3);
    const range = resolveInsightRange(
      { period: 'last_week', metric: 'all', format: 'text' },
      new Date('2026-11-25T09:00:00+08:00'),
    );
    expect(range.from).toBe('2026-11-16');
    expect(range.to).toBe('2026-11-22');
    expect(range.days).toHaveLength(7);
  });

  it('指定某一天必须真实存在且不是未来', () => {
    const now = new Date('2026-11-25T09:00:00+08:00');
    expect(
      resolveInsightRange({ period: 'day', day: '2026-11-24', metric: 'all', format: 'text' }, now)
        .days,
    ).toEqual(['2026-11-24']);
    expect(() =>
      resolveInsightRange({ period: 'day', day: '2026-02-30', metric: 'all', format: 'text' }, now),
    ).toThrow();
    expect(() =>
      resolveInsightRange({ period: 'day', day: '2026-12-01', metric: 'all', format: 'text' }, now),
    ).toThrow();
    expect(() =>
      resolveInsightRange({ period: 'day', metric: 'all', format: 'text' }, now),
    ).toThrow();
  });

  it('日期工具不越界：跨月、跨年、长度上限', () => {
    expect(shiftDay('2026-12-31', 1)).toBe('2027-01-01');
    expect(shiftDay('2026-03-01', -1)).toBe('2026-02-28');
    expect(listDays('2026-11-18', '2026-11-24')).toHaveLength(7);
    expect(() => listDays('2026-01-01', '2026-12-31')).toThrow();
    expect(isCalendarDay('2026-11-24')).toBe(true);
    expect(isCalendarDay('2026-11-31')).toBe(false);
  });
});

describe('单元格统计口径', () => {
  it('所有状态分别计数，未知和来源异常不并入未完成', () => {
    const data = matrix(['2026-11-23', '2026-11-24'], {
      '4001': ['completed', 'incomplete'],
      '4002': ['no_data', 'pending_update'],
      '4003': ['source_error', 'pending_review'],
    });
    expect(countStates(data)).toMatchObject({
      completed: 1,
      incomplete: 1,
      no_data: 1,
      pending_update: 1,
      source_error: 1,
      pending_review: 1,
      unregistered: 0,
    });
  });

  it('连续未达标只按有数据的日期往回走，缺数据就断', () => {
    const data = matrix(['2026-11-20', '2026-11-21', '2026-11-22', '2026-11-23', '2026-11-24'], {
      '4001': ['incomplete', 'incomplete', 'incomplete', 'incomplete', 'incomplete'],
      '4002': ['incomplete', 'incomplete', 'no_data', 'incomplete', 'incomplete'],
      '4003': ['incomplete', 'incomplete', 'incomplete', 'incomplete', 'completed'],
    });
    expect(appStreak(data, '4001')).toBe(5);
    // no_data 不是证据，向后数到它就停：11-24、11-23 两天。
    expect(appStreak(data, '4002')).toBe(2);
    expect(appStreak(data, '4003')).toBe(0);
  });

  it('只看某一项指标时列与单元格一起收窄，不留空列', () => {
    const data = matrix(['2026-11-24'], { '4001': ['completed'] });
    data.columns.push({ key: 'daily:1', day: '2026-11-24', metric: 'daily', title: '日精进' });
    setCell(data, '4001', 'daily:1', { state: 'incomplete', label: '未完成', source: 'ops' });
    const only = selectMetrics(data, 'daily');
    expect(only.columns.map((column) => column.key)).toEqual(['daily:1']);
    expect(Object.keys(only.cells['4001']!)).toEqual(['daily:1']);
  });
});
