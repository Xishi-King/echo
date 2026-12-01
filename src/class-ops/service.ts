import type { FastifyBaseLogger } from 'fastify';
import { exemptNames, withoutExempt } from './exemptions.js';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  extractText,
  extractReplyId,
  hasAtAllSegment,
  normalizeMessageSegments,
} from '../onebot/event-parser.js';
import type { OneBotMessageEvent, OneBotMessageSegment } from '../onebot/types.js';
import type { ConversationService } from '../conversation/conversation-service.js';
import type { MessageRepository } from '../database/message-repository.js';
import { buildChatKey, type ProcessUserTextOutput, type SourceType } from '../services/types.js';
import type { ClassOpsStore, OpsEvent, OpsTask, ReviewCase } from './store.js';
import type { OpsInterpreter, AdminIntent } from './model.js';
import { classManagerIds, canManageClass, shanghaiDay } from './config.js';
import { planOpsFactsScope } from './ops-facts-scope.js';
import {
  ConfirmedOperations,
  isOperationConfirmation,
  type OperationPlan,
  type OperationRecord,
} from './confirmed-operations.js';
import { applyHidden } from './visibility.js';
import { parseChain, sloganMatches } from './rules.js';
import {
  assessmentHeadingScene,
  dailyHeading,
  dailyTaskConflict,
  DailyReviewError,
  isOnboardingAssignment,
  onboardingHeading,
  onboardingNoticeHeading,
} from './daily-task-policy.js';
import {
  isNoticeConfirmation,
  OwnerGroupMessenger,
  resolveOpsStudents,
} from './owner-messenger.js';
import { DailyHistoryBackfill } from './history-backfill.js';
import { isAssessmentDay, type AssessmentQuery } from './assessment-query.js';
import type { InsightQuery } from './insights-model.js';
import type { PracticeReport } from './teaching-policy.js';
import {
  decodePracticeEvidence,
  rememberPracticeEvidence,
  selectPracticeEvidence,
  type PracticeEvidence,
  type PracticePlan,
} from './practice-skill.js';
import {
  classifyPracticeText,
  formatPracticeResult,
  isGroupPracticeRequest,
  resolvePracticeActions,
  type PracticeContext,
} from './practice-commands.js';
import { resolveTaskLookup } from './task-lookup.js';
import {
  chainSignal,
  chainOperation,
  chainMemberIds,
  orderedCollectionTasks,
  type CollectionContext,
} from './collection-context.js';
import type { ClassHandoffWorkflow } from './handoff-workflow.js';
import { enrollmentErrorMessage } from './enrollment-service.js';
import { enrollmentSignal } from './enrollment-input.js';

type AdminState = {
  evidence?: { groupId: string; messageIds: string[]; at: number };
  operationImage?: string;
  turns?: Array<{ user: string; echo: string; at: number }>;
  operationContext?: { groupId: string; studentNames?: string[]; status: string; at: number };
  previous?: { groupId: string; taskId?: string; selection?: string[]; at: number };
  schedule?: AssessmentQuery & { groupId: string; at: number };
  insights?: {
    groupId: string;
    period: InsightQuery['period'];
    metric: InsightQuery['metric'];
    format: InsightQuery['format'];
    day?: string;
    at: number;
  };
  practicePending?: {
    id: string;
    groupId: string;
    title: string;
    png: string;
    until: number;
    enrollmentRevision: string;
  };
  pending?: (
    | { qqId: string; name: string; active: boolean }
    | { taskId: string; status: 'active' | 'closed' }
  ) & { groupId: string; until: number };
};

export interface ClassOpsCoordinator {
  capture(event: OneBotMessageEvent): void;
  isGroupStaff?(groupId: string, userId: string): boolean;
  isGraduatedGroup?(groupId: string): boolean;
  isClosureFrozenGroup?(groupId: string): boolean;
  keepQuiet?(event: OneBotMessageEvent): boolean;
  handleAdmin(event: OneBotMessageEvent): Promise<boolean>;
  handleAdminVoice?(
    event: OneBotMessageEvent,
    transcript: string,
  ): Promise<ProcessUserTextOutput | undefined>;
  ownerContext?(userId: string, groupId?: string): string | undefined;
  close(): Promise<void>;
}
function paragraphText(message: OneBotMessageEvent['message']): string {
  return normalizeMessageSegments(message)
    .filter((segment) => segment.type === 'text')
    .map((segment) => (typeof segment.data.text === 'string' ? segment.data.text : ''))
    .join('')
    .trim();
}
interface ChainMessageShape {
  heading: string;
  firstNumber: number;
  numbered: number;
  daily: boolean;
  chain: boolean;
  full: boolean;
}
function chainMessageShape(text: string): ChainMessageShape {
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const numberedLines = lines
    .map((line) => line.match(/^\s*(\d{1,3})(?:\s*[.．、)）:：]|\s+)/u))
    .filter((match): match is RegExpMatchArray => Boolean(match));
  const firstNumber = numberedLines.length ? Number(numberedLines[0]![1]) : 0;
  const heading = lines.find((line) => !/^\s*(?:\d{1,3}|[①②③④⑤⑥⑦⑧⑨⑩])/u.test(line)) ?? '';
  const daily = /日精进|课后总结|文本考核|秀考核|见面总结|作业/u.test(heading);
  const chain = /接龙|报名|出勤|活动|名单|接上|打卡/u.test(heading);
  return {
    heading,
    firstNumber,
    numbered: numberedLines.length,
    daily,
    chain,
    full: firstNumber === 1 && numberedLines.length >= 2 && !daily && chain,
  };
}
function queryMatchesChainHeading(query: string, heading: string): boolean {
  const compact = heading.replace(/[^\p{Script=Han}]/gu, '');
  if (compact.length < 3) return false;
  for (let size = Math.min(4, compact.length); size >= 3; size--)
    for (let i = 0; i + size <= compact.length; i++) {
      const part = compact.slice(i, i + size);
      if (query.includes(part)) return true;
    }
  return false;
}
function isPureRetiredNotice(text: string): boolean {
  const retired = /接龙|口号|接上|报名|回复\s*(?:666|收到)|请大家回复/u.test(text);
  const daily = /日精进|课后总结|文本考核|秀考核|见面总结|作业/u.test(text);
  return retired && !daily;
}
function explicitDeadlineAt(text: string, anchorMs: number): number | undefined {
  const anchor = new Date(anchorMs);
  const anchorDay = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
  }).format(anchor);
  const anchorYear = Number(anchorDay.slice(0, 4));
  const relative =
    text.match(
      /(?:截止|截至)[^\d]{0,12}(今天|明天|后天|今晚|明晚)\s*(?:(\d{1,2})[:：点](\d{1,2})?)?/u,
    ) ??
    text.match(
      /(今天|明天|后天|今晚|明晚)\s*(?:(\d{1,2})[:：点](\d{1,2})?)\s*(?:前)?(?:截止|截至)/u,
    );
  if (relative) {
    const offset =
      relative[1] === '今天' || relative[1] === '今晚'
        ? 0
        : relative[1] === '明天' || relative[1] === '明晚'
          ? 1
          : 2;
    const day = new Date(Date.parse(anchorDay + 'T00:00:00+08:00') + offset * 86_400_000);
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(day);
    const hasTime = Boolean(relative[2]);
    const hour = hasTime ? Number(relative[2]) : 0;
    const minute = hasTime && relative[3] ? Number(relative[3]) : 0;
    let due = Date.parse(
      `${date}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+08:00`,
    );
    if (!hasTime) due += 86_400_000; // A date without a time covers that whole day.
    if (Number.isFinite(due) && due > anchorMs && due - anchorMs <= 90 * 86_400_000) return due;
  }
  const matches = [
    ...text.matchAll(
      /(?:截止|截至|deadline)[^\d]{0,16}(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:\s*(\d{1,2})[:：点时](\d{1,2})?)?/giu,
    ),
    ...text.matchAll(
      /(?:截止|截至)[^\d]{0,16}(\d{1,2})月(\d{1,2})日?(?:\s*(\d{1,2})[:：点时](\d{1,2})?)?/gu,
    ),
    ...text.matchAll(
      /(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?\s*(\d{1,2})[:：点时](\d{1,2})?\s*(?:前)?(?:截止|截至)/giu,
    ),
    ...text.matchAll(
      /(\d{1,2})月(\d{1,2})日?\s*(\d{1,2})[:：点时](\d{1,2})?\s*(?:前)?(?:截止|截至)/gu,
    ),
  ];
  for (const match of matches.reverse()) {
    const hasYear = match.length === 6;
    const year = hasYear ? Number(match[1]) : anchorYear;
    const month = Number(hasYear ? match[2] : match[1]);
    const day = Number(hasYear ? match[3] : match[2]);
    const hourText = hasYear ? match[4] : match[3];
    const minuteText = hasYear ? match[5] : match[4];
    if (
      !Number.isInteger(month) ||
      !Number.isInteger(day) ||
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > 31
    )
      continue;
    const hasTime = Boolean(hourText);
    let hour = hasTime ? Number(hourText) : 0;
    const minute = hasTime && minuteText ? Number(minuteText) : 0;
    let date = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (
      !Number.isInteger(hour) ||
      hour < 0 ||
      hour > 24 ||
      !Number.isInteger(minute) ||
      minute < 0 ||
      minute > 59
    )
      continue;
    if (hour === 24) {
      const next = new Date(Date.parse(date + 'T00:00:00+08:00') + 86_400_000);
      date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(next);
      hour = 0;
    }
    let due = Date.parse(
      `${date}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+08:00`,
    );
    if (!Number.isFinite(due)) continue;
    if (!hasTime) due += 86_400_000; // Date-only covers the full named day.
    if (due <= anchorMs && !hasYear && hasTime) {
      due = Date.parse(
        `${year + 1}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+08:00`,
      );
    }
    if (Number.isFinite(due) && due > anchorMs && due - anchorMs <= 90 * 86_400_000) return due;
  }
  return undefined;
}
export class ClassOpsService implements ClassOpsCoordinator {
  private working?: Promise<void>;
  private readonly groupWork = new Map<string, Set<Promise<unknown>>>();
  private closed = false;
  private readonly timer: ReturnType<typeof setInterval>;
  private nextHandoffCheck = 0;
  private readonly adminStates = new Map<string, AdminState>();
  private readonly messengers = new Map<string, OwnerGroupMessenger>();
  private operations?: ConfirmedOperations;
  private operationsFor(): ConfirmedOperations {
    return (this.operations ??= new ConfirmedOperations(this.options.store, {
      practice: async (groupId, day) => {
        if (!this.options.practiceData) throw Error('本班尚未接入APP数据');
        const group = this.options.store.config.groups.find((g) => g.id === groupId);
        if (!group || group.statisticsOnly || this.options.hasTeachingGroup?.(groupId) === false)
          throw Error('本班尚未接入APP数据');
        const { report } = await this.options.practiceData(groupId, {
          day,
          refresh: false,
          image: false,
        });
        return applyHidden(report, this.options.store.hiddenNames(groupId));
      },
      render: async (groupId, report) => {
        if (!this.options.renderPracticeSnapshot || !this.options.sendPracticePrivate)
          throw Error('当前无法生成或交付APP图片');
        return { png: await this.options.renderPracticeSnapshot(groupId, report) };
      },
      audit: (entry) => this.options.logger.info(entry, '管理业务操作状态'),
    }));
  }
  private replaceWaitingOperation(actor: string): void {
    const pending = this.operationsFor().pending(actor);
    if (!pending) return;
    if (!['needs_confirmation', 'ready'].includes(pending.status))
      throw Error('上项操作已有执行记录，请先核对或继续执行，不能覆盖执行结果');
    this.operationsFor().cancel(pending.id, actor);
  }
  private messengerFor(userId: string): OwnerGroupMessenger {
    let messenger = this.messengers.get(userId);
    if (!messenger) {
      messenger = new OwnerGroupMessenger(
        this.options.store,
        this.options.sendGroup,
        userId,
        this.options.sendStudent,
      );
      this.messengers.set(userId, messenger);
    }
    return messenger;
  }
  private adminWork: Promise<unknown> = Promise.resolve();
  private readonly history?: DailyHistoryBackfill;
  public constructor(
    private readonly options: {
      store: ClassOpsStore;
      enrollment?: { handlePrivate(qqId: string, text: string): Promise<string | undefined> };
      handoffs?: ClassHandoffWorkflow;
      model: OpsInterpreter;
      logger: FastifyBaseLogger;
      sendOwner: (text: string) => Promise<void | string>;
      sendManager?: (qqId: string, text: string) => Promise<void | string>;
      sendAssistant?: (qqId: string, text: string) => Promise<void | string>;
      sendStudent?: (studentId: string, text: string) => Promise<string>;
      sendGroup?: (groupId: string, segments: OneBotMessageSegment[]) => Promise<string>;
      conversationService?: ConversationService;
      contextWindowTokens?: number;
      historyMaxTokens?: number;
      messageRepository?: MessageRepository;
      history?: {
        botId: string;
        fetch: (groupId: string, cursor: number, count: number) => Promise<unknown[]>;
        online: () => Promise<boolean>;
        startTimer?: boolean;
      };
      practiceSummary?: (groupId: string) => Promise<string>;
      practiceData?: (
        groupId: string,
        options: { day: string; refresh: boolean; image: boolean; studentIds?: string[] },
      ) => Promise<{ report: PracticeReport; png?: string }>;
      renderPracticeSnapshot?: (groupId: string, report: PracticeReport) => Promise<string>;
      sendPracticePrivate?: (userId: string, text: string, png: string) => Promise<string>;
      /** Multi-day class insights. Same service the 00:05 reports use. */
      insights?: (
        groupId: string,
        query: InsightQuery,
      ) => Promise<{ text: string; pngs: string[] }>;
      sendInsightsPrivate?: (userId: string, text: string, pngs: string[]) => Promise<string>;
      assessmentStatus?: (groupId?: string) => string;
      assessmentSchedule?: (query: AssessmentQuery, groupId: string) => Promise<string>;
      teachingGroupId?: () => string | undefined;
      hasTeachingGroup?: (groupId: string) => boolean;
      /** Default true; tests may disable to exercise daytime behavior deterministically. */
      quietHours?: boolean;
    },
  ) {
    if (options.history)
      this.history = new DailyHistoryBackfill({
        ...options.history,
        store: options.store,
        logger: options.logger,
        ingest: (events) => {
          let imported = 0;
          for (const event of events) {
            if (!options.store.hasEvent(String(event.group_id), String(event.message_id))) {
              this.capture(event, { historical: true, defer: true });
              if (options.store.hasEvent(String(event.group_id), String(event.message_id)))
                imported++;
            }
          }
          void this.drain();
          return imported;
        },
      });
    this.timer = setInterval(() => {
      void this.drain().catch((error) =>
        this.options.logger.error({ err: error }, '班级运营队列处理失败，下一轮再试'),
      );
    }, 30000);
    this.timer.unref();
    void this.drain().catch((error) =>
      this.options.logger.error({ err: error }, '班级运营队列首轮处理失败'),
    );
  }
  public capture(
    event: OneBotMessageEvent,
    mode?: { historical?: boolean; defer?: boolean },
  ): void {
    if (
      this.closed ||
      event.message_type !== 'group' ||
      event.group_id === undefined ||
      !this.options.store.allowed(String(event.group_id)) ||
      this.options.store.isGraduated(String(event.group_id)) ||
      this.options.store.isClosureFrozen(String(event.group_id))
    )
      return;
    // Keep paragraph boundaries: the final slogan line and numbered chains rely on them.
    const text = normalizeMessageSegments(event.message)
      .filter((segment) => segment.type === 'text')
      .map((segment) => (typeof segment.data.text === 'string' ? segment.data.text : ''))
      .join('')
      .trim();
    if (!text) return;
    const store = this.options.store;
    const group = store.config.groups.find((g) => g.id === String(event.group_id))!;
    if (
      !mode?.historical &&
      String(event.user_id) !== String(event.self_id) &&
      store.classDetachedAt(group.id) &&
      event.time * 1000 >= store.classDetachedAt(group.id)
    )
      store.setClassDetached(group.id, 0);
    const replyId = extractReplyId(normalizeMessageSegments(event.message));
    try {
      if (group.statisticsOnly) {
        if (mode?.historical || String(event.user_id) === String(event.self_id)) return;
        const staff =
          store.config.ownerQq === String(event.user_id) ||
          group.staff.some((s) => s.qqId === String(event.user_id));
        const roster = store.students(group.id);
        if (!staff && !roster.some((s) => s.active && s.qqId === String(event.user_id))) return;
        // Keep authorized live context and fragments; interpretation does not require magic words.
      }
      const sentAt = new Date(event.time * 1000);
      if (
        !Number.isFinite(sentAt.getTime()) ||
        sentAt.getTime() <
          (mode?.historical
            ? Date.now() - 72 * 3600000
            : group.statisticsOnly
              ? Math.floor(Date.parse(store.enabledAt(group.id)) / 1000) * 1000
              : Date.parse(store.enabledAt()) - 1000)
      )
        return;
      if (!mode?.historical && (event.sender?.card || event.sender?.nickname))
        this.options.store.refreshDisplay(
          String(event.group_id),
          String(event.user_id),
          event.sender.card || event.sender.nickname!,
        );
      this.options.store.capture({
        groupId: String(event.group_id),
        messageId: String(event.message_id),
        userId: String(event.user_id),
        text,
        atAll: hasAtAllSegment(normalizeMessageSegments(event.message)),
        replyId,
        sentAt: sentAt.toISOString(),
      });
      if (!mode?.defer) void this.drain();
    } catch {
      this.options.logger.error({ groupId: group.id }, '班级运营消息写入失败');
      if (!group.statisticsOnly) void this.alert('capture', undefined, group.id);
    }
  }
  public isGroupStaff(groupId: string, userId: string): boolean {
    const { groups, ownerQq } = this.options.store.config;
    const local = groups.find((group) => group.id === groupId);
    if (local?.staff.some((staff) => staff.qqId === userId)) return true;
    // A verified student in this class can still practice even if they help in a different class.
    if (local && this.options.store.students(groupId).some((student) => student.qqId === userId))
      return false;
    return (
      userId === ownerQq ||
      groups.some((group) => group.staff.some((staff) => staff.qqId === userId))
    );
  }
  public isGraduatedGroup(groupId: string): boolean {
    return this.options.store.isGraduated(groupId);
  }
  public isClosureFrozenGroup(groupId: string): boolean {
    return this.options.store.isClosureFrozen(groupId);
  }

