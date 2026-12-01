import { shanghaiDay } from './config.js';

const hour = 3_600_000;
const minute = 60_000;
const explicitPlatforms = /\bzoom\b|腾讯会议/giu;
const meetingLabels = /会议(?:号码?|编号|ID|室|链接|平台|密码|通知)|会议(?=\s*[:：\d])|开会(?:地点|地址)/giu;

export interface ParsedMeetingNotice {
  platform: 'Zoom' | '腾讯会议' | '会议';
  meetingId: string;
  password?: string;
  noPassword?: true;
}

export interface RecentMeetingNotice {
  messageId?: string;
  userId: string;
  text: string;
  sentAt: string;
}

export interface SelectedMeetingNotice {
  messageId?: string;
  userId: string;
  at: string;
  sentAt: number;
  effect: 'room' | 'password' | 'waiting' | 'awaiting_new_number' | 'ambiguous' |
    'ambiguous_schedule' | 'cancelled' | 'rescheduled' | 'website';
  allDay: boolean;
  details?: ParsedMeetingNotice;
  passwordChange?: Pick<ParsedMeetingNotice, 'password' | 'noPassword'>;
  previousRoom?: { sentAt: number; details: ParsedMeetingNotice };
}

export interface MeetingAppointment {
  examId?: number;
  slotId: string;
  startAt: number;
  teacher: string;
  category: string;
  groupNames: readonly string[];
}

export interface MeetingNoticeScope {
  appointments: readonly MeetingAppointment[];
  staff: readonly { qqId: string; name: string; role: string }[];
  ownerQq: string;
  complete: boolean;
}

function isMeetingNotice(text: string): boolean {
  return [...text.matchAll(meetingLabels)].length > 0 ||
    ([...text.matchAll(explicitPlatforms)].length > 0 &&
      /[:：]|\d{4,}|会议|房间|链接|密码|改用|换到|改到|改成|使用|用这个|改为|为准|待定|取消/u.test(text));
}

function readMeetingPassword(text: string): Pick<ParsedMeetingNotice, 'password' | 'noPassword'> | undefined {
  const passwords = new Set<string>();
  for (const label of text.matchAll(/(?:会议)?密码\s*(?:改为|改成|换成|是|为)?\s*[:：=]?\s*/gu)) {
    const value = text.slice(label.index + label[0].length);
    if (/^(?:无(?:需|密码)?|不需要|免密码)(?![A-Za-z0-9])/u.test(value)) {
      passwords.add('');
      continue;
    }
    const password = value.match(/^[A-Za-z0-9]{4,8}(?![A-Za-z0-9])/u)?.[0];
    if (!password) return;
    if (/^[ \t]*(?:或(?:者)?|\/|、)[ \t]*[A-Za-z0-9]{4,8}(?![A-Za-z0-9])/u.test(value.slice(password.length))) return;
    passwords.add(password);
  }
  if (passwords.size > 1) return;
  const password = [...passwords][0];
  return password === '' ? { noPassword: true } : password ? { password } : {};
}

