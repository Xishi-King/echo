import type { FastifyBaseLogger } from 'fastify';

import type { GroupContextService } from '../conversation/group-context-service.js';
import type { GroupParticipationCoordinator } from '../conversation/group-participation-service.js';
import type { MessageHandler } from '../handlers/message-handler.js';
import type { UnsupportedMessageHandler } from '../handlers/unsupported-message-handler.js';
import {
  cleanBotAddressing,
  extractRecordSegment,
  extractFaceNames,
  extractText,
  normalizeMessageSegments,
  parseOneBotNoticeEvent,
  parseOneBotEvent,
} from '../onebot/event-parser.js';
import type { OneBotMessageEvent } from '../onebot/types.js';
import { normalizeOneBotId } from '../onebot/types.js';
import type { ReplyService } from '../services/reply-service.js';
import { isGroupGreetingWithoutAt } from '../services/student-utility-responses.js';
import type { RateLimiter } from '../safety/rate-limiter.js';
import type { MessageDeduplicator } from './message-deduplicator.js';
import type { TriggerChecker } from './trigger-checker.js';
import { GroupFollowUpWindow } from '../conversation/group-follow-up-window.js';
import { hasAtAllSegment } from '../onebot/event-parser.js';
import type { FollowUpDecision, FollowUpJudge } from '../conversation/follow-up-judge.js';
import type { ClassOpsCoordinator } from '../class-ops/service.js';

export function isClearGoodbye(text: string): boolean {
  return /^(?:先这样(?:吧)?|(?:先)?不聊了|晚安|拜拜|再见|不用了(?:谢谢)?|bye|good\s*night|that's all)[\s。！!,.，～~]*$/iu.test(
    text.trim(),
  );
}

export type RouteStatus =
  | 'handled_text'
  | 'handled_voice'
  | 'handled_unsupported'
  | 'ignored_invalid'
  | 'ignored_self'
  | 'ignored_temporary'
  | 'ignored_not_triggered'
  | 'ignored_duplicate'
  | 'ignored_shutting_down'
  | 'rate_limited'
  | 'handled_notice';
// Management requests are handled privately before the ordinary chat persona.

export function requestsRecentVoiceAnalysis(text: string): boolean {
  const compact = text.trim();
  return (
    /^(?:打(?:个)?分|评(?:个)?分|分析一下|点评一下|评价一下)[吧呀呗嘛。！!？?～~]*$/u.test(
      compact,
    ) ||
    (/(?:刚才|上一条|上面|这条|我的).{0,8}(?:语音|录音|朗读)/u.test(compact) &&
      /(?:打分|评分|分析|评价|点评)/u.test(compact)) ||
    /^(?:帮我|给我|请你|麻烦你)(?:再|重新)?(?:打(?:个)?分|评(?:个)?分|分析(?:一下)?|点评(?:一下)?|评价(?:一下)?)[吧呀呗嘛。！!？?～~]*$/u.test(
      compact,
    )
  );
}

export type GroupTextReplyWithoutAt = 'off' | 'greetings' | 'all';

export interface MessageRouterDependencies {
  triggerChecker: TriggerChecker;
  deduplicator: MessageDeduplicator;
  rateLimiter: RateLimiter;
  groupContextService?: GroupContextService;
  groupParticipation?: GroupParticipationCoordinator;
  groupTextReplyWithoutAt?: GroupTextReplyWithoutAt;
  groupFollowUpMs?: number;
  followUpJudge?: FollowUpJudge;
  classOps?: ClassOpsCoordinator;
  verifyStaffQq?: (userId: string, text: string) => boolean;
  onGroupMemberLeave?: (groupId: string, userId: string) => Promise<void>;
  onBotLeaveGroup?: (groupId: string) => Promise<void>;
  onBotJoinGroup?: (groupId: string) => void;
  visionEnabled?: boolean;
  textHandler: MessageHandler;
  voiceHandler?: MessageHandler;
  unsupportedHandler: UnsupportedMessageHandler;
  replyService: ReplyService;
  allowGroupVoiceAlways?: boolean;
  /**
   * 关停时最多等多久让正在处理的消息做完，默认 8 秒。
   * 等到了：这条回复正常发出、正常记账，不会留下半截记录。
   * 等不到：进程照常退出，剩下的交给下次启动按投递台账核对。
   */
  shutdownGraceMs?: number;
  logger: FastifyBaseLogger;
}

