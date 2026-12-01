import type { OneBotMessageSegment } from '../onebot/types.js';
import { shanghaiDay } from './config.js';
import type { TeachingStore } from './teaching-store.js';
import { assistantText } from './class-insights.js';
import type { ClassInsightsService, InsightReport } from './class-insights.js';
import { countStates } from './insights-model.js';
import { errorMessage } from '../utils/errors.js';

const WINDOW_MS = 10 * 60_000;
const DAILY_AT = '00:05';

export interface InsightsStaffMember {
  qqId: string;
  name: string;
  role: string;
}

/**
 * 运行时维护给日报的三类结论。
 * housekeeping（去重记录清理之类的例行家务）刻意不进学生/助教消息，只留在后台。
 */
export interface RuntimeNote {
  recovered: string[];
  needsHuman: string[];
  housekeeping?: string[];
}

export interface InsightsScheduleOptions {
  store: TeachingStore;
  service: ClassInsightsService;
  staff: () => readonly InsightsStaffMember[];
  classCode: string;
  groupId: string;
  /** 保留旧调用方传入的渲染器，但 rc.11 起不再自动生成 7 天图；
   *  主动查询仍走现有 image 通道。 */
  render?: (report: InsightReport) => Promise<string[]>;
  sendStaff: (qqId: string, segments: OneBotMessageSegment[]) => Promise<string | undefined>;
  now?: () => number;
  startTimer?: boolean;
  paused?: () => boolean;
  onError?: (message: string) => void;
  /** 助教汇总里"已自动处理"那段，来自运行维护任务。 */
  runtimeNote?: () => string[] | RuntimeNote;
}

const text = (value: string): OneBotMessageSegment => ({ type: 'text', data: { text: value } });
/** 与 graduation.ts 同一口径：配置里写“老师”“教师”“主讲”都算已核验教职。 */
const isTeacherRole = (role: string): boolean => /老师|教师|主讲/u.test(role);
const isRejected = (error: unknown): boolean => {
  const message = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /OneBotDeliveryRejected|无权|权限不足|不允许|not permitted|permission denied/iu.test(
    message,
  );
};

/** Beijing 00:05 daily reports. One claim per recipient per day: a repeated
 *  tick, a second scheduler instance or a restart can never double-send, and
 *  an unknown delivery result is recorded instead of retried blindly. */