export function parseMeetingNotice(input: string): ParsedMeetingNotice | undefined {
  const text = input.normalize('NFKC').trim();
  if (!isMeetingNotice(text) || /(?:会议|房间|地点|链接).{0,8}(?:取消|作废|暂停)|(?:取消|作废|暂停).{0,8}(?:Zoom|腾讯会议|会议)/iu.test(text)) return;
  const explicit = [...text.matchAll(explicitPlatforms)];
  const platforms = new Set(explicit.map(m => m[0].toLowerCase()));
  if (platforms.size > 1) return;
  const labels = [...explicit, ...text.matchAll(meetingLabels)];
  const ids = new Set<string>();
  // Match each whole numeric run, then join only its horizontal separators.
  // Never join across lines, and never take a substring of a longer number.
  for (const candidate of text.matchAll(/\d+(?:(?:[ \t]+|[-–—])\d+)*/gu)) {
    const id = candidate[0].replace(/[ \t–—-]+/gu, '');
    if (id.length < 9 || id.length > 11 || (id.length === 11 && id.startsWith('1') && !explicit.length)) continue;
    const left = text.slice(Math.max(0, candidate.index - 24), candidate.index);
    const right = text.slice(candidate.index + candidate[0].length);
    if (/(?:QQ(?:号)?|手机(?:号)?|电话|微信(?:号)?|密码|口令|群号|学号|账号|联系)[ \t:：#=是为]*$/iu.test(left) ||
      /[ \t]*(?:是|为)?(?:QQ(?:号)?|手机(?:号)?|电话|微信(?:号)?)/iu.test(right.slice(0, 12))) continue;
    if (labels.some(m => {
      const gap = candidate.index - (m.index + m[0].length);
      return gap >= 0 && gap <= 40 &&
        !/\n\s*\n/u.test(text.slice(m.index + m[0].length, candidate.index));
    })) ids.add(id);
  }
  if (ids.size !== 1) return;

  const password = readMeetingPassword(text);
  if (!password) return;
  return {
    platform: platforms.has('zoom') ? 'Zoom' : platforms.has('腾讯会议') ? '腾讯会议' : '会议',
    meetingId: [...ids][0]!,
    ...password,
  };
}

function localMinutes(at: number): number {
  const local = new Date(at + 8 * hour);
  return local.getUTCHours() * 60 + local.getUTCMinutes();
}

const nameKey = (name: string) => name.normalize('NFKC').toLowerCase()
  .replace(/[\s·]/gu, '').replace(/^(?:老师|助教)|(?:老师|助教|姐|哥)$/gu, '');
const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
function identifiesStaff(text: string, name: string): boolean {
  const key = nameKey(name);
  if (!key) return false;
  const token = escapeRe(key);
  return new RegExp(String.raw`(?<![a-z])(?:@?\s*${token}\s*(?:老师|助教|姐|哥)|(?:老师|助教)\s*${token})(?![a-z])`, 'iu').test(text);
}
function groupKeys(text: string): string[] {
  const digits = '零一二三四五六七八九';
  return [...text.matchAll(/(?:第\s*)?([a-z]|\d{1,2}|[一二三四五六七八九十]{1,3})\s*(?:小)?组/giu)]
    .map((m) => {
      const s = m[1]!.toLowerCase();
      if (s.includes('十')) {
        const [t, u] = s.split('十');
        return String((t ? digits.indexOf(t) : 1) * 10 + (u ? digits.indexOf(u) : 0));
      }
      return s.length === 1 && digits.includes(s) ? String(digits.indexOf(s)) : s;
    });
}
function clockHints(text: string, parts: readonly string[]): number[] {
  const numeric = [...text.matchAll(/(?<!\d)([01]?\d|2[0-3]):([0-5]\d)(?!\d)/gu)]
    .map(m => [Number(m[1]), Number(m[2])]);
  const cnNumber = (s: string) => {
    if (/^\d+$/u.test(s)) return Number(s);
    const digits = '零一二三四五六七八九';
    const [t, u] = s.replace('两', '二').split('十');
    return u === undefined ? digits.indexOf(t!) : (t ? digits.indexOf(t) : 1) * 10 + (u ? digits.indexOf(u) : 0);
  };
  for (const m of text.matchAll(/([一二两三四五六七八九十]{1,3}|(?<!\d)\d{1,2})\s*点\s*(半|[零一二三四五六七八九十]{1,3}|\d{1,2})?(?:分)?/gu)) {
    numeric.push([cnNumber(m[1]!), m[2] === '半' ? 30 : m[2] ? cnNumber(m[2]) : 0]);
  }
  return [...new Set(numeric.filter(([h, m]) => h! >= 0 && h! <= 23 && m! >= 0 && m! <= 59)
    .map(([h, m]) => {
      const shifted = h! < 12 && (parts.includes('下午') || parts.includes('晚上')) ? h! + 12 : h!;
      return shifted * 60 + m!;
    }))];
}

function isWholePeriodCancellation(text: string): boolean {
  // An all-quantifier may go before or after the subject. Naming the
  // period's classes as a whole, or declaring a period-wide closure, also
  // suffices. A bare "不上了" or "暂停" could be about one person's plans.
  const normalized = text.trim().replace(/\s+/gu, ' ');
  const period = /^(?:(?:今天|今日|当日) ?)?(?:上午|下午|晚上|今晚|全天) ?(?:的 ?)?/u.exec(normalized);
  if (!period) return false;
  const body = normalized.slice(period[0].length);
  const statement = /^(?:(?<before>全部 ?都|全 ?都|全部|所有|都|一律|全) ?)?(?:(?<subject>预约|考核|会议|会|课程|课次|课|安排|场次) ?)?(?:(?<after>全部 ?都|全 ?都|全部|所有|都|一律|全) ?)?(?<action>取消|停课|不上了|暂停)/u.exec(body);
  if (!statement?.groups) return false;
  const { before, subject, after, action } = statement.groups;
  const entirePeriod = before || after || /^(?:课程|课次|课)$/u.test(subject ?? '') || (action === '停课' && !subject);
  if (!entirePeriod) return false;
  return /^(?: ?了)?(?: ?[哈呀啦])?(?:[ ,，。!！;；]+(?:收到(?:后)?请回复|谢谢(?:大家)?|感谢(?:大家)?配合))*[ ,，。!！;；]*$/u
    .test(body.slice(statement[0].length));
}

function courseScheduleChange(text: string): { original: string; effect: 'rescheduled' | 'ambiguous_schedule' } | undefined {
  const trimmed = text.trim();
  const move = /^(.+?)[\s,，。;；]*改(?:到|成|为)\s*(?:明天|后天)(?:\s*(?:上午|下午|晚上))?(?:\s*(?:(?:[01]?\d|2[0-3]):[0-5]\d|(?:\d{1,2}|[一二两三四五六七八九十]{1,3})\s*点(?:\s*(?:半|[0-5]?\d分?))?))?[\s,，。!！;；]*$/u.exec(trimmed);
  const original = move?.[1]?.trim() ?? trimmed;
  // A change with no replacement date only calls for an acknowledgement.
  const unclear = /^((?:(?:今天|今日|当日)\s*)?(?:上午|下午|晚上|今晚|全天)\s*(?:的\s*)?(?:课程|课次|课|考核|会议))[\s,，]*(?:的\s*)?(?:时间|时段|地点|地址|会议室)\s*(?:有调整|调整了|改了|变了|待定|另行通知)[\s,，。!！;；]*$/u.exec(original);
  if (unclear && !move) return { original: unclear[1]!, effect: 'ambiguous_schedule' };
  if (/^(?:(?:今天|今日|当日)\s*)?(?:(?:上午|下午|晚上|今晚|全天)\s*(?:的\s*)?)?(?:课程|课次|课)\s*(?:只\s*)?取消\s*(?:了\s*)?(?:一|1)\s*场[\s,，。!！;；]*$/u.test(original))
    return { original, effect: 'ambiguous_schedule' };
  // The notice only invalidates the original period. Never use its
  // destination to create or suppress a later website booking.
  if (move && (isWholePeriodCancellation(original) ||
    /^(?:(?:今天|今日|当日)\s*)?(?:上午|下午|晚上|今晚|全天)\s*(?:的\s*)?(?:(?:全部|所有)\s*)?(?:课程|课次|课)\s*(?:全部\s*都|全\s*都|全部|都|一律|全)?$/u.test(original)))
    return { original, effect: 'rescheduled' };
}

export function pickMeetingNotice(
  notices: readonly RecentMeetingNotice[],
  appointment: MeetingAppointment,
  now: number,
  scope: MeetingNoticeScope,
): SelectedMeetingNotice | undefined {
  const start = appointment.startAt;
  if (!Number.isFinite(start) || !Number.isFinite(now)) return;
  const startDay = shanghaiDay(new Date(start));
  const candidates = notices
    .map(notice => ({ notice, sent: Date.parse(notice.sentAt) }))
    .filter(({ sent }) => sent <= now && now - sent < 24 * hour)
    .sort((a, b) => b.sent - a.sent);
  let latestPassword: SelectedMeetingNotice | undefined;
  for (const { notice, sent } of candidates) {
    const text = notice.text.normalize('NFKC');
    const author = scope.staff.find(s => s.qqId === notice.userId);
    const isOwner = notice.userId === scope.ownerQq;
    if (!author && !isOwner) continue;
    if (/[?？]|[吗么][\s.。!！]*$|(?:要不|也许|可能要|考虑|建议|如果|听说|是不是|能不能|改不改)/u.test(text)) continue;
    const courseChange = courseScheduleChange(text);
    // Recognize the same announcement for owners and teachers. The schedule
    // below determines whether it applies to the whole class or just the sender.
    const wholePeriodCancel = isWholePeriodCancellation(text);
    const scopedCourseNotice = wholePeriodCancel || Boolean(courseChange);
    const appointmentLanguage = /考核|老师总结|见面|预约|会议|开会|的会|这(?:组|场|个时段)|Zoom/iu.test(text);
    const restored = appointmentLanguage && /恢复(?:原定|原预约|原安排|原时段)|(?:还是|仍然)?按原(?:定|计划|安排|预约|会议室).{0,6}(?:进行|照常|开)|取消通知作废/u.test(text);
    const cancelled = wholePeriodCancel || (appointmentLanguage &&
      /(?:考核|见面|预约|总结|会议(?!室|号)|的会|这场|这组).{0,12}(?:取消|不进行|不用来了)|(?:取消|暂停).{0,6}(?:考核|见面|预约|总结|会议(?!室|号))/u.test(text) &&
      !/(?:取消|暂停)(?:使用)?(?:原|旧)|不是取消|不取消|取消不了/u.test(text));
    const rescheduled = !cancelled && appointmentLanguage &&
      /改期|改(?:到|成|为)\s*(?:明天|后天|下周|[上下]午|晚上|\d{1,2}\s*[:点]|[一二两三四五六七八九十]+\s*点)|(?:时间|时段).{0,8}(?:改|调整|推迟|提前|另行)/u.test(text);
    const invalidated = /(?:旧|原|刚才的).{0,12}(?:号|会议室|链接|密码).{0,35}(?:不用|停用|作废|无效|取消|别用|失效|不再用)|(?:会议号|Zoom|腾讯会议).{0,35}(?:不要再用|不用了|别用|停用|作废|无效)|(?:新号|新会议室|新链接|新密码).{0,8}(?:待定|稍后|晚点|另发|再发)/iu.test(text);
    const passwordChanged = /密码.{0,8}(?:改了|改成|改为|换成)|新(?:的|会议)?密码/u.test(text);
    const explicitChange = /改用|换成|改到|切换|更新|更换|为准/u.test(text);
    if (!courseChange && !restored && !cancelled && !rescheduled && !invalidated && !passwordChanged && !isMeetingNotice(text)) continue;
    const scopeText = courseChange?.original ??
      (rescheduled ? text.split(/改期|改(?:到|成|为)|调整(?:到|为)?|推迟(?:到)?|提前(?:到)?/u)[0]! : text);
    const parts = [...new Set((scopeText.match(/上午|下午|晚上|今晚/gu) ?? [])
      .map(part => part === '今晚' ? '晚上' : part))];
    const day = shanghaiDay(new Date(sent));
    const dates = [...scopeText.matchAll(/(?<!\d)(?:20\d{2}[-/](\d{1,2})[-/](\d{1,2})|(\d{1,2})月(\d{1,2})[日号])(?!\d)/gu)];
    const calendarMatch = dates.map(m => m[1]
      ? m[0].slice(0, 4) + '-' + m[1].padStart(2, '0') + '-' + m[2]!.padStart(2, '0') === startDay
      : m[3]!.padStart(2, '0') + '-' + m[4]!.padStart(2, '0') === startDay.slice(5));
    if (calendarMatch.length && !calendarMatch.includes(true)) continue;
    const relative = [...new Set(scopeText.match(/今天|今日|今晚|明天|明早|明晚|后天|昨天/gu) ?? [])];
    const relativeOffsets = relative.map(value => value === '后天' ? 2 : value === '昨天' ? -1 : /明/u.test(value) ? 1 : 0);
    if (relativeOffsets.length &&
      !relativeOffsets.some(offset => shanghaiDay(new Date(sent + offset * 24 * hour)) === startDay)) continue;
    if (!calendarMatch.length && !relativeOffsets.length && day !== startDay) continue;
    const times = clockHints(scopeText, parts);
    const groups = groupKeys(scopeText);
    const namedStaff = scope.staff.filter(s => identifiesStaff(scopeText, s.name));
    if (namedStaff.length > 1 || parts.length > 1 || new Set(relativeOffsets).size > 1 || calendarMatch.includes(false)) continue;
    const namedTeacher = namedStaff[0] ? nameKey(namedStaff[0].name) : '';
    const authorTeacher = author ? nameKey(author.name) : '';
    const delegate = isOwner || /助教|教务|\bTA\b/iu.test(author?.role ?? '');
    const categoryHints = [
      ...(/文本考核/u.test(scopeText) ? ['text'] : []),
      ...(/秀考核|表演考核/u.test(scopeText) ? ['show'] : []),
      ...(/老师总结|秀总结/u.test(scopeText) ? ['guide'] : []),
      ...(/老师见面/u.test(scopeText) ? ['meet', 'guide'] : []),
    ];
    const sameScope = (slot: MeetingAppointment) => {
      if (shanghaiDay(new Date(slot.startAt)) !== startDay) return false;
      const local = localMinutes(slot.startAt);
      const part = local < 12 * 60 ? '上午' : local < 18 * 60 ? '下午' : '晚上';
      if (parts.length && !parts.includes(part)) return false;
      if (times.length && !times.includes(local)) return false;
      if (categoryHints.length && !categoryHints.includes(slot.category)) return false;
      if (groups.length && !slot.groupNames.flatMap(groupKeys).some(g => groups.includes(g))) return false;
      return true;
    };
    if (!sameScope(appointment)) continue;
    const contextual = scope.appointments.filter(sameScope);
    const authorHasAppointment = Boolean(authorTeacher && contextual.some(s => nameKey(s.teacher) === authorTeacher));
    // Unqualified owner notices apply to the class, even if it has more than
    // one teacher. A teacher can only change their own matching bookings.
    if (scopedCourseNotice && !isOwner &&
      (!authorHasAppointment || scope.staff.some(s => s.qqId !== notice.userId && nameKey(s.name) === authorTeacher))) continue;
    const teacher = scopedCourseNotice
      ? (isOwner ? '' : authorTeacher)
      : namedTeacher || (authorHasAppointment ? authorTeacher : '');
    const matched = teacher ? contextual.filter(s => nameKey(s.teacher) === teacher) : contextual;
    const partialSchedule = /(?:这|那|其中|某)(?:一)?(?:场|组|个)|单独/u.test(scopeText) ||
      /(?:取消|不进行|改期|调整)\s*(?:了\s*)?(?:\d{1,2}|[一二两三四五六七八九十]+)\s*场|(?:一|1)\s*场(?:取消|改期)/u.test(text);
    const allDay = Boolean(!partialSchedule && teacher && !times.length && !groups.length &&
      /(?:今天|今日|今晚|上午|下午|晚上|全天|当日)/u.test(scopeText) &&
      /统一|全部|所有|(?:都|均|全)(?:用|在|改|换)|一律|通用/u.test(scopeText));
    const scheduleWide = wholePeriodCancel || Boolean(!partialSchedule && teacher &&
      (cancelled || rescheduled) && !times.length && !groups.length &&
      /今天|今日|今晚|上午|下午|晚上|全天|当日/u.test(scopeText));
    if (!matched.some(s => s.examId === appointment.examId && s.slotId === appointment.slotId &&
      s.startAt === start && s.category === appointment.category)) continue;
    const sentMinute = localMinutes(sent);
    const at = String(Math.floor(sentMinute / 60)).padStart(2, '0') + ':' + String(sentMinute % 60).padStart(2, '0');
    const source = { userId: notice.userId, at, sentAt: sent, ...(notice.messageId ? { messageId: notice.messageId } : {}) };
    if (courseChange) return { ...source, allDay: false, effect: courseChange.effect };
    if (!allDay && !scheduleWide) {
      if (!teacher && (!delegate || (!times.length && !groups.length))) continue;
      if (!times.length && !groups.length && !parts.length && now - sent > 2 * hour &&
        !cancelled && !rescheduled && !invalidated && !passwordChanged && !restored && !explicitChange) continue;
      if (!scope.complete || matched.length !== 1 || times.length > 1 || groups.length > 1) {
        if (teacher && (cancelled || rescheduled) ||
          (cancelled || rescheduled) && (times.length || groups.length))
          return { ...source, allDay: false, effect: 'ambiguous_schedule' };
        if ((times.length || groups.length) && (cancelled || rescheduled || invalidated || passwordChanged ||
          explicitChange))
          return { ...source, allDay: false, effect: 'ambiguous' };
        continue;
      }
    }
    if (restored || cancelled || rescheduled) {
      const newTime = rescheduled ? text.slice(scopeText.length) : '';
      const newTimes = clockHints(newTime, newTime.match(/上午|下午|晚上/gu) ?? parts);
      // A change notice only invalidates the old time. A booking already
      // confirmed by the website at the new time is still actionable.
      const alreadyMoved = rescheduled && !/明天|明早|明晚|后天|下周|\d月\d/u.test(newTime) &&
        newTimes.length === 1 && newTimes[0] === localMinutes(start);
      if (latestPassword && (restored || alreadyMoved)) return latestPassword;
      return { ...source, allDay,
        effect: restored || alreadyMoved ? 'website' : cancelled ? 'cancelled' : 'rescheduled' };
    }
    // If the old room is invalidated, do not mistake an old number in that
    // same notice for the replacement. Only parse the explicitly new clause.
    const replacement = invalidated ? /(?:改用|换成|切换到|新(?:会议)?号(?:码)?|新会议室)\s*[:：为是]?\s*((?:\d|Zoom|腾讯会议).*)$/isu.exec(text) : undefined;
    const details = invalidated
      ? replacement ? parseMeetingNotice('会议号：' + replacement[1]) : undefined
      : parseMeetingNotice(text);
    // Retiring a password is not the same as retiring its meeting room. Only
    // pair the new password with the website room when no room change is stated.
    const passwordOnly = text.replace(
      /(?:(不确定|无法确认|还没确认|不知道|可能|好像|是否)\s*)?(?:会议(?:号码?|室|链接)|房间)\s*(?:(?:保持\s*)?不变|照旧|还是\s*原来的?|(?:和\s*原来\s*)?一样)(?=$|[\s,，。;；!！]|(?:旧|新)?密码)/gu,
      (clause: string, hedge?: string) => hedge ? clause : '',
    );
    const passwordChange = passwordChanged &&
      !/Zoom|腾讯会议|会议(?:号|室|链接|平台)|房间|链接|(?:旧|原|新)号/iu.test(passwordOnly)
      ? readMeetingPassword(passwordOnly.replace(/(?:旧|原(?:来的)?)\s*(?:会议)?密码\s*(?:不用了?|停用|作废|无效|别用|失效|不再用)(?=$|[\s,，。;；!！])/gu, ''))
      : undefined;
    if (!details && (passwordChange?.password || passwordChange?.noPassword)) {
      // A password update cannot restore a canceled slot or a withdrawn room.
      // Look back for the most recent applicable room or schedule decision.
      latestPassword ??= { ...source, allDay, effect: 'password', passwordChange };
      continue;
    }
    if (latestPassword && details)
      return { ...latestPassword, previousRoom: { sentAt: sent, details } };
    if (latestPassword && !invalidated && !explicitChange) continue;
    return { ...source, allDay,
      effect: details ? 'room' : invalidated || passwordChanged ? 'awaiting_new_number' : 'waiting', details };
  }
  return latestPassword;
}