  public keepQuiet(event: OneBotMessageEvent): boolean {
    if (event.message_type !== 'group' || !this.options.store.allowed(String(event.group_id)))
      return false;
    const segments = normalizeMessageSegments(event.message);
    if (
      segments.some(
        (s) =>
          (s.type === 'at' && String(s.data.qq ?? s.data.user_id) === String(event.self_id)) ||
          s.type === 'reply',
      )
    )
      return false;
    const group = this.options.store.config.groups.find((g) => g.id === String(event.group_id))!;
    if (group.statisticsOnly) return true;
    if (group.staff.some((s) => s.qqId === String(event.user_id)) && hasAtAllSegment(segments))
      return true;
    const text = segments
      .filter((s) => s.type === 'text')
      .map((s) => (typeof s.data.text === 'string' ? s.data.text : ''))
      .join('');
    if (
      group.staff.some((s) => s.qqId === String(event.user_id)) &&
      /日精进|课后总结|考核总结|见面总结/u.test(text)
    )
      return true;
    const student = this.options.store
      .students(group.id)
      .find((s) => s.qqId === String(event.user_id));
    if (!student) return false;
    if (
      !/[?？]|怎么写|如何写/u.test(text) &&
      /(?:^|\n)\s*[【#*（[]?[^\n:：]{0,16}(?:日精进|课后总结|考核总结)(?:[】）\]\s:：]|$)/u.test(
        text,
      )
    )
      return true;
    const tasks = this.options.store.tasks(group.id).filter((t) => t.status === 'active');
    if (tasks.some((t) => t.kind === 'reply' && sloganMatches(text, t.slogan, student)))
      return true;
    const chain = parseChain(text, this.options.store.students(group.id));
    return (
      tasks.some((t) => t.kind === 'chain') && Boolean(chain.ids.length || chain.unknown.length)
    );
  }
  private isQuietNow(now = new Date()): boolean {
    if (this.options.quietHours === false) return false;
    const hour = Number(
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Shanghai',
        hour: '2-digit',
        hourCycle: 'h23',
      }).format(now),
    );
    return hour >= 23 || hour < 8;
  }
  private async alert(
    key: string,
    detail?: string,
    groupId?: string,
    reviewCase?: ReviewCase,
  ): Promise<void> {
    const group = this.options.store.config.groups.find((g) => g.id === groupId);
    if (group?.statisticsOnly) return;
    if (reviewCase) {
      if (
        reviewCase.state === 'open' &&
        groupId &&
        !this.options.store.isClosureFrozen(groupId)
      )
        this.options.store.ensureReviewBatch(groupId, Date.now());
      return;
    }
    // Technical capture/queue/retry alerts stay in the backend log. They are
    // not teaching facts and must not be pushed to staff QQ.
    this.options.logger.warn({ key, groupId, detail }, '班级运营技术事件已留后台');
  }
  private async lookupChainOnDemand(
    group: { id: string; classCode: string },
    intent: AdminIntent,
    query: string,
  ): Promise<string> {
    const day = intent.date ?? shanghaiDay(new Date());
    const start = Date.parse(day + 'T00:00:00+08:00');
    const end = start + 86_400_000;
    if (!Number.isFinite(start) || day > shanghaiDay(new Date()))
      return '请提供今天或过去的北京时间日期，再查接龙名单。';
    const history = this.history
      ? await this.history.fetchRecent(group.id, start, 10)
      : { events: [], complete: false, pages: 0 };
    const activeRoster = this.options.store.students(group.id).filter((s) => s.active);
    const staffNames = this.options.store.config.groups
      .find((g) => g.id === group.id)!
      .staff.map((s) => s.name);
    const forwardedShape = chainMessageShape(query);
    const forwarded =
      forwardedShape.full && day === shanghaiDay(new Date())
        ? [{ text: query, at: Date.now(), messageId: undefined as string | undefined }]
        : [];
    const raw = [
      ...history.events
        .filter((event) => event.time * 1000 >= start && event.time * 1000 < end)
        .map((event) => ({
          text: paragraphText(event.message),
          at: event.time * 1000,
          messageId: String(event.message_id),
        })),
      ...forwarded,
    ];
    const candidates = raw
      .map((item) => {
        const shape = chainMessageShape(item.text);
        const parsed = parseChain(item.text, activeRoster, staffNames);
        return { ...item, shape, parsed };
      })
      .filter(
        ({ text, shape, parsed }) =>
          Boolean(text) &&
          shape.full &&
          parsed.ids.length + parsed.unknown.length >= 2 &&
          !/(?:这是|以下是|比如|例如).{0,8}(?:示例|范例)|仅供参考/iu.test(text),
      )
      .sort((a, b) => b.at - a.at);
    if (!candidates.length) {
      return `${group.classCode}班 ${day} 没有找到可核对的完整接龙名单；未把零散补接或旧统计当成全班未接。`;
    }
    const topics = [...new Map(candidates.map((item) => [item.shape.heading, item])).keys()];
    let latest = candidates[0]!;
    if (topics.length > 1) {
      const forwardedMatch = candidates.find((item) => item.messageId === undefined);
      const matched = candidates.filter((item) =>
        queryMatchesChainHeading(query, item.shape.heading),
      );
      if (forwardedMatch) latest = forwardedMatch;
      else if (matched.length) latest = matched[0]!;
      else
        return `${group.classCode}班 ${day} 有多份不同主题的接龙：${topics.join('、')}。请告诉我要查哪一份；没有把最新一份当成全部。`;
    }
    if (latest.messageId !== undefined && !history.complete)
      return `${group.classCode}班 ${day} 的QQ历史读取不完整（${history.pages}页，覆盖到 ${history.coverageStart ? new Date(history.coverageStart).toISOString() : '未知'}），不能确认谁没接龙；没有落库学生原文。`;
    const activeIds = new Set(activeRoster.map((s) => s.qqId));
    const completedIds = [...new Set(latest.parsed.ids)].filter((id) => activeIds.has(id));
    const completed = activeRoster.filter((s) => completedIds.includes(s.qqId)).map((s) => s.name);
    const missing = activeRoster.filter((s) => !completedIds.includes(s.qqId)).map((s) => s.name);
    const nonActive = this.options.store
      .students(group.id)
      .filter((s) => !s.active && latest.parsed.ids.includes(s.qqId))
      .map((s) => s.name);
    const source =
      latest.messageId === undefined
        ? `本次私聊转发的完整名单（不落库）`
        : `QQ群历史消息 ${latest.messageId}，${new Date(latest.at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}；覆盖${history.pages}页`;
    const summary =
      `来源：${source}。\n` +
      `${group.classCode}班 ${day}：在读${activeRoster.length}人，名单内已接${completed.length}人，未在名单${missing.length}人。`;
    if (intent.view === 'completed')
      return `${summary}\n已接：${completed.join('、') || '无'}${latest.parsed.unknown.length ? `\n未能唯一对应：${latest.parsed.unknown.slice(0, 12).join('、')}` : ''}`;
    if (intent.view === 'missing')
      return `${summary}\n未在名单：${missing.join('、') || '无'}${latest.parsed.unknown.length ? `\n另有未能唯一对应的行，未算作未接：${latest.parsed.unknown.slice(0, 12).join('、')}` : ''}`;
    return `${summary}\n已接：${completed.join('、') || '无'}\n未在名单：${missing.join('、') || '无'}${nonActive.length ? `\n非在读/已停用（不计入未接）：${nonActive.join('、')}` : ''}${latest.parsed.unknown.length ? `\n未能唯一对应（待核对，不指认为未接）：${latest.parsed.unknown.slice(0, 12).join('、')}` : ''}\n这是临时读取的最新名单，未恢复接龙任务，也未把原文写入日志。`;
  }
  private closeDueTaskLifecycles(now = Date.now()): void {
    for (const job of this.options.store.dueTaskLifecycles(now)) {
      if (this.options.store.isClosureFrozen(job.groupId)) continue;
      const task = this.options.store.task(job.taskId);
      if (!task) continue;
      const closed = this.options.store.closeTaskLifecycle(task.id, now);
      if (closed)
        this.options.logger.info(
          { groupId: task.groupId, taskId: task.id, dueAt: closed.dueAt },
          '日精进任务已到三自然日期限；结束正常催交，保留提交',
        );
    }
  }
  private async flushReviewBatches(): Promise<void> {
    if (this.isQuietNow()) return;
    for (const item of this.options.store.openReviewCases())
      this.options.store.ensureReviewBatch(item.groupId, Date.now());
    for (const batch of this.options.store.dueReviewBatches(Date.now())) {
      const group = this.options.store.config.groups.find((g) => g.id === batch.groupId);
      if (!group || group.statisticsOnly) {
        this.options.store.finishReviewBatch(batch.id, 'sent');
        continue;
      }
      if (this.options.store.isClosureFrozen(group.id)) {
        this.options.store.finishReviewBatch(batch.id, 'uncertain');
        continue;
      }
      const cases = this.options.store
        .openReviewCases()
        .filter((item) => item.groupId === batch.groupId);
      if (!cases.length) {
        this.options.store.finishReviewBatch(batch.id, 'sent');
        continue;
      }
      if (!this.options.store.claimReviewBatch(batch.id)) continue;
      const roster = this.options.store.students(group.id);
      const lines = cases.slice(0, 12).map((item) => {
        const author =
          roster.find((student) => student.qqId === item.authorId)?.name ?? `QQ ${item.authorId}`;
        const task = item.taskId ? this.options.store.task(item.taskId) : undefined;
        const candidates = item.candidateIds
          .map((id) => this.options.store.task(id)?.title)
          .filter(Boolean)
          .slice(0, 3);
        const object = task?.title ?? (candidates.length ? candidates.join(' / ') : '未唯一匹配');
        return `原文消息 ${item.messageId}｜作者 ${author}｜对象/候选 ${object}｜原因 ${item.reason}`;
      });
      const text =
        `${group.classCode}班有${cases.length}条待核对原文（按班15分钟合并，原文已保留，不代表学生没交）：\n` +
        lines.join('\n') +
        (cases.length > 12 ? `\n另有${cases.length - 12}条，请在班级运营看板查看。` : '') +
        '\n请直接回复这条告警并说明归属任务；若含多条，请引用对应原文消息。';
      const recipients = [
        ...new Set(
          group.staff
            .filter((member) => /助教|助理|assistant/iu.test(member.role))
            .map((member) => member.qqId),
        ),
      ];
      if (!recipients.length) {
        for (const item of cases) this.options.store.linkReviewAlert(item.id, '', '');
        this.options.store.finishReviewBatch(batch.id, 'sent');
        this.options.logger.warn(
          { groupId: group.id, batchId: batch.id, cases: cases.length },
          '待核对项没有已核验助教，保留看板，不广播老师',
        );
        continue;
      }
      const batchWork = (async () => {
        const results = await Promise.all(
          recipients.map(async (recipient) => {
            try {
              let sent: void | string;
              const sendStaff = this.options.sendAssistant ?? this.options.sendManager;
              if (sendStaff) sent = await sendStaff(recipient, text);
              else return { recipient, sent: undefined as string | undefined };
              await this.options.conversationService?.addTurn({
                chatKey: buildChatKey(recipient),
                userId: recipient,
                userText: '[系统主动通知：班级运营待核对汇总]',
                assistantText: text,
                sourceType: 'private_text',
                messageTime: new Date(),
              });
              return { recipient, sent: typeof sent === 'string' && sent.trim() ? sent : undefined };
            } catch {
              return { recipient, sent: undefined as string | undefined };
            }
          }),
        );
        const outboundIds = results
          .map((result) => result.sent)
          .filter((id): id is string => Boolean(id));
        for (const item of cases) {
          for (const result of results)
            this.options.store.linkReviewAlert(item.id, result.sent ?? '', result.recipient);
        }
        const allSent = results.every((result) => Boolean(result.sent));
        this.options.store.finishReviewBatch(
          batch.id,
          allSent ? 'sent' : 'uncertain',
          outboundIds.join(','),
        );
        if (!allSent)
          this.options.logger.error(
            { groupId: group.id, batchId: batch.id, cases: cases.length },
            '待核对批量告警未获全部回执，已记 uncertain，不盲重发',
          );
      })();
      this.trackGroupWork(group.id, batchWork);
      await batchWork;
    }
  }
  private async flushTaskSummaries(): Promise<void> {
    const pending = this.options.store.pendingTaskSummaries(Date.now());
    if (!pending.length) return;
    const groups = new Map<string, typeof pending>();
    for (const item of pending) {
      const list = groups.get(item.groupId) ?? [];
      list.push(item);
      groups.set(item.groupId, list);
    }
    for (const [groupId, items] of groups) {
      const group = this.options.store.config.groups.find((g) => g.id === groupId);
      if (!group || group.statisticsOnly) continue;
      if (this.options.store.isGraduated(groupId)) continue;
      if (this.options.store.isClosureFrozen(groupId)) continue;
      let releaseGroup!: () => void;
      const groupGate = new Promise<void>((resolve) => {
        releaseGroup = resolve;
      });
      this.trackGroupWork(groupId, groupGate);
      try {
        const ids = items.map((item) => item.taskId).sort();
      const lines = items.map((item) => {
        const task = this.options.store.task(item.taskId);
        if (!task) return '';
        const summary = this.options.store.summary(task.id);
        const late = summary.rows.filter((row) => row.late).length;
        return `${task.title}：在读${summary.active}人，已完成${summary.completed}人${late ? `（补交${late}人）` : ''}，待核对${summary.review.length}人；未记录到${summary.missing.length}人不等于确定没交。`;
      });
      const text = `${group.classCode}班日精进结束汇总（截至${new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short' }).format(Date.now())}）\n${lines.filter(Boolean).join('\n')}`;
      const owner = this.options.store.config.ownerQq;
      const recipients = group.managerQq ? classManagerIds(group) : [owner];
      const batchKey = createHash('sha256')
        .update(['task-summary', groupId, ...ids].join('|'))
        .digest('hex')
        .slice(0, 32);
      const states: string[] = [];
      for (const recipient of recipients) {
        const sendId = createHash('sha256')
          .update(['task-summary', batchKey, recipient].join('|'))
          .digest('hex');
        let current = this.options.store.ownerSendState(sendId);
        if (!current) {
          this.options.store.createOwnerSend(sendId, groupId, [recipient], text);
          current = this.options.store.ownerSendState(sendId);
        }
        if (!current) {
          states.push('uncertain');
          continue;
        }
        if (current.state !== 'draft') {
          states.push(current.state);
          continue;
        }
        if (!this.options.store.claimOwnerSend(sendId)) {
          states.push(this.options.store.ownerSendState(sendId)?.state ?? 'uncertain');
          continue;
        }
        let sent: void | string;
        try {
          if (recipient === owner) sent = await this.options.sendOwner(text);
          else if (this.options.sendManager) sent = await this.options.sendManager(recipient, text);
          else sent = undefined;
        } catch {
          sent = undefined;
        }
        if (typeof sent === 'string' && sent.trim()) {
          this.options.store.finishOwnerSend(sendId, 'sent', sent);
          states.push('sent');
        } else {
          this.options.store.finishOwnerSend(sendId, 'uncertain');
          states.push('uncertain');
          continue;
        }
        await this.options.conversationService?.addTurn({
          chatKey: buildChatKey(recipient),
          userId: recipient,
          userText: '[系统主动通知：日精进结束汇总]',
          assistantText: text,
          sourceType: 'private_text',
          messageTime: new Date(),
        });
      }
      if (states.length === recipients.length && states.every((state) => state === 'sent'))
        for (const item of items) this.options.store.markTaskSummarySent(item.taskId);
      else {
        for (const item of items)
          this.options.store.markTaskSummaryAttempt(item.taskId, 'uncertain');
        this.options.logger.error(
          { groupId, taskIds: ids, states },
          '日精进结束汇总回执不完整，已持久记录 sending/uncertain，不盲重发',
        );
      }
      } finally {
        releaseGroup();
      }
    }
  }
  public isWorking(): boolean {
    return Boolean(this.working);
  }
  /** Per-class in-flight collector/model work, independent of the shared drain loop. */
  public isBusy(groupId: string): boolean {
    return Boolean(this.groupWork.get(groupId)?.size);
  }
  public async waitForClassIdle(groupId: string): Promise<void> {
    for (;;) {
      const pending = this.groupWork.get(groupId);
      if (!pending?.size) return;
      await Promise.allSettled([...pending]);
    }
  }
  private trackGroupWork(groupId: string, work: Promise<unknown>): void {
    let pending = this.groupWork.get(groupId);
    if (!pending) {
      pending = new Set<Promise<unknown>>();
      this.groupWork.set(groupId, pending);
    }
    const bucket = pending;
    bucket.add(work);
    const done = () => {
      bucket.delete(work);
      if (!bucket.size && this.groupWork.get(groupId) === bucket) this.groupWork.delete(groupId);
    };
    void work.then(done, done);
  }
  public drain(): Promise<void> {
    if (this.working) return this.working;
    if (this.closed) return Promise.resolve();
    const work = Promise.resolve()
      .then(async () => {
        for (const job of this.options.store.dueOwnerNotices(Date.now())) {
          const work = this.messengerFor(job.actor).runScheduled(job);
          this.trackGroupWork(job.groupId, work);
          await work;
        }
        this.closeDueTaskLifecycles();
        await this.flushReviewBatches();
        await this.flushTaskSummaries();
        this.options.store.requeueReflectionReviews(Date.now());
        this.options.store.requeueTransientFailures(Date.now());
        const deferred: number[] = [];
        for (let count = 0; count < 100 && !this.closed; count++) {
          const event = this.options.store.next(deferred);
          if (!event) break;
          try {
            await this.options.handoffs
              ?.observe(event)
              .catch(() => this.options.logger.warn('转人工结案记录暂未核对'));
            const work = this.process(event);
            this.trackGroupWork(event.groupId, work);
            if (!(await work)) this.options.store.finish(event.seq);
          } catch (error) {
            const reason = error instanceof Error ? error.message.slice(0, 400) : '未分类异常';
            if (error instanceof DailyReviewError) {
              this.options.store.markReview(event.seq, reason);
              const reviewCase = this.options.store.recordReviewCase(
                event,
                reason,
                this.options.store
                  .tasks(event.groupId, 'daily')
                  .filter((task) => task.status === 'active')
                  .map((task) => task.id),
              );
              this.options.logger.warn(
                { groupId: event.groupId, messageId: event.messageId, reason },
                '日精进已保留待归类，未写入不匹配任务',
              );
              if (!/^(?:考核周任务待同步|开班前见面待绑定|自动复核)/u.test(reason))
                await this.alert('daily-review', reason, event.groupId, reviewCase);
              continue;
            }
            this.options.store.fail(event.seq, reason);
            this.options.logger.warn(
              {
                groupId: event.groupId,
                messageId: event.messageId,
                reason,
                attempt: event.attempts + 1,
              },
              '班级运营识别失败，消息已保留',
            );
            // One transient failure is retried silently; notify only if manual action remains necessary.
            if (event.attempts >= 1) {
              const reviewCase = this.options.store.recordReviewCase(event, reason);
              await this.alert('recognition', reason, event.groupId, reviewCase);
            }
            deferred.push(event.seq);
          }
        }
        await this.flushReviewBatches();
        if (this.options.handoffs && Date.now() >= this.nextHandoffCheck && !this.closed) {
          this.nextHandoffCheck = Date.now() + 60000;
          await this.options.handoffs
            .check()
            .catch(() => this.options.logger.warn('转人工待办复查暂未完成'));
        }
      })
      .catch(async () => {
        this.options.logger.error('班级运营队列暂不可读取');
        await this.alert('queue');
      })
      .finally(() => {
        this.working = undefined;
      });
    this.working = work;
    return work;
  }
  public async prepareReflectionCheck(groupId?: string, since?: number): Promise<void> {
    await this.history?.sync();
    await this.drain();
    if (this.history)
      for (const group of this.options.store.config.groups) {
        if (group.statisticsOnly || (groupId && group.id !== groupId)) continue;
        const raw = this.options.store.getOperationalState('history:' + group.id);
        const state = raw
          ? (JSON.parse(raw) as {
              state?: string;
              lastSuccess?: number;
              coveredSince?: number;
              cutoff?: string;
            })
          : undefined;
        if (
          state?.state !== 'complete' ||
          !state.lastSuccess ||
          Date.now() - state.lastSuccess > 120000 ||
          (since !== undefined &&
            !((state.coveredSince ?? Date.parse(state.cutoff ?? '')) <= since))
        )
          throw Error('日精进近期历史尚未核对完整');
      }
  }
  private async collectChain(
    event: OpsEvent,
    tasks: OpsTask[],
    context: CollectionContext,
    staff: boolean,
  ): Promise<boolean> {
    const store = this.options.store,
      group = store.config.groups.find((g) => g.id === event.groupId)!;
    const roster = store.students(event.groupId),
      parsed = parseChain(
        event.text,
        roster,
        group.staff.map((s) => s.name),
      );
    const chains = orderedCollectionTasks(
      event,
      tasks.filter((t) => t.kind === 'chain'),
      context,
    );
    const quoted = chains.filter((t) => context.quoted?.taskIds.includes(t.id)),
      named = chains.filter((t) => event.text.includes(t.title));
    const signal = chainSignal(event.text) || quoted.length > 0 || named.length > 0;
    if (
      !chains.length ||
      Boolean(dailyHeading(event.text)) ||
      (!signal && (!parsed.ids.length || parsed.unknown.length))
    )
      return false;
    const sameDay = chains.filter((t) => t.day === shanghaiDay(new Date(event.sentAt)));
    const candidates = quoted.length ? quoted : named.length ? named : chains;
    const direct = quoted.length
      ? quoted
      : named.length
        ? named
        : /昨天|前天|上周|上次/u.test(event.text)
          ? []
          : sameDay;
    let chosen = direct.length === 1 && parsed.ids.length ? direct[0] : undefined;
    let members = parsed,
      operation = chainOperation(
        event.text,
        chosen ? store.chainSize(chosen.id) : 0,
        parsed.ids.length,
      );
    let proof: unknown = { source: 'structured', sourceMessageId: event.messageId };
    if (!chosen && this.options.model.chain) {
      const plan = await this.options.model.chain(event, candidates.slice(0, 24), roster, context);
      if (store.collectionWasCorrected(event)) return true;
      if (!plan.isChain && plan.confidence >= 0.85 && !parsed.ids.length) return false;
      const task = candidates.find((t) => t.id === plan.taskId);
      if (
        plan.isChain &&
        task &&
        plan.confidence >= 0.85 &&
        plan.evidence &&
        event.text.includes(plan.evidence)
      ) {
        chosen = task;
        members = parsed.ids.length ? parsed : chainMemberIds(plan, event, roster);
        operation = plan.operation;
        if (
          operation === 'snapshot' &&
          members.ids.length < store.chainSize(task.id) &&
          chainOperation(event.text, 1, 0) !== 'snapshot'
        )
          operation = 'add';
        proof = {
          source: 'semantic',
          sourceMessageId: event.messageId,
          quote: plan.evidence,
          members: plan.members,
        };
      }
    }
    if (!chosen || !members.ids.length) {
      if (!signal && !parsed.ids.length) return false;
      const reason = chosen
        ? '接龙姓名尚待核对，原文已保存'
        : '接龙任务尚不明确：已保留原文，需核对对应通知';
      store.recordCollection(event, {
        kind: 'chain',
        status: 'review',
        action: 'unresolved',
        reason,
        evidence: { candidateTaskIds: candidates.map((t) => t.id) },
      });
      throw new DailyReviewError(reason);
    }
    if (operation === 'remove' && !staff && members.ids.some((id) => id !== event.userId)) {
      store.recordCollection(event, {
        taskId: chosen.id,
        kind: 'chain',
        status: 'review',
        action: operation,
        reason: '取消其他人的报名需助教核对',
        evidence: proof,
      });
      throw new DailyReviewError('取消其他人的报名需助教核对，未改名单');
    }
    store.chain(event, chosen.id, members.ids, members.unknown, { operation });
    store.recordCollection(event, {
      taskId: chosen.id,
      kind: 'chain',
      status: members.unknown.length ? 'review' : 'accepted',
      action: operation,
      reason: members.unknown.length ? '已收可确认姓名，部分姓名待确认' : '按原文更新接龙',
      evidence: proof,
    });
    return true;
  }
  private async process(event: OpsEvent): Promise<true | void> {
    const store = this.options.store;
    const group = store.config.groups.find((g) => g.id === event.groupId);
    if (!group) return;
    if (store.collectionWasCorrected(event)) return true;
    const staff =
      event.userId === store.config.ownerQq || group.staff.some((s) => s.qqId === event.userId);
    const tasks = store
      .tasks(event.groupId)
      .filter((task) => task.status === 'active' && task.kind === 'daily');
    const quotedForCandidates = event.replyId
      ? store.sourceTasks(event.groupId, event.replyId)
      : [];
    const headingForLate = dailyHeading(event.text);
    const lateTasks = store
      .tasks(event.groupId, 'daily')
      .filter((task) => {
        const lifecycle = store.taskLifecycle(task.id);
        if (task.status !== 'closed' || !lifecycle?.closedAt) return false;
        return (
          quotedForCandidates.includes(task.id) ||
          (headingForLate !== undefined &&
            task.title.replace(/\s+/gu, '').includes(headingForLate.replace(/\s+/gu, ''))) ||
          event.text.includes(task.title)
        );
      })
      .slice(0, 8);
    const submissionTasks = [...tasks, ...lateTasks];
    const context = store.collectionContext(event);
    const scheduled = store.hasScheduledAssessments(event.groupId);
    if (staff) {
      const cutoff = store.getOperationalState('task-notice-cutoff:' + event.groupId);
      if (cutoff && event.sentAt < cutoff) return;
      if (onboardingNoticeHeading(event.text)) {
        if (
          isOnboardingAssignment(event.text, event.atAll) &&
          store.registerOnboardingTask(event.groupId, event.messageId, Date.now(), true)
        )
          store.retryReviews(event.groupId);
        return;
      }
      if (isPureRetiredNotice(event.text)) return;
      const notice = await this.options.model.notice(
        event,
        orderedCollectionTasks(event, tasks, context).slice(0, 24),
        context,
      );
      for (const task of notice.tasks) {
        if (task.kind !== 'daily') continue;
        if (task.confidence < 0.85) throw new Error('任务通知尚不明确');
        const scene = assessmentHeadingScene(task.title) ?? task.reflectionScene;
        if (task.kind === 'daily' && onboardingNoticeHeading(task.title)) continue;
        if (scheduled && task.kind === 'daily' && scene && scene !== 'course') {
          const planned = tasks.filter((t) => store.assessmentTaskAccepts(t, event.sentAt, scene));
          if (planned.length === 1) store.linkAssessmentNotice(planned[0]!, event);
          const explicitDue = explicitDeadlineAt(event.text, Date.parse(event.sentAt));
          if (planned.length === 1) {
            if (explicitDue !== undefined) store.setTaskLifecycleDueAt(planned[0]!.id, explicitDue);
            else if (/截止|截至|deadline/iu.test(event.text))
              store.markTaskDeadlineUnknown(planned[0]!.id);
          }
          // The teaching schedule, not QQ staff messages, creates assessment tasks.
          continue;
        }
        const taskId = store.upsertTask(event, {
          ...task,
          day:
            task.reflectionScene === 'course' && task.classDay
              ? task.classDay
              : shanghaiDay(new Date(event.sentAt)),
        });
        if (task.kind === 'daily')
          store.setReflectionContext(taskId, event, task.reflectionScene, task.classDay);
        const explicitDue = explicitDeadlineAt(event.text, Date.parse(event.sentAt));
        if (explicitDue !== undefined) store.setTaskLifecycleDueAt(taskId, explicitDue);
        else if (/截止|截至|deadline/iu.test(event.text)) store.markTaskDeadlineUnknown(taskId);
      }
      if (notice.tasks.some((task) => task.kind === 'daily')) store.retryReviews(event.groupId);
      if (notice.tasks.length) return;
    }
    const student = store.students(event.groupId).find((s) => s.qqId === event.userId && s.active);
    if (!student && !staff) return;
    const quoted = quotedForCandidates;
    if (!student) return;
    const parts = context.authorParts;
    const headingOnly = dailyHeading(event.text);
    const trailingHeading = Boolean(
      headingOnly &&
      event.text.trim().replace(/[【】[\]：:。\s]/gu, '') ===
        headingOnly.replace(/[【】[\]：:。\s]/gu, ''),
    );
    const preceding = parts.at(-1);
    const precedingEvent = preceding
      ? store.collectionEvent(event.groupId, preceding.messageId)
      : undefined;
    const trailingBundle =
      trailingHeading &&
      preceding &&
      preceding.text.length >= 16 &&
      !dailyHeading(preceding.text) &&
      !preceding.taskIds.length &&
      precedingEvent &&
      !store.collectionWasCorrected(precedingEvent)
        ? [preceding]
        : [];
    const start = parts.reduce((found, p, index) => (dailyHeading(p.text) ? index : found), -1);
    const bundle = trailingBundle.length
      ? trailingBundle
      : !dailyHeading(event.text) &&
          start >= 0 &&
          (!quoted.length ||
            parts
              .slice(start)
              .every((p) => !p.taskIds.length || p.taskIds.some((id) => quoted.includes(id))))
        ? parts.slice(start)
        : [];
    const sourceMessageIds = bundle.map((p) => p.messageId);
    if (bundle.length)
      event = {
        ...event,
        text: (trailingBundle.length
          ? [event.text, ...bundle.map((p) => p.text)]
          : [...bundle.map((p) => p.text), event.text]
        ).join('\n\n'),
      };
    const heading = dailyHeading(event.text);
    const scene = heading ? assessmentHeadingScene(heading) : undefined;
    const onboarding = Boolean(heading && onboardingHeading(heading));
    const recheckTask = store.getOperationalState('reflection-recheck-event:' + event.seq);
    const recheck = Boolean(recheckTask || event.error?.startsWith('自动复核：'));
    const knownAssessment = scene && scene !== 'course';
    const allDaily = submissionTasks.filter((t) => {
      if (t.kind !== 'daily' || (quoted.length && !quoted.includes(t.id))) return false;
      if (recheckTask && recheckTask !== t.id) return false;
      const opening = store.onboardingContext(t.id);
      if (onboarding || opening)
        return Boolean(
          opening &&
          (onboarding || quoted.includes(t.id)) &&
          Date.parse(event.sentAt) >= opening.since &&
          Date.parse(event.sentAt) <= opening.until,
        );
      if (recheck && !store.assessmentTaskContext(t.id)) return false;
      if (!scheduled) return true;
      if (store.assessmentTaskContext(t.id))
        return store.assessmentTaskAccepts(t, event.sentAt, scene);
      const oldScene = store.reflectionContext(t)?.scene ?? assessmentHeadingScene(t.title);
      return !knownAssessment && (!oldScene || oldScene === 'course');
    });
    const daily = orderedCollectionTasks(
      event,
      allDaily.filter((task) => {
        const conflict = dailyTaskConflict(event.text, task);
        if (trailingBundle.length) return !conflict;
        return !conflict || conflict.startsWith('日精进主题不符');
      }),
      context,
    ).slice(0, 24);
    if (event.text.length < 6) return;
    if (!daily.length) {
      if (onboarding)
        throw new DailyReviewError('开班前见面待绑定：原文已保留，请核对本班任务通知');
      if (scheduled && knownAssessment && !allDaily.length)
        throw new DailyReviewError('考核周任务待同步：原文已保留，暂未匹配已发布的全班任务');
      if (heading)
        throw new DailyReviewError(
          allDaily.length
            ? (dailyTaskConflict(event.text, allDaily[0]!) ??
                `「${heading}」没有可匹配任务，已保留待归类`)
            : `「${heading}」尚无对应任务通知，已保留待归类`,
        );
      return;
    }
    const result = await this.options.model.submission(event, daily, context);
    if (store.collectionWasCorrected(event)) return true;
    const evidence = result.evidence?.trim();
    const trustworthyEvidence = Boolean(evidence && event.text.includes(evidence));
    const selectedTask = daily.find((t) => t.id === result.taskId);
    const semanticTopic =
      selectedTask && dailyTaskConflict(event.text, selectedTask)?.startsWith('日精进主题不符');
    const topicEvidence = result.taskEvidence?.trim();
    if (
      trailingBundle.length &&
      (daily.length !== 1 ||
        !result.isSubmission ||
        result.confidence < 0.92 ||
        !trustworthyEvidence ||
        !trailingBundle.some((part) => evidence && part.text.includes(evidence)))
    )
      throw new DailyReviewError('补充标题的分段需要核对正文与唯一任务，未把聊天自动当作业');
    if (
      result.isSubmission &&
      semanticTopic &&
      (!trustworthyEvidence ||
        result.confidence < 0.9 ||
        !topicEvidence ||
        !selectedTask.instruction.includes(topicEvidence))
    )
      throw new DailyReviewError('日精进主题仍需核对：语义匹配缺少原通知依据，原文已保存');
    if (
      (recheck || onboarding || daily.some((t) => store.onboardingContext(t.id))) &&
      (daily.length !== 1 ||
        !result.isSubmission ||
        result.confidence < 0.92 ||
        !trustworthyEvidence)
    )
      throw new DailyReviewError('自动复核证据不足或任务不唯一，未计入完成名单');
    if (
      result.confidence < 0.85 ||
      (result.isSubmission && !daily.some((t) => t.id === result.taskId))
    ) {
      store.recordCollection(event, {
        kind: 'daily',
        status: 'review',
        action: 'unresolved',
        reason: '总结所属任务尚不明确',
        evidence: { candidateTaskIds: daily.map((t) => t.id) },
      });
      throw new DailyReviewError('总结所属任务尚不明确，未计入完成名单，已保留待核对');
    }
    if (
      result.isSubmission &&
      result.confidence >= 0.85 &&
      daily.some((t) => t.id === result.taskId)
    ) {
      store.submit(
        event,
        result.taskId!,
        evidence && trustworthyEvidence
          ? {
              quote: evidence,
              confidence: result.confidence,
              sourceMessageIds,
              semanticTopicEvidence: semanticTopic ? topicEvidence : undefined,
            }
          : undefined,
      );
      store.recordCollection(event, {
        taskId: result.taskId!,
        kind: 'daily',
        status: 'accepted',
        action: 'submit',
        reason: '原文与任务匹配',
        evidence: {
          quote: evidence,
          sourceMessageIds: [...sourceMessageIds, event.messageId],
          confidence: result.confidence,
        },
      });
    } else
      store.recordCollection(event, {
        kind: 'daily',
        status: 'ignored',
        action: 'ignore',
        reason: '判断为聊天、提问或非实际提交',
        evidence: { confidence: result.confidence },
      });
  }
  public async handleAdmin(event: OneBotMessageEvent): Promise<boolean> {
    const segments = normalizeMessageSegments(event.message);
    const text = extractText(segments);
    const readOnlyManagement =
      /查|看看|看一下|找|是否|是不是/u.test(text) &&
      /名单|在读|原文|班级信息|班级情况|聊天记录/u.test(text);
    if (
      event.message_type === 'private' &&
      this.adminGroups(String(event.user_id)).length &&
      (!enrollmentSignal(text) || readOnlyManagement) &&
      !/^(?:确认(?:开通|添加|新增)|开通吧|可以开通|按这个开通|就这样开通)/u.test(text.trim())
    ) {
      const actor = String(event.user_id),
        recent = this.stateFor(actor).operationContext;
      const replyToAlert = extractReplyId(segments);
      const hasReviewAlert = Boolean(
        replyToAlert && this.options.store.reviewCasesByAlert(String(replyToAlert)).length,
      );
      const businessPriority =
        hasReviewAlert ||
        (recent && Date.now() - recent.at < 1800000) ||
        this.operationsFor().pending(actor) ||
        /停用|名单|在读|原文|聊天记录|班级信息|班级情况|任课老师|助教是谁|不(?:再)?(?:参与|计入|统计)|达标|APP|日精进|接龙/iu.test(
          text,
        );
      if (businessPriority) return Boolean(await this.routeAdmin(event, text, 'private_text'));
    }
    if (event.message_type === 'private' && this.options.enrollment) {
      try {
        const reply = await this.options.enrollment.handlePrivate(String(event.user_id), text);
        if (reply !== undefined) {
          if (!this.options.sendStudent) throw Error('管理私信暂时无法发送');
          await this.options.sendStudent(String(event.user_id), reply);
          return true;
        }
      } catch (error) {
        await this.options.sendStudent?.(String(event.user_id), enrollmentErrorMessage(error));
        return true;
      }
    }
    if (event.message_type === 'group') {
      const groupId = String(event.group_id);
      const groups = this.adminGroups(String(event.user_id));
      const addressed = segments.some(
        (segment) =>
          segment.type === 'at' &&
          String(segment.data.qq ?? segment.data.user_id) === String(event.self_id),
      );
      const addressedElsewhere = !addressed && segments.some((segment) => segment.type === 'at');
      if (
        addressedElsewhere ||
        !groups.some((group) => group.id === groupId && !group.statisticsOnly) ||
        !this.options.practiceData ||
        !isGroupPracticeRequest(text, addressed)
      )
        return false;
      return Boolean(await this.routeAdmin(event, text, 'private_text', groupId));
    }
    return Boolean(await this.routeAdmin(event, text, 'private_text'));
  }
  public handleAdminVoice(
    event: OneBotMessageEvent,
    transcript: string,
  ): Promise<ProcessUserTextOutput | undefined> {
    return this.routeAdmin(event, transcript, 'private_voice');
  }
  private routeAdmin(
    event: OneBotMessageEvent,
    text: string,
    sourceType: SourceType,
    groupRequest?: string,
  ): Promise<ProcessUserTextOutput | undefined> {
    if (
      (event.message_type !== 'private' && !groupRequest) ||
      !this.adminGroups(String(event.user_id)).length ||
      !text.trim()
    )
      return Promise.resolve(undefined);
    const work = this.adminWork.then(() =>
      this.processAdmin(event, text, sourceType, groupRequest),
    );
    this.adminWork = work.catch(() => undefined);
    return work;
  }
  private adminGroups(userId: string) {
    const config = this.options.store.config;
    return config.groups.filter(
      (g) => !this.options.store.isGraduated(g.id) && canManageClass(config, userId, g.id),
    );
  }
  private stateFor(userId: string): AdminState {
    let state = this.adminStates.get(userId);
    if (!state) {
      state = {};
      try {
        const raw = this.options.store.getOperationalState('admin-operation-context:' + userId);
        const saved = raw ? (JSON.parse(raw) as AdminState) : undefined;
        if (
          saved?.evidence &&
          Date.now() - saved.evidence.at < 1800000 &&
          Array.isArray(saved.evidence.messageIds) &&
          saved.evidence.messageIds.every((id) => typeof id === 'string') &&
          this.adminGroups(userId).some((g) => g.id === saved.evidence!.groupId)
        )
          state.evidence = saved.evidence;
        state.turns = saved?.turns
          ?.filter(
            (t) =>
              typeof t.user === 'string' &&
              typeof t.echo === 'string' &&
              Date.now() - t.at < 1800000,
          )
          .slice(-8);
        if (
          saved?.operationContext &&
          Date.now() - saved.operationContext.at < 1800000 &&
          this.adminGroups(userId).some((g) => g.id === saved.operationContext!.groupId)
        ) {
          state.operationContext = saved.operationContext;
          state.previous = {
            groupId: saved.operationContext.groupId,
            at: saved.operationContext.at,
          };
        }
        if (state.evidence && (!state.previous || state.evidence.at > state.previous.at))
          state.previous = { groupId: state.evidence.groupId, at: state.evidence.at };
      } catch {
        /* Invalid or stale context cannot authorize an operation. */
      }
    }
    this.adminStates.set(userId, state);
    return state;
  }
  private matchesGroup(group: { id: string; classCode: string }, value: string): boolean {
    const normalized = value.trim().toUpperCase().replace(/班$/u, '');
    if (
      [group.id, group.classCode.toUpperCase(), group.classCode.split('-').at(-1)].includes(
        normalized,
      )
    )
      return true;
    return (
      /^\d{2}$/u.test(normalized) &&
      group.classCode.endsWith(normalized) &&
      this.options.store.config.groups.filter((item) => item.classCode.endsWith(normalized))
        .length === 1
    );
  }
  /**
   * 本次请求该带哪个班的业务事实。
   * home 只认“真正的唯一本人负责班”：值班老师=他当时唯一在带的班；
   * OWNER 只认已配置的教学班，不能因为“第一可管理班”就替老板挑一个。
   */
  private opsScope(
    userId: string,
    groups: ReturnType<ClassOpsService['adminGroups']>,
    named: readonly string[],
  ) {
    const state = this.stateFor(userId);
    const owner = userId === this.options.store.config.ownerQq;
    const staffHomes = groups
      .filter((group) => group.staff.some((member) => member.qqId === userId))
      .map((group) => group.id);
    const home = owner
      ? (this.options.teachingGroupId?.() ?? (groups.length === 1 ? groups[0]!.id : undefined))
      : staffHomes.length === 1
        ? staffHomes[0]
        : undefined;
    return planOpsFactsScope({
      authorized: groups.map((group) => ({
        id: group.id,
        classCode: group.classCode,
        name: group.name,
      })),
      named,
      pending: state.pending?.groupId,
      recent:
        state.previous && Date.now() - state.previous.at < 1800000
          ? state.previous.groupId
          : undefined,
      home,
    });
  }
  private defaultAdminGroup(userId: string): string | undefined {
    const state = this.stateFor(userId);
    if (state.previous && Date.now() - state.previous.at < 1800000) return state.previous.groupId;
    if (userId === this.options.store.config.ownerQq)
      return (
        this.options.teachingGroupId?.() ??
        (this.adminGroups(userId).length === 1 ? this.adminGroups(userId)[0]?.id : undefined)
      );
    const homes = this.adminGroups(userId).filter((g) => g.staff.some((s) => s.qqId === userId));
    return homes.length === 1 ? homes[0]!.id : undefined;
  }
  private recentPractice(userId: string): PracticeContext | undefined {
    try {
      const raw = this.options.store.getOperationalState('practice-context:' + userId);
      const value = raw ? (JSON.parse(raw) as PracticeContext) : undefined;
      if (
        value &&
        Date.now() - value.at < 1800000 &&
        isAssessmentDay(value.day) &&
        this.adminGroups(userId).some((group) => group.id === value.groupId)
      )
        return value;
    } catch {
      /* stale or invalid state is not used */
    }
  }
  private practiceEvidence(userId: string): PracticeEvidence[] {
    const scope = new Set(
      this.adminGroups(userId)
        .filter((group) => !group.statisticsOnly)
        .map((group) => group.id),
    );
    return decodePracticeEvidence(
      this.options.store.getOperationalState('practice-evidence:' + userId),
    ).filter((entry) => scope.has(entry.groupId));
  }
  private rememberPractice(
    userId: string,
    groupId: string,
    report: PracticeReport,
    refreshed: boolean,
    at = Date.now(),
  ): PracticeEvidence[] {
    const entries = rememberPracticeEvidence(
      this.practiceEvidence(userId),
      groupId,
      report,
      refreshed,
      at,
    );
    this.options.store.setOperationalState('practice-evidence:' + userId, JSON.stringify(entries));
    return entries;
  }
  public rememberDeliveredFinalReport(
    userId: string,
    groupId: string,
    report: PracticeReport,
    sentAt: number,
  ): void {
    const now = Date.now();
    if (
      !report.final ||
      !Number.isFinite(sentAt) ||
      sentAt > now ||
      now - sentAt > 24 * 60 * 60_000 ||
      !this.adminGroups(userId).some((group) => group.id === groupId && !group.statisticsOnly)
    )
      return;
    const entries = this.rememberPractice(userId, groupId, report, false, sentAt);
    if ((this.recentPractice(userId)?.at ?? 0) > sentAt) return;
    const entry = entries.find(
      (item) =>
        item.groupId === groupId &&
        item.report.final &&
        item.report.day === report.day &&
        item.report.asOf === report.asOf,
    );
    if (!entry) return;
    this.options.store.setOperationalState(
      'practice-context:' + userId,
      JSON.stringify({
        groupId,
        day: report.day,
        referenceId: entry.id,
        source: 'private-final-report',
        at: sentAt,
      } satisfies PracticeContext),
    );
  }
  private cancelPracticePreview(
    state: AdminState,
    status: 'cancelled' | 'expired' = 'cancelled',
  ): void {
    if (state.practicePending) this.options.store.finishOwnerSend(state.practicePending.id, status);
    state.practicePending = undefined;
  }
  public ownerContext(
    userId: string,
    groupId?: string,
    /** 本轮明确点名的班：管理输入据此决定给哪个班带名单。 */
    focusGroupId?: string | readonly string[],
  ): string | undefined {
    if (groupId) {
      if (!this.options.hasTeachingGroup?.(groupId)) return undefined;
      return JSON.stringify({
        appReportCapability:
          '此班已启用APP数据定时群报；本班授权管理员可请求刷新并出图，临时群发须在管理员私聊确认。群聊不能读取管理明细，不能声称已发送。',
      });
    }
    const groups = this.adminGroups(userId);
    if (!groups.length) return undefined;
    const store = this.options.store;
    const owner = userId === store.config.ownerQq;
    const state = this.stateFor(userId);
    // 业务事实只给"本次任务对应的那个班"：本轮点名的班 → 待处理的班 →
    // 近 30 分钟上一轮的班 → 唯一本人负责班。其余授权班只在 authorizedClasses
    // 里留班号摘要，不连任务汇总、名单、队列一起送；跨班查询走按需接口。
    const plan = this.opsScope(
      userId,
      groups,
      typeof focusGroupId === 'string' ? [focusGroupId] : (focusGroupId ?? []),
    );
    const detailGroups = groups.filter((g) => plan.detailGroupIds.includes(g.id));
    const tasks = detailGroups.flatMap((g) =>
      store
        .tasks(g.id)
        .filter((t) => t.status === 'active')
        .slice(0, 3)
        .map((t) => {
          const s = store.summary(t.id);
          return {
            classCode: g.classCode,
            title: t.title,
            active: s.active,
            completed: s.completed,
            completedNames: s.rows.filter((r) => r.completed).map((r) => r.name),
            missingNames: s.missing,
          };
        }),
    );
    const asOf = new Date().toISOString();
    return JSON.stringify({
      verifiedOwner: owner,
      authorizedClasses: groups.map((g) => g.classCode),
      capabilities: {
        queryRealStatistics: true,
        appPracticeData: Boolean(this.options.practiceData),
        appPracticePolicy:
          '有权限的班可查询APP快照、刷新网站、查学生、生成图片；群发必须私聊确认，查数据不会自动群发。',
        voiceAndTextSameAdminConversation: true,
        groupMention: Boolean(
          this.options.sendGroup && groups.some((g) => store.canSendGroup(g.id)),
        ),
        groupSendPolicy:
          '仅已启用群发且你有权限的班级、在读花名册成员；先预览后确认，没有真实发送成功回执不能称已发送。',
      },
      tasks,
      // 范围没定下来时不要给空数组：空数组表达的是“没有积压”，
      // 而这里表达的是“还不知道是哪个班”，模型会把前者当成事实。
      queue: detailGroups.length
        ? detailGroups.map((g) => ({
            classCode: g.classCode,
            ...store.queueInfo(g.id),
          }))
        : undefined,
      historyRecovery:
        owner && detailGroups.length
          ? this.history?.status(detailGroups.map((g) => g.id))
          : undefined,
      pending:
        this.messengerFor(userId).context() ??
        (state.practicePending && state.practicePending.until > Date.now()
          ? {
              type: 'app_report',
              groupId: state.practicePending.groupId,
              until: state.practicePending.until,
            }
          : state.pending),
      previousPractice: this.recentPractice(userId),
      lastGroupSend:
        owner && detailGroups.length
          ? detailGroups.map((g) => ({ groupId: g.id, latest: store.ownerSendReceipts(g.id)[0] }))
          : undefined,
      // 同上：范围未定时不给空列表，避免被读成“本班没有待提醒”。
      automaticReflectionReminders: detailGroups.length
        ? detailGroups
            .filter(
              (g) =>
                this.options.hasTeachingGroup?.(g.id) ??
                (owner && g.id === this.options.teachingGroupId?.()),
            )
            .map((g) => this.options.assessmentStatus?.(g.id))
        : undefined,
      interpretation:
        '这些是已授权班级的实时核对结果。未记录有效提交不等于确定没交。按 capabilities 判断可以做什么，不查询、推断或操作授权范围之外的班级。不能凭管理员报名字修改提交状态。',
      // 时间戳放在最后：它在每次调用都会变，放在开头会让整段序列化前缀
      // 每轮都不同，缓存只能命中零字节。
      asOf,
    });
  }
  /**
   * 管理输入里的 verifiedFacts。
   * ownerContext 原串中的 pending 与 previousPractice，在同一个请求的顶层已经
   * 用同一份取值给出（`pending:`/`previousPractice:`），塞进 JSON 字符串等于把
   * 同一批事实喂两遍。这里只去掉这两项重复，其余事实一个不少。
   */
  private adminVerifiedFacts(
    userId: string,
    focusGroupId?: string | readonly string[],
  ): string | undefined {
    const facts = this.ownerContext(userId, undefined, focusGroupId);
    if (!facts) return undefined;
    try {
      const parsed = JSON.parse(facts) as Record<string, unknown>;
      delete parsed.pending;
      delete parsed.previousPractice;
      return JSON.stringify(parsed);
    } catch {
      return facts;
    }
  }
  private async processAdmin(
    event: OneBotMessageEvent,
    text: string,
    sourceType: SourceType,
    groupRequest?: string,
  ): Promise<ProcessUserTextOutput | undefined> {
    const userId = String(event.user_id);
    const store = this.options.store;
    const owner = userId === store.config.ownerQq;
    const groups = this.adminGroups(userId);
    if (
      (event.message_type !== 'private' && !groupRequest) ||
      !groups.length ||
      (!owner && !this.options.sendManager)
    )
      return undefined;
    const state = this.stateFor(userId);
    const replyToAlert = extractReplyId(normalizeMessageSegments(event.message));
    if (replyToAlert) {
      const linked = store
        .reviewCasesByAlert(String(replyToAlert))
        .filter((item) => groups.some((group) => group.id === item.groupId));
      if (linked.length) {
        const messageIds = [...new Set(linked.map((item) => item.messageId))];
        state.evidence = { groupId: linked[0]!.groupId, messageIds, at: Date.now() };
        if (linked.length === 1) {
          const only = linked[0]!;
          const taskId =
            only.taskId ?? (only.candidateIds.length === 1 ? only.candidateIds[0] : undefined);
          if (taskId) state.previous = { groupId: only.groupId, taskId, at: Date.now() };
        } else {
          state.previous = { groupId: linked[0]!.groupId, at: Date.now() };
        }
      }
    }
    let reply: string;
    let privateImage: string | undefined;
    let privateImages: string[] = [];
    try {
      const labelText = text.normalize('NFKC');
      const textClasses = [
        ...labelText.matchAll(
          /(?<!\d)(?:M\d[-–—]?\s*)?(\d{4}|\d{2})\s*班|M\d[-–—](\d{4})(?!\d)/giu,
        ),
      ].map((m) => m[1] ?? m[2]!);
      const spokenDigits: Record<string, string> = {
        零: '0',
        〇: '0',
        一: '1',
        二: '2',
        两: '2',
        三: '3',
        四: '4',
        五: '5',
        六: '6',
        七: '7',
        八: '8',
        九: '9',
      };
      for (const match of labelText.matchAll(
        /(?<![零〇一二两三四五六七八九])([零〇一二两三四五六七八九]{4}|[零〇一二两三四五六七八九]{2})\s*班/gu,
      ))
        textClasses.push([...match[1]!].map((ch) => spokenDigits[ch]).join(''));
      const taskGroups = textClasses.length
        ? groups.filter((g) => textClasses.some((id) => this.matchesGroup(g, id)))
        : groups;
      const tasks = taskGroups.flatMap((g) => store.tasks(g.id));
      const previousTaskId =
        state.previous && Date.now() - state.previous.at < 1800000
          ? state.previous.taskId
          : undefined;
      const lookup =
        groupRequest || /原文|原始|聊天记录|消息|漏统|漏记|发过|发的/u.test(text)
          ? undefined
          : resolveTaskLookup(text, tasks, new Date(), previousTaskId);
      const otherConfiguredClass = store.config.groups
        .filter((g) => !groups.includes(g))
        .some((g) =>
          [g.id, g.classCode.split('-').at(-1)!].some((v) =>
            new RegExp(`(?<!\\d)${v}(?!\\d)`, 'u').test(text),
          ),
        );
      const status =
        /^(?:(M\d-\d{4}|\d{4})班?\s*)?(?:运营状态|管理权限|班级运营)[。！!？?\s]*$/iu.exec(
          text.trim(),
        );
      if (
        (!owner && otherConfiguredClass) ||
        textClasses.some((id) => !groups.some((g) => this.matchesGroup(g, id)))
      ) {
        state.pending = undefined;
        this.cancelPracticePreview(state);
        this.messengerFor(userId).cancel();
        reply =
          '你的班级管理权限仅限' +
          groups.map((g) => g.classCode).join('、') +
          '，没有读取或操作其他班级。';
      } else if (status) {
        const selected = groups.find((g) => !status[1] || this.matchesGroup(g, status[1]));
        if (!selected) reply = '这个班级未授权，未读取班级信息。';
        else {
          const roster = store.students(selected.id);
          reply = `${selected.classCode}班运营已开通。花名册${roster.length}人，在读${roster.filter((s) => s.active).length}人，统计任务${store.tasks(selected.id).length}项。可在私聊查任务、查提交、管理学生在读状态及关闭/恢复任务，变更需确认。${selected.statisticsOnly ? '只统计启用后的日精进和接龙，不补录历史、不群发。' : ''}`;
        }
      } else if (
        !groupRequest &&
        /^继续执行[。！!\s]*$/u.test(text.trim()) &&
        this.operationsFor().pending(userId)?.confirmedAt !== undefined
      ) {
        const pending = this.operationsFor().pending(userId)!;
        const output = this.operationResult(
          await this.operationsFor().resume(pending.id, userId),
          userId,
        );
        reply = output.text;
        privateImage = output.png;
      } else if (
        !groupRequest &&
        (this.operationsFor().pending(userId) ||
          (!owner && state.pending) ||
          state.practicePending ||
          this.messengerFor(userId).hasPending()) &&
        ((this.operationsFor().pending(userId) && isOperationConfirmation(text)) ||
          /^(?:确认(?:发送)?|取消)[。！!\s]*$/u.test(text.trim()) ||
          (this.messengerFor(userId).hasPending() && isNoticeConfirmation(text)))
      ) {
        reply = await this.adminReply(
          { action: text.trim().startsWith('取消') ? 'cancel' : 'confirm' },
          text,
          String(event.message_id),
          userId,
        );
      } else if (lookup) {
        if (lookup.tasks.length === 1) {
          const task = lookup.tasks[0]!;
          reply = await this.adminReply(
            { action: 'query', groupId: task.groupId, taskId: task.id, view: lookup.view },
            text,
            String(event.message_id),
            userId,
          );
        } else if (lookup.tasks.length) {
          reply =
            '有几条接得上的任务，你想查哪一条？\n' +
            lookup.tasks
              .slice(0, 8)
              .map(
                (task) =>
                  `${groups.find((g) => g.id === task.groupId)!.classCode}｜${task.day}｜${task.title}`,
              )
              .join('\n');
        } else {
          reply = '在你指定的范围内没查到正在统计的接龙。可以告诉我具体的接龙标题。';
        }
      } else {
        const recentPractice = this.recentPractice(userId);
        const contextTasks = tasks
          .sort((a, b) => b.day.localeCompare(a.day) || b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, 30);
        const conversation = this.options.conversationService;
        const privateChatKey = buildChatKey(String(event.user_id));
        const window = this.options.contextWindowTokens ?? 0;
        const recentTurns = () =>
          conversation?.getRecentTurns(privateChatKey, 8, new Date(Date.now() - 1800000));
        const history =
          window > 65_536 && conversation?.getContextTurns
            ? await conversation
                .getContextTurns(
                  privateChatKey,
                  new Date(),
                  Math.min(window - 65_536, this.options.historyMaxTokens ?? 32_768),
                )
                .catch(recentTurns)
            : await recentTurns();
        const previousSchedule =
          state.schedule && Date.now() - state.schedule.at < 1800000 ? state.schedule : undefined;
        const obviousPractice = Boolean(
          this.options.practiceData && classifyPracticeText(text, recentPractice),
        );
        // Multi-day wording must not fall back to a single-day APP report when
        // the model call fails or answers with a generic action.
        const obviousInsights = Boolean(
          this.options.insights &&
          /学情|执行总表|总表|周报|最近\s*7\s*天|最近七天|近\s*7\s*天|上周|七天/u.test(text),
        );
        const contextNow = new Date();
        // 同一套范围规则决定 roster / verifiedFacts 取材：点名的班优先，
        // 否则待处理/上一轮/唯一本人负责班；其余授权班只留班号摘要。
        const scope = this.opsScope(
          userId,
          groups,
          textClasses.length ? taskGroups.map((group) => group.id) : [],
        );
        const scopeGroups = groups.filter((group) => scope.detailGroupIds.includes(group.id));
        // 管理轮次和 history 是同一批旧对话：已经出现在 history 里的不再重复给模型。
        const historyKeys = new Set(
          (history ?? []).map((t) => `${t.userText}\u0000${t.assistantText}`),
        );
        const intent = await this.options.model
          .admin(text, {
            chinaDate: shanghaiDay(contextNow),
            chinaTime: new Intl.DateTimeFormat('sv-SE', {
              timeZone: 'Asia/Shanghai',
              dateStyle: 'short',
              timeStyle: 'medium',
            }).format(contextNow),
            groups: groups.map((g) => ({ id: g.id, name: g.name, classCode: g.classCode })),
            roster: scopeGroups.map((g) => ({
              groupId: g.id,
              students: this.options.store.students(g.id).map((s) => ({
                name: s.name,
                displayName: s.displayName,
                active: Boolean(s.active),
              })),
            })),
            tasks: contextTasks
              .filter((task) => scope.detailGroupIds.includes(task.groupId))
              .map((t) => ({
                id: t.id,
                groupId: t.groupId,
                title: t.title,
                kind: t.kind,
                day: t.day,
                status: t.status,
              })),
            collectionMessages: scopeGroups
              .flatMap((g) => store.collectionMessages(g.id).map((m) => ({ ...m, groupId: g.id })))
              .slice(0, 16),
            history: history?.map((t) => ({ user: t.userText, echo: t.assistantText })),
            // 管理轮次和 history 是同一批旧对话，已经出现在 history 里的
            // 就不再重复给模型；保留 history 没有覆盖到的那几轮。
            managementTurns: (state.turns ?? []).filter(
              (turn) => !historyKeys.has(`${turn.user}\u0000${turn.echo}`),
            ),
            previousEvidence:
              state.evidence && Date.now() - state.evidence.at < 1800000
                ? state.evidence
                : undefined,
            // 本轮明确点到一个班时，verifiedFacts 的名单就给这个班；
            // 点名多个班或没点名时不猜，只给计数（跨班候选仍在顶层 roster）。
            verifiedFacts: this.adminVerifiedFacts(String(event.user_id), scope.detailGroupIds),
            previous:
              state.previous && Date.now() - state.previous.at < 1800000
                ? state.previous
                : undefined,
            previousSchedule,
            previousInsights:
              state.insights && Date.now() - state.insights.at < 1800000
                ? {
                    groupId: state.insights.groupId,
                    period: state.insights.period,
                    metric: state.insights.metric,
                    day: state.insights.day,
                  }
                : undefined,
            previousPractice: recentPractice,
            operationContext:
              state.operationContext && Date.now() - state.operationContext.at < 1800000
                ? state.operationContext
                : undefined,
            homeGroupId: scope.detailGroupIds.length === 1 ? scope.detailGroupIds[0] : undefined,
            practiceReferences: this.practiceEvidence(userId)
              .slice(0, 12)
              .map((entry) => ({
                referenceId: entry.id,
                groupId: entry.groupId,
                day: entry.report.day,
                asOf: entry.report.asOf,
                savedAt: new Date(entry.at).toISOString(),
                counts: entry.report.counts,
                refreshed: entry.refreshed,
                final: entry.report.final,
              })),
            // 当前班提示：显式群号 → 本轮点到的单班 → 本次范围唯一目标班。
            // 三个都要，缺一就会出现“范围已经收到 02 班、提示还是空的”，
            // 模型只能靠猜。taskGroups 在没解析出班号时等于全部班，不能用来判单班。
            currentGroupId:
              groupRequest ??
              (textClasses.length && taskGroups.length === 1 ? taskGroups[0]!.id : undefined) ??
              (scope.detailGroupIds.length === 1 ? scope.detailGroupIds[0] : undefined),
            pending:
              this.messengerFor(userId).context() ??
              (state.practicePending && state.practicePending.until > Date.now()
                ? { type: 'app_report', groupId: state.practicePending.groupId }
                : undefined) ??
              (state.pending && state.pending.until > Date.now() ? state.pending : undefined),
          })
          .catch((error: unknown): AdminIntent => {
            if (obviousInsights) return { action: 'insights' };
            if (obviousPractice || groupRequest) return { action: 'app_data' };
            throw error;
          });
        if (obviousInsights && (intent.action === 'app_data' || intent.action === 'none'))
          intent.action = 'insights';
        if (groupRequest && intent.action !== 'practice_skill' && intent.action !== 'insights')
          intent.action = 'app_data';
        if (intent.action === 'none') return undefined;
        if (intent.action === 'group_send' && textClasses.length === 1)
          intent.groupId = textClasses[0];
        const teachingGroupId = this.options.teachingGroupId?.() ?? groups[0]?.id;
        const explicitGroup = textClasses[0] ?? groupRequest ?? intent.groupId;
        const previousGroup =
          intent.action === 'app_data'
            ? recentPractice?.groupId
            : intent.assessmentFollowUp
              ? previousSchedule?.groupId
              : undefined;
        const requestedGroup = groups.find((g) =>
          explicitGroup
            ? this.matchesGroup(g, explicitGroup)
            : g.id === (previousGroup ?? this.defaultAdminGroup(userId)),
        );
        const teachingAllowed =
          requestedGroup &&
          !requestedGroup.statisticsOnly &&
          (!groupRequest || requestedGroup.id === groupRequest) &&
          (this.options.hasTeachingGroup?.(requestedGroup.id) ??
            (owner && requestedGroup.id === teachingGroupId)) &&
          textClasses.every((id) => this.matchesGroup(requestedGroup, id));
        if (intent.action === 'operation_plan') {
          if (!intent.operationPlan) reply = '这次没有整理出完整操作计划，尚未修改。';
          else {
            const plan = intent.operationPlan;
            const target = groups.find((g) => this.matchesGroup(g, plan.groupId));
            if (!target || textClasses.some((id) => !this.matchesGroup(target, id)))
              reply = '操作目标和指定班级不一致，请核对班级；没有修改。';
            else {
              const result = await this.prepareOperation(
                { ...plan, groupId: target.id },
                userId,
                String(event.message_id),
              );
              reply = result.text;
              privateImage = result.png;
            }
          }
        } else if (intent.action === 'practice_skill') {
          const result = intent.practicePlan
            ? await this.executePracticePlan(
                userId,
                intent.practicePlan,
                String(event.message_id),
                [...textClasses, ...(groupRequest ? [groupRequest] : [])],
                groupRequest,
              )
            : { text: '我没能整理出完整的APP数据操作计划，没有发群。你要查哪份数据、用它做什么？' };
          reply = result.text;
          privateImage = result.png;
        } else if (intent.action === 'assessment_schedule') {
          const previous = intent.assessmentFollowUp ? previousSchedule : undefined;
          const teachingGroup = teachingAllowed ? requestedGroup : undefined;
          if (!teachingGroup || !this.options.assessmentSchedule) {
            state.schedule = undefined;
            reply = '当前私聊或所问班级没有开通考核预约查询，没有读取后台名单。';
          } else if (intent.assessmentFollowUp && previous?.groupId !== teachingGroup.id) {
            reply = '你是要查哪天、哪种考核的预约？我这边没有可接续的预约查询。';
          } else {
            const query: AssessmentQuery = {
              day: intent.date ?? previous?.day ?? shanghaiDay(new Date()),
              category: intent.assessmentCategory ?? previous?.category ?? 'all',
              period: intent.assessmentPeriod ?? previous?.period ?? 'all',
              selection: intent.assessmentSelection ?? 'all',
            };
            if (!isAssessmentDay(query.day)) reply = '这个预约日期对不上，请告诉我具体是哪一天。';
            else {
              try {
                reply = await this.options.assessmentSchedule(query, teachingGroup.id);
                state.schedule = { ...query, groupId: teachingGroup.id, at: Date.now() };
              } catch {
                this.options.logger.warn('教学后台预约查询失败');
                reply = '教学后台的预约暂时没查到，这不代表没人预约。稍后可以再查一次。';
              }
            }
          }
        } else if (intent.action === 'insights') {
          const teachingGroup = teachingAllowed ? requestedGroup : undefined;
          const previousInsights =
            state.insights && Date.now() - state.insights.at < 1800000 ? state.insights : undefined;
          if (!teachingGroup || !this.options.insights) {
            state.insights = undefined;
            reply = '当前私聊或所问班级没有接入学情统计，未读取名单和考核数据。';
          } else {
            const period = intent.insightPeriod ?? previousInsights?.period ?? 'recent_7_days';
            const query: InsightQuery = {
              period,
              metric: intent.insightMetric ?? previousInsights?.metric ?? 'all',
              format:
                intent.insightFormat ?? (obviousInsights && /表|图/u.test(text) ? 'image' : 'text'),
              ...(period === 'day'
                ? { day: intent.date ?? previousInsights?.day ?? shanghaiDay(new Date()) }
                : {}),
            };
            if (period === 'day' && !query.day) reply = '你要看哪一天的学情？';
            else
              try {
                const result = await this.options.insights(teachingGroup.id, query);
                reply = result.text;
                privateImages = result.pngs;
                state.insights = {
                  groupId: teachingGroup.id,
                  period,
                  metric: query.metric,
                  format: query.format,
                  ...(query.day ? { day: query.day } : {}),
                  at: Date.now(),
                };
              } catch (error) {
                this.options.logger.warn(
                  { error: error instanceof Error ? error.message : 'unknown' },
                  '学情统计生成失败',
                );
                state.insights = undefined;
                reply =
                  '这次学情没有生成成功，我也没有用旧数据替代。稍后可以再查一次，或先看工作台里的已核实记录。';
              }
          }
        } else {
          state.schedule = undefined;
          if (intent.action === 'app_data' && this.options.practiceData) {
            if (!teachingAllowed || !requestedGroup) {
              reply = '这个班未授权或未接入 APP 数据，未读取、未刷新、未发送。';
            } else {
              const result = await this.executePractice(
                userId,
                requestedGroup,
                intent,
                text,
                String(event.message_id),
                recentPractice,
                Boolean(groupRequest),
              );
              reply = result.text;
              privateImage = result.png;
            }
          } else if (
            teachingAllowed &&
            requestedGroup &&
            intent.action === 'app_data' &&
            this.options.practiceSummary
          )
            reply = await this.options.practiceSummary(requestedGroup.id);
          else if (
            teachingAllowed &&
            intent.action === 'assessment' &&
            this.options.assessmentStatus
          )
            reply = this.options.assessmentStatus(requestedGroup?.id);
          else
            reply = await this.adminReply(
              intent,
              text,
              String(event.message_id),
              userId,
              paragraphText(event.message),
            );
        }
      }
    } catch (error) {
      this.options.logger.warn(
        { error: error instanceof Error ? error.message : 'unknown' },
        '班级运营管理查询失败',
      );
      if (
        !/班|统计|接龙|日精进|导出|名单|谁|几个|多少|没交|未交|提醒|考核|数据|任务|停用|在读/u.test(
          text,
        )
      )
        return undefined;
      reply = '这次操作未能核实完成，请查看操作记录后重试；没有发群通知。';
    }
    if (state.operationImage) {
      privateImage = state.operationImage;
      state.operationImage = undefined;
    }
    state.turns = [...(state.turns ?? []), { user: text, echo: reply, at: Date.now() }].slice(-8);
    this.options.store.setOperationalState(
      'admin-operation-context:' + userId,
      JSON.stringify({
        operationContext: state.operationContext,
        turns: state.turns,
        evidence: state.evidence,
      }),
    );
    try {
      const outboundMessageId =
        privateImage && this.options.sendPracticePrivate
          ? await this.options.sendPracticePrivate(userId, reply, privateImage)
          : privateImages.length && this.options.sendInsightsPrivate
            ? await this.options.sendInsightsPrivate(userId, reply, privateImages)
            : owner
              ? await this.options.sendOwner(reply)
              : await this.options.sendManager!(userId, reply);
      try {
        const messageTime = new Date(event.time * 1000),
          chatKey = buildChatKey(String(event.user_id));
        await this.options.conversationService?.addTurn({
          chatKey,
          userId: String(event.user_id),
          userText: text,
          assistantText:
            reply +
            (privateImage
              ? '\n[已附APP数据图片]'
              : privateImages.length
                ? `\n[已附学情表格图片${privateImages.length}张]`
                : ''),
          sourceType,
          messageTime,
        });
        if (this.options.messageRepository) {
          await this.options.messageRepository.start({
            messageId: String(event.message_id),
            userId: String(event.user_id),
            chatKey,
            sourceType,
            messageTime,
            originalText: sourceType === 'private_text' ? text : undefined,
            transcriptText: sourceType === 'private_voice' ? text : undefined,
          });
          await this.options.messageRepository.complete(String(event.message_id), {
            replyText: reply,
            knowledgeChunkIds: [],
            outboundMessageId: outboundMessageId || undefined,
          });
        }
      } catch {
        this.options.logger.warn('管理结果已回复，但对话记录未完整写入，实时统计仍以数据库为准');
      }
      return {
        status: 'replied',
        reply,
        knowledgeChunkIds: [],
        outboundMessageId: outboundMessageId || undefined,
      };
    } catch {
      if (privateImage) this.cancelPracticePreview(state);
      this.options.logger.warn('管理查询回复发送未确认，未重复发送');
    }
    return { status: 'failed', reply, knowledgeChunkIds: [] };
  }
  private async executePracticePlan(
    userId: string,
    plan: PracticePlan,
    messageId: string,
    explicitGroups: string[],
    groupRequest?: string,
  ): Promise<{ text: string; png?: string }> {
    const store = this.options.store;
    const groups = this.adminGroups(userId).filter(
      (group) =>
        !group.statisticsOnly &&
        (this.options.hasTeachingGroup?.(group.id) ?? Boolean(this.options.practiceData)),
    );
    const findGroup = (value: string) => groups.find((group) => this.matchesGroup(group, value));
    const references = [...explicitGroups, ...(plan.source.groupId ? [plan.source.groupId] : [])];
    const scope = references.map(findGroup);
    if (scope.some((group) => !group) || new Set(scope.map((group) => group?.id)).size > 1)
      return { text: '班级指向不一致或未授权，没有读取数据，也没有发群。请告诉我具体班级。' };
    const { source, output } = plan;
    const state = this.stateFor(userId);
    const groupOutput =
      output.tool === 'preview_group_report' || output.tool === 'preview_group_reminder';
    const imageOutput = output.tool === 'render_image' || output.tool === 'preview_group_report';
    const today = shanghaiDay(new Date());
    if (source.day && (!isAssessmentDay(source.day) || source.day > today))
      return { text: '这个APP数据日期对不上，没有操作。' };
    if (groupRequest && !groupOutput)
      return { text: '这次没有识别到明确的群发送目标，没有发群；可以在私聊继续说明。' };
    try {
      if (groupOutput) this.replaceWaitingOperation(userId);
      let group = scope[0];
      let entry: PracticeEvidence | undefined;
      if (source.tool === 'recall_snapshot') {
        const context = this.recentPractice(userId);
        const fallbackRef =
          !source.referenceId &&
          !source.day &&
          context?.source === 'private-final-report' &&
          Date.now() - context.at < 10 * 60_000 &&
          (!group || group.id === context.groupId)
            ? context.referenceId
            : undefined;
        const selected = selectPracticeEvidence(
          this.practiceEvidence(userId),
          fallbackRef ? { ...source, referenceId: fallbackRef } : source,
          group?.id,
        );
        if (selected.ambiguousGroups) {
          const choices = selected.ambiguousGroups
            .map((id) => groups.find((item) => item.id === id)?.classCode)
            .filter(Boolean);
          return {
            text: `我记着不止一份APP报表（${choices.join('、')}）。你指哪一班、哪一天的那份？我没发群。`,
          };
        }
        entry = selected.entry;
        if (!entry)
          return {
            text: '没找到符合班级和日期的已核验APP报表。可以先查一份新报表；没有套用其他班的名单，也没有发群。',
          };
        group = groups.find((item) => item.id === entry!.groupId);
      } else {
        const remembered = this.recentPractice(userId)?.groupId ?? this.defaultAdminGroup(userId);
        group ??=
          groups.find((item) => item.id === remembered) ??
          (groups.length === 1 ? groups[0] : undefined);
      }
      if (!group) return { text: '这次要操作哪个班的APP数据？我还没有读取或发群。' };
      if (groupOutput && (!store.canSendGroup(group.id) || !this.options.sendGroup))
        return { text: '这个班未授权发群通知，没有发送。' };
      if (
        imageOutput &&
        (!this.options.renderPracticeSnapshot || !this.options.sendPracticePrivate)
      )
        return { text: '当前图片工具未启用，没有发群。' };
      if (
        output.tool === 'preview_group_report' &&
        (output.studentNames?.length || (output.status && output.status !== 'all'))
      )
        return { text: '筛选后的个人或部分名单不直接发班群。可以发给你私聊，或预览全班图。' };
      if (
        output.tool === 'preview_group_reminder' &&
        !output.status &&
        !output.studentNames?.length
      )
        return { text: '要提醒未达标、没数据，还是你指定的几位？没有发群。' };

      const roster = store.students(group.id).filter((student) => student.active);
      const students = output.studentNames?.length
        ? resolveOpsStudents(output.studentNames, roster)
        : undefined;
      if (output.studentNames?.length && !students)
        return { text: `在${group.classCode}在读花名册里没能唯一核对到指定学生，没有发群。` };
      const refreshed = source.tool === 'refresh_snapshot';
      if (!entry) {
        if (!this.options.practiceData) return { text: '本班APP数据工具还未接入，没有发群。' };
        const { report } = await this.options.practiceData(group.id, {
          day: source.day ?? today,
          refresh: refreshed,
          image: false,
        });
        this.rememberPractice(userId, group.id, report, refreshed);
        entry = this.practiceEvidence(userId)[0];
        if (!entry || entry.groupId !== group.id) throw Error('APP result not persisted');
      }
      const report = store.filterPracticeReport(group.id, entry.report);
      store.setOperationalState(
        'practice-context:' + userId,
        JSON.stringify({
          groupId: group.id,
          day: report.day,
          referenceId: entry.id,
          source: report.final ? 'private-final-report' : undefined,
          studentNames: students?.map((student) => student.name),
          at: Date.now(),
        } satisfies PracticeContext),
      );
      const ids = students ? new Set(students.map((student) => student.qqId)) : undefined;
      const rowStatus = output.status && output.status !== 'all' ? output.status : undefined;
      const selected = report.rows.filter(
        (row) => (!ids || ids.has(row.qqId)) && (!rowStatus || row.status === rowStatus),
      );
      const label =
        rowStatus === 'fail'
          ? '未达标'
          : rowStatus === 'nodata'
            ? '没数据'
            : rowStatus === 'pass'
              ? '达标'
              : '符合条件';
      const dataSource = `APP报表 ${report.day}，数据截至 ${report.asOf}`;
      const summary =
        rowStatus && !students && selected.length
          ? `${group.classCode}班，${dataSource}。\n${label} ${selected.length} 人：${selected.map((row) => row.name).join('、')}。${rowStatus === 'fail' && report.counts.nodata ? `另有 ${report.counts.nodata} 人没数据，未计入。` : ''}`
          : rowStatus || students
            ? selected.length
              ? formatPracticeResult(group.classCode, report, refreshed, selected)
              : `${group.classCode}班，${dataSource}：没有${label}的学生。`
            : formatPracticeResult(group.classCode, report, refreshed);
      if (output.tool === 'summarize') return { text: summary };
      if (output.tool === 'preview_group_reminder') {
        const recipients = withoutExempt(selected, exemptNames(store.file, group.id));
        if (!recipients.length) return { text: summary + ' 没有发群。' };
        const text =
          output.messageText ??
          (rowStatus === 'fail'
            ? `截至 ${report.asOf}，你们的APP练习数据还未达标，记得补一下哦。`
            : rowStatus === 'nodata'
              ? `截至 ${report.asOf}，网站还没同步到你们的APP练习数据，请核对一下。`
              : `请看一下 ${report.day} 的APP练习进度，有疑问可以联系助教。`);
        state.pending = undefined;
        this.cancelPracticePreview(state);
        return {
          text: this.messengerFor(userId).prepare(
            messageId,
            group.id,
            { action: 'group_send', audience: 'named', messageText: text },
            undefined,
            undefined,
            {
              ids: recipients.map((row) => row.qqId),
              practiceReminder: true,
              description: `${dataSource}${report.day !== today ? '（不是今天的数据）' : ''}。本次 @ ${recipients.length} 位${label}同学${rowStatus === 'fail' && report.counts.nodata ? `，另有 ${report.counts.nodata} 位没数据，不包含在这次提醒内` : ''}。`,
            },
          ),
        };
      }
      if (!selected.length) return { text: summary + ' 没有生成空图片。' };
      const narrow = Boolean(rowStatus || students);
      const renderReport: PracticeReport = narrow
        ? {
            ...report,
            rows: selected,
            rankings: { minutes: [], recordings: [], validRate: [] },
            counts: {
              pass: selected.filter((row) => row.status === 'pass').length,
              fail: selected.filter((row) => row.status === 'fail').length,
              nodata: selected.filter((row) => row.status === 'nodata').length,
            },
          }
        : report;
      const enrollmentRevision = store.participationRevision(group.id);
      const png = await this.options.renderPracticeSnapshot!(group.id, renderReport);
      if (enrollmentRevision !== store.participationRevision(group.id))
        return { text: '本班在读名单刚刚调整，请重新生成图片；旧图片没有发送。' };
      if (output.tool === 'render_image') return { text: summary, png };
      state.pending = undefined;
      this.messengerFor(userId).cancel();
      this.cancelPracticePreview(state);
      const title = `${group.classCode}班 ${report.day} APP练习数据（截至 ${report.asOf}）`;
      const id = createHash('sha256')
        .update(JSON.stringify(['app-report', userId, messageId, group.id]))
        .digest('hex');
      if (!store.createOwnerSend(id, group.id, [], title, userId))
        return { text: '这条APP报表已有处理记录，没有重复发送。' };
      state.practicePending = {
        id,
        groupId: group.id,
        title,
        png,
        until: Date.now() + 300_000,
        enrollmentRevision,
      };
      return {
        text:
          summary +
          `\n这是要发到${group.classCode}的图片预览，还没发群。核对后在私聊回复「确认发送」。`,
        png,
      };
    } catch (error) {
      const known =
        error instanceof Error &&
        /^(?:本班当前没有在读学生|本班在读名单刚刚调整|刷新APP练习数据|核对APP同步状态|读取APP练习数据|生成APP报表图片|尚未取得此次刷新|APP最新同步未成功)/u.test(
          error.message,
        )
          ? error.message.slice(0, 120)
          : '工具没有完成数据核对或出图';
      this.options.logger.warn({ reason: known }, '管理员APP技能执行未完成');
      return { text: `${known}。没有用旧数据代替，也没有发群。` };
    }
  }
  private async executePractice(
    userId: string,
    group: { id: string; classCode: string },
    intent: AdminIntent,
    text: string,
    messageId: string,
    recent: PracticeContext | undefined,
    groupRequest: boolean,
  ): Promise<{ text: string; png?: string }> {
    const store = this.options.store;
    const state = this.stateFor(userId);
    const actions = resolvePracticeActions(text, intent, groupRequest);
    const post = actions.destination === 'group';
    if (post && (!store.canSendGroup(group.id) || !this.options.sendGroup))
      return { text: '这个班未授权发送APP数据到群，没有发出。' };
    if (actions.image && !this.options.sendPracticePrivate)
      return { text: '当前无法交付APP数据图片，未发送群消息。' };
    const today = shanghaiDay(new Date());
    const follows =
      intent.appFollowUp ||
      /^(?:那|刚才|这个|这份|这张|再|把这|把那|把他|把她|他|她|做成|发给我)/u.test(text.trim());
    const same = follows && recent?.groupId === group.id ? recent : undefined;
    const dateInText = /(?<!\d)(\d{4}-\d{2}-\d{2})(?!\d)/u.exec(text)?.[1];
    const relativeDate = /昨天/u.test(text)
      ? shanghaiDay(new Date(Date.now() - 86400000))
      : /今天|今日|现在|实时/u.test(text)
        ? today
        : undefined;
    const day = dateInText ?? relativeDate ?? intent.date ?? same?.day ?? today;
    if (!isAssessmentDay(day) || day > today)
      return { text: '这个APP数据日期对不上，请告诉我具体日期。' };
    const roster = store.students(group.id).filter((student) => student.active);
    const literalNames = roster
      .filter((student) => student.name.length >= 2 && text.includes(student.name))
      .map((student) => student.name);
    const names = literalNames.length
      ? literalNames
      : intent.studentNames?.length
        ? intent.studentNames
        : intent.studentName
          ? [intent.studentName]
          : !/全班|整个班|班级报表/u.test(text) && same?.studentNames?.length
            ? same.studentNames
            : undefined;
    const students = names ? resolveOpsStudents(names, roster) : undefined;
    if (
      (names && !students) ||
      (!students && /(?:这位|那个|这名|某个)同学|(?:他|她)(?:的|呢)/u.test(text))
    )
      return { text: `在${group.classCode}的在读名单里没能唯一核对到这位学生，告诉我姓名我再查。` };
    if (post && students?.length)
      return {
        text: '个人练习明细不直接发班群；可以私聊发给你。要发全班图，请说「发全班数据图」。',
      };
    if (post) {
      this.replaceWaitingOperation(userId);
      state.pending = undefined;
      this.messengerFor(userId).cancel();
      this.cancelPracticePreview(state);
    }
    try {
      const enrollmentRevision = store.participationRevision(group.id);
      const { report, png } = await this.options.practiceData!(group.id, {
        day,
        refresh: actions.refresh,
        image: actions.image,
        studentIds: students?.map((student) => student.qqId),
      });
      if (enrollmentRevision !== store.participationRevision(group.id))
        return { text: '本班在读名单刚刚调整，请重新查询生成；旧图片没有发送。' };
      const selected = students?.map((student) =>
        report.rows.find((row) => row.qqId === student.qqId),
      );
      if (selected?.some((row) => !row) || (actions.image && !png))
        return { text: '网站结果未能完整核对，没把不完整的结果发出去。' };
      const summary = formatPracticeResult(
        group.classCode,
        report,
        actions.refresh,
        selected?.filter((row) => row !== undefined),
      );
      if (!students?.length) this.rememberPractice(userId, group.id, report, actions.refresh);
      store.setOperationalState(
        'practice-context:' + userId,
        JSON.stringify({
          groupId: group.id,
          day,
          studentNames: students?.map((student) => student.name),
          at: Date.now(),
        } satisfies PracticeContext),
      );
      if (!post) return { text: summary, png };
      const title = `${group.classCode}班 ${day} APP练习数据（截至 ${report.asOf}）`;
      const id = createHash('sha256')
        .update(JSON.stringify(['app-report', userId, messageId, group.id]))
        .digest('hex');
      if (!store.createOwnerSend(id, group.id, [], title, userId))
        return { text: '这条APP报表已有处理记录，没有重复发送。' };
      state.practicePending = {
        id,
        groupId: group.id,
        title,
        png: png!,
        until: Date.now() + 300_000,
        enrollmentRevision,
      };
      return {
        text: `${summary}\n这是要发到${group.classCode}的图片预览，目前还没发群。核对后在私聊回「确认发送」。`,
        png,
      };
    } catch (error) {
      const known =
        error instanceof Error &&
        /^(?:本班当前没有在读学生|本班在读名单刚刚调整|刷新APP练习数据|核对APP同步状态|读取APP练习数据|生成APP报表图片|尚未取得此次刷新|APP最新同步未成功)/u.test(
          error.message,
        )
          ? error.message.slice(0, 120)
          : '网站数据或报表暂时没能核对完成';
      this.options.logger.warn(
        { classCode: group.classCode, reason: known },
        '管理员APP数据请求未完成',
      );
      return { text: `${group.classCode}：${known}。没有用旧数据代替，也没有发群。` };
    }
  }
  private operationResult(record: OperationRecord, userId: string): { text: string; png?: string } {
    const state = this.stateFor(userId);
    const group = this.options.store.config.groups.find((g) => g.id === record.plan.groupId)!;
    const names = record.plan.steps.flatMap((s) => (s.kind === 'set_active' ? s.studentNames : []));
    state.operationContext = {
      groupId: group.id,
      studentNames: names.length ? names : state.operationContext?.studentNames,
      status: record.status,
      at: Date.now(),
    };
    state.previous = { groupId: group.id, at: Date.now() };
    this.options.store.setOperationalState(
      'admin-operation-context:' + userId,
      JSON.stringify({ operationContext: state.operationContext }),
    );
    if (record.status === 'needs_confirmation') {
      const preview = record.steps.map((step) =>
        step.kind === 'set_active'
          ? `${step.studentNames.join('、')} → ${step.active ? '本班在读' : '非本班在读'}（历史保留，不影响其他班）`
          : step.kind === 'correct_collection'
            ? `原文 ${step.messageId} → 《${this.options.store.task(step.taskId)?.title ?? step.taskId}》（${step.operation}），保留原文和修正记录，不发群`
            : step.kind === 'set_thresholds'
              ? `APP标准 → ${step.minutes}分钟、${step.recordings}次、${step.validRate}%有效率（后续计算即时读取，已生成报告不改）`
              : `${step.day} APP ${step.status === 'all' ? '全班' : step.status}数据${step.format === 'image' ? '图片' : ''}，仅私聊返回`,
      );
      return {
        text: `${group.classCode} 操作预览：\n${preview.join('\n')}\n请回复「确认」后一次执行，或「取消」。5分钟有效，目前尚未修改。`,
      };
    }
    const summaries: string[] = [];
    let png: string | undefined;
    for (const entry of record.results.filter((r) => r.state !== 'verified')) {
      const step = record.steps[entry.index]!;
      if (step.kind !== 'set_active') continue;
      const students = this.options.store
        .students(group.id)
        .filter((s) => step.studentIds?.includes(s.qqId));
      const done = students.filter((s) => Boolean(s.active) === step.active).map((s) => s.name);
      const remaining = students
        .filter((s) => Boolean(s.active) !== step.active)
        .map((s) => s.name);
      if (done.length)
        summaries.push(
          `当前已核实为${step.active ? '本班在读' : '非本班在读'}：${done.join('、')}。`,
        );
      if (remaining.length) summaries.push(`尚待完成：${remaining.join('、')}。`);
    }
    for (const entry of record.results.filter((r) => r.state === 'verified')) {
      const step = record.steps[entry.index]!;
      if (step.kind === 'set_active')
        summaries.push(
          `已核实${step.studentNames.join('、')}为${step.active ? '本班在读' : '非本班在读'}；历史保留，其他班不变。`,
        );
      else if (step.kind === 'set_thresholds')
        summaries.push(
          `APP标准已写入并重读核实：${step.minutes}分钟、${step.recordings}次、${step.validRate}%。`,
        );
      else if (step.kind === 'correct_collection') {
        const result = entry.output as { status?: string; unmatched?: string[] } | undefined;
        this.options.store.resolveReviewCasesForMessage(group.id, step.messageId);
        summaries.push(
          `已核实原文 ${step.messageId} 的收集修正。${result?.unmatched?.length ? `已计入能确认的姓名，${result.unmatched.length}行仍待核对，未当成全部匹配。` : '原文和人工修正记录保留。'}`,
        );
        state.previous = { groupId: group.id, taskId: step.taskId, at: Date.now() };
      } else {
        const output = entry.output as { report: PracticeReport; png?: string };
        summaries.push(formatPracticeResult(group.classCode, output.report, false));
        png = output.png;
        const evidence = this.rememberPractice(userId, group.id, output.report, false);
        this.options.store.setOperationalState(
          'practice-context:' + userId,
          JSON.stringify({
            groupId: group.id,
            day: output.report.day,
            referenceId: evidence[0]?.id,
            at: Date.now(),
          }),
        );
      }
    }
    const status =
      record.status === 'completed'
        ? '执行完成并核实。'
        : record.status === 'cancelled'
          ? '已取消，尚未执行。'
          : `尚未全部完成（${record.status}）：${record.error ?? '请核对执行记录'}。已完成部分保留，不会自动重做；可回复「继续执行」核对后续做。`;
    return {
      text: `${group.classCode}｜${status}\n${summaries.join('\n')}\n未发群。操作号：${record.id.slice(0, 12)}`,
      ...(png ? { png } : {}),
    };
  }
  private async prepareOperation(
    plan: OperationPlan,
    actor: string,
    requestId: string,
  ): Promise<{ text: string; png?: string }> {
    if (plan.steps.some((s) => s.kind === 'report' && s.day > shanghaiDay(new Date())))
      throw Error('不能查询尚未发生日期的APP数据');
    const state = this.stateFor(actor);
    this.messengerFor(actor).cancel();
    this.cancelPracticePreview(state);
    state.pending = undefined;
    let record = this.operationsFor().prepare(plan, actor, requestId);
    if (record.status === 'ready') record = await this.operationsFor().resume(record.id, actor);
    return this.operationResult(record, actor);
  }
  private async adminReply(
    intent: AdminIntent,
    text: string,
    messageId: string,
    userId: string,
    rawText = text,
  ): Promise<string> {
    const store = this.options.store;
    const owner = userId === store.config.ownerQq;
    const groups = this.adminGroups(userId);
    const state = this.stateFor(userId);
    const messenger = this.messengerFor(userId);
    const denied = `班级运营目前只授权${groups.map((g) => g.classCode.split('-').at(-1)).join('、')}班，未读取或操作其他班级。`;
    if (intent.groupId && !groups.some((g) => this.matchesGroup(g, intent.groupId!))) {
      state.pending = undefined;
      this.cancelPracticePreview(state);
      messenger.cancel();
      return denied;
    }
    if (intent.action === 'cancel') {
      const pending = this.operationsFor().pending(userId);
      if (pending && ['needs_confirmation', 'ready'].includes(pending.status))
        this.operationsFor().cancel(pending.id, userId);
      else if (pending) return '操作已有执行记录，不能当成尚未执行取消；已完成部分仍保留。';
      state.pending = undefined;
      this.cancelPracticePreview(state);
      messenger.cancel();
      return '已取消待确认的变更。';
    }
    if (intent.action === 'confirm') {
      const pending = this.operationsFor().pending(userId);
      if (pending) {
        if (
          intent.groupId &&
          !this.matchesGroup(
            store.config.groups.find((g) => g.id === pending.plan.groupId)!,
            intent.groupId,
          )
        )
          return '确认目标与预览不同，没有执行；请重新预览。';
        try {
          const result = await this.operationsFor().confirm(pending.id, userId, text);
          const output = this.operationResult(result, userId);
          state.operationImage = output.png;
          return output.text;
        } catch (error) {
          return `操作尚未核实完成：${error instanceof Error ? error.message : '执行结果不确定'}。请核对操作记录，没有发群。`;
        }
      }
      if (state.practicePending) {
        const preview = state.practicePending;
        if (preview.enrollmentRevision !== store.participationRevision(preview.groupId)) {
          this.cancelPracticePreview(state);
          return '本班在读名单刚刚发生变化，请重新生成图片后确认；旧图没有发送。';
        }
        if (preview.until < Date.now()) {
          this.cancelPracticePreview(state, 'expired');
          return 'APP数据图预览已超过5分钟，请重新查图；没有发群。';
        }
        if (!/^(?:确认(?:发送)?|可以发|发吧)[。！!\s]*$/u.test(text.trim()))
          return 'APP数据图还没发，请单独回复「确认发送」。';
        if (
          !groups.some((group) => group.id === preview.groupId) ||
          (intent.groupId &&
            !groups.some(
              (group) => group.id === preview.groupId && this.matchesGroup(group, intent.groupId!),
            )) ||
          !store.canSendGroup(preview.groupId) ||
          !this.options.sendGroup
        ) {
          this.cancelPracticePreview(state);
          return '班级发送权限或目标发生变化，没有发群。';
        }
        state.practicePending = undefined;
        if (!store.claimOwnerSend(preview.id)) return '这份图已有发送处理记录，没有重复发。';
        try {
          const id = await this.options.sendGroup(preview.groupId, [
            { type: 'text', data: { text: preview.title } },
            { type: 'image', data: { file: pathToFileURL(preview.png).href } },
          ]);
          if (!id) throw Error('unconfirmed');
          store.finishOwnerSend(preview.id, 'sent', id);
          return `已发群：${preview.title}。`;
        } catch {
          store.finishOwnerSend(preview.id, 'uncertain');
          return '这份APP数据图的群发送回执未确认。请先看群里有没有收到，我不会自动重发。';
        }
      }
      if (messenger.hasPending()) {
        const confirmedGroup = intent.groupId
          ? groups.find((g) => this.matchesGroup(g, intent.groupId!))?.id
          : undefined;
        return messenger.confirm(text, confirmedGroup);
      }
      const p = state.pending;
      if (!p || p.until < Date.now()) return '目前没有待确认的变更。';
      if (
        !groups.some(
          (g) => g.id === p.groupId && (!intent.groupId || this.matchesGroup(g, intent.groupId)),
        )
      ) {
        state.pending = undefined;
        return denied;
      }
      if (
        !owner &&
        !/^(?:确认(?:修改|变更|关闭|恢复)?|同意|可以|行|好[的呀]?)[。！!\s]*$/u.test(text.trim())
      )
        return '还没有修改，请单独回复「确认」再执行。';
      state.pending = undefined;
      if ('taskId' in p) {
        const task = store.task(p.taskId);
        if (!task || task.groupId !== p.groupId) return '任务不存在或未授权，没有修改。';
        if (p.status === 'closed') store.closeTaskWithRetention(task.id, Date.now());
        else store.setTaskStatus(task.id, p.status);
        return `已${p.status === 'closed' ? '关闭' : '恢复'}《${task.title}》的统计任务，历史记录仍保留。`;
      }
      store.setActive(p.groupId, p.qqId, p.active);
      return `已将${p.name}设为${p.active ? '在读' : '停用'}。历史内容仍保留，停用学生不计入在读完成率。`;
    }
    const draftGroup = intent.action === 'group_send' ? messenger.pendingGroup() : undefined;
    const group = groups.find((g) =>
      intent.groupId
        ? this.matchesGroup(g, intent.groupId)
        : g.id === (draftGroup ?? this.defaultAdminGroup(userId)),
    );
    if (!group) return '请明确要操作哪个班级，当前班级指向不唯一；没有修改。';
    if (intent.action === 'roster' || intent.action === 'class_info') {
      state.previous = { groupId: group.id, at: Date.now() };
      const roster = store.students(group.id);
      if (intent.action === 'class_info')
        return `${group.classCode}｜${group.name}\n本班在读${roster.filter((s) => s.active).length}人，非本班在读${roster.filter((s) => !s.active).length}人。\n教职：${group.staff.map((s) => s.name + '（' + s.role + '）').join('、') || '未登记'}。${group.statisticsOnly ? '本班当前仅开放统计。' : ''}未修改资料。`;
      const requested = intent.studentNames?.length
        ? intent.studentNames
        : intent.studentName
          ? [intent.studentName]
          : undefined;
      const resolved = requested ? resolveOpsStudents(requested, roster) : roster;
      if (!resolved) return '未能在本班名单中唯一核对这些姓名，请核对重名或拼写；没有修改。';
      const rows = resolved.filter(
        (s) => intent.active === undefined || Boolean(s.active) === intent.active,
      );
      if (requested)
        state.operationContext = {
          groupId: group.id,
          studentNames: resolved.map((s) => s.name),
          status: 'queried',
          at: Date.now(),
        };
      return (
        `${group.classCode} 名单查询：${rows.length}人。\n` +
        rows.map((s) => `${s.name}｜${s.active ? '本班在读' : '非本班在读'}`).join('\n') +
        '\n以上是当前实际状态，没有修改。'
      );
    }
    if (intent.action === 'app_data')
      return `${group.classCode}班APP练习数据和定时导出尚未启用，没有读取其他班级。`;
    if (intent.action === 'assessment')
      return `${group.classCode}班尚未启用提前5分钟考核提醒，没有读取其他班级。`;
    if (intent.action === 'group_send') {
      this.replaceWaitingOperation(userId);
      state.pending = undefined;
      this.cancelPracticePreview(state);
      if (!store.canSendGroup(group.id)) {
        messenger.cancel();
        return '本班未开放群发通知，没有向学生群额外发送消息。';
      }
      const previous =
        state.previous &&
        Date.now() - state.previous.at < 1800000 &&
        state.previous.groupId === group.id
          ? state.previous
          : undefined;
      const activeTasks = store.tasks(group.id).filter((t) => t.status === 'active');
      const selectedTaskId =
        intent.taskId ??
        previous?.taskId ??
        (activeTasks.length === 1 ? activeTasks[0]!.id : undefined);
      return messenger.prepare(messageId, group.id, intent, selectedTaskId, previous?.selection);
    }
    if (intent.action === 'correct_collection') {
      const task = intent.taskId
        ? store.task(intent.taskId)
        : state.previous?.taskId
          ? store.task(state.previous.taskId)
          : undefined;
      const messageId =
        intent.messageId ??
        (state.evidence?.groupId === group.id &&
        Date.now() - state.evidence.at < 1800000 &&
        state.evidence.messageIds.length === 1
          ? state.evidence.messageIds[0]
          : undefined);
      if (
        intent.messageId &&
        state.evidence?.groupId === group.id &&
        !state.evidence.messageIds.includes(intent.messageId)
      )
        return '这条告警里没有你引用的原文，请重新引用对应原文再纠正；没有修改。';
      if (!task || task.groupId !== group.id || !messageId)
        return '请指出要纠正的原文和对应任务；可在班级运营看板待核对消息旁直接选择任务。我还没有改统计。';
      try {
        return (
          await this.prepareOperation(
            {
              groupId: group.id,
              steps: [
                {
                  kind: 'correct_collection',
                  messageId,
                  taskId: task.id,
                  operation:
                    intent.collectionOperation ?? (task.kind === 'daily' ? 'submit' : 'add'),
                },
              ],
            },
            userId,
            messageId + ':' + intent.action + ':' + Date.now(),
          )
        ).text;
      } catch (error) {
        return error instanceof Error ? error.message : '这条原文暂未能核对，没有修改。';
      }
    }
    if (intent.action === 'search_messages') {
      const result = store.searchCollection({
        ...intent.messageSearch,
        groupId: group.id,
        limit: 10,
      });
      state.previous = { groupId: group.id, at: Date.now() };
      state.evidence = {
        groupId: group.id,
        messageIds: result.items.map((m) => String(m.messageId)),
        at: Date.now(),
      };
      return (
        `${group.classCode} 原文检索：本机归档匹配${result.total}条，展示${result.items.length}条。归档不等于全部QQ群历史；检索没有修改统计。\n` +
        result.items
          .map(
            (m) =>
              `${m.name ?? '群消息'}｜${m.sentAt}｜消息 ${m.messageId}｜${m.state}\n${String(m.text).slice(0, 700)}\n${m.error ?? m.decisionReason ?? ''}`,
          )
          .join('\n\n')
      );
    }
    if (intent.action === 'set_active' || intent.action === 'set_thresholds') {
      const names = intent.studentNames?.length
        ? intent.studentNames
        : intent.studentName
          ? [intent.studentName]
          : /这(?:两|几|些|个)|他们|她们/u.test(text)
            ? state.operationContext?.studentNames
            : undefined;
      if (intent.action === 'set_active' && (!names?.length || intent.active === undefined))
        return '还缺少可唯一核对的学生姓名或在读状态，目前没有修改。';
      if (intent.action === 'set_thresholds' && !intent.thresholds)
        return '请明确分钟、录音次数和有效率，目前没有修改。';
      try {
        return (
          await this.prepareOperation(
            {
              groupId: group.id,
              steps:
                intent.action === 'set_active'
                  ? [{ kind: 'set_active', studentNames: names!, active: intent.active! }]
                  : [{ kind: 'set_thresholds', ...intent.thresholds! }],
            },
            userId,
            messageId,
          )
        ).text;
      } catch (error) {
        return `尚未修改：${error instanceof Error ? error.message : '预览准备失败'}。`;
      }
    }
    if (intent.action === 'task_status') {
      this.replaceWaitingOperation(userId);
      messenger.cancel();
      this.cancelPracticePreview(state);
      state.pending = undefined;
      const task = intent.taskId
        ? store.tasks(group.id).find((t) => t.id === intent.taskId)
        : undefined;
      if (!task || !intent.taskStatus)
        return '请先指定本班的统计任务，以及关闭还是恢复；没有修改。';
      state.pending = {
        groupId: group.id,
        taskId: task.id,
        status: intent.taskStatus,
        until: Date.now() + 300000,
      };
      return `准备${intent.taskStatus === 'closed' ? '关闭' : '恢复'}${group.classCode}班的《${task.title}》。请单独回复「确认」，目前没有修改。`;
    }
    if (intent.action === 'export')
      return owner || !group.statisticsOnly
        ? `在「班级运营看板」选择${group.classCode}班，可导出日精进纯文本；同一任务只保留每人最后一次有效提交。`
        : '可以在这里私聊查本班任务统计和指定学生的提交。批量导出请由总管理员在看板操作。';
    if (intent.action === 'chain_lookup') return this.lookupChainOnDemand(group, intent, rawText);
    const queryDay = shanghaiDay(new Date());
    const explicitTaskDay =
      intent.dateBasis === 'assigned' || /今天(?:布置|发布|创建|新发)/u.test(rawText);
    const explicitSubmitDay =
      intent.dateBasis === 'submitted' || /今天(?:提交|交|已交)/u.test(rawText);
    const todayAsOfNow = !intent.date || intent.date === queryDay;
    const taskDay = intent.date ?? queryDay;
    const storedTasks = store.tasks(
      group.id,
      intent.kind,
      !explicitTaskDay && !explicitSubmitDay && !todayAsOfNow ? intent.date : undefined,
    );
    let tasks =
      intent.action === 'query' &&
      !intent.taskId &&
      todayAsOfNow &&
      !explicitTaskDay &&
      !explicitSubmitDay
        ? storedTasks.filter((t) => {
            const lifecycle = store.taskLifecycle(t.id);
            const closedToday =
              t.status === 'closed' &&
              Boolean(lifecycle?.closedAt) &&
              shanghaiDay(new Date(lifecycle!.closedAt!)) === queryDay;
            if ((t.status !== 'active' && !closedToday) || t.day > queryDay) return false;
            if (!store.hasScheduledAssessments(group.id) || t.kind !== 'daily') return true;
            const scene = store.reflectionContext(t)?.scene ?? assessmentHeadingScene(t.title);
            return Boolean(store.assessmentTaskContext(t.id)) || !scene || scene === 'course';
          })
        : storedTasks;
    if (explicitTaskDay)
      tasks = tasks.filter((t) => {
        const publishedAt = store.firstTaskNoticeAt(t.id);
        return Boolean(publishedAt) && shanghaiDay(new Date(publishedAt!)) === taskDay;
      });
    if (explicitSubmitDay && !intent.taskId)
      tasks = tasks.filter((task) => store.submittedStudentIdsOnDay(task.id, taskDay).length > 0);
    const candidates = intent.taskId ? tasks.filter((t) => t.id === intent.taskId) : tasks;
    if (intent.action === 'tasks' || candidates.length !== 1) {
      state.previous = { groupId: group.id, at: Date.now() };
      return candidates.length
        ? `${group.classCode}班匹配到${candidates.length}项任务，请说要查哪一项：\n${candidates
            .slice(0, 12)
            .map((t) => `${t.day} ${t.title}`)
            .join('\n')}`
        : explicitSubmitDay
          ? `${group.classCode}班在${taskDay}尚未记录到匹配任务的有效提交，不代表学生没有交，也不表示累计任务未完成。`
          : `${group.classCode}班目前没有匹配的任务。考核日精进按已发布的教学排期建立，课程日精进按实际模板登记；接龙可在本私聊按需查询。尚无任务不代表学生没交。`;
    }
    const task = candidates[0]!;
    state.previous = { groupId: group.id, taskId: task.id, at: Date.now() };
    const summary = store.summary(task.id);
    let rows = summary.rows;
    const submittedOnDay = explicitSubmitDay
      ? new Set(store.submittedStudentIdsOnDay(task.id, taskDay))
      : undefined;
    const requestedNames =
      intent.studentNames ?? (intent.studentName ? [intent.studentName] : undefined);
    if (requestedNames?.length) {
      const selected = resolveOpsStudents(requestedNames, store.students(group.id));
      if (!selected) return '这些姓名没能唯一对应到花名册，请核对名字；没有修改提交状态。';
      rows = rows.filter((r) => selected.some((s) => s.qqId === r.qqId));
      state.previous.selection = rows.map((r) => r.name);
      if (!rows.length) return '花名册里没有找到这个姓名，请核对后再问。';
      return `${task.title}\n${rows.map((r) => `${r.name}：${!r.active ? '停用（0）' : submittedOnDay ? (submittedOnDay.has(r.qqId) ? `${taskDay}已提交` : `${taskDay}未记录到提交（不代表累计任务未完成）`) : r.completed ? (r.late ? '已完成（补交）' : '已完成') : r.collectionStatus === 'review' ? '已收原文，待确认归属' : '未记录到有效提交'}${intent.view === 'content' && r.content && !submittedOnDay ? '\n' + r.content.slice(0, 1200) : ''}`).join('\n')}`;
    }
    const queue = store.queueInfo(group.id);
    const completedRows = explicitSubmitDay
      ? summary.rows.filter((row) => row.completed && submittedOnDay!.has(row.qqId))
      : summary.rows.filter((row) => row.completed);
    state.previous.selection = summary.rows
      .filter(
        (r) =>
          r.active &&
          (intent.view === 'completed'
            ? completedRows.includes(r)
            : !r.completed && r.collectionStatus !== 'review'),
      )
      .map((r) => r.name);
    const list =
      intent.view === 'summary'
        ? ''
        : intent.view === 'completed'
          ? '已完成：' +
            (completedRows.map((r) => (r.late ? `${r.name}（补交）` : r.name)).join('、') || '无')
          : summary.missing.length
            ? '未完成：' + summary.missing.join('、')
            : summary.review.length
              ? '其余原文待确认，未当作未交。'
              : '在读学生已全部完成。';
    const lateCount = summary.rows.filter((r) => r.late).length;
    const totals =
      task.kind === 'chain'
        ? `在读${summary.active}人，已接龙${summary.completed}人，尚未记录到接龙${summary.missing.length}人。`
        : explicitSubmitDay
          ? `在读${summary.active}人，${taskDay}记录到有效提交${completedRows.length}人（含当日重新提交）；其他人未记录到当日提交，不代表累计任务未完成。`
          : `在读${summary.active}人，已完成${summary.completed}人${lateCount ? `（含补交${lateCount}人）` : ''}，还差${summary.missing.length}人。`;
    const due =
      summary.dueAt === undefined
        ? store.taskLifecycle(task.id)?.deadlineUnknown
          ? '\n截止：待核对（原通知有截止但未能可靠解析；未自动按三天关闭）'
          : ''
        : `\n截止：${new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short' }).format(summary.dueAt)}`;
    return `${group.classCode}｜${task.title}\n${totals}${due}${list ? '\n' + list : ''}${summary.review.length ? '\n已收原文待确认（不催交）：' + summary.review.join('、') : ''}${queue.pending || queue.failed ? `\n注意：还有${queue.pending}条待处理、${queue.failed}条待核对，名单可能尚未齐全。` : ''}`;
  }
  public async close(): Promise<void> {
    clearInterval(this.timer);
    this.closed = true;
    await this.history?.close();
    await this.working;
    await this.adminWork;
    this.options.store.close();
  }
}
