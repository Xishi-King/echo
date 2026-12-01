import type { TeachingSiteConfig, TeachingSource } from './teaching-site-client.js';
import type { ClassOpsStore, OpsStudent } from './store.js';
import type { PracticeReport } from './teaching-policy.js';
import { reminders } from './teaching-policy.js';
import { getThresholds, thresholdsFileFor } from './thresholds.js';
import { filterRoster } from './visibility.js';
import {
  ATTENDANCE_LABEL,
  INSIGHT_METRIC_LABEL,
  RETIRED_METRIC_NOTE,
  appStreak,
  countOverdue,
  countStates,
  isRetiredMetric,
  resolveInsightRange,
  setCell,
  selectMetrics,
  shiftDay,
  type AttendanceStatus,
  type InsightCell,
  type InsightColumn,
  type InsightMatrix,
  type InsightMetric,
  type InsightQuery,
  type InsightRange,
} from './insights-model.js';
import {
  ATTENDANCE_UNVERIFIED_NOTE,
  AttendanceSourceError,
  UnavailableAttendanceSource,
  verifyAttendanceResult,
  type AttendanceBooking,
  type AttendanceSource,
} from './attendance-source.js';

export interface ClassInsightsOptions {
  config: TeachingSiteConfig;
  source: TeachingSource;
  ops: ClassOpsStore;
  roster: () => OpsStudent[];
  readConfirmedFinal: (
    day: string,
  ) => Promise<{ report: PracticeReport; sentAt: number } | undefined>;
  readSnapshot: (input: { day: string; final: boolean }) => Promise<PracticeReport>;
  attendance?: AttendanceSource;
  now?: () => number;
}

export interface InsightReport {
  range: InsightRange;
  query: InsightQuery;
  matrix: InsightMatrix;
  analysis: string[];
}

/** 一条日精进任务在昨日 24:00 这个统计点上的真实进度。 */
export interface DigestTask {
  title: string;
  /** 任务期限（epoch ms）；未设期限时为空。 */
  dueAt?: number;
  /** 已经到期：期限不晚于昨日 24:00。 */
  due: boolean;
  total: number;
  /** 昨日 24:00 前首次归入的提交，按人数算。 */
  completed: number;
  /** 统计窗口之后才提交：不倒算昨天完成，也不算没交。 */
  later: number;
  /** 已有原文待核对，不能当没交。 */
  pending: number;
  /** 已到期且没有任何记录的姓名；未到期不点名。 */
  missing: string[];
}

export interface AssistantDigest {
  day: string;
  /** 本班在读人数（与 APP 统计同一份名单）。 */
  active: number;
  app?: { met: number; below: string[]; noData: number };
  tasks: DigestTask[];
  /** 只在有真实可比记录时给出的正向变化。 */
  changes: string[];
  /** 今日已核实的事项：真实截止与配置里写明的排期。 */
  today: string[];
  pendingReview: number;
  /** 数据不完整时的一句教学说明；不描述技术过程。 */
  dataNote?: string;
  /** 技术类结论只留后台与运行监测，不进 00:05 正文。 */
  issues: string[];
  recovered?: string[];
  lines: string[];
  report: InsightReport;
}

const PENDING_UPDATE = /尚未取得|未成功|尚未同步|待更新/u;

/** Website fields are untyped; only a real string is a date or a message. */
const asDay = (value: unknown): string => (typeof value === 'string' ? value.slice(0, 10) : '');
const describe = (error: unknown): string =>
  error instanceof Error ? error.message : typeof error === 'string' ? error : '未知错误';

/** One statistics service per class. The 00:05 scheduler and the ad-hoc QQ
 *  queries both call build(), so a teacher and an assistant never see two
 *  different definitions of the same day. */
export class ClassInsightsService {
  private readonly attendance: AttendanceSource;
  public constructor(private readonly options: ClassInsightsOptions) {
    this.attendance = options.attendance ?? new UnavailableAttendanceSource();
  }
  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
  private get groupId(): string {
    return this.options.config.groupId;
  }
  private activeRoster(): OpsStudent[] {
    return filterRoster(this.options.roster(), this.options.ops.hiddenNames(this.groupId)).filter(
      (student) => Boolean(student.active),
    );
  }

