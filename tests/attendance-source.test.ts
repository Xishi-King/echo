import { describe, expect, it } from 'vitest';
import {
  ATTENDANCE_REASON,
  AttendanceSourceError,
  UnavailableAttendanceSource,
  verifyAttendanceResult,
  type AttendanceBooking,
} from '../src/class-ops/attendance-source.js';

const booking = (studentQqId: string, attempt: 1 | 2 = 1): AttendanceBooking => ({
  key: `9|s1|${attempt}|${studentQqId}`,
  groupId: '100',
  examId: 9,
  slotId: `s${attempt}`,
  day: '2026-11-24',
  startAt: Date.parse(`2026-11-24T1${attempt}:00:00+08:00`),
  category: 'text',
  studentQqId,
  studentName: '学生' + studentQqId,
  attempt,
});

const bookings = [booking('4001'), booking('4002'), booking('4003', 2)];

describe('未核验的到勤来源', () => {
  it('默认适配器不联网也不编状态，直接明确报未核验', async () => {
    const source = new UnavailableAttendanceSource();
    await expect(
      source.read({
        groupId: '100',
        classCode: 'M1-9001',
        from: '2026-11-18',
        to: '2026-11-24',
        bookings,
      }),
    ).rejects.toMatchObject({ reasonCode: ATTENDANCE_REASON.unverified });
  });

  it('未核验的错误信息写清班级、区间与预约条数，便于交接', async () => {
    const source = new UnavailableAttendanceSource();
    const error = await source
      .read({
        groupId: '100',
        classCode: 'M1-9001',
        from: '2026-11-18',
        to: '2026-11-24',
        bookings,
      })
      .catch((value: unknown) => value);
    expect(error).toBeInstanceOf(AttendanceSourceError);
    expect((error as Error).message).toContain('M1-9001');
    expect((error as Error).message).toContain('3条预约');
  });
});

describe('到勤结果校验', () => {
  it('完整结果按预约逐条映射，未出现记录的学生留给上层记为未登记', () => {
    const records = verifyAttendanceResult(
      {
        complete: true,
        asOf: '2026-11-25T00:10:00+08:00',
        records: [
          { bookingKey: bookings[0]!.key, status: 'present' },
          { bookingKey: bookings[1]!.key, status: 'leave' },
        ],
      },
      bookings,
    );
    expect(records.get(bookings[0]!.key)?.status).toBe('present');
    expect(records.get(bookings[1]!.key)?.status).toBe('leave');
    expect(records.has(bookings[2]!.key)).toBe(false);
  });

  it('不完整的结果一律不采用，避免把未登记误判成缺勤', () => {
    expect(() =>
      verifyAttendanceResult({ complete: false, asOf: '', records: [] }, bookings),
    ).toThrow(/不完整/u);
  });

  it('未知预约、重复记录、非法状态都按来源异常处理', () => {
    expect(() =>
      verifyAttendanceResult(
        { complete: true, asOf: '', records: [{ bookingKey: 'not-a-booking', status: 'present' }] },
        bookings,
      ),
    ).toThrow(/未知预约/u);
    expect(() =>
      verifyAttendanceResult(
        {
          complete: true,
          asOf: '',
          records: [
            { bookingKey: bookings[0]!.key, status: 'present' },
            { bookingKey: bookings[0]!.key, status: 'absent' },
          ],
        },
        bookings,
      ),
    ).toThrow(/重复/u);
    expect(() =>
      verifyAttendanceResult(
        {
          complete: true,
          asOf: '',
          records: [{ bookingKey: bookings[0]!.key, status: 'late' as 'present' }],
        },
        bookings,
      ),
    ).toThrow(/状态/u);
  });
});