export class MessageRouter {
  private readonly followUp?: GroupFollowUpWindow;
  private readonly judgments = new Map<string, Promise<FollowUpDecision>>();
  /** 正在处理的消息。关停时要等它们，否则正常关停也会留下处理中的半截记录。 */
  private readonly inFlight = new Set<Promise<unknown>>();
  private drainedCount = 0;
  private closing = false;
  public constructor(private readonly dependencies: MessageRouterDependencies) {
    if (dependencies.groupFollowUpMs)
      this.followUp = new GroupFollowUpWindow(dependencies.groupFollowUpMs);
    if (this.followUp)
      dependencies.groupParticipation?.setReplyObserver?.(
        (groupId, userId, studentText, botReply) => {
          this.followUp?.replied(groupId, userId, true, studentText, botReply);
        },
      );
  }

  public async close(): Promise<void> {
    this.closing = true;
    // 先停掉择机主动接话：关停期间不再发起新的主动回复。
    // 学生已经发来、正在处理中的消息不算——那些正是要等它做完的。
    this.dependencies.groupParticipation?.close();
    // 收尾与在途消息共用同一个期限。先启动 close 以冲刷静默窗口，
    // 不能 drain 超时后再无限等待处理器或追问模型。
    const teardown = Promise.allSettled([
      ...this.judgments.values(),
      Promise.resolve().then(() => this.dependencies.textHandler.close?.()),
    ]);
    const pending = await this.drain(this.dependencies.shutdownGraceMs ?? 8_000, teardown);
    if (pending > 0)
      this.dependencies.logger.warn(
        { pending },
        '关停等待超时，仍有消息未处理完；未完成的部分下次启动时按投递台账核对',
      );
    else if (this.drainedCount > 0)
      this.dependencies.logger.info(
        { drained: this.drainedCount },
        '关停前已等正在处理的消息处理完',
      );
  }

