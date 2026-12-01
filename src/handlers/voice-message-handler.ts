import type { FastifyBaseLogger } from 'fastify';

import type { AudioPreprocessor } from '../audio/audio-preprocessor.js';
import type { AsrProvider } from '../asr/asr-provider.js';
import type { MessageRepository } from '../database/message-repository.js';
import type { GroupContextService } from '../conversation/group-context-service.js';
import {
  decideGroupVoiceReply,
  type MemberProfileService,
} from '../members/member-profile-service.js';
import { extractRecordSegment } from '../onebot/event-parser.js';
import type { OneBotMessageEvent, OneBotMessageSegment } from '../onebot/types.js';
import type { ProcessUserTextService } from '../services/process-user-text.js';
import type { ReplyService } from '../services/reply-service.js';
import { buildChatKey, type ProcessUserTextOutput, type SourceType } from '../services/types.js';
import { errorMessage } from '../utils/errors.js';
import { failureRecord } from '../utils/failure.js';
import { SerialQueue } from '../utils/serial-queue.js';
import type { VoiceAssessmentService } from '../assessment/voice-assessment-service.js';
import { formatVoiceAssessmentReply } from '../assessment/voice-assessment-service.js';
import { isVoiceAssessmentReply } from '../assessment/markers.js';
import type { ConversationService } from '../conversation/conversation-service.js';
import type { StudentMemoryStore } from '../memory/student-memory.js';
import type { MessageHandlerContext } from './message-handler.js';
import type { ClassOpsCoordinator } from '../class-ops/service.js';

export const ASR_FAILURE_REPLY =
  '刚才那段我没听准。你把想核对的那一句单独发一下，我帮你对。可以重新录一遍，或者发文字。';
const SHORT_AUDIO_THRESHOLD_SECONDS = 1.5;

export interface VoiceMessageHandlerDependencies {
  audioPreprocessor: AudioPreprocessor;
  asrProvider: AsrProvider;
  processor: ProcessUserTextService;
  replyService: ReplyService;
  messageRepository: MessageRepository;
  memberProfiles?: MemberProfileService;
  groupContextService?: GroupContextService;
  voiceAssessor?: VoiceAssessmentService;
  conversationService?: ConversationService;
  studentMemory?: StudentMemoryStore;
  ignoreOtherPeople?: boolean;
  logger: FastifyBaseLogger;
  classOps?: ClassOpsCoordinator;
}

export class VoiceMessageHandler {
  private readonly recentVoices = new Map<
    string,
    {
      segments: OneBotMessageSegment[];
      at: number;
      pending?: Promise<ProcessUserTextOutput>;
      request?: Promise<ProcessUserTextOutput>;
    }
  >();
  /** 同一个学生连发多条语音时按顺序处理，避免转写/评分被并行的第二条抢走。 */
  private readonly queue = new SerialQueue(60_000);
  public constructor(private readonly dependencies: VoiceMessageHandlerDependencies) {}

  public get queueDepth(): number {
    return this.queue.waitingCount;
  }

  private voiceKey(event: OneBotMessageEvent): string {
    return buildChatKey(
      String(event.user_id),
      event.message_type === 'group' ? String(event.group_id) : undefined,
    );
  }

  public hasRecentVoice(event: OneBotMessageEvent): boolean {
    const recent = this.recentVoices.get(this.voiceKey(event));
    return Boolean(recent && Date.now() - recent.at < 5 * 60_000);
  }

  public async handlePreviousVoice(
    event: OneBotMessageEvent,
    botId: string,
  ): Promise<ProcessUserTextOutput> {
    const recent = this.recentVoices.get(this.voiceKey(event));
    if (!recent || !this.hasRecentVoice(event))
      return { status: 'blocked', reply: '', knowledgeChunkIds: [] };
    if (recent.request) return recent.request;
    const work = (async () => {
      // Wait for in-flight work; only retry if it did not already provide a reading assessment.
      if (recent.pending) {
        const completed = await recent.pending;
        if (completed.status === 'replied' && isVoiceAssessmentReply(completed.reply))
          return completed;
      }
      return this.handleVoice(event, recent.segments, botId, {
        unprompted: false,
        assessmentRequested: true,
      });
    })();
    recent.request = work;
    try {
      return await work;
    } finally {
      if (recent.request === work) recent.request = undefined;
    }
  }

