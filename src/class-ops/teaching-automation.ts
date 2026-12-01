import { existsSync, readFileSync } from 'node:fs';
import { createTeachingSource } from './mst-client.js';
import { getHiddenNames, visibilityFileFor, applyHidden, filterRoster } from './visibility.js';
import { getThresholds, getThresholdOverride, thresholdsFileFor } from './thresholds.js';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { FastifyBaseLogger } from 'fastify';
import type { OneBotMessageSegment } from '../onebot/types.js';
import type { ClassOpsConfig } from './config.js';
import { isClassManager, shanghaiDay } from './config.js';
import type { ClassOpsStore, OpsStudent } from './store.js';
import { ReflectionAutomation } from './reflection-automation.js';
import { pickMeetingNotice, type MeetingAppointment } from './meeting-notice.js';
import {
  practiceReport,
  practiceSync,
  reminders,
  reminderText,
  object,
  array,
  scalarText,
  type AppointmentIssueDetail,
  type PracticeReport,
  type Reminder,
  type ReminderTextOptions,
} from './teaching-policy.js';
import { type TeachingSource, type TeachingSiteConfig } from './teaching-site-client.js';
import type { TeachingStore } from './teaching-store.js';
import { ClassInsightsService } from './class-insights.js';
import type { AttendanceSource } from './attendance-source.js';
import {
  isAssessmentDay,
  readAssessmentSchedule,
  type AssessmentQuery,
} from './assessment-query.js';
const exec = promisify(execFile);
class TeachingStepError extends Error {
  public constructor(
    public readonly step: string,
    public readonly reason: string,
  ) {
    super(step + '：' + reason);
  }
}
function failureReason(error: unknown, fallback: string): string {
  if (error instanceof TeachingStepError) return error.message;
  if (
    error instanceof Error &&
    /^(?:APP|网站|教学网站|QQ|无法读取|全班|班级|尚未取得|报表已经)/u.test(error.message)
  )
    return error.message.slice(0, 140);
  if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
    return '本机报表工具路径不可用';
  return fallback;
}
function siteNetworkReason(error: TypeError): string {
  const cause = error.cause;
  const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined;
  switch (code) {
    case 'ECONNRESET':
    case 'UND_ERR_SOCKET':
      return '连接中途断开';
    case 'ECONNREFUSED':
      return '连接被拒绝';
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return '域名解析失败';
    case 'UND_ERR_CONNECT_TIMEOUT':
    case 'ETIMEDOUT':
      return '连接超时';
    default:
      return '网络连接或响应读取失败';
  }
}
async function teachingStep<T>(step: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const generic =
      error instanceof Error && error.name === 'TimeoutError'
        ? '请求超时'
        : error instanceof SyntaxError
          ? '返回的数据格式无效'
          : error instanceof TypeError
            ? siteNetworkReason(error)
            : '未完成';
    throw new TeachingStepError(step, failureReason(error, generic));
  }
}
export function readTeachingConfig(
  file: string,
  ops: ClassOpsConfig,
): TeachingSiteConfig | undefined {
  if (!existsSync(file)) return;
  const v = object(JSON.parse(readFileSync(file, 'utf8')));
  if (v.enabled !== true) return;
  const source = v.dataSource ?? process.env.TEACHING_DATA_SOURCE ?? 'site';
  if (source !== 'site' && source !== 'mst') throw Error('教学数据源必须为 site 或 mst');
  if (
    v.mstClassId !== undefined &&
    (typeof v.mstClassId !== 'number' || !Number.isSafeInteger(v.mstClassId) || v.mstClassId <= 0)
  )
    throw Error('迈斯通班级编号无效');
  if (
    v.reflectionRemindersEnabled !== undefined &&
    typeof v.reflectionRemindersEnabled !== 'boolean'
  )
    throw Error('日精进提醒开关必须是布尔值');
  for (const key of [
    'baseUrl',
    'classCode',
    'groupId',
    'ownerQq',
    'pythonPath',
    'credentialScript',
    'artifactNode',
    'renderer',
    'reportDirectory',
    'databasePath',
  ])
    if (typeof v[key] !== 'string' || !v[key]) throw Error('网站接入配置字段不完整');
  if (source === 'mst' && v.classId === undefined) v.classId = 0;
  if (
    typeof v.classId !== 'number' ||
    !Number.isInteger(v.classId) ||
    v.classId < (source === 'mst' ? 0 : 1)
  )
    throw Error('网站班级ID无效');
  if (
    !ops.groups.some(
      (g) => g.id === v.groupId && g.classCode === v.classCode && !g.statisticsOnly,
    ) ||
    ops.ownerQq !== v.ownerQq
  )
    throw Error('网站班级未获得群权限');
  const url = new URL(String(v.baseUrl));
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search
  )
    throw Error('网站地址无效');
  // Legacy primary-class configs may omit the recipient name. Resolve it from
  // the same QQ-bound staff identity as additional classes, never from a role.
  if (typeof v.ownerName !== 'string' || !v.ownerName.trim()) {
    const group = ops.groups.find((g) => g.id === v.groupId && g.classCode === v.classCode);
    v.ownerName = group?.staff.find((staff) => staff.qqId === v.ownerQq)?.name.trim() || undefined;
  }
  return v as unknown as TeachingSiteConfig;
}
export function readTeachingConfigs(file: string, ops: ClassOpsConfig): TeachingSiteConfig[] {
  const base = readTeachingConfig(file, ops);
  if (!base) return [];
  const root = object(JSON.parse(readFileSync(file, 'utf8')));
  const configs = [base];
  for (const raw of array(root.additionalClasses ?? [])) {
    const row = object(raw);
    const withoutSite = row.classId === undefined || row.classId === 0;
    const source = row.dataSource ?? base.dataSource ?? process.env.TEACHING_DATA_SOURCE ?? 'site';
    if (source !== 'site' && source !== 'mst') throw Error('教学数据源必须为 site 或 mst');
    if (
      row.mstClassId !== undefined &&
      (typeof row.mstClassId !== 'number' ||
        !Number.isSafeInteger(row.mstClassId) ||
        row.mstClassId <= 0)
    )
      throw Error('迈斯通班级编号无效');
    const group = ops.groups.find((g) => g.id === row.groupId && g.classCode === row.classCode);
    const manager = group?.staff.find((s) => s.qqId === group.managerQq);
    const teachers = group?.staff.filter((s) => /课老师$/u.test(s.role)) ?? [];
    // A single verified teacher can cover both courses without a duplicate QQ identity.
    const teachesBothCourses =
      teachers.length === 1 && teachers[0]?.role === '文本课老师兼表演课老师';
    // A teacher whose course exists on the teaching site need not have QQ-group access.
    const validGroupTeachers =
      row.textTeacherOutsideGroup === true
        ? teachers.length === 1 && teachers[0]?.role === '表演课老师'
        : teachers.length === 2 || teachesBothCourses;
    if (
      !group ||
      group.statisticsOnly ||
      !manager ||
      (row.textTeacherOutsideGroup !== undefined &&
        typeof row.textTeacherOutsideGroup !== 'boolean') ||
      (!withoutSite && !validGroupTeachers) ||
      !/^M[1-5]-\d{4}$/u.test(group.classCode) ||
      (withoutSite
        ? source !== 'mst'
        : typeof row.classId !== 'number' ||
          !Number.isSafeInteger(row.classId) ||
          row.classId <= 0) ||
      configs.some((c) => (!withoutSite && c.classId === row.classId) || c.groupId === group.id)
    )
      throw Error('新增教学班级的班号、网站ID或助教未唯一授权');
    let approvedPracticeBinding: TeachingSiteConfig['approvedPracticeBinding'];
    if (row.approvedPracticeBinding !== undefined) {
      const { name, boundUid, unmatchedUid } = object(row.approvedPracticeBinding);
      if (
        typeof name !== 'string' ||
        group.roster.filter((s) => s.name === name).length !== 1 ||
        typeof boundUid !== 'string' ||
        typeof unmatchedUid !== 'string' ||
        !/^\d+$/u.test(boundUid) ||
        !/^\d+$/u.test(unmatchedUid) ||
        boundUid === unmatchedUid
      )
        throw Error('APP同名绑定授权无效');
      approvedPracticeBinding = { name, boundUid, unmatchedUid };
    }
    const managers = group.staff.filter((staff) => isClassManager(group, staff.qqId));
    configs.push({
      ...base,
      classId: withoutSite ? 0 : (row.classId as number),
      dataSource: source,
      mstClassId: row.mstClassId,
      groupId: group.id,
      classCode: group.classCode,
      ownerQq: manager.qqId,
      ownerName: manager.name,
      recipientName: managers.map((s) => s.name).join('、'),
      staffNames: [
        ...teachers.map((s) => s.name + '老师'),
        ...managers
          .filter((s) => !teachers.some((teacher) => teacher.qqId === s.qqId))
          .map((s) => s.name + '助教'),
      ],
      reflectionRemindersEnabled: !withoutSite,
      useWebsiteRule: !withoutSite,
      approvedPracticeBinding,
      databasePath: path.join(path.dirname(base.databasePath), `teaching-${group.classCode}.db`),
      reportDirectory: path.join(base.reportDirectory, group.classCode),
    });
  }
  return configs;
}
export async function renderPracticeReport(
  config: TeachingSiteConfig,
  report: PracticeReport,
  hiddenNames?: readonly string[],
): Promise<{ png: string; xlsx: string }> {
  report = applyHidden(
    report,
    hiddenNames ?? getHiddenNames(visibilityFileFor(config.databasePath), config.groupId),
  );
  if (!report.rows.length) throw Error('当前没有需要展示的学生');
  const directory = path.join(
    config.reportDirectory,
    `${report.day}_${report.final ? 'final' : report.slot.replace(':', '')}_${Date.now()}`,
  );
  await fs.mkdir(directory, { recursive: true });
  const input = path.join(directory, 'input.json');
  await fs.writeFile(input, JSON.stringify({ ...report, classCode: config.classCode }));
  const result = await exec(
    config.renderer.endsWith('.py') ? config.pythonPath : config.artifactNode,
    [config.renderer, input, directory],
    {
      windowsHide: true,
      timeout: 90000,
      maxBuffer: 1000000,
    },
  );
  const last = result.stdout.trim().split(/\r?\n/u).at(-1)!;
  const out = object(JSON.parse(last));
  if (
    out.formulasVerified !== true ||
    out.rows !== report.rows.length ||
    typeof out.png !== 'string' ||
    typeof out.xlsx !== 'string'
  )
    throw Error('报表生成结果不完整');
  for (const file of [out.png, out.xlsx]) {
    if (path.dirname(path.resolve(file)) !== path.resolve(directory)) throw Error('报表路径越界');
    if ((await fs.stat(file)).size < 100) throw Error('报表文件为空');
  }
  return { png: out.png, xlsx: out.xlsx };
}
interface ObservedMeetingField {
  digest: string;
  stableSince: number;
  observedAt: number;
  changed?: { after: number; observedAt: number };
}
function observeMeetingField(
  value: unknown,
  previous: ObservedMeetingField | undefined,
  now: number,
): ObservedMeetingField {
  const digest = createHash('sha256').update(JSON.stringify(value)).digest('hex');
  return previous?.digest === digest
    ? { ...previous, observedAt: now }
    : {
        digest,
        stableSince: now,
        observedAt: now,
        changed: previous ? { after: previous.observedAt, observedAt: now } : undefined,
      };
}
function meetingFieldOrder(
  field: ObservedMeetingField | undefined,
  sentAt: number,
  now: number,
  hasWebsiteValue: boolean,
) {
  // A fetch time isn't a change time: only observing the old value after
  // the notice proves the later website observation supersedes it.
  if (field?.changed && field.changed.after > sentAt) return 'website';
  if (field?.changed && field.changed.observedAt >= sentAt) return 'uncertain';
  if (hasWebsiteValue && now - sentAt > 2 * 3_600_000 && !(field && field.stableSince <= sentAt))
    return 'uncertain';
  return 'notice';
}