  public async build(query: InsightQuery): Promise<InsightReport> {
    const range = resolveInsightRange(query, new Date(this.now()));
    const students = this.activeRoster();
    const matrix: InsightMatrix = {
      classCode: this.options.config.classCode,
      groupId: this.groupId,
      from: range.from,
      to: range.to,
      generatedAt: new Date(this.now()).toISOString(),
      students: students.map((student) => ({ qqId: student.qqId, name: student.name })),
      columns: [],
      cells: {},
      thresholds: getThresholds(thresholdsFileFor(this.options.config.databasePath), this.groupId),
      sourceNotes: [],
      issues: [],
    };
    if (query.metric === 'all' || query.metric === 'app') await this.collectApp(matrix, range);
    if (query.metric === 'all' || query.metric === 'daily') this.collectTasks(matrix, range);
    else if (isRetiredMetric(query.metric))
      // 停用指标不生成任何列：空矩阵会被读成“没人交”，必须显式说明。
      matrix.sourceNotes.push(RETIRED_METRIC_NOTE);
    if (
      query.metric === 'all' ||
      query.metric === 'text_attendance' ||
      query.metric === 'show_attendance'
    )
      await this.collectAttendance(matrix, range);
    const projected = selectMetrics(matrix, query.metric);
    return { range, query, matrix: projected, analysis: analyse(projected) };
  }

  private appColumn(day: string): InsightColumn {
    return { key: `app:${day}`, day, metric: 'app', title: `${day.slice(5)} APP` };
  }

  private async collectApp(matrix: InsightMatrix, range: InsightRange): Promise<void> {
    for (const day of range.days) {
      const column = this.appColumn(day);
      matrix.columns.push(column);
      const live = range.live && day === range.to;
      let report: PracticeReport | undefined;
      let asOf = '';
      let failure: unknown;
      try {
        if (live) {
          report = await this.options.readSnapshot({ day, final: false });
        } else {
          const confirmed = await this.options.readConfirmedFinal(day);
          report = confirmed?.report ?? (await this.options.readSnapshot({ day, final: true }));
        }
        asOf = report.asOf;
        column.thresholds = { ...report.thresholds };
        if (JSON.stringify(column.thresholds) !== JSON.stringify(matrix.thresholds))
          matrix.sourceNotes.push(
            `${day} APP沿用来源快照标准：${report.thresholds.minutes}分钟、${report.thresholds.recordings}次、${report.thresholds.validRate}%，未按当前新标准重算`,
          );
      } catch (error) {
        failure = error;
      }
      for (const student of matrix.students) {
        const row = report?.rows.find((candidate) => candidate.qqId === student.qqId);
        let cell: InsightCell;
        if (!report) {
          const message = failure instanceof Error ? failure.message : String(failure);
          const pending = PENDING_UPDATE.test(message);
          cell = {
            state: pending ? 'pending_update' : 'source_error',
            label: pending ? '待更新' : '来源异常',
            source: live ? 'app_live' : 'app_final',
            reason: message.slice(0, 120),
          };
        } else if (!row || row.status === 'nodata') {
          cell = {
            state: 'no_data',
            label: '无数据',
            source: live ? 'app_live' : 'app_final',
            asOf,
            metrics: { minutes: null, recordings: null, validRate: null },
          };
        } else {
          cell = {
            state: row.status === 'pass' ? 'completed' : 'incomplete',
            label: row.status === 'pass' ? '达标' : '未达标',
            source: live ? 'app_live' : 'app_final',
            asOf,
            metrics: {
              minutes: row.minutes,
              recordings: row.recordings,
              validRate: row.validRate,
            },
          };
        }
        setCell(matrix, student.qqId, column.key, cell);
      }
      if (!report && failure) {
        const message = describe(failure);
        matrix.sourceNotes.push(
          `${day} APP${PENDING_UPDATE.test(message) ? '最终数据待更新' : '来源异常'}：${message.slice(0, 60)}`,
        );
      }
    }
  }