  /** 等在途消息落定，最多等 graceMs。返回超时后仍未完成的条数。 */
  private async drain(graceMs: number, teardown: Promise<unknown>): Promise<number> {
    let teardownDone = false;
    const messages = [...this.inFlight];
    const snapshot = [
      ...messages,
      teardown.then(() => {
        teardownDone = true;
      }),
    ];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = Promise.all(
      snapshot.map((work) =>
        work.then(
          () => undefined,
          () => undefined,
        ),
      ),
    ).then(() => {
      this.drainedCount = messages.length;
      return 0;
    });
    const timeout = new Promise<number>((resolve) => {
      timer = setTimeout(() => resolve(this.inFlight.size + Number(!teardownDone)), graceMs);
    });
    try {
      return await Promise.race([settled, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private report(event: OneBotMessageEvent, decision: string, reason: string): void {
    const descriptions: Record<string, string> = {
      follow_up: '承接当前对话',
      ending: '回复后结束当前学生对话',
      other_person: '判断在和其他人说话',
      unclear: '回复对象不明确',
      judgment_failed: '追问判断服务失败，未发消息',
      dialogue_changed: '对话已结束或过期',
    };
    this.dependencies.logger.info(
      {
        messageId: String(event.message_id),
        groupId: event.group_id,
        userId: String(event.user_id),
        replyDecision: decision,
        reason,
        reasonText: descriptions[reason] ?? reason,
      },
      '群消息回复判定',
    );
  }

  private judge(event: OneBotMessageEvent, text: string): Promise<FollowUpDecision> {
    const groupId = String(event.group_id);
    const userId = String(event.user_id);
    const key = `${groupId}:${userId}`;
    const previous = this.judgments.get(key) ?? Promise.resolve(undefined);
    const work = previous
      .catch(() => undefined)
      .then(async (): Promise<FollowUpDecision> => {
        const dialogue = this.followUp?.current(groupId, userId);
        if (this.closing || !dialogue)
          return { addressed: false, ending: false, reason: 'dialogue_changed' };
        if (!this.dependencies.followUpJudge)
          return { addressed: false, ending: false, reason: 'unclear' };
        try {
          const result = await this.dependencies.followUpJudge.judge({
            groupId,
            userId,
            text: text.slice(0, 4000),
            dialogue,
          });
          if (this.closing || !this.followUp?.current(groupId, userId))
            return { addressed: false, ending: false, reason: 'dialogue_changed' };
          return result;
        } catch {
          return { addressed: false, ending: false, reason: 'judgment_failed' };
        }
      });
    this.judgments.set(key, work);
    void work.finally(() => {
      if (this.judgments.get(key) === work) this.judgments.delete(key);
    });
    return work;
  }

  public async handlePayload(payload: unknown): Promise<RouteStatus> {
    const event = parseOneBotEvent(payload);
    if (event) return this.handleEvent(event);
    const notice = parseOneBotNoticeEvent(payload);
    if (
      notice?.noticeType === 'group_increase' &&
      notice.groupId !== undefined &&
      notice.userId !== undefined &&
      String(notice.userId) === String(notice.selfId) &&
      this.dependencies.onBotJoinGroup
    ) {
      this.dependencies.onBotJoinGroup(String(notice.groupId));
      return 'handled_notice';
    }
    if (
      notice?.noticeType === 'group_decrease' &&
      notice.groupId !== undefined &&
      notice.userId !== undefined
    ) {
      this.dependencies.groupParticipation?.cancel(String(notice.groupId));
      if (String(notice.userId) === String(notice.selfId)) {
        this.dependencies.textHandler.clearImageContext?.(String(notice.groupId));
        this.followUp?.clear(String(notice.groupId));
        await this.dependencies.onBotLeaveGroup?.(String(notice.groupId));
      } else {
        this.dependencies.textHandler.clearImageContext?.(
          String(notice.groupId),
          String(notice.userId),
        );
        this.followUp?.clear(String(notice.groupId), String(notice.userId));
        await this.dependencies.onGroupMemberLeave?.(String(notice.groupId), String(notice.userId));
      }
      return 'handled_notice';
    }
    return 'ignored_invalid';
  }

  public handleEvent(event: OneBotMessageEvent): Promise<RouteStatus> {
    // 关停开始后不再接新消息：接了也来不及处理完，只会多一条半截记录。
    if (this.closing) return Promise.resolve('ignored_shutting_down');
    const work = this.route(event);
    this.inFlight.add(work);
    void work
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        this.inFlight.delete(work);
      });
    return work;
  }

  private async route(event: OneBotMessageEvent): Promise<RouteStatus> {
    const userId = normalizeOneBotId(event.user_id);
    const selfId = normalizeOneBotId(event.self_id);
    if (!userId || event.post_type === 'message_sent' || userId === selfId) return 'ignored_self';
    if (
      event.message_type === 'group' &&
      event.group_id !== undefined &&
      (this.dependencies.classOps?.isGraduatedGroup?.(String(event.group_id)) ||
        this.dependencies.classOps?.isClosureFrozenGroup?.(String(event.group_id)))
    ) {
      this.dependencies.groupParticipation?.cancel(String(event.group_id));
      this.followUp?.clear(String(event.group_id));
      return 'ignored_not_triggered';
    }
    if (
      event.message_type === 'private' &&
      (event.group_id !== undefined || event.sub_type === 'group')
    ) {
      this.dependencies.logger.info(
        { messageId: String(event.message_id), userId, groupId: event.group_id },
        '忽略群临时会话，避免误发到群聊',
      );
      return 'ignored_temporary';
    }

    const segments = normalizeMessageSegments(event.message);
    if (
      event.message_type === 'private' &&
      this.dependencies.verifyStaffQq &&
      selfId === this.dependencies.triggerChecker.botIdFor(event) &&
      segments.length &&
      segments.every((segment) => segment.type === 'text') &&
      this.dependencies.verifyStaffQq(userId, extractText(segments))
    )
      return 'handled_text';
    const messageId = String(event.message_id);
    // Duplicates must not clear another student's dialogue or cancel a pending response.
    if (await this.dependencies.deduplicator.hasSeenOrMark(messageId)) return 'ignored_duplicate';
    this.dependencies.textHandler.observeImages?.(event, segments);
    this.dependencies.classOps?.capture(event);
    const groupId = event.message_type === 'group' ? normalizeOneBotId(event.group_id) : undefined;
    const hasVoiceSegment = Boolean(extractRecordSegment(segments));
    if (groupId && hasVoiceSegment && this.dependencies.classOps?.isGroupStaff?.(groupId, userId)) {
      // Teacher correction is addressed to the learner, even when it quotes a message.
      this.dependencies.groupParticipation?.cancel(groupId);
      this.followUp?.clear(groupId, userId);
      this.report(event, 'ignored', '班级教职人员群语音，默认不接话');
      return 'ignored_not_triggered';
    }
    if (await this.dependencies.classOps?.handleAdmin(event)) return 'handled_text';
    if (groupId && this.dependencies.classOps?.keepQuiet?.(event)) {
      this.dependencies.groupParticipation?.cancel(groupId);
      if (hasAtAllSegment(segments)) this.followUp?.clear(groupId, userId);
      await this.dependencies.groupContextService?.pushStudentText(groupId, {
        userId,
        displayName: event.sender?.card ?? event.sender?.nickname,
        text: extractText(segments),
      });
      return 'ignored_not_triggered';
    }
    if (groupId) {
      this.dependencies.groupParticipation?.cancel(groupId);
      this.followUp?.observe(groupId, userId);
    }
    const botId = this.dependencies.triggerChecker.botIdFor(event);
    const cleanedSegments = cleanBotAddressing(segments, botId);
    const addressedElsewhere = segments.some(
      (segment) =>
        segment.type === 'at' && String(segment.data.qq ?? segment.data.user_id) !== botId,
    );
    const recentVoiceRequested =
      !hasVoiceSegment &&
      !addressedElsewhere &&
      requestsRecentVoiceAnalysis(extractText(cleanedSegments)) &&
      Boolean(this.dependencies.voiceHandler?.hasRecentVoice?.(event));
    const explicitlyTriggered =
      recentVoiceRequested || (await this.dependencies.triggerChecker.isTriggered(event, segments));
    const followUpText = extractText(cleanedSegments);
    const followUpCandidate =
      !explicitlyTriggered &&
      groupId &&
      (!addressedElsewhere ||
        /[?？]\s*$/u.test(followUpText) ||
        /^(?:那|那么|继续|接着|还有|刚才|然后)/u.test(followUpText.trim())) &&
      this.followUp?.canContinue(
        groupId,
        userId,
        segments.filter((segment) => segment.type !== 'at'),
      );
    const voiceFollowUp = Boolean(followUpCandidate && hasVoiceSegment);
    let followUpDecision: FollowUpDecision | undefined;
    let rateChecked = false;
    if (followUpCandidate && !hasVoiceSegment) {
      if (!this.dependencies.rateLimiter.check(userId, groupId).allowed) {
        this.report(event, 'ignored', '追问限速，未额外调用模型');
        return 'rate_limited';
      }
      rateChecked = true;
      const text =
        extractText(cleanedSegments) ||
        (cleanedSegments.some((segment) => segment.type === 'image')
          ? '发送了一张图片，没有附文字'
          : `表情：${extractFaceNames(cleanedSegments).join('、')}`);
      followUpDecision = await this.judge(event, text);
      this.report(
        event,
        followUpDecision.addressed ? 'follow_up' : 'ignored',
        followUpDecision.reason,
      );
      if (!followUpDecision.addressed) {
        await this.dependencies.groupContextService?.pushStudentText(groupId, {
          userId,
          displayName: event.sender?.card ?? event.sender?.nickname,
          text,
        });
        return 'ignored_not_triggered';
      }
    }
    const triggered = explicitlyTriggered || Boolean(followUpDecision?.addressed);
    if (explicitlyTriggered && groupId) {
      this.report(event, 'explicit', hasAtAllSegment(segments) ? '@全体通知' : '@或引用Echo');
      if (hasAtAllSegment(segments)) this.followUp?.clear(groupId, userId);
    }
    if (!triggered && !voiceFollowUp) {
      const groupText = extractText(cleanedSegments);
      if (groupId)
        this.report(
          event,
          'ignored_or_selective',
          segments.some((segment) => ['at', 'reply'].includes(segment.type))
            ? '消息指向其他成员'
            : '没有当前学生与Echo的活跃对话',
        );
      if (groupId && this.dependencies.groupParticipation) {
        if (!hasVoiceSegment) {
          await this.dependencies.groupContextService?.pushStudentText(groupId, {
            userId,
            displayName: event.sender?.card ?? event.sender?.nickname,
            text: groupText,
          });
        }
        this.dependencies.groupParticipation.schedule(event, segments);
        if (!hasVoiceSegment || !this.dependencies.allowGroupVoiceAlways)
          return 'ignored_not_triggered';
      } else {
        const replyMode = this.dependencies.groupTextReplyWithoutAt ?? 'off';
        const canReplyWithoutAt =
          replyMode === 'all' || (replyMode === 'greetings' && isGroupGreetingWithoutAt(groupText));
        if (!canReplyWithoutAt) {
          if (groupId && !hasVoiceSegment) {
            await this.dependencies.groupContextService?.pushStudentText(groupId, {
              userId,
              displayName: event.sender?.card ?? event.sender?.nickname,
              text: groupText,
            });
          }
          if (!hasVoiceSegment || !this.dependencies.allowGroupVoiceAlways) {
            return 'ignored_not_triggered';
          }
        }
      }
    }

    const rateLimit = rateChecked
      ? { allowed: true }
      : this.dependencies.rateLimiter.check(userId, groupId);
    if (!rateLimit.allowed) {
      if (groupId && !triggered) return 'rate_limited';
      await this.dependencies.replyService.reply({
        text: '消息有点多，请稍等一会儿再试。',
        userId,
        groupId,
        messageId,
      });
      return 'rate_limited';
    }

    if (extractRecordSegment(cleanedSegments)) {
      if (!this.dependencies.voiceHandler) {
        await this.dependencies.unsupportedHandler.handle(event, cleanedSegments);
        return 'handled_unsupported';
      }
      await this.dependencies.voiceHandler.handle(event, cleanedSegments, botId, {
        unprompted: event.message_type === 'group' && !explicitlyTriggered,
        judgeFollowUp: voiceFollowUp
          ? async (transcript) => {
              followUpDecision = await this.judge(event, transcript);
              this.report(
                event,
                followUpDecision.addressed ? 'voice_follow_up' : 'ignored_voice',
                followUpDecision.reason,
              );
              return followUpDecision;
            }
          : undefined,
        onDialogueReply:
          groupId && !hasAtAllSegment(segments)
            ? (studentText, botReply) => {
                this.followUp?.replied(
                  groupId,
                  userId,
                  true,
                  studentText,
                  botReply,
                  followUpDecision?.ending || isClearGoodbye(studentText),
                );
              }
            : undefined,
      });
      return 'handled_voice';
    }

    if (recentVoiceRequested && this.dependencies.voiceHandler?.handlePreviousVoice) {
      await this.dependencies.voiceHandler.handlePreviousVoice(event, botId);
      return 'handled_voice';
    }

    if (extractText(cleanedSegments)) {
      if (groupId && triggered && !hasAtAllSegment(segments))
        this.followUp?.started(groupId, userId, extractText(cleanedSegments));
      const result = await this.dependencies.textHandler.handle(event, cleanedSegments, botId);
      if (
        groupId &&
        !hasAtAllSegment(segments) &&
        result &&
        typeof result === 'object' &&
        'status' in result &&
        result.status === 'replied'
      )
        this.followUp?.replied(
          groupId,
          userId,
          explicitlyTriggered,
          extractText(cleanedSegments),
          'reply' in result && typeof result.reply === 'string' ? result.reply : '',
          followUpDecision?.ending || isClearGoodbye(extractText(cleanedSegments)),
        );
      return 'handled_text';
    }

    const faceOnlySegments = cleanedSegments.filter((segment) => segment.type === 'face');
    if (
      faceOnlySegments.length > 0 &&
      cleanedSegments.every((segment) => segment.type === 'face')
    ) {
      const result = await this.dependencies.textHandler.handle(
        event,
        [...cleanedSegments, { type: 'text', data: { text: '表情' } }],
        botId,
      );
      if (
        groupId &&
        result &&
        typeof result === 'object' &&
        'status' in result &&
        result.status === 'replied'
      )
        this.followUp?.replied(
          groupId,
          userId,
          explicitlyTriggered,
          `表情：${extractFaceNames(cleanedSegments).join('、')}`,
          'reply' in result && typeof result.reply === 'string' ? result.reply : '',
          followUpDecision?.ending,
        );
      return 'handled_text';
    }

    const imageOnlySegments = cleanedSegments.filter((segment) => segment.type === 'image');
    if (
      this.dependencies.visionEnabled &&
      imageOnlySegments.length > 0 &&
      cleanedSegments.every((segment) => ['image', 'face'].includes(segment.type))
    ) {
      if (groupId) this.followUp?.started(groupId, userId, '发来一张图片');
      const result = await this.dependencies.textHandler.handle(
        event,
        [...cleanedSegments, { type: 'text', data: { text: '图片' } }],
        botId,
      );
      if (
        groupId &&
        result &&
        typeof result === 'object' &&
        'status' in result &&
        result.status === 'replied'
      )
        this.followUp?.replied(
          groupId,
          userId,
          true,
          '发来图片',
          'reply' in result && typeof result.reply === 'string' ? result.reply : '',
        );
      return 'handled_text';
    }

    const mediaTypes = ['image', 'video', 'face', 'file', 'flash', 'json', 'music', 'share'];
    if (cleanedSegments.some((segment) => mediaTypes.includes(segment.type))) {
      await this.dependencies.unsupportedHandler.handle(event, cleanedSegments);
      return 'handled_unsupported';
    }

    if (
      groupId &&
      explicitlyTriggered &&
      !hasAtAllSegment(segments) &&
      !this.followUp?.current(groupId, userId)
    )
      this.followUp?.started(groupId, userId, '@Echo');
    const attention = await this.dependencies.textHandler.handle(event, cleanedSegments, botId, {
      attentionOnly: true,
    });
    if (
      groupId &&
      explicitlyTriggered &&
      !hasAtAllSegment(segments) &&
      attention &&
      typeof attention === 'object' &&
      'status' in attention &&
      attention.status === 'replied'
    )
      this.followUp?.replied(
        groupId,
        userId,
        true,
        '@Echo',
        'reply' in attention && typeof attention.reply === 'string' ? attention.reply : '',
      );
    return 'handled_text';
  }
}
