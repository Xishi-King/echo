import type {
  OneBotHttpApi,
  OneBotGroupMemberInfo,
  OneBotMessageSegment,
  OneBotRecordInfo,
  OneBotReferencedMessage,
  OneBotSentMessage,
} from '../../src/onebot/types.js';
import type { VoiceAssessmentService } from '../../src/assessment/voice-assessment-service.js';
import { CapturingMessageSender, type MessageSender } from '../../src/onebot/message-sender.js';
import { loadConfig } from '../../src/config/env.js';
import { InMemoryConversationService } from '../../src/conversation/conversation-service.js';
import {
  InMemoryGroupContextService,
  type GroupContextService,
} from '../../src/conversation/group-context-service.js';
import {
  InMemoryMessageRepository,
  type MessageRepository,
} from '../../src/database/message-repository.js';
import type { DeliveryLedger } from '../../src/services/delivery-ledger.js';
import { TextMessageHandler } from '../../src/handlers/text-message-handler.js';
import { UnsupportedMessageHandler } from '../../src/handlers/unsupported-message-handler.js';
import { VoiceMessageHandler } from '../../src/handlers/voice-message-handler.js';
import type { AudioPreprocessor } from '../../src/audio/audio-preprocessor.js';
import type { AsrProvider } from '../../src/asr/asr-provider.js';
import type {
  KnowledgeChunk,
  KnowledgeLessonSummary,
  KnowledgeSearcher,
  KnowledgeSearchResult,
} from '../../src/knowledge/types.js';
import { LessonAliasIndex } from '../../src/knowledge/lesson-aliases.js';
import type { LlmInput, LlmProvider } from '../../src/llm/llm-provider.js';
import { MockLlmProvider } from '../../src/llm/mock-llm-provider.js';
import { createLogger } from '../../src/logging/logger.js';
import type { ClassOpsCoordinator } from '../../src/class-ops/service.js';
import { GroupLevelService } from '../../src/members/group-level-service.js';
import {
  InMemoryMemberProfileStore,
  MemberProfileService,
} from '../../src/members/member-profile-service.js';
import { InMemoryStudentMemory, type StudentMemoryStore } from '../../src/memory/student-memory.js';
import { InMemoryLearningStateStore, type LearningStateStore } from '../../src/learning/state.js';
import { OnDemandRetrieval } from '../../src/services/on-demand-retrieval.js';
import { SpeechPreferences } from '../../src/speech/speech-preferences.js';
import type { VisionProvider } from '../../src/vision/vision-provider.js';
import { MockPronunciation, type PronunciationProvider } from '../../src/search/pronunciation.js';
import { InMemoryMessageDeduplicator } from '../../src/router/message-deduplicator.js';
import { MessageRouter } from '../../src/router/message-router.js';
import { TriggerChecker } from '../../src/router/trigger-checker.js';
import { RateLimiter } from '../../src/safety/rate-limiter.js';
import { ProcessUserTextService } from '../../src/services/process-user-text.js';
import { ReplyService } from '../../src/services/reply-service.js';
import type { SpeechRenderer } from '../../src/speech/speech-renderer.js';
import type { GroupParticipationCoordinator } from '../../src/conversation/group-participation-service.js';
import type { FollowUpJudge } from '../../src/conversation/follow-up-judge.js';

export const defaultKnowledgeChunk: KnowledgeChunk = {
  id: 'M1-procrastination-1',
  content:
    'Procrastination means delaying something that you need to do, often because it feels difficult or unpleasant.',
  metadata: {
    level: 'M1',
    lesson: 'Procrastination',
    section: 'paragraph-1',
    type: 'text',
    version: 1,
    active: true,
    tags: ['procrastination', 'delaying', 'M1'],
    sourceKind: 'curated',
    priority: 1,
    audience: 'student',
    answerMode: 'quote',
    sourcePath: 'knowledge/M1/example-procrastination.md',
  },
  score: 1,
};

export const richVocabularyChunk: KnowledgeChunk = {
  id: 'M1-vocabulary-procrastination',
  content: [
    'Meaning: 推迟、拖延',
    '中文意思：拖延；拖延行为。',
    'Definition: Procrastination means delaying something you need to do.',
    '美式音标：/proʊˌkræs.təˈneɪ.ʃən/',
    '重音：-na-',
    '词性：noun',
    '相关动词：procrastinate',
    '相关动词意思：拖延（做某事）',
    '例句：I kept procrastinating on my English homework',
    '中文翻译：我一直在拖延英语作业。',
    '用法：procrastinate on something，表示拖延做某事。',
    '表达：put something off',
    '课程表达：stop putting it off',
    '原因：当任务让人觉得困难、不愉快时，人容易拖延。',
    '口语题目：Describe one task you often put off。',
  ].join('\n'),
  metadata: {
    level: 'M1',
    lesson: '第1课',
    section: 'vocabulary',
    type: 'vocabulary',
    version: 1,
    active: true,
    tags: ['procrastination', '拖延', 'M1', '第1课'],
    sourceKind: 'curated',
    priority: 1,
    audience: 'student',
    answerMode: 'quote',
    sourcePath: 'knowledge/M1/vocabulary/procrastination.md',
  },
  score: 1,
};