  private collectTasks(matrix: InsightMatrix, range: InsightRange): void {
    for (const day of range.days) {
      // 这一列统计到当天 24:00（北京时间）为止；之后才算补交。
      const deadline = Date.parse(`${shiftDay(day, 1)}T00:00:00+08:00`);
      for (const task of this.options.ops.tasks(this.groupId, 'daily', day)) {
        const column: InsightColumn = {
          key: `daily:${task.id}`,
          day,
          metric: 'daily',
          taskId: task.id,
          title: `${day.slice(5)} 日精进`,
        };
        matrix.columns.push(column);
        let summary;
        try {
          summary = this.options.ops.summary(task.id);
        } catch (error) {
          matrix.issues.push({
            kind: 'source',
            text: `${day} ${task.title} 统计失败：${error instanceof Error ? error.message : String(error)}`.slice(
              0,
              120,
            ),
          });
          continue;
        }
        for (const student of matrix.students) {
          const row = summary.rows.find((candidate) => candidate.qqId === student.qqId);
          if (!row || !row.active) continue;
          const status = row.collectionStatus ?? (row.completed ? 'received' : 'unrecorded');
          // 首次提交落在当天 24:00 之后就属于补交：仍然算交了，
          // 但不能出现在“昨天已完成”里，也不能因此把截止前的有效提交抹掉。
          const first = row.firstSubmittedAt ? Date.parse(row.firstSubmittedAt) : Number.NaN;
          const afterWindow = row.completed && Number.isFinite(first) && first >= deadline;
          // 过了统计窗口不等于逾期：D1/D2 的提交仍在任务期限内，只是不在
          // 这一列的窗口里。只有 row.late（已过任务 D3 期限）才叫逾期补交。
          const overdue = afterWindow && row.late === true;
          const cell: InsightCell =
            status === 'review'
              ? {
                  state: 'pending_review',
                  label: '待核对',
                  source: 'ops',
                  reason: row.collectionReason,
                }
              : afterWindow
                ? {
                    state: 'makeup',
                    overdue,
                    label: overdue ? '逾期补交' : '窗口后提交',
                    source: 'ops',
                    // 窗口外提交不能写进 asOf——asOf 表示“这一天窗口内的证据
                    // 时间”，写成 00:03 等于把窗口外的时间冒充成当天证据。
                    reason: row.firstSubmittedAt
                      ? `${row.firstSubmittedAt} ${overdue ? '逾期补交' : '统计窗口后提交'}`
                      : undefined,
                  }
                : row.completed || status === 'received'
                  ? {
                      state: 'completed',
                      label: '已完成',
                      source: 'ops',
                      asOf: row.submittedAt,
                    }
                  : { state: 'incomplete', label: '未完成', source: 'ops' };
          setCell(matrix, student.qqId, column.key, cell);
        }
      }
    }
  }

