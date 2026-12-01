import { describe, expect, it } from 'vitest';
import { parseMeetingNotice, pickMeetingNotice, type MeetingAppointment } from '../src/class-ops/meeting-notice.js';
import { classOpsConfigSchema } from '../src/class-ops/config.js';
import { ClassOpsStore } from '../src/class-ops/store.js';

const at = (time: string) => Date.parse('2026-11-09T' + time + ':00+08:00');
const notice = (text: string, time: string, userId = '900') =>
  ({ text, sentAt: new Date(at(time)).toISOString(), userId });
const a: MeetingAppointment = { slotId: '1', startAt: at('16:00'), teacher: '测试甲老师', category: 'show', groupNames: ['第一组'] };
const staff = [
  { qqId: '900', name: '测试甲老师', role: '教师' },
  { qqId: '901', name: '测试助教', role: '助教' },
  { qqId: '902', name: '测试乙老师', role: '教师' },
];
const scope = (...appointments: MeetingAppointment[]) => ({ appointments, staff, ownerQq: '800', complete: true });

describe('meeting notices', () => {
  it('normalizes full-width numbers and horizontal spacing without inventing a password', () => {
    expect(parseMeetingNotice('今天开会：Ｚｏｏｍ １２３　４５６ ７８９')).toEqual({
      platform: 'Zoom', meetingId: '123456789',
    });
    expect(parseMeetingNotice('腾讯会议：987654321\n密码：Ab12')).toEqual({
      platform: '腾讯会议', meetingId: '987654321', password: 'Ab12',
    });
    expect(parseMeetingNotice('Zoom：123-456-789，密码改为 Ab12')).toEqual({
      platform: 'Zoom', meetingId: '123456789', password: 'Ab12',
    });
    expect(parseMeetingNotice('会议号：123456789；密码：无')).toEqual({
      platform: '会议', meetingId: '123456789', noPassword: true,
    });
  });
  it.each([
    '123456789 密码9999',
    '会议号：12345678901',
    'Zoom：联系手机号 12345678901',
    '腾讯会议：QQ号 123456789',
    'Zoom：123456789012',
    'Zoom：123456789 或 987654321',
    'Zoom：123456789；腾讯会议：123456789',
    'Zoom：123456789；密码 9999 或 8888',
    'Zoom：123456789；旧密码 9999，新密码 Ab12',
    'Zoom：123456789；会议取消',
  ])('does not publish unsafe credentials from %s', (text) => {
    expect(parseMeetingNotice(text)).toBeUndefined();
  });
  it('skips wrong slots and expired or future messages, retaining the newest matching correction', () => {
    const older = notice('下午 16:00 Zoom：123456789，密码 9999', '12:00');
    const newest = notice('下午 16:00 改用腾讯会议：987654321，密码 Ab12', '15:52');
    const notices = [
      notice('今晚 20:00 腾讯会议：321654987', '15:53'),
      notice('明天 16:00 腾讯会议：321654987', '15:54'),
      notice('11月10日 16:00 腾讯会议：321654987', '15:54'),
      notice('上午 11:00 腾讯会议：321654987', '15:54'),
      notice('下午 16:00 腾讯会议：321654987', '15:56'),
      older, newest,
    ];
    expect(pickMeetingNotice(notices, a, at('15:55'), scope(a))).toMatchObject({
      userId: '900', at: '15:52', effect: 'room',
      details: { platform: '腾讯会议', meetingId: '987654321', password: 'Ab12' },
    });
    expect(pickMeetingNotice([notice('Zoom：123456789', '13:30')], a, at('15:55'), scope(a))).toBeUndefined();
    expect(pickMeetingNotice([notice('昨天 16:00 Zoom：123456789', '09:50')], a, at('15:55'), scope(a))).toBeUndefined();
  });
  it('references a newer but ambiguous notice instead of falling back to old credentials', () => {
    const selected = pickMeetingNotice([
      notice('16:00 Zoom：123456789，密码 9999', '15:45'),
      notice('16:00 Zoom：123456789 或 987654321，密码 9999', '15:54', '901'),
    ], a, at('15:55'), scope(a));
    expect(selected).toMatchObject({ userId: '901', at: '15:54', effect: 'waiting' });
    expect(selected?.details).toBeUndefined();
  });
  it('does not project a teacher or assistant notice onto another teacher in the same time slot', () => {
    const b = { ...a, slotId: '2', teacher: '测试乙老师', groupNames: ['第二组'] };
    const s = scope(a, b);
    const own = [notice('下午四点的考核改用 Zoom：123456789', '15:54')];
    expect(pickMeetingNotice(own, a, at('15:55'), s)?.details?.meetingId).toBe('123456789');
    expect(pickMeetingNotice(own, b, at('15:55'), s)).toBeUndefined();
    const ambiguous = pickMeetingNotice([notice('16:00 改用 Zoom：123456789', '15:54', '901')], a, at('15:55'), s);
    expect(ambiguous?.effect).toBe('ambiguous');
    expect(ambiguous?.details).toBeUndefined();
    const named = [notice('测试乙老师 16:00 改用 Zoom：123456789', '15:54', '901')];
    expect(pickMeetingNotice(named, a, at('15:55'), s)).toBeUndefined();
    expect(pickMeetingNotice(named, b, at('15:55'), s)?.details?.meetingId).toBe('123456789');
  });
  it('requires a group selector for concurrent groups taught by the same teacher', () => {
    const b = { ...a, slotId: '2', groupNames: ['2组'] };
    const s = scope(a, b);
    const ambiguous = pickMeetingNotice([notice('16:00 改用 Zoom：123456789', '15:54')], a, at('15:55'), s);
    expect(ambiguous?.effect).toBe('ambiguous');
    expect(ambiguous?.details).toBeUndefined();
    const scoped = [notice('第二组改用 Zoom：123456789', '15:54', '901')];
    expect(pickMeetingNotice(scoped, a, at('15:55'), s)).toBeUndefined();
    expect(pickMeetingNotice(scoped, b, at('15:55'), s)?.effect).toBe('room');
  });
  it('uses an explicitly day-wide notice for the author’s appointments, not other teachers', () => {
    const b = { ...a, slotId: '2', startAt: at('17:00') };
    const c = { ...a, slotId: '3', teacher: '测试乙老师' };
    const s = scope(a, b, c);
    const n = [notice('今天我的考核都用 Zoom：123456789', '09:00')];
    expect(pickMeetingNotice(n, a, at('15:55'), s)).toMatchObject({ allDay: true, effect: 'room' });
    expect(pickMeetingNotice(n, b, at('16:55'), s)?.details?.meetingId).toBe('123456789');
    expect(pickMeetingNotice(n, c, at('15:55'), s)).toBeUndefined();
  });
  it.each([
    ['下午的会取消', 'cancelled'],
    ['16:00 的秀考核改到下午五点半', 'rescheduled'],
    ['下午的会改到 4 点半', 'rescheduled'],
    ['下午的会改到 4点30', 'rescheduled'],
    ['16:00 Zoom：123456789 是旧号，别用，新号我晚点发', 'awaiting_new_number'],
    ['16:00 旧会议号不用，改用 Zoom：987654321', 'room'],
    ['16:00 旧号不用，新号 987654321', 'room'],
    ['16:00 的考核恢复原安排', 'website'],
  ])('recognizes a scoped state instead of publishing an obsolete number: %s', (input, effect) => {
    const selected = pickMeetingNotice([notice(input, '15:54')], a, at('15:55'), scope(a));
    expect(selected?.effect).toBe(effect);
    if (effect === 'room') expect(selected?.details?.meetingId).toBe('987654321');
    else expect(selected?.details).toBeUndefined();
  });
  it.each([
    ['下午的会取消', 'cancelled'],
    ['下午的会都取消', 'cancelled'],
    ['今天下午的课全部取消', 'cancelled'],
    ['今天下午的课不上了', 'cancelled'],
    ['今天下午的课停课', 'cancelled'],
    ['下午的会改到明天', 'rescheduled'],
    ['下午这场会取消', 'ambiguous_schedule'],
    ['下午的会取消一场', 'ambiguous_schedule'],
    ['下午的会取消两场中的一场', 'ambiguous_schedule'],
  ])('keeps a period-wide schedule update within the author’s appointments: %s', (text, effect) => {
    const second = { ...a, examId: 2, startAt: at('17:00') };
    const morning = { ...a, slotId: '3', startAt: at('11:00') };
    const otherTeacher = { ...a, slotId: '4', teacher: '测试乙老师' };
    const s = scope(a, second, morning, otherTeacher);
    const notices = [notice(text, '10:00')];
    expect(pickMeetingNotice(notices, a, at('15:55'), s)?.effect).toBe(effect);
    expect(pickMeetingNotice(notices, second, at('16:55'), s)?.effect).toBe(effect);
    expect(pickMeetingNotice(notices, morning, at('10:55'), s)).toBeUndefined();
    expect(pickMeetingNotice(notices, otherTeacher, at('15:55'), s)).toBeUndefined();
  });
  it('uses the booking to establish the sender’s own scope, without granting an unscheduled assistant authority', () => {
    const assistantAppointment = { ...a, slotId: '2', teacher: '测试助教' };
    const text = '今天下午的课不上了';
    const fromAssistant = [notice(text, '10:00', '901')];
    expect(pickMeetingNotice(fromAssistant, a, at('15:55'), scope(a))).toBeUndefined();
    const s = scope(a, assistantAppointment);
    expect(pickMeetingNotice(fromAssistant, a, at('15:55'), s)).toBeUndefined();
    expect(pickMeetingNotice(fromAssistant, assistantAppointment, at('15:55'), s)?.effect).toBe('cancelled');
  });
  it('does not treat an ambiguous staff name as proof of ownership of a booking', () => {
    const s = { ...scope(a), staff: [...staff, { qqId: '903', name: '测试甲', role: '教师' }] };
    expect(pickMeetingNotice([notice('今天下午的课不上了', '10:00')], a, at('15:55'), s)).toBeUndefined();
  });
  it.each([
    ['下午的课取消，改到明天', 1],
    ['下午的课取消，改到后天', 2],
    ['下午的课取消，改到明天上午10:00', 1],
    ['今天下午的课改到明天', 1],
    ['今天下午的课程改到后天', 2],
  ] as const)('only invalidates the original period when a teacher says %s', (text, days) => {
    const second = { ...a, slotId: '2', startAt: at('17:00') };
    const other = { ...a, slotId: '3', teacher: '测试乙老师' };
    const morning = { ...a, slotId: '4', startAt: at('11:00') };
    const confirmed = { ...a, slotId: '5', startAt: at('14:00') + days * 86_400_000 };
    const s = scope(a, second, other, morning, confirmed);
    const notices = [notice(text, '10:00')];
    expect(pickMeetingNotice(notices, a, at('15:55'), s)?.effect).toBe('rescheduled');
    expect(pickMeetingNotice(notices, second, at('16:55'), s)?.effect).toBe('rescheduled');
    expect(pickMeetingNotice(notices, other, at('15:55'), s)).toBeUndefined();
    expect(pickMeetingNotice(notices, morning, at('10:55'), s)).toBeUndefined();
    expect(pickMeetingNotice(notices, confirmed, confirmed.startAt - 300_000, s)).toBeUndefined();
  });
  it.each([
    '今天下午的课取消，改到明天',
    '今天下午的课改到明天',
    '今天下午的课程改到后天',
  ])('applies an owner’s class-wide move across teachers, even with incomplete scope: %s', (text) => {
    const other = { ...a, slotId: '2', startAt: at('17:00'), teacher: '测试乙老师' };
    const morning = { ...a, slotId: '3', startAt: at('11:00') };
    const evening = { ...a, slotId: '4', startAt: at('20:00') };
    const notices = [notice(text, '10:00', '800')];
    const s = scope(a, other, morning, evening);
    expect(pickMeetingNotice(notices, a, at('15:55'), s)?.effect).toBe('rescheduled');
    expect(pickMeetingNotice(notices, other, at('16:55'), { ...s, complete: false })?.effect).toBe('rescheduled');
    expect(pickMeetingNotice(notices, morning, at('10:55'), s)).toBeUndefined();
    expect(pickMeetingNotice(notices, evening, at('19:55'), s)).toBeUndefined();
    const ownerTeaches = { ...s, staff: staff.map(s => s.qqId === '900' ? { ...s, qqId: '800' } : s) };
    expect(pickMeetingNotice(notices, other, at('16:55'), ownerTeaches)?.effect).toBe('rescheduled');
    expect(pickMeetingNotice([notice(text, '10:00', '901')], a, at('15:55'), s)).toBeUndefined();
  });
  it.each(['课取消一场', '今天下午的课取消一场', '今天下午的课只取消一场', '下午的课取消一场，改到明天'])(
    'reports an unspecified partial cancellation without guessing which slot: %s', (text) => {
      const second = { ...a, slotId: '2', startAt: at('17:00') };
      const other = { ...a, slotId: '3', teacher: '测试乙老师' };
      const notices = [notice(text, '15:50')];
      const s = scope(a, second, other);
      expect(pickMeetingNotice(notices, a, at('15:55'), s)?.effect).toBe('ambiguous_schedule');
      expect(pickMeetingNotice(notices, second, at('16:55'), s)?.effect).toBe('ambiguous_schedule');
      expect(pickMeetingNotice(notices, other, at('15:55'), s)).toBeUndefined();
      expect(pickMeetingNotice(notices, a, at('15:55'), scope(a))?.effect).toBe('ambiguous_schedule');
      const owner = [notice(text, '15:50', '800')];
      expect(pickMeetingNotice(owner, a, at('15:55'), s)?.effect).toBe('ambiguous_schedule');
      expect(pickMeetingNotice(owner, other, at('15:55'), s)?.effect).toBe('ambiguous_schedule');
      const evening = { ...other, slotId: '4', startAt: at('20:00') };
      if (text.includes('下午'))
        expect(pickMeetingNotice(owner, evening, at('19:55'), scope(a, second, other, evening))).toBeUndefined();
    },
  );
  it.each(['下午的课取消，可能要改到明天', '下午的课取消，改到明天吗', '课取消一场活动'])(
    'does not act on uncertain moves or unrelated fragments: %s', (text) => {
      expect(pickMeetingNotice([notice(text, '15:50')], a, at('15:55'), scope(a))).toBeUndefined();
    },
  );
  it('lets only the authorized owner explicitly cancel all appointments in a class period', () => {
    const second = { ...a, slotId: '2', startAt: at('17:00'), teacher: '测试乙老师' };
    const morning = { ...a, slotId: '3', startAt: at('11:00') };
    const evening = { ...a, slotId: '4', startAt: at('20:00') };
    const s = scope(a, second, morning);
    const text = '今天下午全部取消';
    expect(pickMeetingNotice([notice(text, '10:00', '800')], a, at('15:55'), s)?.effect).toBe('cancelled');
    expect(pickMeetingNotice([notice(text, '10:00', '800')], second, at('16:55'), s)?.effect).toBe('cancelled');
    expect(pickMeetingNotice([notice(text, '10:00', '800')], morning, at('10:55'), s)).toBeUndefined();
    expect(pickMeetingNotice([notice(text, '10:00', '901')], a, at('15:55'), s)).toBeUndefined();
    expect(pickMeetingNotice([notice('今天下午全部请假取消', '10:00', '800')], a, at('15:55'), s)).toBeUndefined();
    const ownerAlsoTeaches = { ...s, staff: [...staff, { qqId: '800', name: a.teacher, role: '教师' }] };
    expect(pickMeetingNotice([notice(text, '10:00', '800')], second, at('16:55'), ownerAlsoTeaches)?.effect).toBe('cancelled');
    const tonight = [notice('今晚全部取消', '10:00', '800')];
    const allPeriods = scope(a, second, morning, evening);
    expect(pickMeetingNotice(tonight, a, at('15:55'), allPeriods)).toBeUndefined();
    expect(pickMeetingNotice(tonight, evening, at('19:55'), allPeriods)?.effect).toBe('cancelled');
  });
  it.each([
    '今天下午所有课取消',
    '今天下午的课全部取消',
    '今天下午全部取消，收到请回复',
    '今天下午的课程全部取消了哈，谢谢大家！',
    '今天下午全部场次取消呀',
    '今天下午的课次一律取消',
    '今天下午所有安排取消。收到后请回复，谢谢。',
    '今天下午的课全部都取消',
    '今天下午的课全取消',
    '今天下午的课全都取消',
    '今天下午的课取消',
    '今天下午的课不上了',
    '今天下午的课停课',
    '今天下午停课，收到请回复',
    '今天下午的课程暂停',
    '今天下午的安排全部都暂停',
  ])('recognizes a clear owner-wide announcement across teachers without expanding the period: %s', (text) => {
    const second = { ...a, slotId: '2', startAt: at('17:00'), teacher: '测试乙老师' };
    const morning = { ...a, slotId: '3', startAt: at('11:00') };
    const evening = { ...a, slotId: '4', startAt: at('20:00') };
    const s = scope(a, second, morning, evening);
    const notices = [notice(text, '10:00', '800')];
    expect(pickMeetingNotice(notices, a, at('15:55'), s)?.effect).toBe('cancelled');
    expect(pickMeetingNotice(notices, second, at('16:55'), s)?.effect).toBe('cancelled');
    expect(pickMeetingNotice(notices, morning, at('10:55'), s)).toBeUndefined();
    expect(pickMeetingNotice(notices, evening, at('19:55'), s)).toBeUndefined();
    expect(pickMeetingNotice([notice(text, '10:00', '901')], a, at('15:55'), s)).toBeUndefined();
  });
  it.each([
    '今天下午全部请假取消',
    '今天下午的课全部取消吗？',
    '今天下午的课全部取消吗',
    '今天下午的会全部取消吗',
    '今天下午的课不取消，谢谢',
    '今天下午的课全部取消一场',
    '今天下午的课全取消一场',
    '今天下午的课停课吗',
    '今天下午的课不上了？',
    '今天下午不上了',
    '今天下午暂停',
    '今天下午全体请假取消',
  ])('does not treat a question, different action, or partial change as a class-wide cancellation: %s', (text) => {
    const s = { ...scope(a), staff: [...staff, { qqId: '800', name: a.teacher, role: '教师' }] };
    expect(pickMeetingNotice([notice(text, '10:00', '800')], a, at('15:55'), s)).toBeUndefined();
  });
  it.each(['都改用', '全部改用', '统一改用', '均改用', '全改用'])('uses %s for all appointments of this teacher in the period only', (change) => {
    const second = { ...a, slotId: '2', startAt: at('17:00') };
    const other = { ...a, slotId: '3', teacher: '测试乙老师' };
    const s = scope(a, second, other);
    const n = [notice('下午的会' + change + ' Zoom：987654321', '15:50')];
    expect(pickMeetingNotice(n, a, at('15:55'), s)?.details?.meetingId).toBe('987654321');
    expect(pickMeetingNotice(n, second, at('16:55'), s)?.details?.meetingId).toBe('987654321');
    expect(pickMeetingNotice(n, other, at('15:55'), s)).toBeUndefined();
  });
  it.each([
    '密码改成Ab12',
    '会议号不变，密码改成Ab12',
    '会议号还是原来的，密码改成Ab12',
    '会议号和原来一样，密码改成Ab12',
    '会议号保持不变，密码改成Ab12',
    '旧密码不用，新密码Ab12',
  ])('extracts a password-only update from %s without assuming a meeting number', (text) => {
    expect(pickMeetingNotice([notice('16:00 ' + text, '15:54')], a, at('15:55'), scope(a)))
      .toMatchObject({ effect: 'password', passwordChange: { password: 'Ab12' } });
  });
  it.each([
    '旧会议号不用，新密码Ab12',
    '会议号还是原来的吗，旧会议号不用，新密码Ab12',
    '不确定会议号还是原来的，密码改成Ab12',
  ])('does not pair a password with a withdrawn or unconfirmed room: %s', (text) => {
    expect(pickMeetingNotice([notice('16:00 ' + text, '15:54')], a, at('15:55'), scope(a)))
      .toMatchObject({ effect: 'awaiting_new_number' });
  });
  it('does not infer a password when multiple replacements were stated', () => {
    expect(pickMeetingNotice([notice('16:00 旧密码不用，新密码Ab12或Cd34', '15:54')], a, at('15:55'), scope(a)))
      .toMatchObject({ effect: 'awaiting_new_number' });
  });
  it('ignores tentative discussions and messages from students', () => {
    expect(pickMeetingNotice([
      notice('16:00 改用 Zoom：123456789', '15:54', '1'),
      notice('16:00 要不改用 Zoom：123456789？', '15:53'),
    ], a, at('15:55'), scope(a))).toBeUndefined();
  });
  it('reads only the authorized group’s staff and owner within the lookback', () => {
    const ops = new ClassOpsStore(':memory:', classOpsConfigSchema.parse({
      enabled: true, ownerQq: '800',
      groups: [
        { id: '100', name: '测试班甲', classCode: 'M1-1001', staff: [{ qqId: '900', name: '测试老师', role: '教师' }], roster: [] },
        { id: '101', name: '测试班乙', classCode: 'M1-1002', staff: [], roster: [] },
      ],
      integrations: {
        appPractice: { enabled: false, times: [], timezone: 'Asia/Shanghai', reason: 'test' },
        assessmentReminders: { enabled: false, leadMinutes: 5, reason: 'test' },
      },
    }));
    try {
      const add = (groupId: string, messageId: string, userId: string, time: string) =>
        ops.capture({ groupId, messageId, atAll: false, ...notice('Zoom：123456789', time, userId) });
      add('100', '1', '900', '09:00');
      add('100', '2', '900', '15:01');
      add('100', '3', '800', '15:02');
      add('100', '4', '902', '15:03');
      add('101', '5', '800', '15:04');
      expect(ops.recentMeetingNotices('100', new Date(at('10:00')).toISOString()).map(n => n.userId)).toEqual(['800', '900']);
      expect(() => ops.recentMeetingNotices('102', new Date(at('10:00')).toISOString())).toThrow('该班级尚未授权');
    } finally {
      ops.close();
    }
  });
});
