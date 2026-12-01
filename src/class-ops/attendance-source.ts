import type { AttendanceStatus } from './insights-model.js';

/** One real booking of one student. A second pass ("二过") is a separate
 *  booking with its own slot and start time, never a re-interpretation of the
 *  first one. Identity comes from the existing roster matching in
 *  teaching-policy.reminders(), not from this module. */
export interface AttendanceBooking {
  key: string;
  groupId: string;
  examId: number;
  slotId: string;
  day: string;
  startAt: number;
  category: 'text' | 'show';
  studentQqId: string;
  studentName: string;
  attempt: 1 | 2;
}

export interface AttendanceRecord {
  bookingKey: string;
  status: AttendanceStatus;
  updatedAt?: string;
}

export interface AttendanceReadResult {
  /** Only a complete, verified response allows a booked student without a
   *  record to be shown as "未登记". Anything else is a source problem. */
  complete: boolean;
  asOf: string;
  records: readonly AttendanceRecord[];
}

export interface AttendanceReadInput {
  groupId: string;
  classCode: string;
  from: string;
  to: string;
  bookings: readonly AttendanceBooking[];
}

export interface AttendanceSource {
  readonly name: string;
  read(input: AttendanceReadInput): Promise<AttendanceReadResult>;
}

export const ATTENDANCE_REASON = {
  unverified: 'attendance_unverified',
  incomplete: 'attendance_incomplete',
  invalid: 'attendance_invalid',
} as const;

export class AttendanceSourceError extends Error {
  public constructor(
    public readonly reasonCode: string,
    message: string,
  ) {
    super(message);
    this.name = 'AttendanceSourceError';
  }
}

export const ATTENDANCE_UNVERIFIED_NOTE =
  '考核到勤来源异常：教学部后台到勤接口尚未核验与配置，本列不代表学生实际到勤情况';

/** Default adapter. It performs no network access and invents no endpoint:
 *  until the real teaching-site attendance contract is verified, every booked
 *  assessment is reported as a source problem, never as absence or as
 *  "未登记". */
export class UnavailableAttendanceSource implements AttendanceSource {
  public readonly name = 'unverified';
  public async read(input: AttendanceReadInput): Promise<AttendanceReadResult> {
    await Promise.resolve();
    throw new AttendanceSourceError(
      ATTENDANCE_REASON.unverified,
      `考核到勤接口未核验（${input.classCode} ${input.from}~${input.to}，${input.bookings.length}条预约），未读取到勤状态`,
    );
  }
}

/** Shared validation for any future real adapter, so a malformed response can
 *  never be mistaken for a student being absent. */
export function verifyAttendanceResult(
  result: AttendanceReadResult,
  bookings: readonly AttendanceBooking[],
): Map<string, AttendanceRecord> {
  const known = new Map(bookings.map((booking) => [booking.key, booking]));
  const records = new Map<string, AttendanceRecord>();
  const statuses: readonly string[] = ['present', 'leave', 'absent', 'unreachable', 'unregistered'];
  for (const record of result.records) {
    if (!known.has(record.bookingKey))
      throw new AttendanceSourceError(
        ATTENDANCE_REASON.invalid,
        '到勤结果包含未知预约，本次不采用',
      );
    if (!statuses.includes(record.status))
      throw new AttendanceSourceError(ATTENDANCE_REASON.invalid, '到勤状态字段与约定不符');
    if (records.has(record.bookingKey))
      throw new AttendanceSourceError(ATTENDANCE_REASON.invalid, '到勤结果存在重复预约记录');
    records.set(record.bookingKey, record);
  }
  if (!result.complete)
    throw new AttendanceSourceError(
      ATTENDANCE_REASON.incomplete,
      '到勤结果不完整，未登记与缺勤均无法确认',
    );
  return records;
}