  private async collectAttendance(matrix: InsightMatrix, range: InsightRange): Promise<void> {
    let detail: Record<string, unknown>;
    try {
      detail = await this.options.source.detail();
    } catch (error) {
      matrix.issues.push({
        kind: 'source',
        text: `考核批次读取失败：${error instanceof Error ? error.message : String(error)}`.slice(
          0,
          120,
        ),
      });
      return;
    }
    const exams = (Array.isArray(detail.exams) ? detail.exams : []) as Record<string, unknown>[];
    const bookings: AttendanceBooking[] = [];
    for (const exam of exams) {
      if (exam.published === false) continue;
      const examId = Number(exam.id);
      if (!Number.isSafeInteger(examId)) continue;
      const start = asDay(exam.start);
      const end = asDay(exam.end);
      if ((start && start > range.to) || (end && end < range.from)) continue;
      let slots: unknown[];
      try {
        slots = await this.options.source.slots(examId);
      } catch (error) {
        matrix.issues.push({
          kind: 'source',
          text: `考核批次${examId}预约读取失败：${error instanceof Error ? error.message : String(error)}`.slice(
            0,
            120,
          ),
        });
        continue;
      }
      const wantsShow = slots.some((slot) => {
        const record = slot as Record<string, unknown>;
        const day = asDay(record.day);
        return record.cat === 'show' && day >= range.from && day <= range.to;
      });
      let groups: unknown = null;
      if (wantsShow) {
        try {
          groups = await this.options.source.groups(examId);
        } catch (error) {
          matrix.issues.push({
            kind: 'source',
            text: `考核批次${examId}分组读取失败：${error instanceof Error ? error.message : String(error)}`.slice(
              0,
              120,
            ),
          });
          continue;
        }
      }
      // Reuse the existing booking parser and roster identity matching.
      const parsed = reminders(
        slots,
        groups,
        this.options.roster(),
        false,
        this.options.ops.hiddenNames(this.groupId),
      );
      for (const issue of parsed.issues)
        matrix.issues.push({ kind: 'identity', text: `考核批次${examId}：${issue}` });
      for (const item of parsed.items) {
        if (item.category !== 'text' && item.category !== 'show') continue;
        if (item.day < range.from || item.day > range.to) continue;
        const category: 'text' | 'show' = item.category;
        item.recipientIds.forEach((qqId, index) => {
          if (!matrix.students.some((student) => student.qqId === qqId)) return;
          bookings.push({
            key: `${examId}|${item.slotId}|${item.startAt}|${qqId}`,
            groupId: this.groupId,
            examId,
            slotId: item.slotId,
            day: item.day,
            startAt: item.startAt,
            category,
            studentQqId: qqId,
            studentName: item.recipientNames[index] ?? qqId,
            attempt: 1,
          });
        });
      }
    }
    if (!bookings.length) return;

    const seen = new Map<string, AttendanceBooking[]>();
    for (const booking of bookings) {
      const key = `${booking.examId}|${booking.category}|${booking.studentQqId}`;
      seen.set(key, [...(seen.get(key) ?? []), booking]);
    }
    for (const group of seen.values()) {
      group.sort((a, b) => a.startAt - b.startAt || a.slotId.localeCompare(b.slotId));
      group.forEach((booking, index) => {
        booking.attempt = index === 0 ? 1 : 2;
      });
    }

    for (const booking of bookings) {
      const metric: InsightMetric =
        booking.category === 'text' ? 'text_attendance' : 'show_attendance';
      const key = `att:${booking.examId}:${booking.slotId}:${booking.attempt}`;
      if (!matrix.columns.some((column) => column.key === key))
        matrix.columns.push({
          key,
          day: booking.day,
          metric,
          examId: booking.examId,
          slotId: booking.slotId,
          startAt: booking.startAt,
          attempt: booking.attempt,
          title: `${booking.day.slice(5)} ${booking.category === 'text' ? '文本' : '秀'}考核${
            booking.attempt === 2 ? '二过' : ''
          }`,
        });
    }

    let records: Map<string, { status: AttendanceStatus }> | undefined;
    let failure: unknown;
    try {
      const result = await this.attendance.read({
        groupId: this.groupId,
        classCode: this.options.config.classCode,
        from: range.from,
        to: range.to,
        bookings,
      });
      records = verifyAttendanceResult(result, bookings);
    } catch (error) {
      failure = error;
    }
    if (failure) {
      const message = describe(failure);
      matrix.sourceNotes.push(
        failure instanceof AttendanceSourceError && failure.reasonCode === 'attendance_unverified'
          ? ATTENDANCE_UNVERIFIED_NOTE
          : `考核到勤来源异常：${message.slice(0, 80)}`,
      );
      matrix.issues.push({ kind: 'source', text: `考核到勤未采用：${message}`.slice(0, 140) });
    }
    for (const booking of bookings) {
      const key = `att:${booking.examId}:${booking.slotId}:${booking.attempt}`;
      const record = records?.get(booking.key);
      const status = record?.status;
      const cell: InsightCell = !records
        ? {
            state: 'source_error',
            label: '来源异常',
            source: 'attendance',
            reason: failure instanceof Error ? failure.message.slice(0, 120) : '到勤来源不可用',
          }
        : !status || status === 'unregistered'
          ? // A complete response without a record is "未登记", never an absence.
            {
              state: 'unregistered',
              label: '未登记',
              source: 'attendance',
              attendance: 'unregistered',
            }
          : status === 'present'
            ? {
                state: 'completed',
                label: ATTENDANCE_LABEL.present,
                source: 'attendance',
                attendance: 'present',
              }
            : {
                state: 'incomplete',
                label: ATTENDANCE_LABEL[status],
                source: 'attendance',
                attendance: status,
              };
      setCell(matrix, booking.studentQqId, key, cell);
    }
  }