export class ClassInsightsSchedule {
  private current?: Promise<void>;
  private readonly timer?: ReturnType<typeof setInterval>;
  public constructor(private readonly options: InsightsScheduleOptions) {
    if (options.startTimer !== false) {
      // 定时器里的异常必须当场接住：漏出去就是 unhandledRejection，整进程退出。
      this.timer = setInterval(() => {
        void this.tick().catch((error) =>
          this.options.onError?.(`学情日报检查失败：${errorMessage(error)}`),
        );
      }, 15000);
      this.timer.unref();
    }
  }
  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
  public async tick(): Promise<void> {
    if (this.current) return this.current;
    this.current = this.run().finally(() => {
      this.current = undefined;
    });
    return this.current;
  }
  private async run(): Promise<void> {
    const now = this.now();
    if (this.options.paused?.()) return;
    const day = shanghaiDay(new Date(now));
    const scheduled = Date.parse(`${day}T${DAILY_AT}:00+08:00`);
    if (now < scheduled || now - scheduled > WINDOW_MS) return;
    const endDay = shanghaiDay(new Date(scheduled - 86_400_000));
    const recipients = this.recipients();
    if (!recipients.length) {
      this.recordSkipped(
        `insights:daily:${this.options.groupId}:${endDay}:unconfigured`,
        'class-insights-daily',
        `${this.options.classCode}班未配置已核验老师或助教QQ，${endDay}汇总未发送，未安排代收`,
        now,
      );
      return;
    }
    const body = await this.buildBody(endDay, now);
    // A generation failure claimed nothing, so a later tick inside the window
    // may still try again without any risk of a duplicate QQ message.
    if (!body) return;
    for (const member of recipients) {
      // 升级当天可能已经按旧的老师/助教两条记录发过，不能因为改了 key 再发一遍。
      if (this.sentUnderLegacyKey(endDay, member.qqId)) continue;
      await this.deliver(
        `insights:daily:${this.options.groupId}:${endDay}:${member.qqId}`,
        'class-insights-daily',
        `${this.options.classCode}班${endDay}工作汇总发给${member.name}（${member.roles.join('、')}）`,
        { qqId: member.qqId, name: member.name, role: member.roles.join('、') },
        [text(`${this.salutation(member)}，${body}`)],
        undefined,
        now,
      );
    }
  }
  /**
   * 老师和助教拿同一份昨日汇总，所以这里只算一次正文。
   * 统计日期与应发日期不一致时宁可当天不发，也不把前天的数据当昨天。
   */
  private async buildBody(endDay: string, now: number): Promise<string | undefined> {
    try {
      const digest = await this.options.service.assistantDigest();
      if (digest.day !== endDay)
        throw Error(`汇总日期${digest.day}与应发日期${endDay}不一致，未发送`);
      const runtime = this.options.runtimeNote?.();
      if (Array.isArray(runtime)) {
        // 旧调用方只给一段"已自动处理"的文字，保持兼容。
        digest.recovered = runtime;
      } else if (runtime) {
        // 三类结论分开落位：只有真正恢复的进"已自动处理"，
        // 发送结果未知/超时收回属于学生可能没收到回复，必须进"需人工"。
        digest.recovered = runtime.recovered;
        if (runtime.needsHuman.length) digest.issues = [...runtime.needsHuman, ...digest.issues];
      }
      const body = assistantText(digest, this.options.classCode);
      this.options.store.set('insights:assistant-latest', {
        day: digest.day,
        lines: digest.lines,
        issues: digest.issues,
        recovered: digest.recovered,
        at: new Date(now).toISOString(),
      });
      // 老师不再自动收 7 天图，但后台的"最近一次学情"仍要能看到同一份事实。
      this.options.store.set('insights:latest', {
        from: digest.report.range.from,
        to: digest.report.range.to,
        generatedAt: digest.report.matrix.generatedAt,
        analysis: digest.report.analysis,
        counts: countStates(digest.report.matrix),
        sourceNotes: digest.report.matrix.sourceNotes,
        issues: digest.report.matrix.issues,
        students: digest.report.matrix.students.length,
        columns: digest.report.matrix.columns.length,
        pages: [],
      });
      return body;
    } catch (error) {
      this.options.onError?.(
        `学情日报生成失败：${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }
  /**
   * 一人一条：同班兼任老师与助教、或同一 QQ 挂了两个老师角色，都只收一次。
   * 负责几个班就收几条，不跨班合并。
   *
   * 身份口径与 graduation.ts 一致（老师/教师/主讲），不靠"课老师"这种后缀
   * 再挡一次人——配置里写的"教师""主讲"同样是已核验教职。staff 本身只装
   * 本班工作人员，所以即使角色写法不认识也照发，只是称呼按助教兜底。
   */
  private recipients(): Array<InsightsStaffMember & { roles: string[] }> {
    const merged = new Map<string, InsightsStaffMember & { roles: string[] }>();
    for (const member of this.options.staff()) {
      const role = member.role ?? '';
      const existing = merged.get(member.qqId);
      if (!existing) {
        merged.set(member.qqId, { ...member, roles: role ? [role] : [] });
        continue;
      }
      if (role && !existing.roles.includes(role)) existing.roles.push(role);
      // 同一个人写了多条记录时，用能拿到的最完整姓名，不让空名字覆盖真名。
      if (!existing.name && member.name) existing.name = member.name;
    }
    return [...merged.values()];
  }
  private salutation(member: InsightsStaffMember & { roles: string[] }): string {
    if (member.roles.some(isTeacherRole)) return `${member.name}老师`;
    if (member.roles.some((role) => role.includes('助教'))) return `${member.name}助教`;
    return `${member.name}，`;
  }
  /** rc.10 及更早按老师/助教两条记录发送，升级当天不能重复补一条。 */
  private sentUnderLegacyKey(day: string, qqId: string): boolean {
    return [
      `insights:teacher:${this.options.groupId}:${day}:${qqId}`,
      `insights:assistant:${this.options.groupId}:${day}:${qqId}`,
    ].some((key) => this.options.store.has(key));
  }
  private recordSkipped(key: string, kind: string, reason: string, now: number): void {
    if (!this.options.store.claim(key, kind, reason)) return;
    this.options.store.finish(key, 'failed', undefined, now, reason);
  }
  private async deliver(
    key: string,
    kind: string,
    summary: string,
    recipient: InsightsStaffMember,
    segments: OneBotMessageSegment[],
    artifact: string | undefined,
    now: number,
  ): Promise<void> {
    if (!this.options.store.claim(key, kind, summary)) return;
    if (!/^[1-9]\d*$/u.test(recipient.qqId)) {
      this.options.store.finish(
        key,
        'failed',
        undefined,
        now,
        `${recipient.name}（${recipient.role}）QQ未绑定或不是有效号码，未发送，未安排代收`,
      );
      return;
    }
    try {
      const outbound = await this.options.sendStaff(recipient.qqId, segments);
      if (!outbound) {
        this.options.store.finish(
          key,
          'uncertain',
          artifact,
          now,
          'QQ网关未返回消息ID，发送结果未知，未自动重发',
        );
        return;
      }
      this.options.store.finish(key, 'sent', artifact, now);
      this.options.store.recordReceipt(key, outbound);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.store.finish(
        key,
        isRejected(error) ? 'failed' : 'uncertain',
        artifact,
        now,
        `${isRejected(error) ? 'QQ网关明确拒绝，未确认送达' : '发送结果未知，未自动重发'}：${message}`.slice(
          0,
          200,
        ),
      );
    }
  }
  public async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.current;
  }
}
