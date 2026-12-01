import { shanghaiDay } from './config.js';

/** Metrics shown in the class insight matrix. Attendance is its own fact:
 *  a booking is not attendance, and attendance is never an APP pass. */
export type InsightMetric = 'app' | 'daily' | 'chain' | 'text_attendance' | 'show_attendance';

/**
 * rc.11 起接龙/口号回复不再做持续统计，因此不再出现在日报、自动任务和
 * 持续统计页面/导出里。指标名仍保留在类型和标签表里，只用于识别历史
 * 报表和明确告诉用户"这项已停用"，不能据此把全班算成未完成。
 */
export const RETIRED_INSIGHT_METRICS: readonly InsightMetric[] = ['chain'];

export const INSIGHT_METRICS: readonly InsightMetric[] = [
  'app',
  'daily',
  'text_attendance',
  'show_attendance',
];

export function isRetiredMetric(metric: InsightMetric): boolean {
  return RETIRED_INSIGHT_METRICS.includes(metric);
}

/** Shown instead of an empty or zero-filled column set for retired metrics. */
export const RETIRED_METRIC_NOTE =
  '接龙/口号统计已停用，不再自动统计或催交，也不把未统计显示成未完成；想看接龙情况直接在这个私聊里问我，会按最新群消息临时读取，不用回群里操作。';

export const INSIGHT_METRIC_LABEL: Record<InsightMetric, string> = {
  app: 'APP达标',
  daily: '日精进',
  chain: '接龙',
  text_attendance: '文本考核到勤',
  show_attendance: '秀考核到勤',
};

/** Distinct, non-interchangeable cell states. Unknown and unverifiable facts
 *  are never folded into "incomplete" and never enter a denominator. */
export type InsightCellState =
  | 'completed'
  | 'makeup'
  | 'incomplete'
  | 'pending_review'
  | 'unregistered'
  | 'no_data'
  | 'pending_update'
  | 'source_error';

export const INSIGHT_STATE_LABEL: Record<InsightCellState, string> = {
  completed: '已完成',
  makeup: '补交',
  incomplete: '未完成',
  pending_review: '待核对',
  unregistered: '未登记',
  no_data: '无数据',
  pending_update: '待更新',
  source_error: '来源异常',
};

export type AttendanceStatus = 'present' | 'leave' | 'absent' | 'unreachable' | 'unregistered';

export const ATTENDANCE_LABEL: Record<AttendanceStatus, string> = {
  present: '来了',
  leave: '请假',
  absent: '没来',
  unreachable: '失联',
  unregistered: '未登记',
};

export interface InsightColumn {
  key: string;
  day: string;
  metric: InsightMetric;
  title: string;
  taskId?: string;
  examId?: number;
  slotId?: string;
  startAt?: number;
  attempt?: 1 | 2;
  /** APP 来源快照自身的标准；历史快照不按今天的新标准重算。 */
  thresholds?: { minutes: number; recordings: number; validRate: number };
}

export interface InsightCell {
  state: InsightCellState;
  label: string;
  /** 统计窗口之后才提交时，该次提交是否已过任务期限（决定叫“逾期补交”还是“窗口后提交”）。 */
  overdue?: boolean;
  source: 'app_final' | 'app_live' | 'ops' | 'attendance';
  asOf?: string;
  reason?: string;
  attendance?: AttendanceStatus;
  metrics?: { minutes: number | null; recordings: number | null; validRate: number | null };
}

export interface InsightStudent {
  qqId: string;
  name: string;
}

export interface InsightIssue {
  kind: 'identity' | 'source' | 'configuration' | 'delivery';
  text: string;
}

export interface InsightMatrix {
  classCode: string;
  groupId: string;
  from: string;
  to: string;
  generatedAt: string;
  students: InsightStudent[];
  columns: InsightColumn[];
  /** Sparse: a missing cell means the student had no such task that day. */
  cells: Record<string, Record<string, InsightCell>>;
  thresholds: { minutes: number; recordings: number; validRate: number };
  sourceNotes: string[];
  issues: InsightIssue[];
}

export type InsightPeriod = 'recent_7_days' | 'yesterday' | 'last_week' | 'today' | 'day';

export interface InsightQuery {
  period: InsightPeriod;
  day?: string;
  metric: 'all' | InsightMetric;
  format: 'text' | 'image';
}

export interface InsightRange {
  from: string;
  to: string;
  /** APP rows for these days must come from a confirmed final snapshot. */
  days: string[];
  label: string;
  live: boolean;
}

export function isCalendarDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(day)) return false;
  const at = Date.parse(`${day}T00:00:00+08:00`);
  return Number.isFinite(at) && shanghaiDay(new Date(at)) === day;
}

export function shiftDay(day: string, offset: number): string {
  const at = Date.parse(`${day}T12:00:00+08:00`);
  if (!Number.isFinite(at)) throw Error('日期无法解析');
  return shanghaiDay(new Date(at + offset * 86_400_000));
}