  /** 00:05 日报只讲教学：昨日概况、APP 未达标姓名、日精进真实进度、
   *  有依据的正向变化、今日已核实事项。来源异常/修复条数/维护日志等
   *  技术内容留在运行监测，不进这份正文。 */
  public async assistantDigest(): Promise<AssistantDigest> {
    const report = await this.build({ period: 'recent_7_days', metric: 'all', format: 'text' });
    const day = report.range.to;
    const app = digestAppDay(report.matrix, day);
    const tasks = this.digestTasks(day);
    const changes = digestChanges(report.matrix, day);
    const today = this.todayItems(day);
    const pendingReview = tasks.reduce((sum, task) => sum + task.pending, 0);
    const dataNote = app
      ? app.noData
        ? `APP 有 ${app.noData} 人昨天没有可用记录，没有算进达标统计。`
        : undefined
      : '昨天没有取到 APP 最终数据，这一项今天先不判断。';
    const digest: AssistantDigest = {
      day,
      active: report.matrix.students.length,
      app,
      tasks,
      changes,
      today,
      pendingReview,
      dataNote,
      issues: [...report.matrix.issues.map((issue) => issue.text), ...report.matrix.sourceNotes],
      lines: [],
      report,
    };
    digest.lines = digestLines(digest);
    return digest;
  }

  /** 只收日精进：还在收集的任务给进度，昨天结束/到期的给完整名单。 */
  private digestTasks(endDay: string): DigestTask[] {
    const windowEnd = Date.parse(`${shiftDay(endDay, 1)}T00:00:00+08:00`);
    const tasks: DigestTask[] = [];
    for (const task of this.options.ops.tasks(this.groupId)) {
      if (task.kind !== 'daily') continue;
      const published = Date.parse(this.options.ops.firstTaskNoticeAt(task.id) ?? '');
      if (Number.isFinite(published) && published >= windowEnd) continue;
      let summary;
      try {
        summary = this.options.ops.summary(task.id);
      } catch {
        continue;
      }
      const dueAt = summary.dueAt;
      const endedYesterday =
        dueAt !== undefined && dueAt > windowEnd - 86_400_000 && dueAt <= windowEnd;
      // 已结束很久的旧任务不再进日报；仍 active 的继续报到它关闭。
      if (task.status !== 'active' && !endedYesterday) continue;
      const due = dueAt !== undefined && dueAt <= windowEnd;
      const rows = summary.rows.filter((row) => row.active);
      let completed = 0;
      let later = 0;
      let pending = 0;
      const missing: string[] = [];
      for (const row of rows) {
        const status = row.collectionStatus ?? (row.completed ? 'received' : 'unrecorded');
        if (status === 'review') {
          pending++;
          continue;
        }
        if (!row.completed) {
          if (due) missing.push(row.name);
          continue;
        }
        const first = row.firstSubmittedAt ? Date.parse(row.firstSubmittedAt) : Number.NaN;
        // 报告窗口不是任务期限。00:03可能仍在期限内，但不能倒算昨日24点已交。
        if (Number.isFinite(first) && first >= windowEnd) later++;
        else completed++;
      }
      tasks.push({
        title: task.title,
        dueAt,
        due,
        total: rows.length,
        completed,
        later,
        pending,
        missing,
      });
    }
    return tasks.sort((left, right) => (left.dueAt ?? 0) - (right.dueAt ?? 0));
  }

