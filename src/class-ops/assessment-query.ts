import type { OpsStudent } from './store.js';
import type { TeachingSource } from './teaching-site-client.js';
import { array, object, scalarText } from './teaching-policy.js';

export const assessmentCategories = ['all', 'show', 'text', 'meeting'] as const;
export const assessmentPeriods = ['all', 'morning', 'afternoon', 'evening'] as const;
export const assessmentSelections = ['all', 'first', 'last'] as const;
export interface AssessmentQuery {
  day: string;
  category: (typeof assessmentCategories)[number];
  period: (typeof assessmentPeriods)[number];
  selection: (typeof assessmentSelections)[number];
}

export function isAssessmentDay(day: string): boolean {
  const parsed = new Date(day + 'T00:00:00Z');
  return (
    /^\d{4}-\d{2}-\d{2}$/u.test(day) &&
    Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === day
  );
}

const categoryNames = {
  all: '考核及见面',
  show: '秀考核',
  text: '文本考核',
  meeting: '老师见面/总结',
};
const periodNames = { all: '', morning: '上午', afternoon: '下午', evening: '晚上' };
const groupKey = (name: string) => name.trim().replace(/\s+/gu, '').replace(/^第/u, '');
const categoryOf = (value: unknown) =>
  value === 'show' || value === 'text'
    ? value
    : value === 'meet' || value === 'guide'
      ? 'meeting'
      : undefined;

export async function readAssessmentSchedule(
  source: Pick<TeachingSource, 'detail' | 'slots' | 'groups'>,
  classCode: string,
  roster: OpsStudent[],
  query: AssessmentQuery,
): Promise<string> {
  if (!isAssessmentDay(query.day)) throw Error('预约查询日期无效');
  const detail = await source.detail();
  const exams = array(detail.exams)
    .map(object)
    .filter(
      (exam) =>
        exam.published === true &&
        scalarText(exam.start) <= query.day &&
        scalarText(exam.end) >= query.day,
    );
  const title = `${classCode}班｜${query.day}${periodNames[query.period]}${categoryNames[query.category]}预约`;
  if (!exams.length) return `${title}\n后台没有覆盖这天的已发布考核安排。`;

  const names = new Map<string, number>();
  for (const student of roster) {
    if (student.active) names.set(student.name, (names.get(student.name) ?? 0) + 1);
  }
  const rows: { minute: number; text: string }[] = [];
  const seenSlots = new Set<string>();
  let incomplete = false;
  for (const exam of exams) {
    const id = Number(exam.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw Error('预约批次无效');
    const slots = (await source.slots(id)).map(object).filter((slot) => slot.day === query.day);
    let groups: Record<string, unknown>[] | undefined;
    for (const slot of slots) {
      const category = categoryOf(slot.cat);
      if (query.category !== 'all' && category !== query.category) continue;
      const booked = array(slot.booked ?? []);
      if (!booked.length) continue;
      const label = scalarText(slot.label).trim();
      const time = /^(\d{1,2}):(\d{2})/u.exec(label);
      if (!category || !time || Number(time[1]) > 23 || Number(time[2]) > 59) {
        incomplete = true;
        continue;
      }
      const minute = Number(time[1]) * 60 + Number(time[2]);
      const period = minute < 720 ? 'morning' : minute < 1080 ? 'afternoon' : 'evening';
      if (query.period !== 'all' && query.period !== period) continue;
      const slotId = scalarText(slot.id);
      if (!/^\d+$/u.test(slotId)) {
        incomplete = true;
        continue;
      }
      if (seenSlots.has(slotId)) continue;
      seenSlots.add(slotId);
      const teacher = scalarText(slot.staff_name).trim();
      const kind = query.category === 'all' ? ` ${categoryNames[category]}` : '';
      const timeLabel = `${label}${kind}${teacher ? `（${teacher}）` : ''}`;
      for (const entry of new Set(booked)) {
        const name = typeof entry === 'string' ? entry.trim() : '';
        if (!name) {
          incomplete = true;
          continue;
        }
        if (category !== 'show') {
          rows.push({
            minute,
            text: `${timeLabel}｜${names.get(name) === 1 ? name : '预约人待核对'}`,
          });
          continue;
        }
        groups ??= array(object(await source.groups(id)).groups).map(object);
        const matched = groups.filter(
          (group) => groupKey(scalarText(group.name)) === groupKey(name),
        );
        const members =
          matched.length === 1
            ? array(matched[0]!.members ?? [])
                .map(object)
                .map((member) => scalarText(member.name).trim())
            : [];
        const verified = [...new Set(members.filter((member) => names.get(member) === 1))];
        const complete = members.length > 0 && verified.length === members.length;
        const rosterText =
          verified.length > 0
            ? `${verified.join('、')}${complete ? '' : '（另有成员待核对）'}`
            : '成员待核对';
        // Only display a group label verified against this class's own group list.
        rows.push({
          minute,
          text: `${timeLabel}｜${matched.length === 1 ? scalarText(matched[0]!.name) : '小组待核对'}：${rosterText}`,
        });
      }
    }
  }
  rows.sort((a, b) => a.minute - b.minute);
  const notice = incomplete ? '\n有预约记录无法核实，以上不是完整名单。' : '';
  if (!rows.length)
    return `${title}\n${incomplete ? '暂时没有可核实的预约明细。' : '后台暂未查到已预约的时段。'}`;
  const edge =
    query.selection === 'first' ? rows[0] : query.selection === 'last' ? rows.at(-1) : undefined;
  const selected = edge ? rows.filter((row) => row.minute === edge.minute) : rows;
  const countLabel = edge
    ? query.selection === 'first'
      ? '最早预约'
      : '最晚预约'
    : query.category === 'show'
      ? `共${rows.length}组预约`
      : `共${rows.length}条预约`;
  return `${title}（${countLabel}）\n${selected.map((row) => row.text).join('\n')}${notice}`;
}