  public async handle(
    event: OneBotMessageEvent,
    segments: OneBotMessageSegment[],
    botId: string,
    context?: MessageHandlerContext,
  ): Promise<ProcessUserTextOutput> {
    const key = this.voiceKey(event);
    for (const [storedKey, recent] of this.recentVoices) {
      if (!recent.pending && Date.now() - recent.at >= 5 * 60_000)
        this.recentVoices.delete(storedKey);
    }
    if (this.recentVoices.size >= 200 && !this.recentVoices.has(key)) {
      const oldest = [...this.recentVoices].find(([, item]) => !item.pending)?.[0];
      if (oldest) this.recentVoices.delete(oldest);
    }
    const recent = {
      segments,
      at: Date.now(),
      pending: undefined as Promise<ProcessUserTextOutput> | undefined,
    };
    const work = this.queue.run(key, () => this.handleVoice(event, segments, botId, context));
    recent.pending = work;
    this.recentVoices.set(key, recent);
    try {
      return await work;
    } finally {
      recent.pending = undefined;
    }
  }

  private async handleVoice(
    event: OneBotMessageEvent,
    segments: OneBotMessageSegment[],
    botId: string,
    context?: MessageHandlerContext,
  ): Promise<ProcessUserTextOutput> {
    const record = extractRecordSegment(segments);
    const reference = record?.data.file ?? record?.data.url ?? record?.data.file_id;
    const userId = String(event.user_id);
    const groupId =
      event.message_type === 'group' && event.group_id !== undefined
        ? String(event.group_id)
        : undefined;
    const messageId = String(event.message_id);
    const sourceType: SourceType = groupId ? 'group_voice' : 'private_voice';
    const messageTime = new Date(event.time * 1000);

    await this.dependencies.messageRepository.start({
      messageId,
      userId,
      groupId,
      chatKey: buildChatKey(userId, groupId),
      sourceType,
      messageTime,
    });

    let prepared: Awaited<ReturnType<AudioPreprocessor['prepare']>> | undefined;
    try {
      if (typeof reference !== 'string' || !reference.trim() || reference.length > 2048) {
        throw new Error('record 消息段缺少 file/url/file_id');
      }
      prepared = await this.dependencies.audioPreprocessor.prepare(reference);
      const mockText =
        typeof record?.data.mock_text === 'string' ? record.data.mock_text : undefined;
      const parts: string[] = [];
      let asrConfidence: number | undefined;
      let asrProviderName: string | undefined;
      for (const audioFilePath of prepared.audioFilePaths ?? [prepared.audioFilePath]) {
        const transcription = await this.dependencies.asrProvider.transcribe({
          audioFilePath,
          mockText,
        });
        asrConfidence = transcription.confidence ?? asrConfidence;
        asrProviderName = transcription.provider;
        const part = transcription.text.trim();
        if (!part) throw new Error('ASR 分段转写为空，未把不完整结果作为整条语音分析');
        parts.push(part);
      }
      const transcript = parts.join(' ').trim();
      if (!transcript) throw new Error('ASR 转写为空');
      await this.dependencies.messageRepository.start({
        messageId,
        userId,
        groupId,
        chatKey: buildChatKey(userId, groupId),
        sourceType,
        messageTime,
        transcriptText: transcript,
      });
      const spokenDirectCall = /\becho\b|艾扣|艾可/iu.test(transcript);
      // Verified owner voice commands share the same management context and execution path as text.
      if (!groupId && this.dependencies.classOps?.handleAdminVoice) {
        const managed = await this.dependencies.classOps.handleAdminVoice(event, transcript);
        if (managed) return managed;
      }
      let followUpApproved = false;
      if (groupId && context?.judgeFollowUp && !spokenDirectCall) {
        const decision = await context.judgeFollowUp(transcript);
        followUpApproved = decision.addressed;
        if (!followUpApproved) {
          await this.dependencies.messageRepository.complete(messageId, {
            status: 'BLOCKED',
            replyText: '',
            knowledgeChunkIds: [],
          });
          await this.dependencies.groupContextService?.pushStudentText(groupId, {
            userId,
            text: transcript,
          });
          return {
            status: 'blocked',
            reply: '',
            knowledgeChunkIds: [],
            handoffReason: 'voice_not_addressed',
          };
        }
      }

      if (groupId) {
        await this.dependencies.groupContextService?.pushStudentText(groupId, {
          userId,
          text: transcript,
        });
      }

      if (
        groupId &&
        !followUpApproved &&
        !spokenDirectCall &&
        context?.unprompted !== false &&
        this.dependencies.memberProfiles &&
        this.dependencies.ignoreOtherPeople
      ) {
        try {
          const memberNames = await this.dependencies.memberProfiles.getGroupMemberNames(groupId);
          const botNames = await this.dependencies.memberProfiles.getBotNames(groupId, botId);
          if (
            decideGroupVoiceReply(transcript, memberNames, botId, botNames) ===
            'ignore_other_person'
          ) {
            this.dependencies.logger.info(
              { messageId, groupId, transcript },
              '群语音提到其他成员且未提到机器人，忽略',
            );
            await this.dependencies.messageRepository.complete(messageId, {
              replyText: '',
              knowledgeChunkIds: [],
              status: 'BLOCKED',
            });
            return {
              status: 'blocked',
              reply: '',
              knowledgeChunkIds: [],
              handoffReason: 'voice_not_addressed',
            };
          }
        } catch (error) {
          this.dependencies.logger.warn(
            { err: error, messageId },
            '群语音“叫谁”判断失败，按正常处理',
          );
        }
      }

      const studentDisplayName = await this.dependencies.memberProfiles?.resolveDisplayName(
        userId,
        groupId,
        { nickname: event.sender?.nickname, card: event.sender?.card },
      );

      let assessmentDecision: Awaited<ReturnType<VoiceAssessmentService['evaluate']>> | undefined;
      if (this.dependencies.voiceAssessor) {
        try {
          assessmentDecision = await this.dependencies.voiceAssessor.evaluate({
            transcript,
            userId,
            groupId,
            sourceType,
            messageId,
            messageTime,
            studentDisplayName,
            audioDurationMs: prepared?.durationSeconds
              ? Math.round(prepared.durationSeconds * 1000)
              : undefined,
          });
        } catch (error) {
          this.dependencies.logger.warn(
            { err: error, messageId },
            '语音朗读评分失败，按普通语音消息处理',
          );
          if (context?.assessmentRequested) {
            const preview = transcript.length > 120 ? `${transcript.slice(0, 120)}…` : transcript;
            const replyText = `这次评分没做成（评测服务没返回）。你刚才读的是：${preview}\n想核对哪一句可以直接发文字；过一会儿再说“打个分”，我再试一次。`;
            const outboundMessageId = await this.dependencies.replyService.reply({
              text: replyText,
              userId,
              groupId,
              messageId,
              intent: { status: 'COMPLETED', replyText, knowledgeChunkIds: [] },
            });
            if (groupId) {
              await this.dependencies.groupContextService?.pushBotReply(groupId, replyText);
            }
            await this.dependencies.messageRepository.complete(messageId, {
              replyText,
              knowledgeChunkIds: [],
              outboundMessageId,
              status: 'COMPLETED',
            });
            await this.dependencies.conversationService?.addTurn({
              chatKey: buildChatKey(userId, groupId),
              userId,
              groupId,
              userText: transcript,
              assistantText: replyText,
              sourceType,
              messageTime,
            });
            context?.onDialogueReply?.(transcript, replyText, spokenDirectCall);
            return {
              status: 'replied',
              reply: replyText,
              outboundMessageId,
              knowledgeChunkIds: [],
            };
          }
        }
      }
      if (assessmentDecision?.mode === 'reading') {
        const replyText = formatVoiceAssessmentReply(assessmentDecision.result);
        const outboundMessageId = await this.dependencies.replyService.reply({
          text: replyText,
          userId,
          groupId,
          messageId,
          intent: {
            status: 'COMPLETED',
            replyText,
            knowledgeChunkIds: [assessmentDecision.result.matchedChunk.id],
          },
        });
        if (groupId) {
          await this.dependencies.groupContextService?.pushBotReply(groupId, replyText);
        }
        await this.dependencies.messageRepository.complete(messageId, {
          replyText,
          knowledgeChunkIds: [assessmentDecision.result.matchedChunk.id],
          outboundMessageId,
          status: 'COMPLETED',
        });
        await this.dependencies.conversationService?.addTurn({
          chatKey: buildChatKey(userId, groupId),
          userId,
          groupId,
          userText: transcript,
          assistantText: replyText,
          sourceType,
          messageTime,
        });
        if (
          assessmentDecision.result.provider !== 'llm-assessment' &&
          assessmentDecision.result.improvements.length > 0
        ) {
          const { metadata } = assessmentDecision.result.matchedChunk;
          await this.dependencies.studentMemory?.remember({
            chatKey: buildChatKey(userId, groupId),
            userId,
            groupId,
            kind: 'pronunciation',
            content: `朗读《${metadata.level} ${metadata.lesson}》练习：${assessmentDecision.result.improvements.slice(0, 2).join('；')}`,
            sourceType,
          });
        }
        try {
          const { metadata } = assessmentDecision.result.matchedChunk;
          if (assessmentDecision.result.provider !== 'llm-assessment')
            await this.dependencies.studentMemory?.remember({
              chatKey: buildChatKey(userId, groupId),
              userId,
              groupId,
              kind: 'assessment',
              content: JSON.stringify({
                level: metadata.level,
                lesson: metadata.lesson,
                transcript,
                expectedText: assessmentDecision.result.expectedText,
                coverage: assessmentDecision.result.coverage,
                total: assessmentDecision.result.total,
                grade: assessmentDecision.result.grade,
                dimensions: {
                  fluency: assessmentDecision.result.dimensions.fluency.score,
                  pronunciation: assessmentDecision.result.dimensions.pronunciation.score,
                  connectedSpeech: assessmentDecision.result.dimensions.connectedSpeech.score,
                  intonation: assessmentDecision.result.dimensions.intonation.score,
                  stress: assessmentDecision.result.dimensions.stress.score,
                },
                improvements: assessmentDecision.result.improvements,
                saturationDrills: assessmentDecision.result.saturationDrills,
                dimensionComments: {
                  fluency: assessmentDecision.result.dimensions.fluency.comment,
                  pronunciation: assessmentDecision.result.dimensions.pronunciation.comment,
                  connectedSpeech: assessmentDecision.result.dimensions.connectedSpeech.comment,
                  intonation: assessmentDecision.result.dimensions.intonation.comment,
                  stress: assessmentDecision.result.dimensions.stress.comment,
                },
              }),
              sourceType,
            });
        } catch (error) {
          this.dependencies.logger.warn({ err: error, messageId }, '评分记录写入失败');
        }
        context?.onDialogueReply?.(transcript, replyText, spokenDirectCall);
        return {
          status: 'replied',
          reply: replyText,
          outboundMessageId,
          knowledgeChunkIds: [assessmentDecision.result.matchedChunk.id],
        };
      }

      const wordCount = transcript.match(/[a-z]+(?:['’-][a-z]+)*/giu)?.length ?? 0;
      const audioDurationMs = prepared?.durationSeconds
        ? Math.round(prepared.durationSeconds * 1000)
        : undefined;
      const speechRateWpm =
        audioDurationMs && audioDurationMs > 0
          ? Math.round(wordCount / (audioDurationMs / 60_000))
          : undefined;
      const result = await this.dependencies.processor.process({
        text: transcript,
        voicePractice:
          wordCount >= 1 || context?.assessmentRequested
            ? {
                feedbackRequested: Boolean(context?.assessmentRequested),
                audioDurationMs,
                wordCount,
              }
            : undefined,
        voiceEvidence: {
          audioDurationMs,
          wordCount,
          speechRateWpm,
          asrConfidence,
          asrProvider: asrProviderName,
        },
        userId,
        groupId,
        sourceType,
        messageId,
        messageTime,
        studentDisplayName,
        quotedText: context?.assessmentRequested
          ? '学生明确要求点评刚才这段语音。以下是完整转写；未匹配课程时可分析用词、语法和表达，不得凭转写编造具体音素错误、声学结论或发音分数。'
          : undefined,
        allowSilence: Boolean(
          groupId && context?.unprompted && !spokenDirectCall && !followUpApproved,
        ),
      });
      if (groupId && result.reply?.trim()) {
        await this.dependencies.groupContextService?.pushBotReply(groupId, result.reply);
      }
      if (result.status === 'replied')
        context?.onDialogueReply?.(transcript, result.reply, spokenDirectCall);
      return result;
    } catch (error) {
      const durationSeconds = prepared?.durationSeconds;
      this.dependencies.logger.warn(
        { err: error, messageId, sourceType, durationSeconds },
        '语音预处理或识别失败',
      );
      await this.dependencies.messageRepository.fail(
        messageId,
        'ASR_FAILURE',
        errorMessage(error),
        !context?.unprompted,
        failureRecord(error),
      );
      if (groupId && context?.unprompted) {
        return { status: 'failed', reply: '', knowledgeChunkIds: [], handoffReason: 'asr_failure' };
      }
      const failureReply =
        durationSeconds !== undefined && durationSeconds < SHORT_AUDIO_THRESHOLD_SECONDS
          ? '这段语音太短或太安静了，我这边没听清～可以靠近麦克风再录一遍，或者直接发文字。'
          : ASR_FAILURE_REPLY;
      const outboundMessageId = await this.dependencies.replyService.reply({
        text: failureReply,
        userId,
        groupId,
        messageId,
        intent: {
          status: 'HANDOFF',
          handoffReason: 'asr_failure',
          replyText: failureReply,
          knowledgeChunkIds: [],
        },
      });
      if (groupId) {
        await this.dependencies.groupContextService?.pushBotReply(groupId, failureReply);
      }
      return {
        status: 'failed',
        reply: failureReply,
        outboundMessageId,
        knowledgeChunkIds: [],
        handoffReason: 'asr_failure',
      };
    } finally {
      await prepared?.cleanup();
    }
  }
}