  /** 今日事项只引用真实截止和配置里写明的排期；没写就不猜，过时的不再列。 */
  private todayItems(endDay: string): string[] {
    const today = shiftDay(endDay, 1);
    const start = Date.parse(`${today}T00:00:00+08:00`);
    const now = this.now();
    const items: string[] = [];
    for (const task of this.options.ops.tasks(this.groupId)) {
      if (task.kind !== 'daily' || task.status !== 'active') continue;
      const dueAt = this.options.ops.taskLifecycle(task.id)?.dueAt;
      // 已经过点的截止不再算“今天的事项”，否则 00:05 还会列出昨夜 24:00。
      if (dueAt === undefined || dueAt < start || dueAt >= start + 86_400_000) continue;
      if (dueAt <= now) continue;
      items.push(`「${task.title}」今天 ${hhmm(dueAt)} 截止`);
    }
    const group = this.options.ops.config.groups.find((item) => item.id === this.groupId);
    const schedule = group?.classSchedule?.trim();
    if (schedule && mentionsDay(schedule, today)) items.push(`排期：${schedule}`);
    return items;
  }
}

/** APP 昨日达标概况：只统计真有记录的格子，无数据的人不算未达标。 */
export function digestAppDay(
  matrix: InsightMatrix,
  day: string,
): { met: number; below: string[]; noData: number } | undefined {
  const column = matrix.columns.find((item) => item.metric === 'app' && item.day === day);
  if (!column) return undefined;
  let met = 0;
  let noData = 0;
  const below: string[] = [];
  for (const student of matrix.students) {
    const cell = matrix.cells[student.qqId]?.[column.key];
    if (!cell) continue;
    if (cell.state === 'completed') met++;
    else if (cell.state === 'incomplete') below.push(student.name);
    else noData++;
  }
  return { met, below, noData };
}

/** 只看 APP 的逐日状态，用来判断正向变化；缺数据的日子不算连续。 */
function appStates(matrix: InsightMatrix, qqId: string, upTo: string): string[] {
  const columns = matrix.columns
    .filter((column) => column.metric === 'app' && column.day <= upTo)
    .sort((left, right) => left.day.localeCompare(right.day));
  const reference = columns.find((column) => column.day === upTo)?.thresholds ?? matrix.thresholds;
  const states: string[] = [];
  for (const column of columns) {
    const thresholds = column.thresholds ?? matrix.thresholds;
    if (
      thresholds.minutes !== reference.minutes ||
      thresholds.recordings !== reference.recordings ||
      thresholds.validRate !== reference.validRate
    ) {
      states.push('unknown');
      continue;
    }
    const cell = matrix.cells[qqId]?.[column.key];
    if (!cell) continue;
    if (cell.state === 'completed' || cell.state === 'incomplete') states.push(cell.state);
    else states.push('unknown');
  }
  return states;
}

/** 真实可比才说：连续保持达标、结束连续未达标；不推断态度或水平。 */
export function digestChanges(matrix: InsightMatrix, day: string): string[] {
  const steady = new Map<number, string[]>();
  const back = new Map<number, string[]>();
  for (const student of matrix.students) {
    const states = appStates(matrix, student.qqId, day);
    let index = states.length - 1;
    let ok = 0;
    while (index >= 0 && states[index] === 'completed') {
      ok++;
      index--;
    }
    if (ok >= 3) {
      steady.set(ok, [...(steady.get(ok) ?? []), student.name]);
      continue;
    }
    let bad = 0;
    while (index >= 0 && states[index] === 'incomplete') {
      bad++;
      index--;
    }
    if (ok >= 1 && bad >= 2) back.set(bad, [...(back.get(bad) ?? []), student.name]);
  }
  const lines = [...steady.entries()]
    .sort((left, right) => right[0] - left[0])
    .map(([days, names]) => `连续 ${days} 天达标：${names.slice(0, 8).join('、')}`);
  for (const [days, names] of [...back.entries()].sort((left, right) => right[0] - left[0]))
    lines.push(`结束 ${days} 天未达标、昨天已达标：${names.slice(0, 8).join('、')}`);
  return lines.slice(0, 4);
}

function mentionsDay(text: string, day: string): boolean {
  const [, month, date] = day.split('-');
  if (text.includes(`${Number(month)}月${Number(date)}日`) || text.includes(`${month}-${date}`))
    return true;
  const weekday = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    weekday: 'short',
  }).format(new Date(Date.parse(`${day}T00:00:00+08:00`)));
  return text.includes(weekday);
}