export class StaticKnowledgeSearcher implements KnowledgeSearcher {
  public constructor(
    private readonly result: KnowledgeSearchResult = {
      chunks: [defaultKnowledgeChunk],
      hasHighRelevance: true,
      query: '',
    },
  ) {}

  public async search(query: string): Promise<KnowledgeSearchResult> {
    return { ...this.result, query };
  }

  public async listLessons(): Promise<KnowledgeLessonSummary[]> {
    const lessons = new Map<string, KnowledgeLessonSummary>();
    for (const chunk of this.result.chunks) {
      const key = `${chunk.metadata.level}\u0000${chunk.metadata.lesson}`;
      const current = lessons.get(key) ?? {
        level: chunk.metadata.level,
        lesson: chunk.metadata.lesson,
        types: [],
        sections: [],
        tags: [],
      };
      current.types = [...new Set([...current.types, chunk.metadata.type])];
      current.sections = [...new Set([...current.sections, chunk.metadata.section])];
      current.tags = [...new Set([...current.tags, ...chunk.metadata.tags])];
      lessons.set(key, current);
    }
    return [...lessons.values()];
  }
}

export class FakeOneBotApi implements OneBotHttpApi {
  public readonly referencedMessages = new Map<string, OneBotReferencedMessage>();
  public readonly groupMembers = new Map<string, OneBotGroupMemberInfo[]>();
  public readonly strangerNicknames = new Map<string, string>();
  public readonly groupNames = new Map<string, string>();

  public async sendPrivateMessage(
    _userId: string,
    _message: OneBotMessageSegment[],
  ): Promise<OneBotSentMessage> {
    return { messageId: 'private-output' };
  }

  public async sendGroupMessage(
    _groupId: string,
    _message: OneBotMessageSegment[],
  ): Promise<OneBotSentMessage> {
    return { messageId: 'group-output' };
  }

  public async getRecord(_file: string): Promise<OneBotRecordInfo> {
    return { file: 'mock.wav' };
  }

  public async getImage(_file: string): Promise<OneBotRecordInfo> {
    return { file: 'mock-image.jpg', url: undefined };
  }

  public async getMessage(messageId: string): Promise<OneBotReferencedMessage> {
    return this.referencedMessages.get(messageId) ?? {};
  }

  public async getGroupMemberList(groupId: string): Promise<OneBotGroupMemberInfo[]> {
    return this.groupMembers.get(groupId) ?? [];
  }

  public async getStrangerInfo(userId: string): Promise<{ userId: string; nickname?: string }> {
    return { userId, nickname: this.strangerNicknames.get(userId) };
  }

  public async getGroupInfo(groupId: string): Promise<{ groupId: string; name?: string }> {
    return { groupId, name: this.groupNames.get(groupId) };
  }
}

export interface TestHarnessOptions {
  groupParticipation?: GroupParticipationCoordinator;
  speechRenderer?: SpeechRenderer;
  knowledgeSearcher?: KnowledgeSearcher;
  llmProvider?: TestLlmProvider;
  voiceAssessor?: VoiceAssessmentService;
  visionProvider?: VisionProvider;
  onGroupMemberLeave?: (groupId: string, userId: string) => Promise<void>;
  onBotLeaveGroup?: (groupId: string) => Promise<void>;
  userRateLimit?: number;
  asrProvider?: AsrProvider;
  audioPreprocessor?: AudioPreprocessor;
  memoryStore?: StudentMemoryStore;
  pronunciationProvider?: PronunciationProvider | null;
  memberProfiles?: MemberProfileService;
  groupContextService?: GroupContextService;
  lessonAliases?: LessonAliasIndex;
  groupLevelService?: GroupLevelService;
  groupMembers?: Record<string, OneBotGroupMemberInfo[]>;
  groupNames?: Record<string, string>;
  env?: Record<string, string>;
  naturalTurnFlow?: boolean;
  followUpJudge?: FollowUpJudge;
  classOps?: ClassOpsCoordinator;
  learningStateStore?: LearningStateStore;
  speechPreferences?: SpeechPreferences;
  retrieval?: OnDemandRetrieval;
  /** 故障注入用：替换真正发送消息的实现，harness.sender 仍然记录"本该发什么"。 */
  senderOverride?: MessageSender;
  /** 故障注入用：替换消息记录仓库，例如让"写完成状态"在发送之后才失败。 */
  messageRepository?: MessageRepository;
  /** 投递台账：装上以后同一条消息不会发两遍。 */
  deliveryLedger?: DeliveryLedger;
}

export type TestLlmProvider = LlmProvider & {
  callCount: number;
  inputs: LlmInput[];
};

