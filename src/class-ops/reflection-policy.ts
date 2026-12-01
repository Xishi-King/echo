import { shanghaiDay } from './config.js';
import type { Reminder } from './teaching-policy.js';

export interface ReflectionJob {
  key: string;
  kind: 'assessment' | 'course';
  groupId: string;
  title: string;
  since: number;
  groupAt: number;
  ownerAt: number;
  recipientIds: string[];
  taskId?: string;
  appointment?: {
    examId: number;
    examStart: string;
    examEnd: string;
    slotId: string;
    startAt: number;
    category: 'text' | 'show' | 'guide' | 'meet';
  };
}
export function nextDayAt(at: number, clock: '12:00' | '18:00'): number {
  return Date.parse(`${shanghaiDay(new Date(at + 86400000))}T${clock}:00+08:00`);
}
export function assessmentReflectionJob(
  groupId: string,
  reminder: Reminder,
  exam: { id: number; start: string; end: string },
  recipientIds: string[],
): ReflectionJob | undefined {
  if (!reminder.endAt || !['text', 'show', 'guide', 'meet'].includes(reminder.category)) return;
  const label = { text: '文本考核', show: '秀考核', guide: '老师总结/见面', meet: '老师见面' };
  const category = reminder.category as keyof typeof label;
  return {
    key: `reflection:assessment:${groupId}:${exam.id}:${reminder.slotId}:${reminder.startAt}:${category}`,
    kind: 'assessment',
    groupId,
    title: `${reminder.day} ${reminder.label} ${label[category]}`,
    since: reminder.startAt,
    groupAt: reminder.endAt + 1800000,
    ownerAt: nextDayAt(reminder.endAt, '12:00'),
    recipientIds,
    appointment: {
      examId: exam.id,
      examStart: exam.start,
      examEnd: exam.end,
      slotId: reminder.slotId,
      startAt: reminder.startAt,
      category,
    },
  };
}
export function courseReflectionJob(
  groupId: string,
  taskId: string,
  title: string,
  day: string,
): ReflectionJob | undefined {
  const at = Date.parse(`${day}T00:00:00+08:00`);
  if (!Number.isFinite(at) || shanghaiDay(new Date(at)) !== day) return;
  return {
    key: `reflection:course:${groupId}:${taskId}`,
    kind: 'course',
    groupId,
    title,
    taskId,
    since: at,
    groupAt: nextDayAt(at, '12:00'),
    ownerAt: nextDayAt(at, '18:00'),
    recipientIds: [],
  };
}
export const REFLECTION_ENCOURAGEMENT =
  '记得把日精进写好发到群里。班主任、助教和授课老师都会认真看大家的日精进，帮大家把收获和需要精进的地方落到实处。';