/** 日报正文：教学语言，人数与人次分开，不写技术维护。 */
export function digestLines(digest: AssistantDigest): string[] {
  const lines: string[] = [];
  const app = digest.app;
  if (app) {
    const judged = app.met + app.below.length;
    lines.push(
      judged
        ? `APP 达标 ${app.met}/${judged} 人` +
            (app.below.length
              ? `；未达标 ${app.below.length} 人：${app.below.join('、')}`
              : '；全员达标')
        : 'APP 昨天没有可判断的记录，今天先不判断这一项',
    );
  }
  if (digest.tasks.length) {
    lines.push('日精进：');
    for (const task of digest.tasks) {
      const label = task.dueAt === undefined ? '未设截止' : dueText(task.dueAt);
      const parts = [`已交 ${task.completed}/${task.total} 人`];
      if (task.later)
        parts.push(`统计后提交 ${task.later} 人${task.due ? '' : '（仍在任务期限内）'}`);
      if (task.due && task.missing.length)
        parts.push(`未交 ${task.missing.length} 人：${task.missing.join('、')}`);
      else if (!task.due) parts.push('还没到截止，先看进度');
      if (task.pending) parts.push(`待核对 ${task.pending} 人，不算没交`);
      lines.push(`· 「${task.title}」${label}｜${parts.join('｜')}`);
    }
  }
  if (digest.pendingReview && !digest.tasks.some((task) => task.pending))
    lines.push(`另有 ${digest.pendingReview} 人提交待核对，不当作没交。`);
  if (digest.changes.length) lines.push(`变化：${digest.changes.join('；')}。`);
  if (digest.today.length) lines.push(...digest.today.map((item, index) => (index ? `· ${item}` : `今日：${item}`)));
  if (digest.dataNote) lines.push(digest.dataNote);
  if (!digest.tasks.length && !app) lines.push('昨天没有可用的教学记录，今天按实际进展继续跟进。');
  lines.push('未记录不等于没交；需要核对原文，直接在这里问我。');
  return lines;
}

/** 次日 00:00 在老师嘴里就是“前一天 24:00”，按这个说法写截止。 */
function dueText(at: number): string {
  const time = hhmm(at);
  return time === '00:00' ? `${mmdd(at - 86_400_000)} 24:00 截止` : `${mmdd(at)} ${time} 截止`;
}

function hhmm(at: number): string {  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(at));
}

function mmdd(at: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(at));
}