export function createTextTestHarness(options: TestHarnessOptions = {}) {
  const config = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    BOT_QQ: '999',
    RATE_LIMIT_USER_PER_MINUTE: String(options.userRateLimit ?? 100),
    RATE_LIMIT_GROUP_PER_MINUTE: '100',
    ...options.env,
  });
  const logger = createLogger(config);
  const sender = new CapturingMessageSender();
  const replyService = new ReplyService(
    options.senderOverride ?? sender,
    options.speechRenderer,
    undefined,
    options.deliveryLedger,
  );
  const repository = new InMemoryMessageRepository();
  const conversation = new InMemoryConversationService();
  const llm = options.llmProvider ?? new MockLlmProvider('Mock course reply');
  const studentMemory = options.memoryStore ?? new InMemoryStudentMemory();
  const api = new FakeOneBotApi();
  if (options.groupMembers) {
    for (const [groupId, members] of Object.entries(options.groupMembers)) {
      api.groupMembers.set(groupId, members);
    }
  }
  if (options.groupNames) {
    for (const [groupId, name] of Object.entries(options.groupNames)) {
      api.groupNames.set(groupId, name);
    }
  }
  const groupContextService = options.groupContextService ?? new InMemoryGroupContextService();
  const groupLevelService = options.groupLevelService ?? new GroupLevelService(api, 60_000, logger);
  const knowledgeSearcher = options.knowledgeSearcher ?? new StaticKnowledgeSearcher();
  const pronunciationProvider =
    options.pronunciationProvider === null
      ? undefined
      : (options.pronunciationProvider ?? new MockPronunciation());
  const learningStateStore = options.learningStateStore ?? new InMemoryLearningStateStore();
  const speechPreferences = options.speechPreferences ?? new SpeechPreferences(studentMemory);
  const retrieval =
    options.retrieval ??
    new OnDemandRetrieval({
      knowledgeSearcher,
      pronunciationProvider,
      logger,
    });
  const processor = new ProcessUserTextService({
    config,
    knowledgeSearcher,
    conversationService: conversation,
    messageRepository: options.messageRepository ?? repository,
    llmProvider: llm,
    replyService,
    memoryStore: studentMemory,
    pronunciationProvider,
    groupContextService,
    lessonAliases: options.lessonAliases ?? new LessonAliasIndex([]),
    groupLevelService,
    logger,
    learningStateStore,
    speechPreferences,
    retrieval,
  });
  const memberProfiles =
    options.memberProfiles ??
    new MemberProfileService({
      api,
      store: new InMemoryMemberProfileStore(),
      ttlMinutes: 60,
      botAliases: ['老师', '助教', '机器人', '小助手'],
      logger,
    });
  const triggerChecker = new TriggerChecker(api, config.BOT_QQ, logger, config.GROUP_REPLY_AT_ALL);
  const voiceHandler =
    options.asrProvider && options.audioPreprocessor
      ? new VoiceMessageHandler({
          audioPreprocessor: options.audioPreprocessor,
          asrProvider: options.asrProvider,
          processor,
          replyService,
          messageRepository: repository,
          memberProfiles,
          groupContextService,
          voiceAssessor: options.voiceAssessor,
          conversationService: conversation,
          studentMemory,
          ignoreOtherPeople: config.GROUP_VOICE_IGNORE_OTHER_PEOPLE,
          logger,
        })
      : undefined;
  const router = new MessageRouter({
    classOps: options.classOps,
    groupParticipation: options.groupParticipation,
    triggerChecker,
    deduplicator: new InMemoryMessageDeduplicator(60_000),
    rateLimiter: new RateLimiter(
      config.RATE_LIMIT_USER_PER_MINUTE,
      config.RATE_LIMIT_GROUP_PER_MINUTE,
    ),
    groupContextService,
    groupTextReplyWithoutAt: config.GROUP_TEXT_REPLY_WITHOUT_AT,
    groupFollowUpMs: options.naturalTurnFlow ? config.GROUP_FOLLOW_UP_MS : 0,
    followUpJudge:
      options.followUpJudge ??
      (options.naturalTurnFlow
        ? {
            judge: async () => ({ addressed: true, ending: false, reason: 'follow_up' as const }),
          }
        : undefined),
    onGroupMemberLeave: options.onGroupMemberLeave,
    onBotLeaveGroup: options.onBotLeaveGroup,
    visionEnabled: config.VISION_ENABLED,
    textHandler: new TextMessageHandler(processor, {
      messageRepository: repository,
      burstQuietMs: options.naturalTurnFlow ? config.CHAT_BURST_QUIET_MS : 0,
      burstMaxWaitMs: config.CHAT_BURST_MAX_WAIT_MS,
      maxInputLength: config.MAX_INPUT_LENGTH,
      memberProfiles,
      groupContextService,
      api,
      visionProvider: options.visionProvider,
      logger,
    }),
    voiceHandler,
    unsupportedHandler: new UnsupportedMessageHandler(replyService),
    replyService,
    allowGroupVoiceAlways: config.ALLOW_GROUP_VOICE_ALWAYS,
    logger,
  });

  return {
    config,
    logger,
    sender,
    repository,
    conversation,
    llm,
    processor,
    api,
    router,
    voiceHandler,
    memberProfiles,
    groupContextService,
    learningStateStore,
    speechPreferences,
  };
}
