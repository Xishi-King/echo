import type { FastifyBaseLogger } from 'fastify';
import { exemptNames, withoutExempt } from './exemptions.js';
import { filterRoster } from './visibility.js';
import type { OneBotMessageSegment } from '../onebot/types.js';
import { shanghaiDay } from './config.js';
import { nextDayAt } from './reflection-policy.js';
import type { AssessmentReflectionScene, ClassOpsStore, OpsTask } from './store.js';
import { array, object, reminders, scalarText } from './teaching-policy.js';
import type { TeachingSource, TeachingSiteConfig } from './teaching-site-client.js';
import type { TeachingStore } from './teaching-store.js';

const hour = 3600000;
const dayMs = 24 * hour;
const labels = { text: '文本考核', show: '秀考核', meeting: '老师总结' } as const;

function sceneOf(cat: unknown): AssessmentReflectionScene | undefined {
  // A standalone 老师见面 (meet) is not a whole-class 老师总结 (guide).
  if (cat === 'guide') return 'meeting';
  return cat === 'text' || cat === 'show' ? cat : undefined;
}

function scheduledEnd(slot: Record<string, unknown>, start: string, end: string): number {
  const day = scalarText(slot.day);
  const time = scalarText(slot.label).match(
    /^(\d{1,2}):(\d{2})\s*[-~～—–至]\s*(\d{1,2}):(\d{2})$/u,
  );
  if (!time || day < start || day > end || !/^\d{4}-\d{2}-\d{2}$/u.test(day)) return NaN;
  const [, sh, sm, eh, em] = time;
  const minutes = Number(sh) * 60 + Number(sm);
  const endMinutes = Number(eh) * 60 + Number(em);
  if (
    Number(sh) > 23 ||
    Number(eh) > 23 ||
    Number(sm) > 59 ||
    Number(em) > 59 ||
    endMinutes <= minutes
  )
    return NaN;
  const midnight = Date.parse(day + 'T00:00:00+08:00');
  return Number.isFinite(midnight) && shanghaiDay(new Date(midnight)) === day
    ? midnight + endMinutes * 60000
    : NaN;
}

interface Options {
  config: TeachingSiteConfig;
  store: TeachingStore;
  ops: ClassOpsStore;
  source: TeachingSource;
  logger: FastifyBaseLogger;
  online: () => Promise<boolean>;
  beforeCheck?: (since?: number) => Promise<void>;
  sendGroup: (segments: OneBotMessageSegment[]) => Promise<void>;
  sendOwner: (segments: OneBotMessageSegment[]) => Promise<void>;
}

/** The persisted OpsTask is the whole class task. Slot data is read, never queued as separate jobs. */
export class WeeklyReflections {
  private readonly enabledAt: number;
  constructor(
    private readonly opts: Options,
    now: number,
  ) {
    this.enabledAt = Number(opts.store.get('weeklyReflectionEnabledAt') ?? now);
    opts.store.set('weeklyReflectionEnabledAt', this.enabledAt);
    opts.ops.enableScheduledAssessments(opts.config.groupId);
  }

