import { createHash } from 'node:crypto';
import type { OpsStudent } from './store.js';
import { parseThresholds, DEFAULT_THRESHOLDS, type PracticeThresholds } from './thresholds.js';

export interface PracticeRow {
  qqId: string;
  name: string;
  minutes: number | null;
  recordings: number | null;
  validRate: number | null;
  status: 'pass' | 'fail' | 'nodata';
  order: number;
}
export interface PracticeReport {
  day: string;
  slot: string;
  final: boolean;
  asOf: string;
  note?: string;
  rows: PracticeRow[];
  rankings: { minutes: string[]; recordings: string[]; validRate: string[] };
  thresholds: { minutes: number; recordings: number; validRate: number };
  counts: { pass: number; fail: number; nodata: number };
}
export const PRACTICE_THRESHOLDS = DEFAULT_THRESHOLDS;
export interface ApprovedPracticeBinding {
  name: string;
  boundUid: string;
  unmatchedUid: string;
}
export const scalarText = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : '';
export const object = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw Error('网站返回了无效对象');
  return v as Record<string, unknown>;
};
export const array = (v: unknown): unknown[] => {
  if (!Array.isArray(v)) throw Error('网站返回了无效列表');
  return v;
};
export function practiceSync(
  input: unknown,
  roster: OpsStudent[],
  day: string,
  final: boolean,
  approved?: ApprovedPracticeBinding,
): { at: string; rosterOnlyWarning: boolean; approvedBinding?: ApprovedPracticeBinding } {
  // The site lists attempts newest first. Do not use an older successful
  // attempt to vouch for the data returned after a newer failed attempt.
  const recent = array(object(input).rows)
    .map(object)
    .find((row) => row.day === day && row.snap === (final ? 'final' : 'live'));
  if (!recent) throw Error('尚未取得这一时刻的新数据');
  const at = scalarText(recent.at);
  if (recent.status === 'ok') return { at, rosterOnlyWarning: false };
  if (recent.status !== 'warn') throw Error('APP最新同步未成功，本次未出表');

  const count = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : NaN;
  const unmatched = recent.unmatched;
  const written = count(recent.n_added) + count(recent.n_updated);
  const skipped = count(recent.n_unmatched);
  const normalize = (name: string) =>
    name
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]/gu, '');
  const aliases = new Set(
    roster.flatMap((student) => [student.name, student.displayName].map(normalize)).filter(Boolean),
  );
  const rosterNames = roster
    .map((student) => normalize(student.name))
    .filter((name) => /^\p{Script=Han}{2,}$/u.test(name));
  const allowedDuplicate =
    approved && Array.isArray(unmatched)
      ? unmatched.filter((entry: unknown) => {
          const row = object(entry);
          return row.name === approved.name && String(row.uid) === approved.unmatchedUid;
        })
      : [];
  const binding =
    allowedDuplicate.length === 1 && roster.filter((s) => s.name === approved?.name).length === 1
      ? approved
      : undefined;
  if (
    (recent.msg != null && (typeof recent.msg !== 'string' || recent.msg.trim() !== '')) ||
    !Array.isArray(unmatched) ||
    written <= 0 ||
    skipped <= 0 ||
    unmatched.length !== skipped ||
    count(recent.n_rows) !== written + skipped ||
    !unmatched.every((entry: unknown) => {
      if (binding && entry === allowedDuplicate[0]) return true;
      const name = object(entry).name;
      if (typeof name !== 'string') return false;
      const key = normalize(name);
      return (
        /\p{L}/u.test(key) &&
        !aliases.has(key) &&
        !rosterNames.some((rosterName) => key.includes(rosterName))
      );
    })
  )
    throw Error('APP同步警告涉及花名册匹配或原因不明，本次未出表');
  return { at, rosterOnlyWarning: true, ...(binding ? { approvedBinding: binding } : {}) };
}
function numeric(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n =
    typeof v === 'number'
      ? v
      : typeof v === 'string' && /^\d+(?:\.\d+)?$/u.test(v)
        ? Number(v)
        : NaN;
  if (!Number.isFinite(n) || n < 0) throw Error('APP指标不是有效非负数');
  return n;
}
export function practiceReport(
  input: unknown,
  roster: OpsStudent[],
  context: { day: string; slot: string; final: boolean; asOf: string },
  options: {
    requireRosterMatch?: boolean;
    useWebsiteRule?: boolean;
    thresholds?: PracticeThresholds;
    approvedBinding?: ApprovedPracticeBinding;
    /** Insight matrices report an all-empty day as "无数据" cells instead of
     *  refusing the whole day. Single-day APP reports keep the old behaviour. */
    allowAllNoData?: boolean;
  } = {},
): PracticeReport {
  const data = object(input);
  if (data.ok === false || data.day !== context.day) throw Error('APP数据日期不匹配');
  if (data.snap !== (context.final ? 'final' : 'live')) throw Error('APP数据快照类型不匹配');
  const raw = array(data.students).map(object);
  let thresholds = PRACTICE_THRESHOLDS;
  if (options.thresholds) thresholds = parseThresholds(options.thresholds);
  else if (options.useWebsiteRule) {
    const rule = object(data.rule);
    const minutes = numeric(rule.min_practice),
      recordings = numeric(rule.min_record),
      validRate = numeric(rule.min_valid);
    if (
      !minutes ||
      recordings === null ||
      validRate === null ||
      validRate > 100 ||
      !Number.isInteger(recordings) ||
      typeof rule.from_day !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/u.test(rule.from_day) ||
      rule.from_day > context.day
    )
      throw Error('APP没有可核验的班级达标标准');
    thresholds = parseThresholds({ minutes, recordings, validRate });
  }
  const binding = options.approvedBinding;
  if (binding) {
    const rows = raw.filter((r) => r.name === binding.name);
    if (rows.length !== 1 || String(rows[0]!.uid) !== binding.boundUid)
      throw Error('APP已确认的绑定账号与当前快照不符，本次未出表');
  }
  const selected = new Set(roster.map((s) => s.name));
  const rows = roster.map((student, order): PracticeRow => {
    const matches = raw.filter((r) => r.name === student.name);
    if (matches.length > 1) throw Error('APP同名学生数据不唯一');
    const r = matches[0];
    if (options.requireRosterMatch && student.active && !r)
      throw Error('APP快照有在读学生未匹配，本次未出表');
    if (r && !['pass', 'fail', 'nodata'].includes(String(r.st)))
      throw Error('APP数据状态字段与接口约定不符');
    const noData = !student.active || !r || r.st === 'nodata';
    const minutes = noData ? null : numeric(r.practice_min),
      recordings = noData ? null : numeric(r.record_cnt),
      validRate = noData ? null : numeric(r.valid_rate);
    if (validRate !== null && validRate > 100) throw Error('APP有效率超出百分数范围');
    if (recordings !== null && !Number.isInteger(recordings)) throw Error('APP录音次数不是整数');
    const status =
      minutes === null || recordings === null || validRate === null
        ? 'nodata'
        : minutes >= thresholds.minutes &&
            recordings >= thresholds.recordings &&
            validRate >= thresholds.validRate
          ? 'pass'
          : 'fail';
    if (!options.thresholds && student.active && r && r.st !== 'nodata' && r.st !== status)
      throw Error(
        `APP网站达标结论与${thresholds.minutes}/${thresholds.recordings}/${thresholds.validRate}标准不一致`,
      );
    return {
      qqId: student.qqId,
      name: student.name,
      minutes,
      recordings,
      validRate,
      status,
      order,
    };
  });
  rows.sort(
    (a, b) =>
      ({ pass: 0, fail: 1, nodata: 2 })[a.status] - { pass: 0, fail: 1, nodata: 2 }[b.status] ||
      (b.minutes ?? 0) - (a.minutes ?? 0) ||
      a.order - b.order,
  );
  const rankings = practiceRankings(rows, context.final);
  if (!selected.size || rows.length !== selected.size) throw Error('班级花名册不完整或重名');
  if (!options.allowAllNoData && rows.every((r) => r.status === 'nodata'))
    throw Error('全班没有可核验的APP数据');
  return {
    ...context,
    rows,
    rankings,
    thresholds,
    ...(binding ? { note: `${binding.name}按后台已绑定账号统计，同名账号待核对。` } : {}),
    counts: {
      pass: rows.filter((r) => r.status === 'pass').length,
      fail: rows.filter((r) => r.status === 'fail').length,
      nodata: rows.filter((r) => r.status === 'nodata').length,
    },
  };
}
export function practiceRankings(rows: PracticeRow[], final: boolean): PracticeReport['rankings'] {
  const displayOrder = new Map(rows.map((r, index) => [r.qqId, index]));
  const metric = (key: 'minutes' | 'recordings' | 'validRate') =>
    final
      ? rows
          .filter((r) => r.status === 'pass')
          .sort(
            (a, b) =>
              (b[key] ?? 0) - (a[key] ?? 0) ||
              displayOrder.get(a.qqId)! - displayOrder.get(b.qqId)!,
          )
          .slice(0, 3)
          .map((r) => r.qqId)
      : [];
  const rankings = {
    minutes: metric('minutes'),
    recordings: metric('recordings'),
    validRate: metric('validRate'),
  };
  return rankings;
}
export interface Reminder {
  key: string;
  studentKey: string[];
  slotId: string;
  day: string;
  label: string;
  category: string;
  teacher: string;
  startAt: number;
  endAt?: number;
  dueAt: number;
  recipientIds: string[];
  recipientNames: string[];
  roomKind: string;
  room: string;
  roomSecret: string;
}
const TASK_SUFFIX = /[《（(].*$/u;
function matchableName(value: string): string {
  return value.replace(TASK_SUFFIX, '').trim();
}
function groupKey(s: string): string {
  return s.replace(/\s+/gu, '').replace(/^第/u, '').replace(TASK_SUFFIX, '');
}
function meetingDetail(value: unknown): string {
  const text = scalarText(value).trim();
  return /^(?:[-—–/]+|无|暂无|待定|待补充|未定|无须|无需|没有|none|null|n\/?a|tbd)$/iu.test(text)
    ? ''
    : text;
}
export interface AppointmentIssueDetail {
  name: string;
  time: string;
  reason: string;
}
export function reminders(
  input: unknown,
  groupData: unknown,
  roster: OpsStudent[],
  forGroupDelivery = true,
  excludedNames: readonly string[] = [],
): { items: Reminder[]; issues: string[]; details: AppointmentIssueDetail[] } {
  const slots = array(input).map(object);
  const groups = groupData == null ? [] : array(object(groupData).groups ?? []).map(object);
  const issues: string[] = [];
  const details: AppointmentIssueDetail[] = [];
  const items: Reminder[] = [];
  for (const slot of slots) {
    const booked = array(slot.booked ?? []).map(String);
    if (!booked.length) continue;
    const date = scalarText(slot.day),
      label = scalarText(slot.label),
      m = label.match(/^(\d{1,2}):(\d{2})/u);
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(date) || !m || Number(m[1]) > 23 || Number(m[2]) > 59) {
      issues.push('预约时间无法解析');
      continue;
    }
    const startAt = Date.parse(`${date}T${m[1]!.padStart(2, '0')}:${m[2]}:00+08:00`);
    const end = label.match(/^\d{1,2}:\d{2}\s*[-~～—–至]\s*(\d{1,2}):(\d{2})\s*$/u);
    const parsedEnd =
      end && Number(end[1]) <= 23 && Number(end[2]) <= 59
        ? Date.parse(`${date}T${end[1]!.padStart(2, '0')}:${end[2]}:00+08:00`)
        : NaN;
    if (!Number.isFinite(startAt)) {
      issues.push('预约日期无法解析');
      continue;
    }
    let names: string[] = [];
    let ambiguousGroup = false;
    for (const name of booked) {
      if (slot.cat === 'show') {
        const matched = groups.filter((g) => groupKey(scalarText(g.name)) === groupKey(name));
        if (matched.length !== 1) {
          ambiguousGroup = true;
          issues.push(matched.length === 0 ? '预约分组未找到' : '预约分组存在重名');
          continue;
        }
        const groupNames = array(matched[0]!.members)
          .map((m) => matchableName(scalarText(object(m).name)))
          .filter(Boolean);
        if (!groupNames.length) {
          ambiguousGroup = true;
          issues.push('预约分组没有成员');
        }
        names.push(...groupNames);
      } else names.push(matchableName(name));
    }
    names = [...new Set(names.filter(Boolean))];
    if (!names.length) {
      if (!ambiguousGroup) issues.push('预约学生姓名无法识别');
      continue;
    }
    const recipients: OpsStudent[] = [];
    let unresolved = ambiguousGroup;
    for (const name of names) {
      if (excludedNames.some((excluded) => matchableName(excluded) === name)) continue;
      const matching = roster.filter((s) => s.name === name);
      const match = matching[0];
      // A teacher's opt-out is an intentional exclusion, not a broken booking to alert about.
      if (matching.length === 1 && !match!.active) continue;
      if (!name || matching.length !== 1 || !match?.active) {
        unresolved = true;
        const reason =
          matching.length > 1
            ? '预约学生在花名册中有重名'
            : match && !match.active
              ? '预约学生在花名册中不是在读'
              : '预约学生不在授权花名册中';
        issues.push(reason);
        if (name) details.push({ name: name.slice(0, 80), time: date + ' ' + m[0], reason });
        continue;
      }
      if (forGroupDelivery && !/^[1-9]\d*$/u.test(match.qqId)) {
        unresolved = true;
        const reason = '预约学生尚未核实QQ群账号';
        issues.push(reason);
        details.push({ name: match.name.slice(0, 80), time: date + ' ' + m[0], reason });
        continue;
      }
      recipients.push(match);
    }
    // Read-only schedules and reflection eligibility still require a complete
    // booking. A group reminder can proceed for the individually verified subset.
    if (!recipients.length || (!forGroupDelivery && unresolved)) continue;
    // Location and teacher enrich the notification; neither determines whether a
    // verified student should be reminded about a verified booking.
    const room = meetingDetail(slot.place_account),
      teacher = meetingDetail(slot.staff_name);
    const recipientIds = recipients.map((student) => student.qqId);
    const slotId = scalarText(slot.id);
    if (!/^\d+$/u.test(slotId)) {
      issues.push('预约缺少稳定时段ID');
      continue;
    }
    const base = [slotId, date, String(startAt), String(slot.cat)];
    const studentKey = recipientIds.map((id) =>
      createHash('sha256')
        .update([...base, id].join('|'))
        .digest('hex'),
    );
    items.push({
      key: createHash('sha256')
        .update([...base, ...[...recipientIds].sort()].join('|'))
        .digest('hex'),
      studentKey,
      slotId,
      day: date,
      label,
      category: String(slot.cat),
      teacher,
      startAt,
      endAt: Number.isFinite(parsedEnd) && parsedEnd > startAt ? parsedEnd : undefined,
      dueAt: startAt - 300000,
      recipientIds,
      recipientNames: recipients.map((student) => student.name),
      roomKind: room ? meetingDetail(slot.place_kind) : '',
      room,
      roomSecret: room ? meetingDetail(slot.place_secret) : '',
    });
  }
  return { items, issues: [...new Set(issues)], details };
}
export interface ReminderTextOptions {
  roomPolicy?: 'website' | 'safe';
  replyToMessageId?: string;
  websitePassword?: { password?: string };
  teacherNotice?: {
    teacher?: string;
    at?: string;
    platform?: string;
    meetingId?: string;
    password?: string;
    conflict?: boolean;
    awaitingNewRoom?: boolean;
    scheduleUncertain?: boolean;
  };
}