export function listDays(from: string, to: string): string[] {
  const days: string[] = [];
  for (let day = from; day <= to; day = shiftDay(day, 1)) {
    days.push(day);
    if (days.length > 62) throw Error('学情统计区间超过62天上限');
  }
  if (!days.length || days.at(-1) !== to) throw Error('学情统计区间不正确');
  return days;
}

/** All calendar arithmetic is anchored on Beijing noon to avoid DST/UTC drift. */
export function resolveInsightRange(query: InsightQuery, now: Date): InsightRange {
  const today = shanghaiDay(now);
  const yesterday = shiftDay(today, -1);
  if (query.period === 'day') {
    const day = query.day ?? '';
    if (!isCalendarDay(day)) throw Error('请提供真实存在的日期，例如 2026-11-24');
    if (day > today) throw Error('不能查询未来日期的学情');
    return { from: day, to: day, days: [day], label: day, live: day === today };
  }
  if (query.period === 'today')
    return { from: today, to: today, days: [today], label: `${today}（当天实时）`, live: true };
  if (query.period === 'yesterday')
    return { from: yesterday, to: yesterday, days: [yesterday], label: yesterday, live: false };
  if (query.period === 'last_week') {
    const mondayOffset = beijingWeekday(now) - 1 + 7;
    const monday = shiftDay(today, -mondayOffset);
    const sunday = shiftDay(monday, 6);
    return {
      from: monday,
      to: sunday,
      days: listDays(monday, sunday),
      label: `上周 ${monday} 至 ${sunday}`,
      live: false,
    };
  }
  const from = shiftDay(yesterday, -6);
  return {
    from,
    to: yesterday,
    days: listDays(from, yesterday),
    label: `最近7天 ${from} 至 ${yesterday}`,
    live: false,
  };
}

/** 1 = Monday ... 7 = Sunday, in Asia/Shanghai. */
export function beijingWeekday(now: Date): number {
  const day = shanghaiDay(now);
  const at = Date.parse(`${day}T12:00:00Z`);
  return ((new Date(at).getUTCDay() + 6) % 7) + 1;
}

export function cellFor(
  matrix: InsightMatrix,
  qqId: string,
  columnKey: string,
): InsightCell | undefined {
  return matrix.cells[qqId]?.[columnKey];
}

export function setCell(
  matrix: InsightMatrix,
  qqId: string,
  columnKey: string,
  cell: InsightCell,
): void {
  (matrix.cells[qqId] ??= {})[columnKey] = cell;
}

export function selectMetrics(
  matrix: InsightMatrix,
  metric: InsightQuery['metric'],
): InsightMatrix {
  if (metric === 'all') return matrix;
  const columns = matrix.columns.filter((column) => column.metric === metric);
  const keep = new Set(columns.map((column) => column.key));
  const cells: InsightMatrix['cells'] = {};
  for (const [qqId, row] of Object.entries(matrix.cells)) {
    const picked = Object.fromEntries(Object.entries(row).filter(([key]) => keep.has(key)));
    if (Object.keys(picked).length) cells[qqId] = picked;
  }
  return { ...matrix, columns, cells };
}

/** Only completed/incomplete cells count towards a rate. Pending, unknown and
 *  unverifiable states are reported separately instead of diluting the rate. */
/** 统计窗口后提交的人次里，有多少已过任务期限（逾期补交）。 */
export function countOverdue(
  matrix: InsightMatrix,
  predicate: (column: InsightColumn) => boolean = () => true,
): number {
  const columns = matrix.columns.filter(predicate);
  let total = 0;
  for (const row of Object.values(matrix.cells))
    for (const column of columns) {
      const cell = row[column.key];
      if (cell?.state === 'makeup' && cell.overdue) total += 1;
    }
  return total;
}

export function countStates(
  matrix: InsightMatrix,
  predicate: (column: InsightColumn) => boolean = () => true,
): Record<InsightCellState, number> {
  const counts: Record<InsightCellState, number> = {
    completed: 0,
    makeup: 0,
    incomplete: 0,
    pending_review: 0,
    unregistered: 0,
    no_data: 0,
    pending_update: 0,
    source_error: 0,
  };
  const allowed = new Set(matrix.columns.filter(predicate).map((column) => column.key));
  for (const row of Object.values(matrix.cells))
    for (const [key, cell] of Object.entries(row)) if (allowed.has(key)) counts[cell.state] += 1;
  return counts;
}

/** Consecutive days of APP non-completion, walking back from the range end.
 *  A day without verifiable data breaks the streak: it is not evidence. */
export function appStreak(matrix: InsightMatrix, qqId: string): number {
  const columns = matrix.columns
    .filter((column) => column.metric === 'app')
    .sort((a, b) => b.day.localeCompare(a.day));
  let streak = 0;
  for (const column of columns) {
    const cell = cellFor(matrix, qqId, column.key);
    if (!cell) continue;
    if (cell.state !== 'incomplete') break;
    streak += 1;
  }
  return streak;
}