  async check(now: number, currentTime: () => number, closing: () => boolean): Promise<void> {
    const { source, config, ops, store } = this.opts;
    const groupId = config.groupId;
    if (ops.isGraduated(groupId)) return;
    const hidden = ops.hiddenNames(groupId);
    const roster = filterRoster(ops.students(groupId), hidden);
    const earliest = shanghaiDay(new Date(now - dayMs));
    const latest = shanghaiDay(new Date(now + 14 * dayMs));
    const exams = array((await source.detail()).exams)
      .map(object)
      .filter(
        (exam) =>
          exam.published === true &&
          Number.isSafeInteger(Number(exam.id)) &&
          Number(exam.id) > 0 &&
          /^\d{4}-\d{2}-\d{2}$/u.test(scalarText(exam.start)) &&
          /^\d{4}-\d{2}-\d{2}$/u.test(scalarText(exam.end)) &&
          scalarText(exam.start) <= scalarText(exam.end) &&
          scalarText(exam.end) >= earliest &&
          scalarText(exam.start) <= latest,
      );
    if (closing()) return;
    const seen = new Set<string>();
    for (const exam of exams) {
      const examId = Number(exam.id);
      const start = scalarText(exam.start),
        end = scalarText(exam.end);
      const slots = (await source.slots(examId)).map(object);
      if (closing()) return;
      for (const scene of ['text', 'show', 'meeting'] as const) {
        const matching = slots.filter(
          (slot) => sceneOf(slot.cat) === scene && Number.isFinite(scheduledEnd(slot, start, end)),
        );
        if (!matching.length) continue;
        const lastEnd = Math.max(...matching.map((slot) => scheduledEnd(slot, start, end)));
        if (lastEnd < this.enabledAt) continue; // No retrospective reminders for finished rounds at rollout.
        const ownerAt = nextDayAt(lastEnd, '12:00');
        const task = ops.upsertAssessmentTask(
          groupId,
          { examId, scene, start, end, receiveUntil: ownerAt + dayMs },
          labels[scene] + '日精进',
          now,
          shanghaiDay(new Date(lastEnd)),
        );
        seen.add(task.id);
        if (task.status !== 'active' || now >= ownerAt + dayMs) continue;
        const started = matching.filter((slot) => scheduledEnd(slot, start, end) <= now);
        if (!started.length || !(await this.opts.online())) continue;
        const groups =
          scene === 'show' && started.some((slot) => array(slot.booked).length)
            ? await source.groups(examId)
            : {};
        const parsed = reminders(matching, groups, roster, false, hidden);
        const bookings = new Map<string, { start: number; end: number }>();
        for (const slot of parsed.items) {
          const end = slot.endAt;
          if (!end) continue;
          for (const id of slot.recipientIds) {
            const existing = bookings.get(id);
            if (!existing || end > existing.end) bookings.set(id, { start: slot.startAt, end });
          }
        }
        const final = now >= ownerAt;
        const ownerKey = task.id + ':owner';
        const groupExpiry = (end: number) => Math.min(ownerAt, end + 6.5 * hour);
        const due = [...bookings].filter(
          ([id, slot]) =>
            slot.end >= this.enabledAt &&
            now >= slot.end + 0.5 * hour &&
            (final || (now < groupExpiry(slot.end) && !store.has(this.groupKey(task, id)))),
        );
        if ((final && store.has(ownerKey)) || (!final && !due.length)) continue;
        const since = due.length ? Math.min(...due.map(([, slot]) => slot.start)) : undefined;
        try {
          await this.opts.beforeCheck?.(since);
        } catch {
          store.set('reflectionLastHold', {
            at: new Date(now).toISOString(),
            reason: `${task.title}的QQ群提交记录暂未完整核对，未将未知状态当成未交`,
          });
          continue;
        }
        if (closing()) return;
        const checkedAt = currentTime();
        if (
          ops.task(task.id)?.status !== 'active' ||
          checkedAt - now > 90000 ||
          (final && checkedAt >= ownerAt + dayMs) ||
          (!final && checkedAt >= ownerAt)
        )
          continue;
        const eligible = new Set(due.map(([id]) => id));
        const rows = filterRoster(
          ops.summary(task.id).rows.filter((row) => row.active && !row.completed),
          hidden,
        );
        const pending = rows.filter(
          (row) =>
            eligible.has(row.qqId) &&
            ops.unresolvedReflection(task, row.qqId, bookings.get(row.qqId)!.start, checkedAt),
        );
        const pendingIds = new Set(pending.map((r) => r.qqId));
        const missing = rows.filter((row) => eligible.has(row.qqId) && !pendingIds.has(row.qqId));
        if (!final) {
          const batch = withoutExempt(missing, exemptNames(config.databasePath, groupId))
            .filter((row) => /^[1-9]\d*$/u.test(row.qqId))
            .map((row) => ({ row, expiry: groupExpiry(bookings.get(row.qqId)!.end) }))
            .filter(({ expiry }) => checkedAt < expiry);
          if (!batch.length) continue;
          // Make one timing decision for the whole batch before claiming any recipients.
          const earliestExpiry = Math.min(...batch.map(({ expiry }) => expiry));
          if (!store.canSendGroupReflection(checkedAt, earliestExpiry)) continue;
          const claimed = batch
            .map(({ row }) => row)
            .filter((row) =>
              store.claim(this.groupKey(task, row.qqId), 'reflection-weekly-group', task.title),
            );
          if (!claimed.length) continue;
          const staff = config.staffNames?.join('、');
          const text = ` 还没收到你们这次的${task.title}，记得写好发到群里。${staff ? staff + '都会认真看大家的日精进。' : ''}`;
          const status = await this.send(() =>
            this.opts.sendGroup([
              ...claimed.map((row): OneBotMessageSegment => ({
                type: 'at',
                data: { qq: row.qqId },
              })),
              { type: 'text', data: { text } },
            ]),
          );
          const sentAt = currentTime();
          if (status === 'sent') store.markGroupReminder(sentAt);
          for (const row of claimed)
            store.finish(this.groupKey(task, row.qqId), status, undefined, sentAt);
          continue;
        }
        const unverified = rows.filter((row) => !eligible.has(row.qqId));
        if (!store.claim(ownerKey, 'reflection-weekly-owner', task.title)) continue;
        const status = rows.length
          ? await this.send(() =>
              this.opts.sendOwner([
                {
                  type: 'text',
                  data: {
                    text:
                      `${config.classCode}｜${start} 至 ${end}｜${task.title}\n` +
                      `考完后群里未收到：${missing.map((row) => row.name).join('、') || '无'}。` +
                      (pending.length
                        ? `\n已有群消息待核对：${pending.map((row) => row.name).join('、')}。`
                        : '') +
                      (unverified.length
                        ? `\n预约或考核状态未核实，未算作欠交：${unverified.map((row) => row.name).join('、')}。`
                        : ''),
                  },
                },
              ]),
            )
          : 'skipped';
        store.finish(ownerKey, status);
        if (status !== 'uncertain') ops.closeTaskWithRetention(task.id, currentTime());
      }
    }
    for (const task of ops.tasks(groupId, 'daily')) {
      const context = ops.assessmentTaskContext(task.id);
      if (!context || task.status !== 'active') continue;
      const state = store.dispatchState(task.id + ':owner');
      if (state === 'sent' || state === 'skipped' || now >= context.receiveUntil)
        ops.closeTaskWithRetention(task.id, now);
      else if (!seen.has(task.id))
        store.set('reflectionLastHold', {
          at: new Date(now).toISOString(),
          reason: '已发布排期已移除或取消，未催该任务',
        });
    }
  }

  private groupKey(task: OpsTask, qqId: string): string {
    return task.id + ':group:' + qqId;
  }

  private async send(send: () => Promise<void>): Promise<'sent' | 'uncertain'> {
    try {
      await send();
      return 'sent';
    } catch {
      this.opts.logger.warn('考核周日精进提醒发送结果未确认，不自动重发');
      return 'uncertain';
    }
  }
}