export class TeachingAutomation {
  private busy?: Promise<void>;
  private closed = false;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly beganAt: number;
  private readonly source: TeachingSource;
  private readonly reflections?: ReflectionAutomation;
  private readonly observedRooms = new Map<
    string,
    { room: ObservedMeetingField; password: ObservedMeetingField }
  >();
  public constructor(
    public readonly config: TeachingSiteConfig,
    private readonly options: {
      store: TeachingStore;
      roster: () => OpsStudent[];
      syncWebsiteRoster?: (detail: Record<string, unknown>) => Promise<OpsStudent[]>;
      logger: FastifyBaseLogger;
      sendGroup: (segments: OneBotMessageSegment[]) => Promise<void | string>;
      sendAlert?: (segments: OneBotMessageSegment[]) => Promise<void>;
      sendOwner: (segments: OneBotMessageSegment[]) => Promise<void | readonly string[]>;
      sendFinalReport?: (
        segments: OneBotMessageSegment[],
      ) => Promise<void | readonly string[]>;
      onFinalReportDelivered?: (
        report: PracticeReport,
        sentAt: number,
        recipients: readonly string[],
      ) => void;
      online: () => Promise<boolean>;
      source?: TeachingSource;
      render?: (report: PracticeReport) => Promise<{ png: string; xlsx: string }>;
      now?: () => number;
      startTimer?: boolean;
      trace?: (work: Promise<void>) => void;
      opsStore?: ClassOpsStore;
      beforeReflectionCheck?: (since?: number) => Promise<void>;
    },
  ) {
    this.source = options.source ?? createTeachingSource(config);
    if (config.reflectionRemindersEnabled === true && options.opsStore)
      this.reflections = new ReflectionAutomation({
        config,
        store: options.store,
        ops: options.opsStore,
        source: this.source,
        logger: options.logger,
        online: options.online,
        sendGroup: async (segments) => {
          await options.sendGroup(segments);
        },
        sendOwner: async (segments) => {
          await options.sendOwner(segments);
        },
        beforeCheck: options.beforeReflectionCheck,
        paused: () => this.paused(),
        now: options.now,
        startTimer: options.startTimer,
        weeklyAssessments: true,
      });
    this.beganAt = this.now();
    this.timer = setInterval(() => {
      void this.tick().catch((error) =>
        this.options.logger.warn({ err: error }, '班级教学自动化检查失败，下一轮再试'),
      );
    }, 30000);
    this.timer.unref();
    options.store.set('configuration', {
      enabled: true,
      groupId: config.groupId,
      classCode: config.classCode,
      times: ['14:00', '18:00', '20:00', '22:00'],
      finalAt: '00:01',
      leadMinutes: 5,
    });
    if (options.startTimer !== false) {
      const firstCheck = this.tick().catch((error) =>
        this.options.logger.warn({ err: error }, '班级教学自动化首轮检查失败'),
      );
      options.trace?.(firstCheck);
    } else clearInterval(this.timer);
  }
  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
  private appointmentKey(examId: number, slot: MeetingAppointment): string {
    return JSON.stringify([examId, slot.slotId, slot.startAt, slot.category, slot.teacher]);
  }
  private observeMeetingRooms(
    examId: number,
    slots: unknown[],
    day: string,
    now: number,
  ): MeetingAppointment[] {
    for (const [key, room] of this.observedRooms)
      if (now - room.room.observedAt > 24 * 3_600_000) this.observedRooms.delete(key);
    return slots.flatMap((value) => {
      const slot = object(value);
      const m = scalarText(slot.label).match(/^(\d{1,2}):(\d{2})/u);
      if (
        scalarText(slot.day) !== day ||
        !m ||
        Number(m[1]) > 23 ||
        Number(m[2]) > 59 ||
        !array(slot.booked ?? []).length ||
        !/^\d+$/u.test(scalarText(slot.id))
      )
        return [];
      const appointment: MeetingAppointment = {
        examId,
        slotId: scalarText(slot.id),
        startAt: Date.parse(day + 'T' + m[1]!.padStart(2, '0') + ':' + m[2] + ':00+08:00'),
        teacher: scalarText(slot.staff_name).trim(),
        category: scalarText(slot.cat),
        groupNames: scalarText(slot.cat) === 'show' ? array(slot.booked).map(String) : [],
      };
      const key = this.appointmentKey(examId, appointment);
      const room = [
        scalarText(slot.place_kind)
          .normalize('NFKC')
          .replace(/[#:\s]/gu, '')
          .toLowerCase(),
        scalarText(slot.place_account).normalize('NFKC').replace(/[\s-]/gu, ''),
      ];
      const previous = this.observedRooms.get(key);
      this.observedRooms.set(key, {
        room: observeMeetingField(room, previous?.room, now),
        password: observeMeetingField(
          scalarText(slot.place_secret).trim(),
          previous?.password,
          now,
        ),
      });
      return [appointment];
    });
  }
  private meetingTextOptions(
    reminder: Reminder,
    examId: number,
    appointments: MeetingAppointment[],
    complete: boolean,
    now: number,
  ): ReminderTextOptions | 'suppress' {
    const ops = this.options.opsStore;
    if (!ops) return {};
    try {
      const groupId = this.config.groupId;
      const group = ops.config.groups.find((g) => g.id === groupId);
      const appointment = appointments.find(
        (a) =>
          a.examId === examId &&
          a.slotId === reminder.slotId &&
          a.startAt === reminder.startAt &&
          a.category === reminder.category,
      );
      if (!group || !appointment) return {};
      const notice = pickMeetingNotice(
        ops.recentMeetingNotices(groupId, new Date(now - 24 * 3_600_000).toISOString()),
        appointment,
        now,
        { appointments, staff: group.staff, ownerQq: ops.config.ownerQq, complete },
      );
      if (!notice || notice.effect === 'website') return {};
      if (notice.effect === 'cancelled' || notice.effect === 'rescheduled') return 'suppress';
      const observed = this.observedRooms.get(this.appointmentKey(examId, appointment));
      const staff = group.staff.find((s) => s.qqId === notice.userId);
      const name = staff?.name.trim();
      const teacher =
        name && !/(?:老师|助教)$/u.test(name)
          ? name + (staff?.role.includes('助教') ? '助教' : '老师')
          : name;
      const details = notice.details;
      const replyToMessageId =
        notice.messageId &&
        /^-?[1-9]\d*$/u.test(notice.messageId) &&
        Number.isSafeInteger(Number(notice.messageId))
          ? notice.messageId
          : undefined;
      const siteRoom = reminder.room.normalize('NFKC').replace(/[\s-]/gu, '');
      const siteKind = reminder.roomKind.normalize('NFKC').toLowerCase();
      if (notice.effect === 'ambiguous_schedule')
        return {
          roomPolicy: 'safe',
          replyToMessageId,
          teacherNotice: { teacher, scheduleUncertain: true },
        };
      const neutral = {
        roomPolicy: 'safe' as const,
        replyToMessageId,
        teacherNotice: { teacher, at: notice.at, conflict: true },
      };
      const awaitingNewRoom = notice.effect === 'awaiting_new_number';
      // Compare each field independently. A newer password for the old
      // room is not evidence that the website's room itself is newer.
      const roomOrder = meetingFieldOrder(
        observed?.room,
        notice.sentAt,
        now,
        Boolean(siteRoom) && !awaitingNewRoom,
      );
      const sameRoom =
        details?.meetingId === siteRoom &&
        (details.platform === '会议' || siteKind.includes(details.platform.toLowerCase()));
      const password = notice.passwordChange ?? (sameRoom ? details : undefined);
      if (notice.effect === 'ambiguous') return neutral;
      if (password || sameRoom) {
        if (!siteRoom) return neutral;
        const prior = notice.previousRoom;
        if (
          prior &&
          (prior.details.meetingId !== siteRoom ||
            (prior.details.platform !== '会议' &&
              !siteKind.includes(prior.details.platform.toLowerCase()))) &&
          meetingFieldOrder(observed?.room, prior.sentAt, now, true) !== 'website'
        )
          return neutral;
        if (!password?.password && !password?.noPassword) return {};
        const replacement = password.password;
        if ((replacement ?? '') === reminder.roomSecret) return {};
        if (!sameRoom && roomOrder === 'website') return {};
        if (!sameRoom && roomOrder === 'uncertain') return neutral;
        const passwordOrder = meetingFieldOrder(observed?.password, notice.sentAt, now, true);
        if (passwordOrder === 'website') return {};
        if (passwordOrder === 'uncertain') return neutral;
        return { websitePassword: { password: replacement } };
      }
      if (roomOrder === 'website') return {};
      if (roomOrder === 'uncertain') return neutral;
      return {
        roomPolicy: 'safe',
        replyToMessageId: details ? undefined : replyToMessageId,
        teacherNotice: { teacher, at: notice.at, ...details, awaitingNewRoom },
      };
    } catch {
      // A notice lookup failure must not suppress the verified appointment.
      // Avoid logging the notice, payload, or error text (which could carry a password).
      this.options.logger.warn('群会议通知暂不可核对，本次提醒不附会议号或密码');
      return { roomPolicy: 'safe' };
    }
  }
  private async alert(message: string): Promise<void> {
    if (this.closed) return;
    const store = this.options.store;
    const at = new Date(this.now()).toISOString();
    const reason = /未确认/u.test(message)
      ? '送达未确认'
      : /超时/u.test(message)
        ? '教学网站请求超时'
        : /网关|QQ/u.test(message)
          ? 'QQ 网关需要核对'
          : /分组/u.test(message)
            ? '教学网站分组读取失败'
            : '教学自动任务检查失败';
    const stage =
      message.match(
        /^(?:读取教学网站班级与考核列表|读取考核预约时段|读取考核分组|发送前复查预约|发送前复查分组|刷新APP练习数据|核对APP同步状态|读取APP练习数据|生成APP报表图片|核对教学后台在读花名册)(?=：)/u,
      )?.[0] ?? (/APP/u.test(message) ? '练习数据' : '自动任务');
    const key = reason + ':' + stage;
    const incidents = (store.get('operationalIncidents') ?? {}) as Record<
      string,
      {
        id: string;
        firstAt: string;
        at: string;
        checks: number;
        resolvedAt?: string;
        reason: string;
        stage: string;
      }
    >;
    const previous = incidents[key];
    const active = previous && !previous.resolvedAt ? previous : undefined;
    const incident = {
      id: active?.id ?? randomUUID(),
      firstAt: active?.firstAt ?? at,
      at,
      checks: (active?.checks ?? 0) + 1,
      reason,
      stage,
    };
    incidents[key] = incident;
    store.set('operationalIncidents', incidents);
    store.set('lastError', { at, message, id: incident.id });
    this.options.logger.warn(
      { classCode: this.config.classCode, incidentId: incident.id, reason },
      '教学自动任务需要核对',
    );
    if (active) return;
    const networkDetail = message.match(
      /连接中途断开|连接被拒绝|域名解析失败|连接超时|网络连接或响应读取失败|请求超时|返回的数据格式无效/u,
    )?.[0];
    await this.notifyOwner(
      reason + (networkDetail && networkDetail !== reason ? '，' + networkDetail : ''),
      '阶段 ' + stage + '。未确认的提醒不重发，请看班级运营看板。事件 ' + incident.id,
    );
  }
  private async notifyOwner(message: string, guidance: string): Promise<void> {
    this.options.logger.warn(
      { classCode: this.config.classCode, message, guidance },
      '教学任务异常已记录到看板',
    );
    await Promise.resolve();
  }
  private async recordAppointmentIssues(
    issues: ReadonlySet<string>,
    details: readonly AppointmentIssueDetail[],
    complete: boolean,
  ): Promise<void> {
    if (this.closed) return;
    const store = this.options.store;
    const previous = store.get('appointmentIssue') as
      | {
          reasons: string[];
          firstAt: string;
          at: string;
          checks: number;
          resolvedAt?: string;
          id?: string;
          notified?: string[];
        }
      | undefined;
    const active = previous && !previous.resolvedAt ? previous : undefined;
    const at = new Date(this.now()).toISOString();
    if (!issues.size) {
      // An unavailable page is not evidence that last time's roster issue is fixed.
      if (complete && active) {
        store.set('appointmentIssue', { ...active, resolvedAt: at });
        store.set('appointmentIssueDetails', []);
      }
      return;
    }
    const reasons = [...new Set([...(!complete ? (active?.reasons ?? []) : []), ...issues])].sort();
    const notified = active?.notified ?? (active?.id ? [] : (active?.reasons ?? []));
    const fresh = reasons.filter((reason) => !notified.includes(reason));
    const id = active?.id ?? randomUUID();
    const oldDetails =
      !complete && active
        ? (store.get('appointmentIssueDetails') as AppointmentIssueDetail[] | undefined)
        : undefined;
    const current = new Map(
      [...(oldDetails ?? []), ...details].map((item) => [JSON.stringify(item), item]),
    );
    store.set('appointmentIssueDetails', [...current.values()].slice(0, 100));
    const hour = Number(
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Shanghai',
        hour: '2-digit',
        hourCycle: 'h23',
      }).format(this.now()),
    );
    const quiet = hour >= 23 || hour < 7;
    store.set('appointmentIssue', {
      id,
      reasons,
      firstAt: active?.firstAt ?? at,
      at,
      checks: (active?.checks ?? 0) + 1,
      notified: quiet ? notified : [...new Set([...notified, ...fresh])],
    });
    if (!fresh.length || quiet) return;
    const message = fresh.join('；');
    this.options.logger.warn(
      { classCode: this.config.classCode, reason: message },
      '考核预约名单需要核对',
    );
    await this.notifyOwner(
      message,
      '已核实的学生照常提醒，待核对的学生不会被误艾特；详情请看班级运营看板。事件 ' + id,
    );
  }
  public tick(): Promise<void> {
    if (this.busy) return this.busy;
    if (this.closed || this.paused()) return Promise.resolve();
    const work = this.run()
      .catch(async (error) => {
        await this.alert(failureReason(error, '考核提醒检查未完成，不能确认有无待提醒预约'));
      })
      .finally(() => {
        this.busy = undefined;
      });
    this.busy = work;
    return work;
  }
  /** Inner reflection timer is independent of this.tick(); expose it for closure idle waits. */
  public isInternalBusy(): boolean {
    return this.reflections?.isBusy() ?? false;
  }
  public async waitForInternalWork(): Promise<void> {
    while (this.reflections?.isBusy()) await this.reflections.waitForIdle();
  }
  private paused(): boolean {
    return this.options.opsStore?.automationPaused(this.config.groupId) === true;
  }
  private async run(): Promise<void> {
    const now = this.now(),
      day = shanghaiDay(new Date(now));
    this.options.store.set('lastCheck', new Date(now).toISOString());
    // Start-up never replays overdue appointments. Every send follows a fresh website read.
    const detail = await teachingStep('读取教学网站班级与考核列表', () => this.source.detail());
    const websiteRoster = await this.reconcileRoster(detail);
    const roster = websiteRoster ?? this.options.roster();
    const reminderRoster = filterRoster(roster, this.hiddenNames());
    let nextReminder: number | undefined;
    const exams = array(detail.exams)
      .map(object)
      .filter((e) => e.published && String(e.start) <= day && String(e.end) >= day);
    const slotsByExam = new Map<number, unknown[]>();
    const appointmentsByExam = new Map<number, MeetingAppointment[]>();
    const appointmentIssues = new Set<string>();
    const appointmentDetails: AppointmentIssueDetail[] = [];
    let appointmentReadComplete = true;
    let scheduleReadError: unknown;
    for (const exam of exams) {
      const examId = Number(exam.id);
      try {
        const slots = await teachingStep('读取考核预约时段', () => this.source.slots(examId));
        slotsByExam.set(examId, slots);
        appointmentsByExam.set(examId, this.observeMeetingRooms(examId, slots, day, this.now()));
      } catch (error) {
        scheduleReadError ??= error;
      }
      if (this.closed) return;
    }
    for (const [examId, slots] of slotsByExam) {
      // The individual appointments carry their own verified names. The show
      // group list is only needed for show bookings, never for a text reminder.
      const showSlots = slots.filter(
        (slot) => object(slot).cat === 'show' && array(object(slot).booked ?? []).length,
      );
      let groups: unknown;
      let groupCheckError: unknown;
      const individualSlots = slots.filter((slot) => object(slot).cat !== 'show');
      const readShowGroups = async () => {
        if (!showSlots.length) return;
        try {
          groups = await teachingStep('读取考核分组', () => this.source.groups(examId));
        } catch (error) {
          groupCheckError = error;
        }
      };
      const sendDue = async (scopedSlots: unknown[], scopedGroups?: unknown) => {
        const parsed = reminders(
          scopedSlots,
          scopedGroups,
          reminderRoster,
          true,
          this.hiddenNames(),
        );
        for (const item of parsed.items) {
          if (item.dueAt > now && item.recipientIds.length)
            nextReminder = Math.min(nextReminder ?? Infinity, item.dueAt);
        }
        const due = parsed.items.filter(
          (r) =>
            r.dueAt >= this.beganAt && now >= r.dueAt && now - r.dueAt < 90000 && now < r.startAt,
        );
        if (due.length && !(await this.options.online())) throw Error('QQ当前离线');
        for (const reminder of due) {
          if (this.paused()) return;
          const recipients = reminder.recipientIds
            .map((id, i) => ({
              id,
              key: reminder.studentKey[i]!,
              name: reminder.recipientNames[i]!,
            }))
            .filter((x) => !this.options.store.has(x.key));
          if (!recipients.length) continue;
          const remainingSlots = await teachingStep('发送前复查预约', () =>
            this.source.slots(examId),
          );
          appointmentsByExam.set(
            examId,
            this.observeMeetingRooms(examId, remainingSlots, day, this.now()),
          );
          const currentGroups =
            reminder.category === 'show'
              ? await teachingStep('发送前复查分组', () => this.source.groups(examId))
              : undefined;
          const current = reminders(
            remainingSlots,
            currentGroups,
            reminderRoster,
            true,
            this.hiddenNames(),
          ).items.find(
            (r) =>
              r.slotId === reminder.slotId &&
              r.startAt === reminder.startAt &&
              r.category === reminder.category,
          );
          if (!current) continue;
          const eligible = this.options.opsStore?.students(this.config.groupId);
          const stillBooked = recipients.filter(
            (x) =>
              current.recipientIds.includes(x.id) &&
              (!eligible || eligible.some((s) => s.qqId === x.id && s.active)),
          );
          if (!stillBooked.length) continue;
          if (this.closed || this.paused()) return;
          if (
            this.now() < current.dueAt ||
            this.now() >= current.startAt ||
            this.now() - current.dueAt >= 90000
          )
            continue;
          const meeting = this.meetingTextOptions(
            current,
            examId,
            [...appointmentsByExam.values()].flat(),
            scheduleReadError === undefined,
            this.now(),
          );
          if (meeting === 'suppress') continue;
          const claimed = stillBooked.filter((x) =>
            this.options.store.claim(
              x.key,
              'reminder',
              `${reminder.day} ${reminder.label} ${reminder.teacher} ${x.name}`,
            ),
          );
          if (!claimed.length) continue;
          let receipt: void | string;
          try {
            const segments: OneBotMessageSegment[] = [];
            if (meeting.replyToMessageId)
              segments.push({ type: 'reply', data: { id: meeting.replyToMessageId } });
            segments.push(...claimed.map((x) => ({ type: 'at', data: { qq: x.id } })));
            segments.push({ type: 'text', data: { text: ' ' + reminderText(current, meeting) } });
            receipt = await this.options.sendGroup(segments);
          } catch {
            for (const x of claimed) this.options.store.finish(x.key, 'uncertain');
            await this.alert('一条考核提醒发送结果未确认，已停止自动重发');
            continue;
          }
          const sentAt = this.now();
          this.options.store.markGroupReminder(sentAt);
          for (const x of claimed) {
            this.options.store.finish(x.key, 'sent', undefined, sentAt);
            if (receipt) this.options.store.recordReceipt(x.key, receipt);
          }
        }
        // Missing past meetings are historical, not a current alarm.
        const upcoming = scopedSlots.filter((value) => {
          const r = object(value);
          const m = scalarText(r.label).match(/^(\d{1,2}):(\d{2})/u);
          return (
            m && Date.parse(`${scalarText(r.day)}T${m[1]!.padStart(2, '0')}:${m[2]}:00+08:00`) > now
          );
        });
        const result = reminders(upcoming, scopedGroups, reminderRoster, true, this.hiddenNames());
        for (const issue of result.issues) appointmentIssues.add(issue);
        appointmentDetails.push(...result.details);
      };
      await sendDue(individualSlots);
      if (this.closed) return;
      await readShowGroups();
      if (groups) await sendDue(showSlots, groups);
      else if (groupCheckError) {
        appointmentReadComplete = false;
        await this.alert(failureReason(groupCheckError, '秀考核分组暂未核实'));
      }
    }
    await this.recordAppointmentIssues(
      appointmentIssues,
      appointmentDetails,
      appointmentReadComplete && scheduleReadError === undefined,
    );
    if (scheduleReadError)
      throw scheduleReadError instanceof Error
        ? scheduleReadError
        : Error('排期读取失败', { cause: scheduleReadError });
    this.options.store.set('nextReminder', {
      at: nextReminder ? new Date(nextReminder).toISOString() : null,
      checkedAt: new Date(now).toISOString(),
    });
    let reportFailed = false;
    for (const slot of ['14:00', '18:00', '20:00', '22:00', '00:01']) {
      if (this.paused()) return;
      const scheduled = Date.parse(`${day}T${slot}:00+08:00`),
        final = slot === '00:01';
      if (
        scheduled < this.beganAt ||
        now < scheduled ||
        now - scheduled > (final ? 360000 : 120000)
      )
        continue;
      const targetDay = final ? shanghaiDay(new Date(now - 86400000)) : day;
      const key = `app:${this.config.groupId}:${targetDay}:${slot}`;
      if (this.options.store.has(key)) continue;
      if (!filterRoster(roster, this.hiddenNames()).some((s) => s.active)) continue;
      if (!(await this.options.online())) throw Error('QQ当前离线');
      try {
        if (!final) await teachingStep('刷新APP练习数据', () => this.source.pull(targetDay));
        const { at, rosterOnlyWarning, approvedBinding } = practiceSync(
          await teachingStep('核对APP同步状态', () => this.source.syncState(targetDay, final)),
          roster,
          targetDay,
          final,
          this.config.approvedPracticeBinding,
        );
        const asOf = Date.parse(at.replace(' ', 'T') + (!/[Z+]\d?/u.test(at) ? '+08:00' : ''));
        if (
          !Number.isFinite(asOf) ||
          asOf > this.now() + 60000 ||
          asOf < (final ? scheduled - 1000 : now - 120000)
        )
          throw Error('尚未取得这一时刻的新数据');
        const thresholds =
          this.source.dataSource === 'mst'
            ? getThresholds(thresholdsFileFor(this.config.databasePath), this.config.groupId)
            : getThresholdOverride(
                thresholdsFileFor(this.config.databasePath),
                this.config.groupId,
              );
        const report = this.withHidden(
          practiceReport(
            await teachingStep('读取APP练习数据', () =>
              this.source.dataSource === 'mst'
                ? this.source.practice(targetDay, final, thresholds)
                : this.source.practice(targetDay, final),
            ),
            roster,
            { day: targetDay, slot, final, asOf: at },
            {
              requireRosterMatch:
                this.source.dataSource !== 'mst' &&
                (Boolean(websiteRoster) || rosterOnlyWarning || this.config.useWebsiteRule),
              useWebsiteRule: this.config.useWebsiteRule,
              ...(thresholds ? { thresholds } : {}),
              approvedBinding,
            },
          ),
        );
        if (!report.rows.length) continue;
        const enrollmentRevision = this.options.opsStore?.participationRevision(
          this.config.groupId,
        );
        const artifact = await teachingStep(
          '生成APP报表图片',
          () =>
            this.options.render?.(report) ??
            renderPracticeReport(this.config, report, this.hiddenNames()),
        );
        if (this.closed || this.paused()) return;
        if (
          enrollmentRevision !== this.options.opsStore?.participationRevision(this.config.groupId)
        )
          continue;
        if (this.now() - scheduled > (final ? 360000 : 120000)) throw Error('报表已经错过发送窗口');
        if (
          !this.options.store.claim(
            key,
            'app',
            `${targetDay} ${slot} ${final ? '最终图（私聊）' : '进度图（群聊）'}`,
          )
        )
          continue;
        const texts: Record<string, string> = {
          '14:00':
            '下午好呀家人们～今天已经过半啦，英语记得练起来哟！还没开始的动起来，今天咱们一起全员达标💪',
          '18:00':
            '到傍晚啦，家人们提提速！看看自己还差哪项，抓紧补起来，今天的目标是三项全部达标💪',
          '20:00':
            '家人们继续加把劲！不想把英语留到深夜，就趁现在把缺的那项补齐，早点全部达标、早点收工😎',
          '22:00':
            '家人们，最后冲一冲！今天的三项数据都要达标，还差哪项就抓紧补齐，咱们全员过线，一个不落💪',
        };
        try {
          const message: OneBotMessageSegment[] = [
            {
              type: 'text',
              data: {
                text: final
                  ? `${this.config.ownerName ?? '班主任'}，这是${targetDay}${this.config.classCode}班最终练习数据。`
                  : (texts[slot] ?? '练习进度更新。'),
              },
            },
            { type: 'image', data: { file: pathToFileURL(artifact.png).href } },
          ];
          let recipients: void | readonly string[] = undefined;
          if (final)
            recipients = await (this.options.sendFinalReport ?? this.options.sendOwner)(message);
          else await this.options.sendGroup(message);
          this.options.store.finish(key, 'sent', artifact.png);
          this.options.store.set('latestReport', {
            ...artifact,
            day: targetDay,
            slot,
            final,
            counts: report.counts,
            enrollmentRevision,
          });
          if (final && this.options.onFinalReportDelivered) {
            try {
              this.options.onFinalReportDelivered(
                report,
                this.now(),
                recipients ?? [this.config.ownerQq],
              );
            } catch {
              this.options.logger.warn(
                { classCode: this.config.classCode },
                'APP最终图已发，报表引用暂未写入',
              );
            }
          }
        } catch {
          reportFailed = true;
          this.options.store.finish(key, 'uncertain', artifact.png);
          await this.alert('APP报表发送结果未确认，已停止自动重发');
        }
      } catch (error) {
        reportFailed = true;
        await this.alert(failureReason(error, 'APP报表生成失败') + '，本次未发旧数据');
      }
    }
    if (!reportFailed) {
      const at = new Date(this.now()).toISOString();
      this.options.store.set('lastSuccess', at);
      if (!appointmentReadComplete) return;
      const incidents = this.options.store.get('operationalIncidents') as
        Record<string, { reason: string; at: string; resolvedAt?: string }> | undefined;
      if (incidents) {
        for (const issue of Object.values(incidents)) {
          if (!issue.resolvedAt && issue.reason !== '送达未确认' && Date.parse(issue.at) < now)
            issue.resolvedAt = at;
        }
        this.options.store.set('operationalIncidents', incidents);
      }
    }
  }
  public status(): unknown {
    return {
      configuration: this.options.store.get('configuration'),
      lastCheck: this.options.store.get('lastCheck'),
      lastSuccess: this.options.store.get('lastSuccess'),
      lastError: this.options.store.get('lastError'),
      appointmentIssue: this.options.store.get('appointmentIssue'),
      latestReport: this.options.store.get('latestReport'),
      recent: this.options.store.recent(),
      reflectionConfiguration: this.options.store.get('reflectionConfiguration'),
      reflectionLastCheck: this.options.store.get('reflectionLastCheck'),
      reflectionLastHold: this.options.store.get('reflectionLastHold'),
    };
  }
  public async readConfirmedFinalReport(
    day: string,
  ): Promise<{ report: PracticeReport; sentAt: number } | undefined> {
    if (!isAssessmentDay(day)) return;
    const confirmed = this.options.store.confirmedFinalReport(this.config.groupId, day);
    if (!confirmed) return;
    const sentAt = Date.parse(confirmed.finishedAt);
    if (!Number.isFinite(sentAt)) return;
    const root = await fs.realpath(this.config.reportDirectory);
    const image = await fs.realpath(confirmed.artifact);
    const relative = path.relative(root, image);
    const directory = path.dirname(image);
    if (
      !relative ||
      relative === '..' ||
      relative.startsWith('..' + path.sep) ||
      path.isAbsolute(relative) ||
      path.extname(image).toLowerCase() !== '.png' ||
      !path.basename(directory).startsWith(day + '_final_')
    )
      return;
    const input = await fs.realpath(path.join(directory, 'input.json'));
    if (path.dirname(input) !== directory || (await fs.stat(input)).size > 1_000_000) return;
    const report = JSON.parse(await fs.readFile(input, 'utf8')) as PracticeReport & {
      classCode?: string;
    };
    if (
      report.classCode !== this.config.classCode ||
      report.day !== day ||
      report.final !== true ||
      typeof report.asOf !== 'string' ||
      !report.counts ||
      !Array.isArray(report.rows) ||
      !report.rows.every(
        (row) =>
          typeof row.qqId === 'string' &&
          typeof row.name === 'string' &&
          ['pass', 'fail', 'nodata'].includes(row.status),
      )
    )
      return;
    return { report: this.withHidden(report), sentAt };
  }
  private async reconcileRoster(
    detail?: Record<string, unknown>,
  ): Promise<OpsStudent[] | undefined> {
    const sync = this.options.syncWebsiteRoster;
    if (!sync) return undefined;
    return teachingStep('核对教学后台在读花名册', async () =>
      sync(detail ?? (await this.source.detail())),
    );
  }
  private hiddenNames(): string[] {
    return (
      this.options.opsStore?.hiddenNames(this.config.groupId) ??
      getHiddenNames(visibilityFileFor(this.config.databasePath), this.config.groupId)
    );
  }
  private withHidden(report: PracticeReport): PracticeReport {
    return this.options.opsStore
      ? this.options.opsStore.filterPracticeReport(this.config.groupId, report)
      : applyHidden(report, this.hiddenNames());
  }
  public assessmentSchedule(query: AssessmentQuery): Promise<string> {
    return readAssessmentSchedule(
      this.source,
      this.config.classCode,
      filterRoster(this.options.roster(), this.hiddenNames()),
      query,
    );
  }
  public async practiceData(options: {
    day: string;
    refresh: boolean;
    image: boolean;
    studentIds?: string[];
  }): Promise<{
    report: PracticeReport;
    png?: string;
  }> {
    const { day, refresh, image } = options;
    if (!isAssessmentDay(day) || day > shanghaiDay(new Date(this.now())))
      throw Error('APP数据日期不正确');
    const websiteRoster = await this.reconcileRoster();
    const roster = websiteRoster ?? this.options.roster();
    if (!filterRoster(roster, this.hiddenNames()).some((s) => s.active)) {
      if (image) throw Error('本班当前没有在读学生，不生成空报表');
      return {
        report: {
          day,
          slot: '查询',
          final: false,
          asOf: '',
          rows: [],
          rankings: { minutes: [], recordings: [], validRate: [] },
          counts: { pass: 0, fail: 0, nodata: 0 },
          thresholds: getThresholds(
            thresholdsFileFor(this.config.databasePath),
            this.config.groupId,
          ),
        },
      };
    }
    const requestedAt = this.now();
    if (refresh) await teachingStep('刷新APP练习数据', () => this.source.pull(day));
    const last = practiceSync(
      await teachingStep('核对APP同步状态', () => this.source.syncState(day, false)),
      roster,
      day,
      false,
      this.config.approvedPracticeBinding,
    );
    if (refresh) {
      const stamp = last.at.trim().replace(' ', 'T');
      const at = Date.parse(stamp + (/Z$|[+-]\d{2}:?\d{2}$/u.test(stamp) ? '' : '+08:00'));
      // Some website snapshots expose minute precision only.
      if (
        !Number.isFinite(at) ||
        at < Math.floor(requestedAt / 60000) * 60000 ||
        at > this.now() + 60_000
      )
        throw Error('尚未取得此次刷新对应的新数据，不使用旧快照');
    }
    const thresholds =
      this.source.dataSource === 'mst'
        ? getThresholds(thresholdsFileFor(this.config.databasePath), this.config.groupId)
        : getThresholdOverride(thresholdsFileFor(this.config.databasePath), this.config.groupId);
    const source = await teachingStep('读取APP练习数据', () =>
      this.source.dataSource === 'mst'
        ? this.source.practice(day, false, thresholds)
        : this.source.practice(day, false),
    );
    const report = this.withHidden(
      practiceReport(
        source,
        roster,
        {
          day,
          slot: image ? '手动查询' : '查询',
          final: false,
          asOf: last.at || '未取得同步时间',
        },
        {
          requireRosterMatch:
            this.source.dataSource !== 'mst' &&
            (Boolean(websiteRoster) || last.rosterOnlyWarning || this.config.useWebsiteRule),
          useWebsiteRule: this.config.useWebsiteRule,
          ...(thresholds ? { thresholds } : {}),
          approvedBinding: last.approvedBinding,
        },
      ),
    );
    if (!report.rows.length && image) throw Error('当前没有需要展示的学生');
    const selected = options.studentIds?.length
      ? report.rows.filter((row) => options.studentIds!.includes(row.qqId))
      : undefined;
    if (selected && selected.length !== new Set(options.studentIds).size)
      throw Error('网站未找到完整的学生数据');
    const renderReport = selected
      ? {
          ...report,
          rows: selected,
          rankings: { minutes: [], recordings: [], validRate: [] },
          counts: {
            pass: selected.filter((row) => row.status === 'pass').length,
            fail: selected.filter((row) => row.status === 'fail').length,
            nodata: selected.filter((row) => row.status === 'nodata').length,
          },
        }
      : report;
    const enrollmentRevision = this.options.opsStore?.participationRevision(this.config.groupId);
    const artifact = image
      ? await teachingStep(
          '生成APP报表图片',
          () =>
            this.options.render?.(renderReport) ??
            renderPracticeReport(this.config, renderReport, this.hiddenNames()),
        )
      : undefined;
    if (enrollmentRevision !== this.options.opsStore?.participationRevision(this.config.groupId))
      throw Error('本班在读名单刚刚调整，请重新生成数据；旧图片没有发送');
    return { report, png: artifact?.png };
  }
  /** Snapshot reader shared with the class insight service. Unlike
   *  practiceData() it can read the confirmed final snapshot, and it never
   *  pulls, renders or substitutes an older live snapshot for a final one. */
  public async practiceSnapshotForInsights(day: string, final: boolean): Promise<PracticeReport> {
    if (!isAssessmentDay(day) || day > shanghaiDay(new Date(this.now())))
      throw Error('APP数据日期不正确');
    const websiteRoster = await this.reconcileRoster();
    const roster = websiteRoster ?? this.options.roster();
    const last = practiceSync(
      await teachingStep('核对APP同步状态', () => this.source.syncState(day, final)),
      roster,
      day,
      final,
      this.config.approvedPracticeBinding,
    );
    const thresholds =
      this.source.dataSource === 'mst'
        ? getThresholds(thresholdsFileFor(this.config.databasePath), this.config.groupId)
        : getThresholdOverride(thresholdsFileFor(this.config.databasePath), this.config.groupId);
    const input = await teachingStep('读取APP练习数据', () =>
      this.source.dataSource === 'mst'
        ? this.source.practice(day, final, thresholds)
        : this.source.practice(day, final),
    );
    return this.withHidden(
      practiceReport(
        input,
        roster,
        {
          day,
          slot: final ? '学情最终快照' : '学情实时快照',
          final,
          asOf: last.at || '未取得同步时间',
        },
        {
          requireRosterMatch:
            this.source.dataSource !== 'mst' &&
            (Boolean(websiteRoster) || last.rosterOnlyWarning || this.config.useWebsiteRule),
          useWebsiteRule: this.config.useWebsiteRule,
          ...(thresholds ? { thresholds } : {}),
          approvedBinding: last.approvedBinding,
          allowAllNoData: true,
        },
      ),
    );
  }
  public insights(attendance?: AttendanceSource): ClassInsightsService {
    if (!this.options.opsStore) throw Error('本班未接入运营数据，无法生成学情统计');
    return new ClassInsightsService({
      config: this.config,
      source: this.source,
      ops: this.options.opsStore,
      roster: this.options.roster,
      readConfirmedFinal: (day) => this.readConfirmedFinalReport(day),
      readSnapshot: ({ day, final }) => this.practiceSnapshotForInsights(day, final),
      attendance,
      now: this.options.now,
    });
  }
  public async summary(): Promise<string> {
    const { report } = await this.practiceData({
      day: shanghaiDay(new Date(this.now())),
      refresh: false,
      image: false,
    });
    return `${this.config.classCode}班APP数据（网站快照，截至${report.asOf}）\n达标${report.counts.pass}人，未达标${report.counts.fail}人，没数据${report.counts.nodata}人。\n未达标：${
      report.rows
        .filter((r) => r.status === 'fail')
        .map((r) => r.name)
        .join('、') || '无'
    }\n没数据：${
      report.rows
        .filter((r) => r.status === 'nodata')
        .map((r) => r.name)
        .join('、') || '无'
    }${report.note ? '\n' + report.note : ''}\n群内进度图：14:00、18:00、20:00、22:00；次日00:01最终图私聊给${this.config.recipientName ?? this.config.ownerName ?? '班主任'}。此查询未主动刷新网站数据。`;
  }
  public async renderPracticeSnapshot(report: PracticeReport): Promise<string> {
    const enrollmentRevision = this.options.opsStore?.participationRevision(this.config.groupId);
    const manual = this.withHidden({ ...report, slot: '手动查询' });
    if (!manual.rows.length) throw Error('当前没有需要展示的学生');
    const artifact = await teachingStep(
      '生成APP报表图片',
      () =>
        this.options.render?.(manual) ??
        renderPracticeReport(this.config, manual, this.hiddenNames()),
    );
    if (enrollmentRevision !== this.options.opsStore?.participationRevision(this.config.groupId))
      throw Error('本班在读名单刚刚调整，请重新生成图片；旧图片没有发送');
    return artifact.png;
  }
  public async close(): Promise<void> {
    clearInterval(this.timer);
    this.closed = true;
    this.source.close?.();
    await this.reflections?.close();
    await this.busy;
    this.options.store.close();
  }
}
