import type { FastifyBaseLogger } from 'fastify';

import type { AppConfig } from '../config/env.js';
import type {
  ConversationService,
  ConversationTurn,
} from '../conversation/conversation-service.js';
import type {
  GroupContextEntry,
  GroupContextService,
} from '../conversation/group-context-service.js';
import type { MessageRepository } from '../database/message-repository.js';
import type { LessonAliasIndex, LessonAliasMatch } from '../knowledge/lesson-aliases.js';
import type { KnowledgeSearcher, KnowledgeSearchResult } from '../knowledge/types.js';
import {
  LEVEL_ORDER,
  type GroupLevel,
  type GroupLevelService,
} from '../members/group-level-service.js';
import type { LlmInput, LlmProvider } from '../llm/llm-provider.js';
import { buildMentionHint } from '../llm/prompts.js';
import { extractMemoryNotes, type StudentMemoryStore } from '../memory/student-memory.js';
import type { PersonalRecall } from '../memory/personal-recall.js';
import {
  extractEnglishWord,
  isPronunciationQuestion,
  type PronunciationInfo,
  type PronunciationProvider,
} from '../search/pronunciation.js';
import type { WebSearchProvider } from '../search/web-search.js';
import { evaluateContentRules, sanitizeStudentText } from '../safety/content-rules.js';
import {
  detectHandoffReason,
  detectHardHandoff,
  enforceStudentFacingReplyPolicy,
  getHandoffReply,
  hasLearningPart,
  isFormalJudgementTopic,
  type HandoffReason,
} from '../safety/human-handoff.js';
import type { SocialContextService } from '../social/social-context-service.js';
import { errorMessage } from '../utils/errors.js';
import { failureRecord, isMaybeDelivered } from '../utils/failure.js';
import { automaticSpeechPlan, parseSpeechModeCommand } from '../speech/speech-policy.js';
import type { ReplyDelivery } from '../speech/reply-delivery.js';
import type { SpeechPreferences } from '../speech/speech-preferences.js';
import type { ReplyService } from './reply-service.js';
import { DeliverySuppressedError } from './delivery-ledger.js';
import {
  detectTurnKinds,
  isConversationalTurn,
  turnHintsFor,
  fallbackUtilityReply,
} from './student-utility-responses.js';
import { buildChatKey, type ProcessUserTextInput, type ProcessUserTextOutput } from './types.js';
import { isLearningLifeUpdate } from '../search/search-intent.js';
import {
  buildLevelProfile,
  describeLevelProfile,
  detectSelfReportedLevel,
  type AssessmentHint,
} from '../learning/level-profile.js';
import { needsCorrectionContract } from '../learning/feedback-contract.js';
import {
  advanceLearningState,
  renderLearningState,
  type LearningState,
  type LearningStateStore,
  type LessonHint,
} from '../learning/state.js';
import { ReplyPipeline } from './reply-pipeline.js';
import { naturalTurnAllowed } from '../runtime/release-policy.js';
import type { OnDemandRetrieval } from './on-demand-retrieval.js';

/**
 * 已经尝试过向学生发消息但失败了。外层不能再补一条"出错了"，
 * 否则学生可能同时收到原回复和错误提示，或者收到两条重复的回复。
 */
class ReplyDispatchError extends Error {
  public constructor(
    public override readonly cause: unknown,
    /** true = 网关可能已经发出去了，绝不能补发；false = 确定没发出去，可以补一条降级提示。 */
    public readonly uncertain: boolean,
  ) {
    super('回复发送失败');
    this.name = 'ReplyDispatchError';
  }
}

export interface ProcessUserTextDependencies {
  config: AppConfig;
  knowledgeSearcher: KnowledgeSearcher;
  conversationService: ConversationService;
  messageRepository: MessageRepository;
  llmProvider: LlmProvider;
  replyService: ReplyService;
  memoryStore?: StudentMemoryStore;
  personalRecall?: PersonalRecall;
  socialContextService?: SocialContextService;
  webSearch?: WebSearchProvider;
  pronunciationProvider?: PronunciationProvider;
  groupContextService?: GroupContextService;
  lessonAliases?: LessonAliasIndex;
  groupLevelService?: GroupLevelService;
  logger: FastifyBaseLogger;
  operationsContext?: (userId: string, groupId?: string) => string | undefined;
  /** 新版自然对话只对已接入班级开放；未接入的群仍走原有处理，不算班级。 */
  configuredGroup?: (groupId: string) => boolean;
  learningStateStore?: LearningStateStore;
  retrieval?: OnDemandRetrieval;
  speechPreferences?: SpeechPreferences;
}

const FOLLOW_UP_MAX_LENGTH = 120;
const SENTENCE_LEVEL_PRONUNCIATION_PATTERN =
  /连读|弱读|省读|略读|音变|语调|句子|这句|第一句|整句|语流|读得流利/iu;