export function reminderText(reminder: Reminder, options: ReminderTextOptions = {}): string {
  const label: Record<string, string> = {
    text: '文本考核',
    show: '秀考核',
    guide: '老师总结/见面',
    meet: '老师见面',
  };
  const time = reminder.label.match(/^\d{1,2}:\d{2}/u)?.[0] ?? reminder.label;
  const opening = `${time} 的${label[reminder.category] ?? '预约'}快开始啦`;
  const teacher = reminder.teacher
    ? /老师$/u.test(reminder.teacher)
      ? reminder.teacher
      : reminder.teacher + '老师'
    : '';
  if (options.roomPolicy === 'safe') {
    const openingLine = `${opening}，${teacher ? '记得找' + teacher : '记得提前准备'}。`;
    const notice = options.teacherNotice;
    if (!notice)
      return `${openingLine}\n会议室以老师最新通知为准，找不到就问${teacher ? teacher + '或助教' : '老师或助教'}。`;
    const author = notice.teacher?.trim() || '老师';
    if (notice.scheduleUncertain)
      return `这场${label[reminder.category] ?? '预约'}可能有调整，请以${author}${options.replyToMessageId ? '这条通知' : '最新通知'}为准，记得联系老师确认。`;
    if (notice.conflict)
      return (
        '会议室信息还需核对，请以' +
        author +
        (options.replyToMessageId ? '这条通知' : '最新通知') +
        '为准，也可以直接联系老师或助教确认。'
      );
    if (notice.awaitingNewRoom) return '会议信息更新中，旧信息先不用，请等' + author + '发新通知。';
    const details = notice.meetingId
      ? `会议信息以${author}${notice.at ? ' ' + notice.at + ' 发的通知' : '最近一条通知'}为准：${notice.platform || '会议'} ${notice.meetingId}${notice.password ? '，密码 ' + notice.password : ''}。`
      : `会议信息以${author}最近一条通知为准。`;
    return `${openingLine}\n${details}`;
  }
  if (!reminder.room)
    return teacher
      ? `${opening}，记得提前准备，会议室可以向${teacher}或助教确认。`
      : `${opening}，记得提前准备，具体安排可以联系老师或助教确认。`;
  const kind = reminder.roomKind.replace(/[：:\s]+$/u, '');
  const location = (kind ? kind + '：' : '') + reminder.room;
  const password = options.websitePassword ? options.websitePassword.password : reminder.roomSecret;
  return `${opening}，${teacher ? '记得找' + teacher : '按下面的地点提前准备'}。\n${location}${password ? '\n密码：' + password : ''}`;
}