export function analyse(matrix: InsightMatrix): string[] {
  const lines: string[] = [];
  const app = countStates(matrix, (column) => column.metric === 'app');
  const appBase = app.completed + app.incomplete;
  lines.push(
    appBase
      ? `APP达标：${app.completed}/${appBase}人次达标（${Math.round((app.completed / appBase) * 100)}%），未达标${app.incomplete}人次` +
          `${app.no_data ? `，无数据${app.no_data}人次` : ''}${app.pending_update ? `，待更新${app.pending_update}人次` : ''}`
      : 'APP达标：区间内没有已核实的达标判定数据',
  );
  const days = matrix.columns
    .filter((column) => column.metric === 'app')
    .sort((a, b) => a.day.localeCompare(b.day));
  const daily = days.map((column) => {
    const part = countStates(matrix, (candidate) => candidate.key === column.key);
    const base = part.completed + part.incomplete;
    return { day: column.day, rate: base ? part.completed / base : undefined, base };
  });
  const usable = daily.filter((entry) => entry.rate !== undefined);
  if (usable.length)
    lines.push(
      `逐日达标率：${usable
        .map((entry) => `${entry.day.slice(5)} ${Math.round(entry.rate! * 100)}%`)
        .join('，')}`,
    );
  if (usable.length >= 4) {
    const half = Math.floor(usable.length / 2);
    const average = (entries: typeof usable) =>
      entries.reduce((sum, entry) => sum + entry.rate!, 0) / entries.length;
    const before = average(usable.slice(0, half));
    const after = average(usable.slice(-half));
    const delta = Math.round((after - before) * 100);
    lines.push(
      `7天趋势：前半段平均${Math.round(before * 100)}%，后半段平均${Math.round(after * 100)}%，${
        delta > 0 ? `上升${delta}` : delta < 0 ? `下降${-delta}` : '基本持平'
      }个百分点`,
    );
  }
  const streaks = matrix.students
    .map((student) => ({ name: student.name, streak: appStreak(matrix, student.qqId) }))
    .filter((entry) => entry.streak >= 2)
    .sort((a, b) => b.streak - a.streak);
  lines.push(
    streaks.length
      ? `连续未达标：${streaks
          .slice(0, 10)
          .map((entry) => `${entry.name}（${entry.streak}天）`)
          .join('、')}${streaks.length > 10 ? ` 等${streaks.length}人` : ''}`
      : '连续未达标：没有连续2天及以上未达标的学生',
  );
  for (const metric of ['daily'] as const) {
    const part = countStates(matrix, (column) => column.metric === metric);
    if (!part.completed && !part.makeup && !part.incomplete && !part.pending_review) continue;
    lines.push(
      `${INSIGHT_METRIC_LABEL[metric]}：已完成${part.completed}人次，未完成${part.incomplete}人次${
        countOverdue(matrix, (column) => column.metric === metric)
          ? `，逾期补交${countOverdue(matrix, (column) => column.metric === metric)}人次`
          : ''
      }${
        part.makeup - countOverdue(matrix, (column) => column.metric === metric)
          ? `，统计窗口后提交${part.makeup - countOverdue(matrix, (column) => column.metric === metric)}人次`
          : ''
      }${part.pending_review ? `，待核对${part.pending_review}人次` : ''}`,
    );
  }
  for (const metric of ['text_attendance', 'show_attendance'] as const) {
    const columns = matrix.columns.filter((column) => column.metric === metric);
    if (!columns.length) continue;
    const part = countStates(matrix, (column) => column.metric === metric);
    if (part.source_error && !part.completed && !part.incomplete && !part.unregistered) {
      lines.push(
        `${INSIGHT_METRIC_LABEL[metric]}：${part.source_error}人次来源异常，未作任何到勤判断`,
      );
      continue;
    }
    lines.push(
      `${INSIGHT_METRIC_LABEL[metric]}：来了${part.completed}人次，请假/没来/失联合计${part.incomplete}人次${
        part.unregistered ? `，未登记${part.unregistered}人次（不计缺勤）` : ''
      }${part.source_error ? `，来源异常${part.source_error}人次` : ''}`,
    );
  }
  const minutes = daily.map((entry) => {
    const column = days.find((candidate) => candidate.day === entry.day)!;
    const values = matrix.students
      .map((student) => matrix.cells[student.qqId]?.[column.key]?.metrics?.minutes)
      .filter((value): value is number => typeof value === 'number');
    return values.length
      ? { day: entry.day, average: values.reduce((sum, value) => sum + value, 0) / values.length }
      : undefined;
  });
  const withMinutes = minutes.filter((entry): entry is { day: string; average: number } => !!entry);
  if (withMinutes.length >= 2) {
    const first = withMinutes[0]!;
    const last = withMinutes.at(-1)!;
    lines.push(
      `练习时长：${first.day.slice(5)}平均${Math.round(first.average)}分钟 → ${last.day.slice(
        5,
      )}平均${Math.round(last.average)}分钟`,
    );
  }
  return lines;
}

export function insightText(report: InsightReport): string {
  const { matrix, range } = report;
  const header = `${matrix.classCode}班学情（${range.label}）\n学生${matrix.students.length}人，统计${matrix.columns.length}个实际任务列`;
  const notes = [...matrix.sourceNotes, ...matrix.issues.map((issue) => issue.text)].slice(0, 4);
  return [
    header,
    ...report.analysis,
    notes.length ? `需注意：\n${notes.map((note) => `- ${note}`).join('\n')}` : '',
    '说明：「—」表示当天该生没有这项任务；待更新/来源异常/待核对均不计入未完成。',
  ]
    .filter(Boolean)
    .join('\n');
}

export function assistantText(digest: AssistantDigest, classCode: string): string {
  return [`${classCode}班 ${digest.day} 教学简报`, ...digest.lines].join('\n');
}