const GROUP_REFERENCE_PATTERN =
  /前者|后者|刚才|前面|上面|他说的|她说的|你选|你指|他们|她们|他|她|这个人|那位|那个|这个|这句话|这句/iu;

/**
 * Only retry knowledge retrieval with conversation context when the current
 * message clearly depends on something said earlier. This conservative gate
 * prevents an unrelated new question from inheriting an old course topic.
 */
export function isContextDependentFollowUp(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  if (!normalized || normalized.length > FOLLOW_UP_MAX_LENGTH) return false;

  const chineseContextReference =
    /^(那|那么|这个|这个词|这个表达|这个句子|这句话|这句|这节课|这课|这一课|它|它们|刚才|刚才那个|上面|前面|上一个|然后|继续|还有)|(?:怎么|如何)造句|(?:再|另外)(?:给|举|来|说)|(?:给|举|来)(?:一|两|几)?个(?:例句|例子)|换(?:一)?个(?:例句|例子)?|再说一遍|详细一点/;
  const englishContextReference =
    /^(?:and|so|then|what about|how about)\b|\b(?:it|that|this|the word|the phrase|above|previous)\b|\b(?:another|one more) example\b|\buse (?:it|that) in (?:a )?sentence\b/;

  return chineseContextReference.test(normalized) || englishContextReference.test(normalized);
}

const EXPLICIT_COURSE_ANCHOR =
  /\b(?:unit|lesson)\s*[1-9]\d*\b|课文|课程正文|原文|作业|老师要求|课程要求|口语题|逐句|默写|背诵|文本[：:]\s*第/iu;

const COURSE_INTENT_PATTERN =
  /课文|原文|文本|第\s*[一二三四五六七八九十百0-9]+\s*(?:课|句|段|篇)|作业|怎么读|怎么念|怎么发音|读一下|读一遍|音标|重音|连读|弱读|省略|音变|翻译|什么意思|意思|主题|讲讲|讲一下|介绍一下|\b(?:lesson|unit|paragraph|sentence|course text|original text|homework|pronounce|pronunciation|stress|meaning|translate|translation|reading|recite|example)\b|默写|背诵|词组|表达|语法|单词|词汇/iu;

// Spoken exercises can mention lesson titles and ordinary words such as "life"
// or "text". Require an actual request for course material before restricting it.
const SPOKEN_COURSE_TARGET =
  /课文|课程资料|原文|教材|文本|第\s*[一二三四五六七八九十百0-9]+\s*(?:节课|课|句|段|篇)|\b(?:(?:lesson|unit)\s*\d+|course (?:text|material(?:s)?)|original text|(?:first|second|third|next|last)\s+(?:sentence|paragraph|line)|(?:sentence|paragraph|line)\s+\d+)\b/iu;
