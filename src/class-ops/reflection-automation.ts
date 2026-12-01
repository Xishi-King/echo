import type { FastifyBaseLogger } from 'fastify';
import { exemptNames, withoutExempt } from './exemptions.js';
import { filterRoster } from './visibility.js';
import type { OneBotMessageSegment } from '../onebot/types.js';
import { reflectionScene } from './daily-task-policy.js';
import { isClassManager, shanghaiDay } from './config.js';
import type { ClassOpsStore, OpsRow, OpsTask } from './store.js';
import type { TeachingStore } from './teaching-store.js';
import type { TeachingSource, TeachingSiteConfig } from './teaching-site-client.js';
import { array, object, reminders, type Reminder } from './teaching-policy.js';
import { WeeklyReflections } from './weekly-reflections.js';
import {
  assessmentReflectionJob,
  courseReflectionJob,
  REFLECTION_ENCOURAGEMENT,
  type ReflectionJob,
} from './reflection-policy.js';

/** Event-driven, persisted follow-ups. It never invents an assessment end or a class notice. */
export class ReflectionAutomation {
  private busy?: Promise<void>;
  private closed = false;
  private readonly timer?: ReturnType<typeof setInterval>;
  private readonly enabledAt: number;
  private readonly weekly?: WeeklyReflections;
  public constructor(
    private readonly options: {
      config: TeachingSiteConfig;
      store: TeachingStore;
      ops: ClassOpsStore;
      source: TeachingSource;
      logger: FastifyBaseLogger;
      online: () => Promise<boolean>;
      beforeCheck?: (since?: number) => Promise<void>;
      sendGroup: (segments: OneBotMessageSegment[]) => Promise<void>;
      sendOwner: (segments: OneBotMessageSegment[]) => Promise<void>;
      now?: () => number;
      startTimer?: boolean;
      weeklyAssessments?: boolean;
      paused?: () => boolean;
    },
  ) {
    const group = options.ops.config.groups.find((g) => g.id === options.config.groupId);
    if (
      !group ||
      group.statisticsOnly ||
      (options.ops.config.ownerQq !== options.config.ownerQq &&
        !isClassManager(group, options.config.ownerQq))
    )
      throw Error('日精进自动提醒班级未授权');
    this.enabledAt = Number(options.store.get('reflectionEnabledAt') ?? this.now());
    if (options.weeklyAssessments) this.weekly = new WeeklyReflections(options, this.now());
    options.store.set('reflectionEnabledAt', this.enabledAt);
    options.store.set('reflectionConfiguration', {
      enabled: true,
      groupId: options.config.groupId,
      timezone: 'Asia/Shanghai',
      assessment: {
        groupAfterEndMinutes: 30,
        ownerNextDayAt: '12:00',
        scope: options.weeklyAssessments ? '每班每考核周每类一项，由已发布排期创建' : 'legacy',
      },
      course: {
        fridayEnd: '22:00',
        sundayEnd: '17:00',
        groupNextDayAt: '12:00',
        ownerNextDayAt: '18:00',
        requiresTeacherNotice: true,
      },
      completionSource: '仅核对QQ群实际提交',
    });
    if (options.startTimer !== false) {
      this.timer = setInterval(() => {
        void this.tick().catch((error) =>
          this.options.logger.warn({ err: error }, '日精进提醒检查失败，下一轮再试'),
        );
      }, 30000);
      this.timer.unref();
      void this.tick().catch((error) =>
        this.options.logger.warn({ err: error }, '日精进提醒检查失败，下一轮再试'),
      );
    }
  }
  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
  public track(
    reminder: Reminder,
    exam: { id: number; start: string; end: string },
    recipients: string[],
  ): void {
    const job = assessmentReflectionJob(this.options.config.groupId, reminder, exam, recipients);
    if (!job) {
      this.options.store.set('reflectionLastHold', {
        at: new Date(this.now()).toISOString(),
        reason: '预约结束时间或类型不明确，未猜测催交时间',
      });
      return;
    }
    const old = this.options.store.reflections().find((j) => j.key === job.key);
    if (old) job.recipientIds = [...new Set([...old.recipientIds, ...recipients])];
    this.options.store.saveReflection(job);
  }
  public tick(): Promise<void> {
    if (this.halted()) return Promise.resolve();
    if (this.busy) return this.busy;
    this.busy = this.run()
      .catch(() => {
        this.options.logger.warn('日精进提醒检查未完成，未将未知状态当成未交');
        this.options.store.set('reflectionLastHold', {
          at: new Date(this.now()).toISOString(),
          reason: '网站或统计暂不可核对，保留任务下次检查',
        });
      })
      .finally(() => {
        this.busy = undefined;
      });
    return this.busy;
  }
  public isBusy(): boolean {
    return Boolean(this.busy);
  }
  public async waitForIdle(): Promise<void> {
    while (this.busy) await this.busy;
  }
  private halted(): boolean {
    return this.closed || this.options.paused?.() === true;
  }
  private discoverCourses(): void {
    for (const task of this.options.ops.tasks(this.options.config.groupId, 'daily')) {
      if (task.status !== 'active') continue;
      const context = this.options.ops.reflectionContext(task);
      if (!context || context.scene !== 'course' || Date.parse(context.noticeAt) < this.enabledAt)
        continue;
      const job = courseReflectionJob(task.groupId, task.id, task.title, context.day);
      if (!job) continue;
      // Default timetable is Friday/Sunday. Other dates require an explicit date in the notice.
      const weekday = new Date(job.since + 8 * 3600000).getUTCDay();
      if (
        ![5, 0].includes(weekday) &&
        !/\d{1,2}\s*[月/.－-]\s*\d{1,2}|周[一二三四五六日天]|星期[一二三四五六日天]|昨天|前天/u.test(
          task.instruction,
        )
      )
        continue;
      this.options.store.saveReflection(job);
    }
  }
  private tasks(job: ReflectionJob): OpsTask[] {
    if (job.kind === 'course') {
      const task = job.taskId ? this.options.ops.task(job.taskId) : undefined;
      return task?.status === 'active' ? [task] : [];
    }
    const a = job.appointment!;
    const category = a.category === 'guide' || a.category === 'meet' ? 'meeting' : a.category;
    return this.options.ops.tasks(job.groupId, 'daily').filter((t) => {
      const ctx = this.options.ops.reflectionContext(t);
      return (
        t.status === 'active' &&
        (ctx?.scene ?? reflectionScene(t.title)) === category &&
        t.day >= a.examStart &&
        t.day <= a.examEnd
      );
    });
  }
  private async refreshAppointment(job: ReflectionJob): Promise<boolean> {
    const a = job.appointment!;
    const detail = await this.options.source.detail();
    const exam = array(detail.exams)
      .map(object)
      .find((e) => Number(e.id) === a.examId && e.published);
    if (!exam) return false;
    const current = reminders(
      await this.options.source.slots(a.examId),
      await this.options.source.groups(a.examId),
      this.options.ops.students(job.groupId),
    ).items.find(
      (r) => r.slotId === a.slotId && r.startAt === a.startAt && r.category === a.category,
    );
    if (!current || !current.endAt) return false;
    const recipients = job.recipientIds.filter((id) => current.recipientIds.includes(id));
    if (!recipients.length) return false;
    const updated = assessmentReflectionJob(
      job.groupId,
      current,
      { id: a.examId, start: String(exam.start), end: String(exam.end) },
      recipients,
    )!;
    Object.assign(job, updated);
    this.options.store.saveReflection(job);
    return true;
  }
  private results(job: ReflectionJob): { missing: OpsRow[]; review: OpsRow[]; task?: OpsTask } {
    const candidates = this.tasks(job);
    if (candidates.length !== 1) return { missing: [], review: [] };
    const task = candidates[0]!;
    const target = new Set(job.recipientIds);
    const rows = this.options.ops
      .summary(task.id)
      .rows.filter((r) => r.active && (job.kind === 'course' || target.has(r.qqId)));
    const missing: OpsRow[] = [],
      review: OpsRow[] = [];
    const visible = filterRoster(rows, this.options.ops.hiddenNames(job.groupId));
    for (const row of visible) {
      // A previous attempt/day's reflection must not satisfy this particular appointment.
      if (
        row.completed &&
        Date.parse(row.submittedAt ?? '') >= job.since &&
        Date.parse(row.submittedAt ?? '') <= this.now()
      )
        continue;
      if (this.options.ops.unresolvedReflection(task, row.qqId, job.since, this.now()))
        review.push(row);
      else missing.push(row);
    }
    return { missing, review, task };
  }
  private async run(): Promise<void> {
    const { config, ops, store } = this.options;
    for (const id of ops.expireCompletedTasks(config.groupId, this.now()))
      store.removeCourseReflection(config.groupId, id);
    if (this.weekly) {
      try {
        await this.weekly.check(
          this.now(),
          () => this.now(),
          () => this.halted(),
        );
      } catch {
        store.set('reflectionLastHold', {
          at: new Date(this.now()).toISOString(),
          reason: '考核排期或QQ群提交记录暂未完整核对，未将未知状态当成未交',
        });
      }
    }
    this.discoverCourses();
    for (const job of this.options.store.reflections()) {
      if (this.halted() || job.groupId !== this.options.config.groupId) continue;
      if (this.weekly && job.kind === 'assessment') continue;
      if (job.kind === 'course' && job.taskId) {
        const state = store.dispatchState(job.key + ':owner');
        if (state === 'sent' || state === 'skipped') continue;
      }
      let stage: 'group' | 'owner' | undefined;
      const now = this.now();
      if (now >= job.ownerAt && now < job.ownerAt + 86400000) stage = 'owner';
      else if (now >= job.groupAt && now < Math.min(job.ownerAt, job.groupAt + 6 * 3600000))
        stage = 'group';
      if (!stage || this.options.store.has(`${job.key}:${stage}`)) continue;
      if (!(await this.options.online())) continue;
      try {
        await this.options.beforeCheck?.();
        // Fresh server bookings before each reminder/report, including cancellation and end-time edits.
        if (job.kind === 'assessment' && !(await this.refreshAppointment(job))) {
          this.options.store.set('reflectionLastHold', {
            at: new Date(this.now()).toISOString(),
            reason: `${job.title}预约已取消、改期或无法核对；不催旧预约`,
          });
          continue;
        }
        if (this.halted()) return;
        const at = stage === 'group' ? job.groupAt : job.ownerAt;
        const expiry =
          stage === 'group'
            ? Math.min(job.ownerAt, job.groupAt + 6 * 3600000)
            : job.ownerAt + 86400000;
        if (this.now() < at || this.now() >= expiry) continue;
        let result = this.results(job);
        if (!result.task) {
          if (job.kind === 'course') continue;
          this.options.store.set('reflectionLastHold', {
            at: new Date(this.now()).toISOString(),
            reason: `${job.title}尚无唯一匹配的日精进任务，未指认学生未交`,
          });
          if (stage === 'owner')
            await this.dispatch(job, stage, [
              {
                type: 'text',
                data: {
                  text: `${this.options.config.ownerName ?? '班主任'}，${job.title}的日精进暂时无法唯一对应任务，请核对。没有据此在群里催学生。`,
                },
              },
            ]);
          continue;
        }
        if (stage === 'group') {
          // Re-evaluate synchronously immediately before the send claim; a newly captured submission suppresses its @.
          result = this.results(job);
          const exempt = exemptNames(config.databasePath, job.groupId);
          result.missing = withoutExempt(result.missing, exempt);
          result.review = withoutExempt(result.review, exempt);
          // Source-only student IDs remain in statistics, but are never used as QQ mentions.
          const awaitingQq = result.missing.some((row) => !/^[1-9]\d*$/u.test(row.qqId));
          result.missing = result.missing.filter((row) => /^[1-9]\d*$/u.test(row.qqId));
          if (!result.missing.length) {
            if (!result.review.length && !awaitingQq) this.completeWithoutSend(job, stage);
            continue;
          }
          const text =
            job.kind === 'assessment'
              ? ` ${job.title}结束啦，还没收到你们这次的日精进，记得及时整理一下收获。${this.encouragement()}`
              : ` ${job.title}还没收到你们的提交，中午啦，记得补上这节课的日精进。${this.encouragement()}`;
          await this.dispatch(
            job,
            stage,
            [
              ...result.missing.map((r): OneBotMessageSegment => ({
                type: 'at',
                data: { qq: r.qqId },
              })),
              { type: 'text', data: { text } },
            ],
            expiry,
          );
          // Keep pending-recognition exclusions visible, not falsely declared complete.
          if (result.review.length)
            this.options.store.set('reflectionLastHold', {
              at: new Date(this.now()).toISOString(),
              reason: `${result.review.map((r) => r.name).join('、')}有对应原文待核对，本次未催`,
            });
        } else {
          if (!result.missing.length && !result.review.length) {
            this.completeWithoutSend(job, stage);
            continue;
          }
          const text =
            `${this.options.config.ownerName ?? '班主任'}，${this.options.config.classCode}｜${job.title}\n` +
            `截至${shanghaiDay(new Date(this.now()))}，群里还未记录到本次有效日精进：${result.missing.map((r) => r.name).join('、') || '无'}。` +
            (result.review.length
              ? `\n已有原文待核对，未算作未交：${result.review.map((r) => r.name).join('、')}。`
              : '') +
            '\n已重新核对QQ群提交。';
          await this.dispatch(job, stage, [{ type: 'text', data: { text } }]);
        }
      } catch {
        this.options.store.set('reflectionLastHold', {
          at: new Date(this.now()).toISOString(),
          reason: `${job.title}当前无法核对或发送，保留记录；未知发送结果不自动重发`,
        });
        if (stage === 'owner')
          await this.dispatch(job, stage, [
            {
              type: 'text',
              data: {
                text: `${this.options.config.ownerName ?? '班主任'}，${job.title}到了日精进复查时间，但网站预约或近期群记录暂时无法完整核对。本次没有把学生判成未交，请稍后查看班级运营看板。`,
              },
            },
          ]);
      }
    }
    this.options.store.set('reflectionLastCheck', new Date(this.now()).toISOString());
  }
  private completeWithoutSend(job: ReflectionJob, stage: string): void {
    const key = `${job.key}:${stage}`;
    if (
      this.options.store.claim(
        key,
        'reflection-skipped',
        `${job.title}｜全部已交，不发${stage === 'group' ? '群提醒' : '负责人私信'}`,
      )
    )
      this.options.store.finish(key, 'skipped', undefined, this.now());
  }
  private encouragement(): string {
    const staff = this.options.config.staffNames;
    return staff?.length
      ? `记得把日精进写好发到群里。${staff.join('、')}都会认真看大家的日精进，帮大家把收获和需要精进的地方落到实处。`
      : REFLECTION_ENCOURAGEMENT;
  }
  private async dispatch(
    job: ReflectionJob,
    stage: 'group' | 'owner',
    segments: OneBotMessageSegment[],
    groupExpiry?: number,
  ): Promise<void> {
    if (this.halted()) return;
    if (this.options.ops.isGraduated(this.options.config.groupId)) return;
    if (
      stage === 'group' &&
      (groupExpiry === undefined ||
        !this.options.store.canSendGroupReflection(this.now(), groupExpiry))
    )
      return;
    const key = `${job.key}:${stage}`;
    if (
      !this.options.store.claim(
        key,
        'reflection-' + stage,
        `${job.title}｜${stage === 'group' ? '日精进群催交' : '未交情况私信' + (this.options.config.recipientName ?? this.options.config.ownerName ?? '班主任')}`,
      )
    )
      return;
    try {
      await (stage === 'group'
        ? this.options.sendGroup(segments)
        : this.options.sendOwner(segments));
      const sentAt = this.now();
      if (stage === 'group') this.options.store.markGroupReminder(sentAt);
      this.options.store.finish(key, 'sent', undefined, sentAt);
    } catch {
      this.options.store.finish(key, 'uncertain');
      this.options.logger.warn('日精进提醒发送结果未确认，保留记录，不自动重发');
    }
  }
  public async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    await this.busy;
  }
}