const SPOKEN_COURSE_ASK =
  /给我|发我|发给我|帮我|查一下|找一下|告诉我|是什么|是啥|哪一句|怎么读|怎么念|怎么发音|有哪些|说一下|读一下|翻译一下|\b(?:please|(?:can|could|would) you|what(?:'s| is| are)|which|where (?:is|can)|how (?:do|can|to)|(?:show|send|give|read|tell) me)\b/iu;

/**
 * 只有学生明确指向课程内容（第几课/课文/文本/作业/老师要求，
 * 或者提到知识库里的课名主题如“交友”“新加坡”）才走知识库优先。
 * 普通问“音标有几个、这个单词怎么读、语法怎么用”不再强制算课程问题。
 * 普通英语聊天（例如 Are you a boy or a girl?）即使碰巧包含课程文件里的单词，也不算课程问题。
 */
export function isCourseSpecificQuestion(
  text: string,
  lessonAliases?: LessonAliasIndex,
  preferredLevel?: string,
): boolean {
  const normalized = text.trim();
  if (isLearningLifeUpdate(normalized)) return false;
  if (EXPLICIT_COURSE_ANCHOR.test(normalized)) return true;
  const matches = lessonAliases?.findMatches(normalized, preferredLevel) ?? [];
  if (matches.length === 0) return false;
  if (COURSE_INTENT_PATTERN.test(normalized)) return true;
  return isBareTopicRequest(normalized, matches);
}

function isBareTopicRequest(text: string, matches: LessonAliasMatch[]): boolean {
  const compact = text.replace(/\s+/gu, '').toLowerCase();
  return matches.some((match) => {
    const aliasCompact = match.alias.replace(/\s+/gu, '').toLowerCase();
    if (!aliasCompact) return false;
    return (
      compact === aliasCompact || compact === `${aliasCompact}呢` || compact === `${aliasCompact}啊`
    );
  });
}

/**
 * 区分“单词怎么读”（可以用词典查音标）和“句子/语流里有哪些连读、弱读”
 * （需要课程资料或联网资料，不能用单词词典硬答）。
 */
export function isWordLevelPronunciationQuestion(text: string): boolean {
  return isPronunciationQuestion(text) && !SENTENCE_LEVEL_PRONUNCIATION_PATTERN.test(text);
}

const WORD_QUESTION_PATTERN =
  /单词|词汇|词|短语|表达|什么意思|意思|怎么读|怎么念|怎么发音|音标|重音|翻译|英文怎么说|中文怎么说|用法|例句|造句/iu;

/** 问单词/短语本身的问题（如 family 是什么意思、procrastination 怎么读），不参与课程级别限制。 */
export function isWordQuestion(text: string): boolean {
  return Boolean(extractEnglishWord(text)) && WORD_QUESTION_PATTERN.test(text);
}

export function isGroupReference(text: string): boolean {
  return GROUP_REFERENCE_PATTERN.test(text.trim());
}

function buildContextualKnowledgeQuery(text: string, history: ConversationTurn[]): string {
  const recentUserQuestions = history
    .slice(-2)
    .map((turn) => turn.userText.trim())
    .filter(Boolean);
  return [...recentUserQuestions, text].join('\n');
}

export class ProcessUserTextService {
  private readonly pipeline: ReplyPipeline;

  public constructor(private readonly dependencies: ProcessUserTextDependencies) {
    this.pipeline = new ReplyPipeline({
      config: dependencies.config,
      llmProvider: dependencies.llmProvider,
      retrieval: dependencies.retrieval,
      logger: dependencies.logger,
    });
  }

  private acceptAmbientReply(
    input: ProcessUserTextInput,
    shouldReply: boolean | undefined,
  ): boolean {
    if (!input.allowSilence) return true;
    input.ambientApproved =
      shouldReply === true ||
      (shouldReply === undefined && this.dependencies.config.LLM_PROVIDER !== 'openai-compatible');
    return input.ambientApproved;
  }

  private async remainQuiet(input: ProcessUserTextInput): Promise<ProcessUserTextOutput> {
    await this.dependencies.messageRepository.complete(input.messageId, {
      status: 'BLOCKED',
      replyText: '',
      knowledgeChunkIds: [],
      handedOff: false,
    });
    return {
      status: 'blocked',
      reply: '',
      knowledgeChunkIds: [],
      handoffReason: 'voice_not_addressed',
    };
  }

  private deliveryControl(input: ProcessUserTextInput, speechAvailable: boolean) {
    return speechAvailable || input.allowSilence
      ? {
          defaultMode: input.delivery ?? 'text',
          textOnly: input.textOnly || !speechAvailable,
          allowSilence: input.allowSilence,
        }
      : undefined;
  }

  private applyDelivery(input: ProcessUserTextInput, mode: ReplyDelivery | undefined): void {
    if (
      input.textOnly ||
      !this.dependencies.config.TTS_ENABLED ||
      !this.dependencies.replyService.speechAvailable
    ) {
      input.delivery = 'text';
      input.speechRequest = undefined;
      return;
    }
    // A pronunciation explanation keeps readable spelling/IPA, while only the term is spoken.
    if (input.speechRequest?.kind === 'term') {
      input.delivery = input.delivery === 'voice' ? 'voice' : 'both';
      return;
    }
    if (mode) input.delivery = mode;
    if (input.delivery !== 'text') input.speechRequest ??= { kind: 'reply' };
  }

  private async loadMemoryNotes(chatKey: string): Promise<string[]> {
    const config = this.dependencies.config;
    if (!config.STUDENT_MEMORY_ENABLED || !this.dependencies.memoryStore) return [];
    const entries = await this.dependencies.memoryStore.getRecent(
      chatKey,
      config.STUDENT_MEMORY_MAX_NOTES,
    );
    return entries
      .filter(
        (entry) =>
          !['persona', 'persona_setting', 'assessment', 'voice_setting', 'learning_state'].includes(
            entry.kind,
          ),
      )
      .map((entry) => `[${entry.kind}] ${entry.content}`);
  }

  private async loadRecentAssessments(chatKey: string): Promise<AssessmentHint[]> {
    if (!this.dependencies.memoryStore) return [];
    try {
      const entries = await this.dependencies.memoryStore.getRecent(chatKey, 40);
      return entries
        .filter((entry) => entry.kind === 'assessment')
        .slice(0, 5)
        .map((entry) => {
          try {
            const parsed: unknown = JSON.parse(entry.content);
            if (!parsed || typeof parsed !== 'object') return {};
            const row = parsed as Record<string, unknown>;
            return {
              grade: typeof row.grade === 'string' ? row.grade : undefined,
              total: typeof row.total === 'number' ? row.total : undefined,
            };
          } catch {
            return {};
          }
        });
    } catch {
      return [];
    }
  }

  private async searchKnowledge(query: string, messageId: string): Promise<KnowledgeSearchResult> {
    try {
      return await this.dependencies.knowledgeSearcher.search(
        query,
        this.dependencies.config.KNOWLEDGE_TOP_K,
      );
    } catch (error) {
      this.dependencies.logger.warn(
        { err: error, messageId },
        '知识库检索失败，本轮按无可靠资料继续',
      );
      return { query, chunks: [], hasHighRelevance: false };
    }
  }

  private async rememberFromInput(input: ProcessUserTextInput, text: string): Promise<void> {
    const config = this.dependencies.config;
    if (!config.STUDENT_MEMORY_ENABLED || !this.dependencies.memoryStore) return;
    const chatKey = buildChatKey(input.userId, input.groupId);
    for (const note of extractMemoryNotes(text, input.sourceType)) {
      await this.dependencies.memoryStore.remember({
        chatKey,
        userId: input.userId,
        groupId: input.groupId,
        kind: note.kind,
        content: note.content,
        sourceType: input.sourceType,
      });
    }
  }

  private async persistLearningState(
    input: ProcessUserTextInput,
    chatKey: string,
    text: string,
    lessonHint: LessonHint | undefined,
    messageTime: Date,
  ): Promise<LearningState | undefined> {
    const config = this.dependencies.config;
    const store = this.dependencies.learningStateStore;
    if (
      !naturalTurnAllowed(config, input, this.dependencies.configuredGroup) ||
      !config.LEARNING_STATE_ENABLED ||
      !store
    )
      return undefined;
    try {
      const previous = await store.load(chatKey);
      const { state, cleared } = advanceLearningState(previous, text, lessonHint, messageTime);
      if (cleared) {
        await store.clear(chatKey);
        return undefined;
      }
      if (state) {
        await store.save(chatKey, input.userId, input.groupId, state);
        return state;
      }
    } catch (error) {
      this.dependencies.logger.warn({ err: error, messageId: input.messageId }, '练习状态更新失败');
    }
    return undefined;
  }

  /** 把一条消息如实记成"发送结果未知、需人工核实"。写不进去也不影响"不再发"这个结论。 */
  private async markDeliveryUnknown(input: ProcessUserTextInput, note: string): Promise<void> {
    try {
      await this.dependencies.messageRepository.fail(
        input.messageId,
        'DELIVERY_UNKNOWN',
        note,
        false,
        { kind: 'delivery_uncertain', retryable: false, needsHuman: true },
      );
    } catch (repositoryError) {
      this.dependencies.logger.error(
        { err: repositoryError, messageId: input.messageId },
        '写入发送结果未知状态失败',
      );
    }
  }

  private async replyAndComplete(
    input: ProcessUserTextInput,
    reply: string,
    knowledgeChunkIds: string[],
    options: {
      status: 'COMPLETED' | 'HANDOFF' | 'BLOCKED';
      handoffReason?: HandoffReason;
    },
  ): Promise<ProcessUserTextOutput> {
    if (input.allowSilence && !input.ambientApproved) return this.remainQuiet(input);
    const replyPolicy = enforceStudentFacingReplyPolicy(reply);
    const safeReply = replyPolicy.text;
    const effectiveStatus = replyPolicy.replaced ? 'HANDOFF' : options.status;
    const effectiveHandoffReason = replyPolicy.replaced
      ? 'sensitive_administrative'
      : options.handoffReason;
    if (replyPolicy.replaced) {
      this.dependencies.logger.warn(
        { messageId: input.messageId },
        '学生出站回复触发敏感行政词保护，已替换为中性转助教提示',
      );
    }
    let outboundMessageId: string | undefined;
    try {
      outboundMessageId = await this.dependencies.replyService.reply({
        text: safeReply,
        userId: input.userId,
        groupId: input.groupId,
        messageId: input.messageId,
        speechRequest: effectiveStatus === 'COMPLETED' ? input.speechRequest : undefined,
        delivery: effectiveStatus === 'COMPLETED' ? input.delivery : 'text',
        // 发送前把"这条回复本该记成什么"交给台账：补记时照此还原，转人工不会变成普通回复。
        intent: {
          status: effectiveStatus,
          handoffReason: effectiveHandoffReason,
          replyText: safeReply,
          knowledgeChunkIds,
        },
      });
    } catch (error) {
      if (error instanceof DeliverySuppressedError) {
        // 这条消息上一次发送结果未知（可能已经送达），重投时绝不能发第二遍，
        // 也不能补降级提示。记录为"结果未知、需人工核实"，然后安静结束。
        this.dependencies.logger.warn(
          { messageId: input.messageId, previous: error.previous },
          '该消息上一次发送结果未知，已阻止重发，标记为待人工核实',
        );
        await this.markDeliveryUnknown(
          input,
          '上一次发送结果未知，重投时已阻止重发，请核实学生是否收到',
        );
        return { status: 'failed', reply: '', knowledgeChunkIds: [] };
      }
      if (isMaybeDelivered(error)) {
        // 网关可能已经发出去了。宁可少发一条，也不补发造成重复。
        // 记录同样不能写成"已完成"：没人知道学生收到没有，如实标成"结果未知、需人工核实"。
        this.dependencies.logger.warn(
          { err: error, messageId: input.messageId },
          '回复发送结果未知，不再补发，标记为待人工核实',
        );
        await this.markDeliveryUnknown(
          input,
          '发送结果未知：请求已发出但未收到确认，需人工核实学生是否收到，不要重发',
        );
        return { status: 'failed', reply: '', knowledgeChunkIds: [] };
      } else {
        // 确定没送出去：交给外层记失败，并补一条降级提示（此时补发不会重复）。
        throw new ReplyDispatchError(error, false);
      }
    }
    try {
      await this.dependencies.messageRepository.complete(input.messageId, {
        replyText: safeReply,
        knowledgeChunkIds,
        outboundMessageId,
        handedOff: effectiveStatus === 'HANDOFF',
        handoffReason: effectiveHandoffReason,
        status: effectiveStatus,
      });
    } catch (error) {
      // 已经到了学生手机上，记账失败只影响统计，不能再发第二条。
      // 发送结果已写进投递台账，由核对任务补记为"已完成"。
      this.dependencies.logger.error(
        { err: error, messageId: input.messageId },
        '回复已送达但写入完成状态失败，不再补发，等待按投递台账补记',
      );
    }
    return {
      status:
        effectiveStatus === 'HANDOFF'
          ? 'handed_off'
          : effectiveStatus === 'BLOCKED'
            ? 'blocked'
            : 'replied',
      reply: safeReply,
      outboundMessageId,
      knowledgeChunkIds,
      handoffReason: effectiveHandoffReason,
    };
  }

  public async process(input: ProcessUserTextInput): Promise<ProcessUserTextOutput> {
    input = {
      ...input,
      speechRequest: undefined,
      delivery: 'text',
      textOnly: false,
      ambientApproved: false,
      allowSilence: Boolean(
        input.allowSilence && input.groupId && input.sourceType === 'group_voice',
      ),
    };
    const config = this.dependencies.config;
    const natural = naturalTurnAllowed(config, input, this.dependencies.configuredGroup);
    const text = sanitizeStudentText(input.text, config.MAX_INPUT_LENGTH);
    if (input.mentionedMembers?.length) {
      this.dependencies.logger.info(
        { messageId: input.messageId, mentioned: input.mentionedMembers },
        '群消息解析到被 @ 的成员',
      );
    }
    const chatKey = buildChatKey(input.userId, input.groupId);
    const messageTime = input.messageTime ?? new Date();

    await this.dependencies.messageRepository.start({
      messageId: input.messageId,
      userId: input.userId,
      groupId: input.groupId,
      chatKey,
      sourceType: input.sourceType,
      originalText: input.sourceType.endsWith('_text') ? (input.originalText ?? text) : undefined,
      transcriptText: input.sourceType.endsWith('_voice') ? text : undefined,
      messageTime,
    });

    try {
      if (!text) {
        return await this.replyAndComplete(input, '请发送你想问的文字内容。', [], {
          status: 'BLOCKED',
        });
      }

      try {
        await this.dependencies.socialContextService?.recordIncoming({
          userId: input.userId,
          groupId: input.groupId,
          chatKey,
          sourceType: input.sourceType,
          text,
          messageTime,
          mentionedMembers: input.mentionedMembers,
        });
      } catch (error) {
        this.dependencies.logger.warn(
          { err: error, messageId: input.messageId },
          '记录人物关系失败（不影响回复）',
        );
      }

      const contentRule = evaluateContentRules(text);
      if (contentRule.action === 'block') {
        return await this.replyAndComplete(input, contentRule.reply ?? '这项请求无法处理。', [], {
          status: 'BLOCKED',
        });
      }

      const hardReason = natural ? detectHardHandoff(text) : detectHandoffReason(text);
      const mixedLearning = Boolean(hardReason && natural && hasLearningPart(text));
      if (hardReason && !mixedLearning) {
        const reason: HandoffReason = hardReason;
        return await this.replyAndComplete(input, getHandoffReply(reason, text), [], {
          status: 'HANDOFF',
          handoffReason: reason,
        });
      }

      const speechAvailable = config.TTS_ENABLED && this.dependencies.replyService.speechAvailable;

      const groupLevel = input.groupId
        ? await this.dependencies.groupLevelService?.getLevel(input.groupId)
        : undefined;
      const allowedLevels =
        this.dependencies.groupLevelService?.allowedLevels(groupLevel) ?? new Set(LEVEL_ORDER);
      const explicitLevel = text.match(/\bM([1-5])\b/i)?.[0]?.toUpperCase() as
        GroupLevel | undefined;
      const levelProfile = natural
        ? buildLevelProfile({
            groupLevel,
            selfReport: detectSelfReportedLevel(text),
            assessments: await this.loadRecentAssessments(chatKey),
          })
        : buildLevelProfile({ groupLevel });
      const preferredLevel = levelProfile.target ?? groupLevel ?? 'M1';
      const matchedLessons =
        this.dependencies.lessonAliases?.findMatches(text, preferredLevel) ?? [];
      const lessonHint: LessonHint | undefined = matchedLessons[0]
        ? {
            level: matchedLessons[0].level as GroupLevel,
            lesson: matchedLessons[0].lesson,
          }
        : undefined;
      const requestedLevel = explicitLevel ?? lessonHint?.level;
      const outOfLevel =
        natural && groupLevel && requestedLevel && !allowedLevels.has(requestedLevel)
          ? { requested: requestedLevel, ceiling: groupLevel }
          : undefined;

      const historySince = new Date(messageTime.getTime() - config.CONTEXT_TTL_MINUTES * 60_000);
      const history = await this.dependencies.conversationService.getRecentTurns(
        chatKey,
        config.CONTEXT_MAX_TURNS,
        historySince,
      );
      const operationsContext = this.dependencies.operationsContext?.(input.userId, input.groupId);
      const speechCommand = parseSpeechModeCommand(text);
      if (speechCommand !== undefined && this.dependencies.speechPreferences) {
        try {
          await this.dependencies.speechPreferences.set(input.userId, input.groupId, speechCommand);
        } catch (error) {
          this.dependencies.logger.warn(
            { err: error, messageId: input.messageId },
            '语音偏好保存失败，本轮按临时设置处理',
          );
        }
      }
      const speechPreference = speechAvailable
        ? await this.dependencies.speechPreferences
            ?.mode(input.userId, input.groupId)
            .catch(() => undefined)
        : undefined;
      if (speechAvailable) {
        const plan = automaticSpeechPlan(text, input.quotedText, history, input.sourceType);
        input.speechRequest = plan.request;
        input.delivery = plan.mode;
        input.textOnly = plan.textOnly;
        if (speechPreference === 'off') {
          input.textOnly = true;
          input.speechRequest = undefined;
          input.delivery = 'text';
        }
        if (input.atAll) {
          input.speechRequest = undefined;
          input.delivery = 'text';
          input.textOnly = true;
        }
      }

      let groupContext: GroupContextEntry[] | undefined;
      if (input.groupId && this.dependencies.groupContextService) {
        groupContext = await this.dependencies.groupContextService.getRecent(input.groupId, 10);
        groupContext = groupContext.filter(
          (entry) =>
            Date.now() - entry.messageTime.getTime() < (input.allowSilence ? 600_000 : 3_600_000),
        );
      }

      let personHints: string[] = [];
      if (this.dependencies.socialContextService && !input.allowSilence) {
        try {
          personHints = await this.dependencies.socialContextService.buildHints(
            {
              userId: input.userId,
              groupId: input.groupId,
              chatKey,
              sourceType: input.sourceType,
              text,
              messageTime,
              mentionedMembers: input.mentionedMembers,
            },
            history,
          );
        } catch (error) {
          this.dependencies.logger.warn(
            { err: error, messageId: input.messageId },
            '构建人物关系提示失败（不影响回复）',
          );
        }
      }

      const turnKinds = natural ? detectTurnKinds(text, { hasHistory: history.length > 0 }) : [];
      const turnHints = turnHintsFor(turnKinds);
      if (speechCommand !== undefined) {
        turnHints.push(
          speechCommand
            ? '学生刚开启了语音回复，已经生效。自然应一声即可，不要说“我记住了”或复述设置流程。'
            : '学生刚关闭了语音回复，已经生效。自然应一声即可，不要解释设置流程。',
        );
      }

      const wordQuestion = isWordQuestion(text);
      const mayBeCourseRequest =
        !input.sourceType.endsWith('_voice') ||
        (!input.voicePractice?.feedbackRequested &&
          SPOKEN_COURSE_TARGET.test(text) &&
          SPOKEN_COURSE_ASK.test(text));
      const courseReferenced =
        mayBeCourseRequest &&
        isCourseSpecificQuestion(text, this.dependencies.lessonAliases, preferredLevel) &&
        !wordQuestion;

      const searchQuery =
        matchedLessons.length > 0 && this.dependencies.lessonAliases
          ? this.dependencies.lessonAliases.expandQuery(text, preferredLevel)
          : text;
      let knowledge = await this.searchKnowledge(searchQuery, input.messageId);

      if (
        (!knowledge.hasHighRelevance || knowledge.chunks.length === 0) &&
        history.length > 0 &&
        isContextDependentFollowUp(text)
      ) {
        knowledge = await this.searchKnowledge(
          this.dependencies.lessonAliases?.expandQuery(
            buildContextualKnowledgeQuery(text, history),
            preferredLevel,
          ) ?? buildContextualKnowledgeQuery(text, history),
          input.messageId,
        );
        this.dependencies.logger.debug(
          { messageId: input.messageId, historyTurns: history.length },
          '使用同一会话的最近问题补充知识库检索',
        );
      }

      if (groupLevel && knowledge.chunks.length > 0) {
        const filtered = knowledge.chunks.filter((chunk) =>
          allowedLevels.has(chunk.metadata.level),
        );
        knowledge = {
          chunks: filtered,
          hasHighRelevance: knowledge.hasHighRelevance && filtered.length > 0,
          query: knowledge.query,
        };
      }

      let pronunciationInfo: PronunciationInfo | undefined;
      if (config.PRONUNCIATION_ENABLED && this.dependencies.pronunciationProvider) {
        if (isWordLevelPronunciationQuestion(text)) {
          const word = extractEnglishWord(text);
          if (word) {
            try {
              pronunciationInfo = await this.dependencies.pronunciationProvider.lookup(word);
            } catch (error) {
              this.dependencies.logger.warn(
                { err: error, messageId: input.messageId },
                '词典音标查询失败，按无音标信息处理',
              );
            }
          }
        }
      }

      const memoryNotes = input.allowSilence ? [] : await this.loadMemoryNotes(chatKey);
      if (
        !input.allowSilence &&
        config.STUDENT_MEMORY_ENABLED &&
        this.dependencies.personalRecall
      ) {
        try {
          const archive = await this.dependencies.personalRecall.recall({
            userId: input.userId,
            groupId: input.groupId,
            text,
            before: messageTime,
          });
          if (archive.length) memoryNotes.push(...archive.map((row) => '[可追溯档案] ' + row));
        } catch {
          this.dependencies.logger.warn(
            { messageId: input.messageId },
            '个人历史检索未完成，本轮继续回复',
          );
        }
      }
      let modelHistory = history;
      const contextWindow = config.LLM_CONTEXT_WINDOW_TOKENS;
      if (
        !input.allowSilence &&
        contextWindow > 65_536 &&
        this.dependencies.conversationService.getContextTurns
      ) {
        try {
          modelHistory = await this.dependencies.conversationService.getContextTurns(
            chatKey,
            messageTime,
            Math.min(contextWindow - 32_768, config.LLM_HISTORY_MAX_TOKENS),
          );
        } catch {
          this.dependencies.logger.warn(
            { messageId: input.messageId },
            '长上下文加载未完成，本轮使用近期对话',
          );
        }
      }

      const currentLearningState =
        natural && config.LEARNING_STATE_ENABLED && this.dependencies.learningStateStore
          ? await this.dependencies.learningStateStore.load(chatKey).catch(() => undefined)
          : undefined;
      const advanced =
        natural && config.LEARNING_STATE_ENABLED
          ? advanceLearningState(currentLearningState, text, lessonHint, messageTime)
          : undefined;
      const statePreview: LearningState | undefined = advanced?.cleared
        ? undefined
        : (advanced?.state ?? currentLearningState);

      const fallbackAnswer =
        !knowledge.hasHighRelevance && (isPronunciationQuestion(text) || wordQuestion);
      const mustHandOff =
        !input.voicePractice &&
        !fallbackAnswer &&
        !knowledge.hasHighRelevance &&
        !outOfLevel &&
        !mixedLearning &&
        !isConversationalTurn(turnKinds) &&
        (!config.ALLOW_GENERAL_CHAT || courseReferenced);
      if (mustHandOff) {
        const reason: HandoffReason =
          courseReferenced && isPronunciationQuestion(text)
            ? 'pronunciation_material_missing'
            : 'knowledge_not_found';
        return await this.replyAndComplete(input, getHandoffReply(reason, text), [], {
          status: 'HANDOFF',
          handoffReason: reason,
        });
      }

      const llmInput: LlmInput = {
        purpose: input.groupId ? 'chat.group' : 'chat.private',
        operationsContext,
        studentQuestion: text,
        attentionOnly: input.attentionOnly,
        voicePractice: input.voicePractice,
        speechReplyRequested: Boolean(input.speechRequest),
        deliveryControl: this.deliveryControl(input, speechAvailable),
        sourceType: input.sourceType,
        knowledgeChunks: knowledge.chunks,
        hasHighRelevance: knowledge.hasHighRelevance,
        conversationHistory: modelHistory,
        memoryNotes,
        generalChatAllowed:
          fallbackAnswer ||
          (!courseReferenced && (config.ALLOW_GENERAL_CHAT || isConversationalTurn(turnKinds))),
        searchFallback: fallbackAnswer,
        pronunciationInfo,
        studentDisplayName: input.studentDisplayName,
        botName: config.BOT_NAME,
        groupContext,
        quotedText: input.quotedText,
        mentionedMembers: input.mentionedMembers,
        mentionHint: buildMentionHint(input.mentionedMembers, text),
        personHints,
        faceNames: input.faceNames,
        atAll: input.atAll,
        imageCount: input.imageCount,
        specialCards: input.specialCards,
        imageDescription: input.imageDescription,
        courseReferenced,
        turnHints,
        learningState: renderLearningState(statePreview, messageTime),
        levelProfile: natural ? describeLevelProfile(levelProfile) : undefined,
        voiceEvidence: input.voiceEvidence,
        retrievalAllowed: natural && config.ON_DEMAND_RETRIEVAL_ENABLED,
        noOfficialJudgement: natural && isFormalJudgementTopic(text),
        correctionRequested: needsCorrectionContract(text),
        outOfLevel,
        mediaUnavailable: Boolean(input.imageCount && !input.imageDescription),
      };

      const pipelineResult = await this.pipeline.generate({
        llmInput,
        retrievalContext: { preferredLevel: levelProfile.target, allowedLevels },
        correctionRequested: needsCorrectionContract(text),
      });
      const llmOutput = pipelineResult.output;

      if (!this.acceptAmbientReply(input, llmOutput.shouldReply))
        return await this.remainQuiet(input);

      const knowledgeChunkIds = pipelineResult.knowledgeChunks.map((chunk) => chunk.id);

      if (llmOutput.needsHumanHandoff || !llmOutput.text.trim()) {
        const reason: HandoffReason = llmOutput.handoffReason ?? 'knowledge_not_found';
        const fallback = llmOutput.text.trim() ? undefined : fallbackUtilityReply(text);
        const reply = fallback ?? getHandoffReply(reason, text);
        const result = await this.replyAndComplete(input, reply, knowledgeChunkIds, {
          status: fallback ? 'COMPLETED' : 'HANDOFF',
          handoffReason: fallback ? undefined : reason,
        });
        if (result.status === 'replied') {
          await this.saveTurn(input, chatKey, text, result.reply, messageTime);
          await this.persistLearningState(input, chatKey, text, lessonHint, messageTime);
        }
        return result;
      }

      this.applyDelivery(input, llmOutput.delivery);
      let reply = llmOutput.text.trim();
      if (mixedLearning && hardReason) {
        reply = `${reply}\n\n${getHandoffReply(hardReason, text)}`;
      }
      const result = await this.replyAndComplete(input, reply, knowledgeChunkIds, {
        status: mixedLearning ? 'HANDOFF' : 'COMPLETED',
        handoffReason: mixedLearning ? hardReason : undefined,
      });
      if (result.status === 'replied' || (mixedLearning && result.reply)) {
        await this.saveTurn(input, chatKey, text, result.reply, messageTime);
        await this.persistLearningState(input, chatKey, text, lessonHint, messageTime);
      }
      return result;
    } catch (error) {
      const detail = errorMessage(error);
      this.dependencies.logger.error(
        { err: error, messageId: input.messageId, sourceType: input.sourceType },
        '统一文字处理失败，转人工记录',
      );
      try {
        await this.dependencies.messageRepository.fail(
          input.messageId,
          'LLM_OR_PROCESSING_FAILURE',
          detail,
          !input.allowSilence,
          failureRecord(error),
        );
      } catch (repositoryError) {
        this.dependencies.logger.error(
          { err: repositoryError, messageId: input.messageId },
          '写入失败状态时发生错误',
        );
      }

      if (input.allowSilence) return { status: 'failed', reply: '', knowledgeChunkIds: [] };
      // 结果未知时不能补发（会重复）；确定没送出去的才继续走下面的降级提示。
      if (error instanceof ReplyDispatchError && error.uncertain)
        return { status: 'failed', reply: '', knowledgeChunkIds: [] };
      let outboundMessageId: string | undefined;
      try {
        outboundMessageId = await this.dependencies.replyService.reply({
          text: getHandoffReply('llm_failure'),
          userId: input.userId,
          groupId: input.groupId,
          messageId: input.messageId,
          intent: {
            status: 'HANDOFF',
            handoffReason: 'llm_failure',
            replyText: getHandoffReply('llm_failure'),
            knowledgeChunkIds: [],
          },
        });
      } catch (replyError) {
        this.dependencies.logger.error(
          { err: replyError, messageId: input.messageId },
          '发送失败降级提示时发生错误',
        );
      }
      return {
        status: 'failed',
        reply: getHandoffReply('llm_failure'),
        outboundMessageId,
        knowledgeChunkIds: [],
        handoffReason: 'llm_failure',
      };
    }
  }

  private async saveTurn(
    input: ProcessUserTextInput,
    chatKey: string,
    text: string,
    reply: string,
    messageTime: Date,
  ): Promise<void> {
    try {
      await this.dependencies.conversationService.addTurn({
        chatKey,
        userId: input.userId,
        groupId: input.groupId,
        userText: text,
        assistantText: reply,
        sourceType: input.sourceType,
        messageTime,
      });
      await this.rememberFromInput(input, text);
    } catch (error) {
      this.dependencies.logger.warn({ err: error, messageId: input.messageId }, '写入对话历史失败');
    }
  }
}

export async function processUserText(
  service: ProcessUserTextService,
  input: ProcessUserTextInput,
): Promise<ProcessUserTextOutput> {
  return service.process(input);
}
