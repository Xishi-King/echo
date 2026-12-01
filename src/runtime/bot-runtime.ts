import { pathToFileURL } from 'node:url';
import type { FastifyBaseLogger } from 'fastify';

import { LlmVoiceAssessor } from '../assessment/llm-voice-assessor.js';
import { MockVoiceAssessor } from '../assessment/mock-voice-assessor.js';
import { VoiceAssessmentService } from '../assessment/voice-assessment-service.js';
import { AudioDownloader } from '../audio/audio-downloader.js';
import {
  MockAudioPreprocessor,
  OneBotAudioPreprocessor,
  type AudioPreprocessor,
} from '../audio/audio-preprocessor.js';
import { FfmpegConverter } from '../audio/ffmpeg-converter.js';
import type { AsrProvider } from '../asr/asr-provider.js';
import { MimoAsrProvider } from '../asr/mimo-asr-provider.js';
import { MockAsrProvider } from '../asr/mock-asr-provider.js';
import { TencentAsrProvider } from '../asr/tencent-asr-provider.js';
import type { AppConfig } from '../config/env.js';
import { PrismaService } from '../database/prisma-service.js';
import {
  PersistentGroupContextService,
  type GroupContextService,
} from '../conversation/group-context-service.js';
import { TextMessageHandler } from '../handlers/text-message-handler.js';
import { UnsupportedMessageHandler } from '../handlers/unsupported-message-handler.js';
import { VoiceMessageHandler } from '../handlers/voice-message-handler.js';
import { KnowledgeIndex } from '../knowledge/knowledge-index.js';
import { KnowledgeLoader } from '../knowledge/knowledge-loader.js';
import { LocalKnowledgeSearch } from '../knowledge/knowledge-search.js';
import { LessonAliasIndex } from '../knowledge/lesson-aliases.js';
import { loadMilestoneLibraryKnowledge } from '../knowledge/external-library-importer.js';
import type { LlmProvider } from '../llm/llm-provider.js';
import { LocalLlmProvider } from '../llm/local-llm-provider.js';
import { MockLlmProvider } from '../llm/mock-llm-provider.js';
import { OpenAiCompatibleProvider } from '../llm/openai-compatible-provider.js';
import { llmUsageLogger } from '../logging/llm-usage.js';
import { GroupLevelService } from '../members/group-level-service.js';
import {
  MemberProfileService,
  PrismaMemberProfileStore,
} from '../members/member-profile-service.js';
import { PrismaStudentMemory, type StudentMemoryStore } from '../memory/student-memory.js';
import { PrismaPersonalRecall, type PersonalRecall } from '../memory/personal-recall.js';
import { MemoryLearningStateStore } from '../learning/state.js';
import { OnDemandRetrieval } from '../services/on-demand-retrieval.js';
import { SpeechPreferences } from '../speech/speech-preferences.js';
import {
  FreeDictionaryPronunciation,
  MockPronunciation,
  type PronunciationProvider,
} from '../search/pronunciation.js';
import {
  DuckDuckGoWebSearch,
  TavilyWebSearch,
  type WebSearchProvider,
} from '../search/web-search.js';
import {
  PrismaSocialContextService,
  type SocialContextService,
} from '../social/social-context-service.js';
import {
  MockVisionProvider,
  OpenAiCompatibleVisionProvider,
  type VisionProvider,
} from '../vision/vision-provider.js';
import {
  CapturingMessageSender,
  OneBotMessageSender,
  type MessageSender,
} from '../onebot/message-sender.js';
import { OneBotHttpClient } from '../onebot/http-client.js';
import type { OneBotMessageEvent, OneBotMessageSegment } from '../onebot/types.js';
import { MessageRouter, type RouteStatus } from '../router/message-router.js';
import { TriggerChecker } from '../router/trigger-checker.js';
import { OfficialQqClient } from '../qq-official/official-client.js';
import { RateLimiter } from '../safety/rate-limiter.js';
import { ProcessUserTextService } from '../services/process-user-text.js';
import { ReplyService } from '../services/reply-service.js';
import { GroupParticipationService } from '../conversation/group-participation-service.js';
import { LifeGateway, startEchoLife } from './echo-life.js';
import { EchoGroupSurf } from './echo-group-surf.js';
import { dailyInsightsAllowed } from './release-policy.js';
import { SemanticFollowUpJudge } from '../conversation/follow-up-judge.js';
import { MimoTtsProvider } from '../speech/mimo-tts-provider.js';
import { DoubaoTtsProvider } from '../speech/doubao-tts-provider.js';
import { ChloeSpeechRenderer, type SpeechRenderer } from '../speech/speech-renderer.js';
import {
  classManagerIds,
  isClassManager,
  readClassOpsConfig,
  shanghaiDay,
} from '../class-ops/config.js';
import { classStaffAudience } from '../class-ops/delivery-audience.js';
import { ClassOpsStore } from '../class-ops/store.js';
import { ClassOpsService } from '../class-ops/service.js';
import { ClassHandoffWorkflow } from '../class-ops/handoff-workflow.js';
import { sendGroupNoticeWithConfirmation } from '../class-ops/group-send-confirmation.js';
import { LlmOpsInterpreter } from '../class-ops/model.js';
import { TeachingAutomation, readTeachingConfigs } from '../class-ops/teaching-automation.js';
import { getApprovedRoster, rosterFileFor } from '../class-ops/approved-roster.js';
import { filterRoster } from '../class-ops/visibility.js';
import { planWebsiteRoster } from '../class-ops/website-roster.js';
import { TeachingStore } from '../class-ops/teaching-store.js';
import { insightText } from '../class-ops/class-insights.js';
import { renderInsightMatrix } from '../class-ops/insights-render.js';
import { ClassInsightsSchedule } from '../class-ops/insights-schedule.js';
import { ClassEnrollmentService } from '../class-ops/enrollment-service.js';
import { discoverEnrollment } from '../class-ops/enrollment-source.js';
import { enrollmentParser } from '../class-ops/enrollment-input.js';
import path from 'node:path';
import { RuntimeMaintenance, maintenanceReport } from './maintenance.js';
import { DeliveryJournal } from './delivery-journal.js';
import { DeliveryReconciler } from './delivery-reconciler.js';
import { DeliveryLedger } from '../services/delivery-ledger.js';
import {
  DailyShareSchedule,
  dailyShareDispatchPath,
  readDailySharePlan,
} from '../class-ops/daily-share.js';

/**
 * 把运行维护的结果翻译成助教能看懂的话，三类分开：
 * 真正恢复的进「已自动处理」，学生可能没收到回复的进「需人工」，
 * 去重清理这类家务只留在后台，不占助教版面。
 */
function maintenanceNotes(maintenance: RuntimeMaintenance) {
  return maintenanceReport(maintenance.snapshot());
}

export interface BotRuntime {
  oneBotRouter: MessageRouter;
  /**
   * 结课导出前的按班在途等待（由 server 注入管理端）。
   * 失败表示这个班一直有消息在跑，不是“没等过”——调用方必须如实中止。
   */
  waitForClassIdle?: (groupId: string) => Promise<void>;
  debugRouter: MessageRouter;
  debugSender: CapturingMessageSender;
  database: PrismaService;
  api: OneBotHttpClient;
  knowledgeFileCount: number;
  knowledgeChunkCount: number;
  librarySourceCount: number;
  official?: OfficialQqClient;
  groupSurfEnabled?: boolean;
  classOps?: ClassOpsService;
  enrollment?: ClassEnrollmentService;
  teachingAutomation?: TeachingAutomation;
  maintenance?: RuntimeMaintenance;
  close(): Promise<void>;
}

function createLlmProvider(
  config: AppConfig,
  logger?: FastifyBaseLogger,
  purpose = 'chat',
): LlmProvider {
  if (config.LLM_PROVIDER === 'local') return new LocalLlmProvider();
  if (config.LLM_PROVIDER === 'mock') return new MockLlmProvider(config.MOCK_LLM_REPLY);
  return new OpenAiCompatibleProvider({
    reasoningEffort: config.LLM_REASONING_EFFORT,
    thinkingMinTokens: config.LLM_THINKING_MIN_TOKENS,
    structuredMinTokens: config.LLM_STRUCTURED_MIN_TOKENS,
    onUsage: logger ? llmUsageLogger(logger) : undefined,
    purpose,
    baseUrl: config.LLM_BASE_URL,
    apiKey: config.LLM_API_KEY!,
    model: config.LLM_MODEL!,
    botName: config.BOT_NAME,
    timeoutMs: config.LLM_TIMEOUT_MS,
    maxTokens: config.LLM_MAX_TOKENS,
    contextWindowTokens: config.LLM_CONTEXT_WINDOW_TOKENS,
    temperature: config.LLM_TEMPERATURE,
    maxConcurrentCalls: config.LLM_MAX_CONCURRENT_CALLS,
    breakerThreshold: config.LLM_BREAKER_THRESHOLD,
    breakerCooldownMs: config.LLM_BREAKER_COOLDOWN_MS,
    retries: config.EXTERNAL_RETRY_COUNT,
  });
}

function createAsrProvider(config: AppConfig, logger: FastifyBaseLogger): AsrProvider {
  if (config.ASR_PROVIDER === 'mock') return new MockAsrProvider(config.MOCK_ASR_TEXT);
  if (config.ASR_PROVIDER === 'mimo') {
    return new MimoAsrProvider({
      apiKey: config.MIMO_API_KEY!,
      baseUrl: config.MIMO_BASE_URL,
      model: config.MIMO_ASR_MODEL,
      language: config.MIMO_ASR_LANGUAGE,
      timeoutMs: config.MIMO_ASR_TIMEOUT_MS,
      retries: config.EXTERNAL_RETRY_COUNT,
      maxBytes: config.MAX_AUDIO_BYTES,
      onFallback: (reason) =>
        logger.warn({ reason }, 'MiMo V2.6 Pro 未完成语音转写，改用 V2.5 ASR'),
    });
  }
  return new TencentAsrProvider({
    secretId: config.TENCENT_SECRET_ID!,
    secretKey: config.TENCENT_SECRET_KEY!,
    region: config.TENCENT_REGION,
    engineModelType: config.TENCENT_ASR_ENGINE_MODEL_TYPE,
    timeoutMs: config.TENCENT_ASR_TIMEOUT_MS,
    retries: config.EXTERNAL_RETRY_COUNT,
    maxBytes: config.MAX_AUDIO_BYTES,
  });
}

function createPronunciationProvider(config: AppConfig): PronunciationProvider | undefined {
  if (!config.PRONUNCIATION_ENABLED) return undefined;
  if (config.PRONUNCIATION_PROVIDER === 'mock') return new MockPronunciation();
  return new FreeDictionaryPronunciation();
}

function createWebSearchProvider(config: AppConfig): WebSearchProvider | undefined {
  if (!config.WEB_SEARCH_ENABLED) return undefined;
  const useTavily =
    config.WEB_SEARCH_PROVIDER === 'tavily' ||
    (config.WEB_SEARCH_PROVIDER === 'auto' && Boolean(config.WEB_SEARCH_API_KEY));
  if (useTavily) {
    return new TavilyWebSearch({
      apiKey: config.WEB_SEARCH_API_KEY!,
      maxResults: config.WEB_SEARCH_MAX_RESULTS,
      timeoutMs: config.WEB_SEARCH_TIMEOUT_MS,
    });
  }
  return new DuckDuckGoWebSearch({
    maxResults: config.WEB_SEARCH_MAX_RESULTS,
    timeoutMs: config.WEB_SEARCH_TIMEOUT_MS,
  });
}

export function createVisionProvider(
  config: AppConfig,
  logger?: FastifyBaseLogger,
): VisionProvider | undefined {
  if (!config.VISION_ENABLED) return undefined;
  // mock 只适合本地联调；默认不把固定描述当成真的看到了图片。
  if (config.VISION_PROVIDER === 'mock') {
    return config.VISION_ALLOW_MOCK ? new MockVisionProvider() : undefined;
  }
  const reuseDeepSeek = config.VISION_PROVIDER === 'deepseek';
  const apiKey = reuseDeepSeek ? config.LLM_API_KEY : config.VISION_API_KEY;
  const model = reuseDeepSeek ? 'deepseek-flash' : config.VISION_MODEL;
  if (!apiKey || !model) return undefined;
  return new OpenAiCompatibleVisionProvider({
    reasoningEffort: config.LLM_REASONING_EFFORT,
    thinkingMinTokens: config.LLM_THINKING_MIN_TOKENS,
    onUsage: logger ? llmUsageLogger(logger) : undefined,
    purpose: 'vision',
    baseUrl: reuseDeepSeek ? config.LLM_BASE_URL : config.VISION_BASE_URL,
    apiKey,
    model,
    timeoutMs: config.VISION_TIMEOUT_MS,
    retries: config.EXTERNAL_RETRY_COUNT,
    maxImageBytes: config.VISION_MAX_IMAGE_BYTES,
  });
}

function createAudioPreprocessor(
  config: AppConfig,
  api: OneBotHttpClient,
  logger: FastifyBaseLogger,
): AudioPreprocessor {
  if (config.ASR_PROVIDER === 'mock') return new MockAudioPreprocessor();
  const downloader = new AudioDownloader({
    temporaryDirectory: config.TEMP_AUDIO_DIR,
    maxBytes: config.MAX_AUDIO_INPUT_BYTES,
    timeoutMs: config.ONEBOT_HTTP_TIMEOUT_MS,
  });
  const converter = new FfmpegConverter({
    ffmpegPath: config.FFMPEG_PATH,
    ffprobePath: config.FFPROBE_PATH,
    temporaryDirectory: config.TEMP_AUDIO_DIR,
    timeoutMs:
      config.ASR_PROVIDER === 'mimo' ? config.MIMO_ASR_TIMEOUT_MS : config.TENCENT_ASR_TIMEOUT_MS,
    maxDurationSeconds: config.MAX_AUDIO_DURATION_SECONDS,
    maxOutputBytes: config.MAX_AUDIO_INPUT_BYTES,
  });
  return new OneBotAudioPreprocessor(
    api,
    downloader,
    converter,
    config.TEMP_AUDIO_DIR,
    logger,
    config.MAX_AUDIO_BYTES,
  );
}

interface RouterFactoryOptions {
  config: AppConfig;
  logger: FastifyBaseLogger;
  api: OneBotHttpClient;
  sender: MessageSender;
  database: PrismaService;
  knowledgeSearch: LocalKnowledgeSearch;
  llmProvider: LlmProvider;
  asrProvider: AsrProvider;
  /** 与按班自动任务共用的在途登记表；结课等待要能同时看到消息和自动任务。 */
  classIdle?: ClassIdleTracker;
  /** 结课等待的另外两条路：内部提醒定时器、类操作队列。 */
  classIdleWaiters?: ClassIdleWaiters;
  /** 新版班级对话只对已接入群开放；普通旧聊天入口不由此禁用。 */
  configuredGroup?: (groupId: string) => boolean;
  audioPreprocessor: AudioPreprocessor;
  studentMemory: StudentMemoryStore;
  personalRecall?: PersonalRecall;
  socialContextService?: SocialContextService;
  pronunciationProvider?: PronunciationProvider;
  memberProfiles?: MemberProfileService;
  groupContextService?: GroupContextService;
  lessonAliases?: LessonAliasIndex;
  groupLevelService?: GroupLevelService;
  webSearch?: WebSearchProvider;
  onGroupMemberLeave?: (groupId: string, userId: string) => Promise<void>;
  onBotLeaveGroup?: (groupId: string) => Promise<void>;
  onBotJoinGroup?: (groupId: string) => void;
  visionProvider?: VisionProvider;
  visionEnabled?: boolean;
  speechRenderer?: SpeechRenderer;
  allowSmartParticipation?: boolean;
  classOps?: ClassOpsService;
  verifyStaffQq?: (userId: string, text: string) => boolean;
  /** 投递台账：同一个 messageId 只发一次，重启后依然有效。 */
  deliveryLedger?: DeliveryLedger;
}

/**
 * 结课导出前的按班在途等待。
 *
 * 只等“这个班自己的群消息还在处理”：不给其它班拖延，不补历史、不等待核对队列，
 * 也不另起一套队列——就是给 router 本来就有的在途 promise 记上它属于哪个班。
 * 等待有时限：超时抛错，让 prepare 转 cancelled（恢复原冻结/暂停）、
 * commit 转 partial（不删数据），都不自动重试。
 */
const CLASS_IDLE_TIMEOUT_MS = 90_000;

/** 按班登记在途 promise；只做登记与等待，不新建队列。 */
export class ClassIdleTracker {
  private readonly groups = new Map<string, Set<Promise<unknown>>>();

  public track(groupId: string | undefined, work: Promise<unknown>): void {
    if (!groupId) return;
    let pending = this.groups.get(groupId);
    if (!pending) {
      pending = new Set<Promise<unknown>>();
      this.groups.set(groupId, pending);
    }
    const bucket = pending;
    bucket.add(work);
    const done = (): void => {
      bucket.delete(work);
      if (!bucket.size && this.groups.get(groupId) === bucket) this.groups.delete(groupId);
    };
    void work.then(done, done);
  }

  /** 当前这一幕还有几条在这个班手上。 */
  public size(groupId: string): number {
    return this.groups.get(groupId)?.size ?? 0;
  }

  /** 等到这个班没有在途为止；超时抛错，由调用方决定中止还是转为部分完成。 */
  public async wait(groupId: string, timeoutMs = CLASS_IDLE_TIMEOUT_MS): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const pending = [...(this.groups.get(groupId) ?? [])];
      if (!pending.length) return;
      const left = deadline - Date.now();
      const message = `本班还有 ${pending.length} 条消息在处理，等待超时，请稍后再准备结课`;
      if (left <= 0) throw Error(message);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(Error(message)), left);
      });
      try {
        await Promise.race([Promise.allSettled(pending), timeout]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  }
}

/**
 * 把定时任务的 tick 接进同一份登记表。
 * 自动任务（教学检查、日报调度）不走 router，只登记群消息会漏掉它们，
 * 结课时就可能在任务跑到一半去删数据。这里只在实例上包一层，不动 DS 的类。
 */
export function trackClassTicker<T extends { tick(): Promise<void> }>(
  idle: ClassIdleTracker,
  groupId: string,
  target: T,
): T {
  const original = target.tick.bind(target);
  target.tick = (): Promise<void> => {
    const work = original();
    idle.track(groupId, work);
    return work;
  };
  return target;
}

/**
 * 结课等待要看的“本班还有谁在干活”：群消息在登记表里，另有两条路要走——
 * 日精进提醒自己的定时器、以及类操作队列（capture→drain 共享队列）。
 */
export interface ClassIdleWaiters {
  internalWork?: (groupId: string) => Promise<void>;
  opsQueue?: (groupId: string) => Promise<void>;
  stillBusy?: (groupId: string) => boolean;
}

/**
 * 等一个班真正闲下来：在途消息与定时 tick → 内部自动任务 → 类操作队列，
 * 任何一路期间又冒出活就再等一轮；超出总时限就抛错，让结课如实中止。
 */
export async function waitClassIdle(
  idle: ClassIdleTracker,
  groupId: string,
  waiters: ClassIdleWaiters | ((groupId: string) => Promise<void>) = {},
  timeoutMs = CLASS_IDLE_TIMEOUT_MS,
): Promise<void> {
  // 单个函数是早期写法（= 等内部自动任务），保留兼容，避免旧调用方失效。
  const plan: ClassIdleWaiters = typeof waiters === 'function' ? { internalWork: waiters } : waiters;
  const deadline = Date.now() + timeoutMs;
  const timeoutMessage = '本班自动任务仍在处理，等待超时，请稍后再准备结课';
  /** 内部那条路不归登记表管，时限得自己盯，否则一直不落定就永远等下去。 */
  const bounded = async (work: Promise<void>): Promise<void> => {
    const left = deadline - Date.now();
    if (left <= 0) throw Error(timeoutMessage);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(Error(timeoutMessage)), left);
    });
    try {
      await Promise.race([work, expired]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  for (;;) {
    await idle.wait(groupId, Math.max(1, deadline - Date.now()));
    if (plan.internalWork) await bounded(plan.internalWork(groupId));
    if (plan.opsQueue) await bounded(plan.opsQueue(groupId));
    if (!idle.size(groupId) && !(plan.stillBusy?.(groupId) ?? false)) return;
    if (Date.now() >= deadline) throw Error(timeoutMessage);
  }
}

class ClassIdleRouter extends MessageRouter {
  public readonly idle: ClassIdleTracker;

  public constructor(
    options: ConstructorParameters<typeof MessageRouter>[0],
    idle?: ClassIdleTracker,
    private readonly waiters: ClassIdleWaiters = {},
  ) {
    super(options);
    this.idle = idle ?? new ClassIdleTracker();
  }

  public override handleEvent(event: OneBotMessageEvent): Promise<RouteStatus> {
    const work = super.handleEvent(event);
    this.idle.track(
      event.message_type === 'group' && event.group_id !== undefined
        ? String(event.group_id)
        : undefined,
      work,
    );
    return work;
  }

  /** 等到这个班没有在途消息为止；期间新进来的（理论上已被冻结挡掉）也会一并等。 */
  public waitForClassIdle(groupId: string, timeoutMs?: number): Promise<void> {
    return waitClassIdle(this.idle, groupId, this.waiters, timeoutMs);
  }
}

function createRouter(options: RouterFactoryOptions): ClassIdleRouter {
  const replyService = new ReplyService(
    options.sender,
    options.speechRenderer,
    (reason) => {
      options.logger.warn({ reason }, 'Chloe 语音回复未完成，文字回复已保留');
    },
    options.deliveryLedger,
  );
  const processor = new ProcessUserTextService({
    operationsContext: (userId, groupId) => options.classOps?.ownerContext(userId, groupId),
    configuredGroup: options.configuredGroup,
    config: options.config,
    knowledgeSearcher: options.knowledgeSearch,
    conversationService: options.database,
    messageRepository: options.database,
    llmProvider: options.llmProvider,
    replyService,
    memoryStore: options.studentMemory,
    personalRecall: options.personalRecall,
    socialContextService: options.socialContextService,
    pronunciationProvider: options.pronunciationProvider,
    groupContextService: options.groupContextService,
    lessonAliases: options.lessonAliases,
    groupLevelService: options.groupLevelService,
    webSearch: options.webSearch,
    logger: options.logger,
    learningStateStore: new MemoryLearningStateStore(options.studentMemory),
    retrieval: new OnDemandRetrieval({
      knowledgeSearcher: options.knowledgeSearch,
      webSearch: options.webSearch,
      pronunciationProvider: options.pronunciationProvider,
      logger: options.logger,
      topK: options.config.KNOWLEDGE_TOP_K,
    }),
    speechPreferences: new SpeechPreferences(options.studentMemory),
  });
  const voiceAssessor =
    options.config.VOICE_ASSESSMENT_PROVIDER === 'mock'
      ? new MockVoiceAssessor()
      : new LlmVoiceAssessor({
          config: options.config,
          llmProvider: options.llmProvider,
          logger: options.logger,
        });
  const voiceAssessmentService = new VoiceAssessmentService({
    config: options.config,
    knowledgeSearcher: options.knowledgeSearch,
    assessor: voiceAssessor,
    groupLevelService: options.groupLevelService,
    logger: options.logger,
  });
  const voiceHandler = new VoiceMessageHandler({
    classOps: options.classOps,
    audioPreprocessor: options.audioPreprocessor,
    asrProvider: options.asrProvider,
    processor,
    replyService,
    messageRepository: options.database,
    memberProfiles: options.memberProfiles,
    groupContextService: options.groupContextService,
    voiceAssessor: voiceAssessmentService,
    conversationService: options.database,
    studentMemory: options.studentMemory,
    ignoreOtherPeople: options.config.GROUP_VOICE_IGNORE_OTHER_PEOPLE,
    logger: options.logger,
  });
  const rateLimiter = new RateLimiter(
    options.config.RATE_LIMIT_USER_PER_MINUTE,
    options.config.RATE_LIMIT_GROUP_PER_MINUTE,
  );
  const groupParticipation =
    options.allowSmartParticipation &&
    options.config.GROUP_SMART_PARTICIPATION_ENABLED &&
    options.config.QQ_TRANSPORT === 'onebot' &&
    options.config.LLM_PROVIDER === 'openai-compatible' &&
    options.groupContextService
      ? new GroupParticipationService({
          config: options.config,
          context: options.groupContextService,
          provider: new OpenAiCompatibleProvider({
            reasoningEffort: options.config.LLM_REASONING_EFFORT,
            thinkingMinTokens: options.config.LLM_THINKING_MIN_TOKENS,
            onUsage: llmUsageLogger(options.logger),
            purpose: 'group.participation',
            baseUrl: options.config.LLM_BASE_URL,
            apiKey: options.config.LLM_API_KEY!,
            model: options.config.LLM_MODEL!,
            timeoutMs: Math.min(options.config.LLM_TIMEOUT_MS, 10_000),
            maxTokens: 180,
            temperature: 0.7,
            retries: 0,
            maxConcurrentCalls: 1,
            botName: options.config.BOT_NAME,
          }),
          // No retries for an uncertain spontaneous send. Never synthesize unsolicited audio.
          replies: new ReplyService(
            new OneBotMessageSender(
              new OneBotHttpClient({
                baseUrl: options.config.ONEBOT_HTTP_BASE_URL,
                readOnly: options.config.ONEBOT_READ_ONLY,
                accessToken: options.config.ONEBOT_ACCESS_TOKEN,
                timeoutMs: options.config.ONEBOT_HTTP_TIMEOUT_MS,
                retries: 0,
              }),
            ),
            undefined,
            undefined,
            options.deliveryLedger,
          ),
          repository: options.database,
          rateLimiter,
          logger: options.logger,
        })
      : undefined;
  return new ClassIdleRouter(
    {
      classOps: options.classOps,
    triggerChecker: new TriggerChecker(
      options.api,
      options.config.BOT_QQ,
      options.logger,
      options.config.GROUP_REPLY_AT_ALL,
    ),
    deduplicator: options.database,
    rateLimiter,
    groupParticipation,
    groupContextService: options.groupContextService,
    groupTextReplyWithoutAt: options.config.GROUP_TEXT_REPLY_WITHOUT_AT,
    groupFollowUpMs: options.allowSmartParticipation ? options.config.GROUP_FOLLOW_UP_MS : 0,
    followUpJudge:
      options.allowSmartParticipation &&
      options.config.GROUP_FOLLOW_UP_MS > 0 &&
      options.config.LLM_PROVIDER === 'openai-compatible' &&
      options.groupContextService
        ? new SemanticFollowUpJudge(
            new OpenAiCompatibleProvider({
              reasoningEffort: options.config.LLM_REASONING_EFFORT,
              thinkingMinTokens: options.config.LLM_THINKING_MIN_TOKENS,
              onUsage: llmUsageLogger(options.logger),
              purpose: 'group.follow_up',
              baseUrl: options.config.LLM_BASE_URL,
              apiKey: options.config.LLM_API_KEY!,
              model: options.config.LLM_MODEL!,
              timeoutMs: Math.min(options.config.LLM_TIMEOUT_MS, 8000),
              maxTokens: 200,
              temperature: 0.1,
              retries: 0,
              maxConcurrentCalls: 3,
              botName: options.config.BOT_NAME,
            }),
            options.groupContextService,
          )
        : undefined,
    onGroupMemberLeave: options.onGroupMemberLeave,
    onBotLeaveGroup: options.onBotLeaveGroup,
    onBotJoinGroup: options.onBotJoinGroup,
    verifyStaffQq: options.verifyStaffQq,
    visionEnabled: options.visionEnabled,
    textHandler: new TextMessageHandler(processor, {
      messageRepository: options.database,
      burstQuietMs: options.allowSmartParticipation ? options.config.CHAT_BURST_QUIET_MS : 0,
      burstMaxWaitMs: options.config.CHAT_BURST_MAX_WAIT_MS,
      maxInputLength: options.config.MAX_INPUT_LENGTH,
      memberProfiles: options.memberProfiles,
      groupContextService: options.groupContextService,
      api: options.api,
      visionProvider: options.visionProvider,
      logger: options.logger,
    }),
    voiceHandler,
    unsupportedHandler: new UnsupportedMessageHandler(replyService),
    replyService,
    allowGroupVoiceAlways: options.config.ALLOW_GROUP_VOICE_ALWAYS,
    logger: options.logger,
    },
    options.classIdle,
    options.classIdleWaiters,
  );
}

export async function createBotRuntime(
  config: AppConfig,
  logger: FastifyBaseLogger,
  verifyStaffQq?: (userId: string, text: string) => boolean,
): Promise<BotRuntime> {
  const database = new PrismaService(
    config.MESSAGE_DEDUP_TTL_MINUTES * 60_000,
    config.DATABASE_URL,
  );
  try {
    await database.connect();
    try {
      await database.verifySchema();
    } catch (error) {
      throw new Error('SQLite 数据库尚未初始化，请先运行 npm run db:setup', { cause: error });
    }
    await database.deleteExpiredDeduplicationRows();

    // 投递台账独立于数据库：正是为了在"消息发出去了但数据库写不进去"时还有据可查。
    // 台账自己也会坏。坏了就必须有人知道，并且从此刻起"没有记录"不能再当成"没发出去"。
    const deliveryJournal = new DeliveryJournal({
      dir: config.DELIVERY_JOURNAL_DIR,
      retentionDays: config.DELIVERY_JOURNAL_RETENTION_DAYS,
      onHealthChange: (event, health) => {
        if (event === 'recovered') {
          logger.warn(
            { dir: config.DELIVERY_JOURNAL_DIR, recoveredAt: health.lastRecoveredAt },
            '投递台账已恢复写入',
          );
          return;
        }
        logger.error(
          {
            dir: config.DELIVERY_JOURNAL_DIR,
            reason: event,
            error: health.lastError,
          },
          '投递台账不可用：此后记账失败的回复无法自动核对，将按“结果未知、需人工核实”处理且不会重发，请检查磁盘空间和目录权限',
        );
      },
    });
    deliveryJournal.probe();
    const deliveryLedger = new DeliveryLedger(deliveryJournal, {
      onWriteFailure: (record, error) => {
        logger.error(
          { messageId: record.messageId, outcome: record.outcome, error },
          '投递记录没能写进台账：这条发送结果无法自动核对，不会因此重发',
        );
        // 内存里的台账重启就没了。把"当时没记上"写进数据库，下次启动才不会把这条误判成未送达。
        database
          .flagJournalUnavailable(record.messageId)
          .catch((flagError: unknown) =>
            logger.error(
              { err: flagError, messageId: record.messageId },
              '数据库标记也没写上：若此时重启，这条消息可能被误判为未送达',
            ),
          );
      },
      // 台账里查不到时再问数据库：重启后只有数据库里的标记还记得"这条上次结果无法核实"。
      findPreviousVerdict: (messageId) => database.getDeliveryVerdict(messageId),
    });
    const deliveryReconciler = new DeliveryReconciler({
      repository: database,
      journal: deliveryJournal,
      logger,
      // 判为"结果未知"的消息立刻在台账里立住：本进程内再被重投，发送前就会被拦下。
      onUnknown: (messageId) => deliveryLedger.markUnknown(messageId),
    });
    // 重启时的核对：这个进程还没处理过任何消息，所以库里所有"处理中"都属于上一个进程。
    // 按台账分别补记 / 标未知 / 标未送达，而不是一律当失败。
    try {
      const startup = await deliveryReconciler.sweep(new Date());
      if (startup.scanned > 0)
        logger.warn(startup, '启动核对完成：已送达的补记，结果未知的标记待核实，未送达的标记失败');
    } catch (error) {
      logger.warn({ err: error }, '启动时的投递核对未完成，交给周期维护继续');
    }

    // 重启只能救一次；服务长期不重启时，同样需要有人把卡住的消息收掉。
    const maintenance = new RuntimeMaintenance({
      database,
      reconcile: deliveryReconciler,
      journal: deliveryJournal,
      logger,
    });
    void maintenance.tick().catch((error) => logger.warn({ err: error }, '首轮运行维护失败'));

    const loadedKnowledge = await new KnowledgeLoader(config.KNOWLEDGE_DIR).load();
    let librarySourceCount = 0;
    let externalKnowledgeChunks = [] as Awaited<
      ReturnType<typeof loadMilestoneLibraryKnowledge>
    >['chunks'];
    if (config.MILESTONE_LIBRARY_ENABLED) {
      try {
        const externalKnowledge = await loadMilestoneLibraryKnowledge(config.MILESTONE_LIBRARY_DIR);
        externalKnowledgeChunks = externalKnowledge.chunks;
        librarySourceCount = externalKnowledge.sourceFiles;
        logger.info(
          {
            scannedLibraryFiles: externalKnowledge.scan.scannedFiles,
            acceptedLibrarySources: librarySourceCount,
            externalKnowledgeChunks: externalKnowledgeChunks.length,
            privacyOrUseFilteredFiles: externalKnowledge.scan.skippedFiles,
            duplicateLibraryFiles: externalKnowledge.scan.duplicateFiles,
          },
          'Milestone 外部资料已完成只读安全扫描',
        );
      } catch (error) {
        logger.warn({ err: error }, 'Milestone 外部资料目录不可用，本次仅加载项目内知识库');
      }
    }
    const knowledgeIndex = new KnowledgeIndex(config.KNOWLEDGE_MIN_SCORE);
    knowledgeIndex.replaceAll([...loadedKnowledge.chunks, ...externalKnowledgeChunks]);
    const knowledgeSearch = new LocalKnowledgeSearch(knowledgeIndex, config.KNOWLEDGE_TOP_K);
    const lessonAliases = new LessonAliasIndex([
      ...loadedKnowledge.chunks,
      ...externalKnowledgeChunks,
    ]);
    const api =
      config.QQ_TRANSPORT === 'official'
        ? await OfficialQqClient.create(config, logger)
        : new OneBotHttpClient({
            baseUrl: config.ONEBOT_HTTP_BASE_URL,
            readOnly: config.ONEBOT_READ_ONLY,
            accessToken: config.ONEBOT_ACCESS_TOKEN,
            timeoutMs: config.ONEBOT_HTTP_TIMEOUT_MS,
            retries: config.EXTERNAL_RETRY_COUNT,
          });
    const llmProvider = createLlmProvider(config, logger);
    const asrProvider = createAsrProvider(config, logger);
    const audioPreprocessor = createAudioPreprocessor(config, api, logger);
    const studentMemory = new PrismaStudentMemory(database.client);
    const socialContextService = new PrismaSocialContextService(
      database.client,
      logger,
      config.BOT_QQ!,
    );
    await socialContextService.initialize();
    const pronunciationProvider = createPronunciationProvider(config);
    const webSearch = createWebSearchProvider(config);
    const visionProvider = createVisionProvider(config, logger);
    const memberProfiles = new MemberProfileService({
      api,
      store: new PrismaMemberProfileStore(database.client),
      ttlMinutes: config.PROFILE_TTL_MINUTES,
      botAliases: [
        ...config.BOT_ALIASES.split(/[,，]/u)
          .map((name) => name.trim())
          .filter(Boolean),
        config.BOT_NAME,
      ],
      logger,
    });
    const groupContextService = new PersistentGroupContextService(database.client, logger);
    await groupContextService.initialize();
    let groupSurf: EchoGroupSurf | undefined;
    const groupLevelService = new GroupLevelService(
      api,
      config.PROFILE_TTL_MINUTES * 60_000,
      logger,
    );
    const deleteGroupUserData = async (groupId: string, userId?: string): Promise<void> => {
      const scoped = userId ? { groupId, userId } : { groupId };
      const messageLogs = await database.client.messageLog.findMany({
        where: scoped,
        select: { id: true },
      });
      const messageLogIds = messageLogs.map((message) => message.id);
      if (messageLogIds.length > 0) {
        await database.client.handoffRecord.deleteMany({
          where: { messageLogId: { in: messageLogIds } },
        });
      }
      await database.client.messageLog.deleteMany({ where: scoped });
      await database.client.conversationTurn.deleteMany({
        where: userId ? { chatKey: `group:${groupId}:user:${userId}` } : { groupId },
      });
      await database.client.studentMemory.deleteMany({ where: scoped });
      await database.client.groupMemoryEntry.deleteMany({ where: scoped });
      await database.client.groupMemberProfile.deleteMany({
        where: userId ? { groupId, qqId: userId } : { groupId },
      });
    };
    let managedClassArchive: ClassOpsStore | undefined;
    const onGroupMemberLeave = async (groupId: string, userId: string): Promise<void> => {
      if (managedClassArchive?.allowed(groupId)) {
        logger.info({ groupId }, '已授权班级成员退群，保留班级归档，结班时由负责人处理');
        return;
      }
      await deleteGroupUserData(groupId, userId);
      logger.info({ groupId, userId }, '成员退群，已清理该生在群内的记忆与上下文');
    };
    const onBotLeaveGroup = async (groupId: string): Promise<void> => {
      groupSurf?.forgetGroup(groupId);
      if (managedClassArchive?.allowed(groupId)) {
        managedClassArchive.setAutomationPaused(groupId, true);
        managedClassArchive.setClassDetached(groupId, Date.now());
        groupContextService.clearGroup?.(groupId);
        logger.info({ groupId }, '机器人退出已授权班级，已暂停自动教学发送并保留班级归档');
        return;
      }
      await deleteGroupUserData(groupId);
      await database.client.group.delete({ where: { qqId: groupId } }).catch(() => undefined);
      groupContextService.clearGroup?.(groupId);
      logger.info({ groupId }, '机器人已退出该群，已清理整个群的记忆');
    };
    const onBotJoinGroup = (groupId: string): void => {
      if (managedClassArchive?.allowed(groupId)) managedClassArchive.setClassDetached(groupId, 0);
    };

    let classOps: ClassOpsService | undefined;
    /**
     * 结课等待用的在途登记表。群消息由 ClassIdleRouter 记，按班自动任务由
     * trackClassTicker 记 —— 两路必须共用同一份，否则结课时只看得到消息、
     * 看不到正在跑的教学检查和日报调度。
     */
    const classIdle = new ClassIdleTracker();
    // 全面开放后名单不再当白名单用，但“已接入班级”仍是渠道边界：
    // 机器人被临时拉进的群不算班级，不能因为灰度名单清空就自动接管。
    // Keep the live config object: enrollment mutates its groups without a restart.
    const configuredGroups: { config?: ReturnType<typeof readClassOpsConfig> } = {};
    let enrollment: ClassEnrollmentService | undefined;
    let teachingAutomation: TeachingAutomation | undefined;
    let dailyShare: DailyShareSchedule | undefined;
    const teachingAutomations = new Map<string, TeachingAutomation>();
    const insightSchedules: ClassInsightsSchedule[] = [];
    try {
      const opsConfig = readClassOpsConfig(config.CLASS_OPS_CONFIG_PATH);
      if (opsConfig) configuredGroups.config = opsConfig;
      if (
        opsConfig &&
        config.QQ_TRANSPORT === 'onebot' &&
        config.LLM_PROVIDER === 'openai-compatible'
      ) {
        const opsStore = new ClassOpsStore(config.CLASS_OPS_DB_PATH, opsConfig);
        managedClassArchive = opsStore;
        const opsApi = new OneBotHttpClient({
          baseUrl: config.ONEBOT_HTTP_BASE_URL,
          readOnly: config.ONEBOT_READ_ONLY,
          accessToken: config.ONEBOT_ACCESS_TOKEN,
          timeoutMs: config.ONEBOT_HTTP_TIMEOUT_MS,
          retries: 0,
        });
        enrollment = config.ADMIN_STAFF_CREDENTIALS_PATH
          ? new ClassEnrollmentService({
              configFile: config.CLASS_OPS_CONFIG_PATH,
              teachingFile: config.TEACHING_SITE_CONFIG_PATH,
              thresholdsFile: path.join(
                path.dirname(config.CLASS_OPS_DB_PATH),
                'class-thresholds.json',
              ),
              accountsFile: config.ADMIN_STAFF_CREDENTIALS_PATH,
              databaseFile: path.join(
                path.dirname(config.CLASS_OPS_DB_PATH),
                'class-enrollment.db',
              ),
              store: opsStore,
              parse: enrollmentParser(createLlmProvider(config, logger, 'enrollment')),
              discover: discoverEnrollment(
                opsApi,
                () => readTeachingConfigs(config.TEACHING_SITE_CONFIG_PATH, opsConfig)[0],
              ),
            })
          : undefined;
        classOps = new ClassOpsService({
          enrollment,
          history: config.BOT_QQ
            ? {
                botId: config.BOT_QQ,
                fetch: (groupId, cursor, count) =>
                  opsApi.getGroupMessageHistory(groupId, cursor, count),
                online: async () => {
                  const status = await opsApi.getStatus();
                  return status.online && status.good;
                },
              }
            : undefined,
          conversationService: database,
          contextWindowTokens: config.LLM_CONTEXT_WINDOW_TOKENS,
          historyMaxTokens: config.LLM_HISTORY_MAX_TOKENS,
          messageRepository: database,
          sendStudent: async (studentId, text) => {
            const result = await opsApi.sendPrivateMessage(
              studentId,
              [{ type: 'text', data: { text } }],
              undefined,
              { once: true },
            );
            return result.messageId ?? '';
          },
          sendGroup: async (groupId, segments) => {
            if (!opsStore.canSendGroup(groupId)) throw Error('班级未授权群发');
            return sendGroupNoticeWithConfirmation({
              groupId,
              botId: config.BOT_QQ,
              segments,
              send: () => opsApi.sendGroupMessage(groupId, segments),
              history: () => opsApi.getGroupMessageHistory(groupId, 0, 60),
            });
          },
          store: opsStore,
          handoffs: new ClassHandoffWorkflow({
            prisma: database.client,
            store: opsStore,
            logger,
            send: async (userId, content) =>
              (await opsApi.sendPrivateMessage(userId, [{ type: 'text', data: { text: content } }]))
                .messageId,
          }),
          model: new LlmOpsInterpreter(
            new OpenAiCompatibleProvider({
              reasoningEffort: config.LLM_REASONING_EFFORT,
              thinkingMinTokens: config.LLM_THINKING_MIN_TOKENS,
              onUsage: llmUsageLogger(logger),
              purpose: 'operations',
              structuredMinTokens: config.LLM_STRUCTURED_MIN_TOKENS,
              baseUrl: config.LLM_BASE_URL,
              apiKey: config.LLM_API_KEY!,
              model: config.LLM_MODEL!,
              timeoutMs: Math.min(config.LLM_TIMEOUT_MS, 15000),
              maxTokens: 900,
              temperature: 0.1,
              retries: 0,
              maxConcurrentCalls: 2,
            }),
          ),
          logger,
          sendOwner: async (text) => {
            const result = await opsApi.sendPrivateMessage(opsConfig.ownerQq, [
              { type: 'text', data: { text } },
            ]);
            if (!result.messageId) throw Error('私聊发送未确认');
            return result.messageId;
          },
          sendManager: async (qqId, text) => {
            if (!opsConfig.groups.some((g) => isClassManager(g, qqId)))
              throw Error('未授权班级管理员');
            const result = await opsApi.sendPrivateMessage(qqId, [
              { type: 'text', data: { text } },
            ]);
            if (!result.messageId) throw Error('管理私聊发送未确认');
            return result.messageId;
          },
          sendAssistant: async (qqId, text) => {
            if (
              !opsConfig.groups.some((g) =>
                g.staff.some(
                  (member) => member.qqId === qqId && /助教|助理|assistant/iu.test(member.role),
                ),
              )
            )
              throw Error('未授权班级助教');
            const result = await opsApi.sendPrivateMessage(qqId, [
              { type: 'text', data: { text } },
            ]);
            if (!result.messageId) throw Error('助教私聊发送未确认');
            return result.messageId;
          },
          teachingGroupId: () => teachingAutomation?.config.groupId,
          hasTeachingGroup: (groupId) => teachingAutomations.has(groupId),
          assessmentSchedule: async (query, groupId) => {
            const automation = teachingAutomations.get(groupId);
            if (!automation) throw Error('本班教学网站尚未接入');
            return automation.assessmentSchedule(query);
          },
          practiceSummary: async (groupId) =>
            teachingAutomations.get(groupId)?.summary() ?? '本班网站自动任务尚未启动，未发群消息。',
          practiceData: async (groupId, options) => {
            const automation = teachingAutomations.get(groupId);
            if (!automation) throw Error('本班教学网站尚未接入');
            return automation.practiceData(options);
          },
          renderPracticeSnapshot: async (groupId, report) => {
            const automation = teachingAutomations.get(groupId);
            if (!automation) throw Error('本班教学网站尚未接入');
            return automation.renderPracticeSnapshot(report);
          },
          sendPracticePrivate: async (qqId, text, png) => {
            if (
              qqId !== opsConfig.ownerQq &&
              !opsConfig.groups.some((group) => isClassManager(group, qqId))
            )
              throw Error('未授权班级管理员');
            const result = await opsApi.sendPrivateMessage(qqId, [
              { type: 'text', data: { text } },
              { type: 'image', data: { file: pathToFileURL(png).href } },
            ]);
            if (!result.messageId) throw Error('管理图片发送回执未确认');
            return result.messageId;
          },
          insights: async (groupId, query) => {
            const automation = teachingAutomations.get(groupId);
            if (!automation) throw Error('本班教学网站尚未接入');
            const report = await automation.insights().build(query);
            const rendered =
              query.format === 'image'
                ? await renderInsightMatrix(automation.config, report.matrix, report.analysis)
                : undefined;
            return { text: insightText(report), pngs: rendered?.pages ?? [] };
          },
          sendInsightsPrivate: async (qqId, text, pngs) => {
            if (
              qqId !== opsConfig.ownerQq &&
              !opsConfig.groups.some((group) => isClassManager(group, qqId))
            )
              throw Error('未授权班级管理员');
            const result = await opsApi.sendPrivateMessage(qqId, [
              { type: 'text', data: { text } },
              ...pngs.map((png) => ({
                type: 'image' as const,
                data: { file: pathToFileURL(png).href },
              })),
            ]);
            if (!result.messageId) throw Error('学情图片发送回执未确认');
            return result.messageId;
          },
          assessmentStatus: (groupId) => {
            const scope = (groupId ? teachingAutomations.get(groupId) : teachingAutomation)?.config;
            return scope
              ? `${scope.classCode}考核提前5分钟提醒；已发布的考核周每类建一个全班日精进任务，结束半小时按需群催，整轮结束后次日12点汇总给${scope.recipientName ?? scope.ownerName ?? '班主任'}。课程日精进次日12点群催、18点私报。只核对QQ群提交。`
              : '本班考核提醒尚未启动，未发群消息。';
          },
        });
        const startTeaching = async (): Promise<void> => {
          for (const teachingConfig of readTeachingConfigs(
            config.TEACHING_SITE_CONFIG_PATH,
            opsConfig,
          )) {
            if (teachingAutomations.has(teachingConfig.groupId)) continue;
            // 已结课的班不再启动任何自动任务：日报、提醒、最终图都不该再发。
            if (opsStore.isGraduated(teachingConfig.groupId)) continue;
            const teachingGroup = opsConfig.groups.find((g) => g.id === teachingConfig.groupId)!;
            const recipients = [
              ...new Set([teachingConfig.ownerQq, ...classManagerIds(teachingGroup)]),
            ];
            // 00:01 最终练习图给本班全体已核验教职（老师/教师/主讲/助教）：
            // 同一人挂多个角色只收一条，几个班就各发各的，不合并事实。
            const finalReportRecipients = classStaffAudience({
              ownerQq: teachingConfig.ownerQq,
              managers: classManagerIds(teachingGroup),
              staff: teachingGroup.staff,
            });
            /** 私聊逐人投递：一人失败不影响其他人，全部失败才算发不出去，绝不自动重发。 */
            const deliverPrivate = async (
              targets: readonly string[],
              segments: OneBotMessageSegment[],
              memoryLabel: string,
            ): Promise<readonly string[]> => {
              const outcomes = await Promise.allSettled(
                targets.map(async (recipient) => {
                  const greeting = (teachingConfig.ownerName ?? '班主任') + '，';
                  const name = teachingGroup.staff.find((s) => s.qqId === recipient)?.name;
                  const personalized =
                    recipient === teachingConfig.ownerQq || !name
                      ? segments
                      : segments.map((s) =>
                          s.type === 'text' &&
                          typeof s.data.text === 'string' &&
                          s.data.text.startsWith(greeting)
                            ? {
                                ...s,
                                data: {
                                  ...s.data,
                                  text: name + '，' + s.data.text.slice(greeting.length),
                                },
                              }
                            : s,
                        );
                  const sent = await opsApi.sendPrivateMessage(recipient, personalized);
                  if (!sent.messageId) throw Error('私信未确认');
                  try {
                    const text = personalized
                      .filter((s) => s.type === 'text')
                      .map((s) => (typeof s.data.text === 'string' ? s.data.text : ''))
                      .join('');
                    await database.addTurn({
                      chatKey: `private:${recipient}`,
                      userId: recipient,
                      userText: memoryLabel,
                      assistantText:
                        text +
                        (segments.some((s) => s.type === 'image') ? '\n[已附班级数据图]' : ''),
                      sourceType: 'private_text',
                      messageTime: new Date(),
                    });
                  } catch {
                    logger.warn('自动任务私信已发送，对话记忆未完整写入');
                  }
                  return recipient;
                }),
              );
              const confirmed = outcomes.flatMap((result) =>
                result.status === 'fulfilled' ? [result.value] : [],
              );
              if (!confirmed.length) throw Error('私信未确认');
              if (confirmed.length < targets.length) {
                logger.warn(
                  {
                    classCode: teachingConfig.classCode,
                    confirmed: confirmed.length,
                    expected: targets.length,
                  },
                  '部分教职私信未确认，不自动重发',
                );
              }
              return confirmed;
            };
            const excluded = new Set([
              ...recipients,
              ...teachingGroup.staff.map((staff) => staff.qqId),
              config.BOT_QQ ?? '',
            ]);
            let memberCache:
              | { at: number; members: Awaited<ReturnType<typeof opsApi.getGroupMemberList>> }
              | undefined;
            const teachingStore = new TeachingStore(teachingConfig.databasePath);
            const automation = new TeachingAutomation(teachingConfig, {
              store: teachingStore,
              opsStore,
              beforeReflectionCheck: (since) =>
                classOps!.prepareReflectionCheck(teachingConfig.groupId, since),
              roster: () => opsStore.students(teachingConfig.groupId),
              syncWebsiteRoster: async (detail) => {
                const groupId = teachingConfig.groupId;
                const local = opsStore.students(groupId);
                const approved =
                  getApprovedRoster(rosterFileFor(teachingConfig.databasePath), groupId) ??
                  teachingGroup.approvedRosterNames;
                let plan = planWebsiteRoster(detail, groupId, local, [], excluded);
                if (plan.needsMemberCheck) {
                  if (!memberCache || Date.now() - memberCache.at > 300_000) {
                    const members = await opsApi.getGroupMemberList(groupId).catch(() => []);
                    memberCache = { at: Date.now(), members };
                  }
                  plan = planWebsiteRoster(detail, groupId, local, memberCache.members, excluded);
                }
                opsStore.applyWebsiteRoster(groupId, plan.importedRoster);
                // Convert a deliberately configured legacy list once, never keep a second live whitelist.
                if (
                  approved &&
                  !opsStore.getOperationalState('enrollment:approved-migrated:' + groupId)
                ) {
                  opsStore.setIncludedNames(groupId, approved, 'legacy-approved');
                  opsStore.setOperationalState('enrollment:approved-migrated:' + groupId, 'yes');
                }
                if (plan.changes.length)
                  logger.info(
                    {
                      classCode: teachingConfig.classCode,
                      active: opsStore.students(groupId).filter((s) => s.active).length,
                      updated: plan.changes.length,
                      awaitingQq: plan.unboundCount,
                    },
                    '已导入后台名单，保留老师的本班在读设置',
                  );
                return filterRoster(opsStore.students(groupId), opsStore.hiddenNames(groupId));
              },
              logger,
              online: async () => {
                const s = await opsApi.getStatus();
                return s.online && s.good;
              },
              onFinalReportDelivered: (report, sentAt, deliveredTo) => {
                for (const recipient of deliveredTo) {
                  classOps!.rememberDeliveredFinalReport(
                    recipient,
                    teachingConfig.groupId,
                    report,
                    sentAt,
                  );
                }
              },
              sendGroup: async (segments) => {
                if (!opsStore.canSendGroup(teachingConfig.groupId)) throw Error('班级未授权群发');
                const sent = await opsApi.sendGroupMessage(teachingConfig.groupId, segments);
                if (!sent.messageId) throw Error('群消息未确认');
                return sent.messageId;
              },
              sendAlert: async (segments) => {
                const recipient = teachingGroup.managerQq ?? teachingConfig.ownerQq;
                const sent = await opsApi.sendPrivateMessage(recipient, segments);
                if (!sent.messageId) throw Error('告警私信未确认');
              },
              sendOwner: async (segments) =>
                deliverPrivate(recipients, segments, '[系统主动通知：班级APP数据/预约自动任务]'),
              /**
               * 00:01 最终练习图：老师与助教拿同一份数据，只有称呼不同。
               * 收件人取本班已核验 staff 全体（兼任去重），跨班各自发送、不合并；
               * 不补发历史，也不把其他既有发送任务一起扩到全体教职。
               */
              sendFinalReport: async (segments) =>
                deliverPrivate(
                  finalReportRecipients,
                  segments,
                  '[系统主动通知：班级APP最终数据]',
                ),
              /**
               * 构造里那轮首轮检查早于下面的 trackClassTicker，靠这个钩子补登记，
               * 否则进程刚起来的那一刻结课可能越过它。
               */
              trace: (work) => classIdle.track(teachingConfig.groupId, work),
            });
            // 自动任务不走 router：不登记的话，结课等待只看得到群消息，
            // 正在跑的 APP 检查/日报生成会在清空数据时被腰斩。
            // 单独兜一层：缺 tick 只让本班失去登记，不能带走所有班的启动。
            try {
              trackClassTicker(classIdle, teachingConfig.groupId, automation);
            } catch (error) {
              logger.warn(
                { err: error, classCode: teachingConfig.classCode },
                '本班自动任务未能接入结课等待，结课时可能不等它',
              );
            }
            teachingAutomations.set(teachingConfig.groupId, automation);
            teachingAutomation ??= automation;
            try {
              if (dailyInsightsAllowed(config, teachingConfig.groupId))
                insightSchedules.push(
                  trackClassTicker(
                    classIdle,
                    teachingConfig.groupId,
                    new ClassInsightsSchedule({
                      store: teachingStore,
                    service: automation.insights(),
                    staff: () =>
                      teachingGroup.staff.map((member) => ({
                        qqId: member.qqId,
                        name: member.name,
                        role: member.role,
                      })),
                    classCode: teachingConfig.classCode,
                    groupId: teachingConfig.groupId,
                    paused: () =>
                      opsStore.automationPaused(teachingConfig.groupId) ||
                      opsStore.isGraduated(teachingConfig.groupId),
                    runtimeNote: () => maintenanceNotes(maintenance),
                    render: async (report) =>
                      (await renderInsightMatrix(teachingConfig, report.matrix, report.analysis))
                        .pages,
                    sendStaff: async (qqId, segments) => {
                      const sent = await opsApi.sendPrivateMessage(qqId, segments);
                      return sent.messageId;
                    },
                    onError: (message) =>
                      logger.warn({ classCode: teachingConfig.classCode }, message),
                    }),
                  ),
                );
            } catch {
              logger.warn(
                { classCode: teachingConfig.classCode },
                '学情日报未能启动，其他自动任务继续运行',
              );
            }
            // Backfill the most recent final after an upgrade or restart, only
            // when both the local dispatch and the recipient's private turn agree.
            try {
              const day = shanghaiDay(new Date(Date.now() - 86400000));
              const delivered = await automation.readConfirmedFinalReport(day);
              if (delivered && Date.now() - delivered.sentAt < 24 * 60 * 60_000) {
                for (const recipient of recipients) {
                  const turns = await database.getRecentTurns(
                    `private:${recipient}`,
                    100,
                    new Date(delivered.sentAt - 15000),
                  );
                  const confirmedRecipient = turns.some(
                    (turn) =>
                      turn.userText === '[系统主动通知：班级APP数据/预约自动任务]' &&
                      turn.assistantText.includes(
                        `${day}${teachingConfig.classCode}班最终练习数据。`,
                      ) &&
                      turn.assistantText.includes('[已附班级数据图]') &&
                      Math.abs(turn.messageTime.getTime() - delivered.sentAt) < 15000,
                  );
                  if (confirmedRecipient) {
                    classOps!.rememberDeliveredFinalReport(
                      recipient,
                      teachingConfig.groupId,
                      delivered.report,
                      delivered.sentAt,
                    );
                    logger.info(
                      { classCode: teachingConfig.classCode, day },
                      '已恢复可追问的APP最终报表引用',
                    );
                  }
                }
              }
            } catch {
              logger.warn({ classCode: teachingConfig.classCode }, '未能恢复历史APP最终报表引用');
            }
          }
        };
        enrollment?.onApplied(startTeaching);
        try {
          await startTeaching();
        } catch {
          logger.error('网站自动任务未能启动，班级归档和普通聊天继续运行');
        }
        try {
          const plan = readDailySharePlan(opsConfig);
          if (plan) {
            dailyShare = new DailyShareSchedule(plan, {
              store: new TeachingStore(dailyShareDispatchPath),
              online: async () => {
                const status = await opsApi.getStatus();
                return status.online && status.good;
              },
              allowed: (groupId) =>
                opsStore.canSendGroup(groupId) && !opsStore.automationPaused(groupId),
              send: async (groupId, body) =>
                (await opsApi.sendGroupMessage(groupId, [{ type: 'text', data: { text: body } }]))
                  .messageId,
              result: (result) => {
                if (result.status === 'sent') logger.info(result, '晨间分享已发送');
                else logger.warn(result, '晨间分享发送结果未确认，不自动重发');
              },
              onError: () => logger.warn('晨间分享暂不可检查，其他任务不受影响'),
            });
            logger.info(
              {
                startDay: plan.startDay,
                hour: '08:00',
                issues: plan.issues.length,
                classes: plan.groups.map((group) => group.classCode),
              },
              '晨间分享计划已加载',
            );
          }
        } catch {
          logger.error('晨间分享计划校验或启动失败，其他任务不受影响');
        }
        logger.info(
          { groups: opsConfig.groups.map((g) => g.id) },
          '班级运营已启用：仅授权班级；外部自动任务以独立配置和状态为准',
        );
      }
    } catch {
      logger.error('班级运营模块启动失败，普通聊天继续运行');
    }
    let groupLabels = new Map<string, string>();
    try {
      groupLabels = new Map(
        readClassOpsConfig(config.CLASS_OPS_CONFIG_PATH)?.groups.map(
          (group) => [group.id, group.classCode] as const,
        ),
      );
    } catch {
      /* Archived messages still have a group identifier when class config is unavailable. */
    }
    /**
     * 结课要等「本班真的闲下来」，看三路；来源只在这里定义一次，router 与对外入口共用：
     * 群消息和定时 tick → router 的登记表；日精进提醒跑在自己的定时器上 →
     * TeachingAutomation（它内部再委托 ReflectionAutomation）；capture→drain 是共享队列 →
     * ClassOpsService。两路都要在等完之后复查，跑着跑着又冒出活就再等一轮。
     */
    const classIdleWaiters: ClassIdleWaiters = {
      internalWork: async (groupId) => {
        const automation = teachingAutomations.get(groupId);
        if (typeof automation?.waitForInternalWork === 'function')
          await automation.waitForInternalWork();
      },
      /** capture→drain 是共享队列，保守地等整个队列，但不越权去删别班。 */
      opsQueue: async (groupId) => {
        if (typeof classOps?.waitForClassIdle === 'function')
          await classOps.waitForClassIdle(groupId);
      },
      stillBusy: (groupId) => {
        const automation = teachingAutomations.get(groupId);
        const internal =
          typeof automation?.isInternalBusy === 'function' && automation.isInternalBusy();
        // 按班问：DS 的 groupWork 契约里 isBusy(groupId) 才是本班的账，不做全局兜底，
        // 否则别班在跑会把本班结课一直拖到 90 秒超时。
        return Boolean(internal) || Boolean(classOps?.isBusy(groupId));
      },
    };
    const oneBotRouter = createRouter({
      classOps,
      classIdle,
      classIdleWaiters,
      config,
      logger,
      api,
      configuredGroup: (groupId) =>
        configuredGroups.config?.groups.some((group) => group.id === groupId) ?? false,
      sender: new OneBotMessageSender(api),
      allowSmartParticipation: true,
      deliveryLedger,
      speechRenderer: config.TTS_ENABLED
        ? new ChloeSpeechRenderer({
            provider:
              config.TTS_PROVIDER === 'doubao'
                ? new DoubaoTtsProvider({
                    apiKey: config.DOUBAO_TTS_API_KEY!,
                    timeoutMs: config.TTS_TIMEOUT_MS,
                    maxBytes: config.TTS_MAX_AUDIO_BYTES,
                  })
                : new MimoTtsProvider({
                    baseUrl: config.MIMO_BASE_URL,
                    apiKey: config.MIMO_API_KEY!,
                    voice: config.TTS_VOICE,
                    timeoutMs: config.TTS_TIMEOUT_MS,
                    maxBytes: config.TTS_MAX_AUDIO_BYTES,
                  }),
            temporaryDirectory: config.TEMP_TTS_DIR,
            maxCharacters: config.TTS_MAX_CHARACTERS,
            maxDurationSeconds: config.TTS_MAX_DURATION_SECONDS,
            maxConcurrent: config.TTS_MAX_CONCURRENT,
          })
        : undefined,
      database,
      knowledgeSearch,
      llmProvider,
      asrProvider,
      audioPreprocessor,
      studentMemory,
      personalRecall: new PrismaPersonalRecall(database.client, groupLabels),
      verifyStaffQq,
      socialContextService,
      pronunciationProvider,
      memberProfiles,
      groupContextService,
      lessonAliases,
      groupLevelService,
      webSearch,
      onGroupMemberLeave,
      onBotLeaveGroup,
      onBotJoinGroup,
      visionProvider,
      visionEnabled: config.VISION_ENABLED,
    });
    const debugSender = new CapturingMessageSender();
    const debugRouter = createRouter({
      config,
      logger,
      api,
      sender: debugSender,
      database,
      knowledgeSearch,
      llmProvider,
      asrProvider,
      audioPreprocessor,
      studentMemory,
      socialContextService,
      pronunciationProvider,
      memberProfiles,
      groupContextService,
      lessonAliases,
      groupLevelService,
      webSearch,
      onGroupMemberLeave,
      onBotLeaveGroup,
      onBotJoinGroup,
      visionProvider,
      visionEnabled: config.VISION_ENABLED,
    });

    logger.info(
      {
        knowledgeFiles: loadedKnowledge.files.length,
        knowledgeChunks: knowledgeIndex.size,
        librarySources: librarySourceCount,
        skippedKnowledgeFiles: loadedKnowledge.skippedFiles.length,
      },
      '课程知识库已加载',
    );
    const echoLife = config.ONEBOT_READ_ONLY ? undefined : startEchoLife(config, logger);
    if (
      !config.ONEBOT_READ_ONLY &&
      config.GROUP_SURF_ENABLED &&
      config.QQ_TRANSPORT === 'onebot' &&
      config.LLM_PROVIDER === 'openai-compatible' &&
      config.BOT_QQ &&
      webSearch &&
      managedClassArchive
    ) {
      const ops = readClassOpsConfig(config.CLASS_OPS_CONFIG_PATH);
      const groups = (ops?.outboundGroupNotificationsEnabled ? ops.groups : [])
        .filter((group) => !group.statisticsOnly)
        .map((group) => ({ id: group.id, code: group.classCode }));
      if (groups.length) {
        const login = new LifeGateway({
          baseUrl: config.ONEBOT_HTTP_BASE_URL,
          token: config.ONEBOT_ACCESS_TOKEN,
        });
        const sender = new OneBotHttpClient({
          baseUrl: config.ONEBOT_HTTP_BASE_URL,
          readOnly: config.ONEBOT_READ_ONLY,
          accessToken: config.ONEBOT_ACCESS_TOKEN,
          timeoutMs: config.ONEBOT_HTTP_TIMEOUT_MS,
          retries: 0,
        });
        groupSurf = new EchoGroupSurf({
          dbPath: './data/echo-group-surf.db',
          groups,
          provider: createLlmProvider(config, logger, 'group.surf'),
          search: webSearch,
          optedIn: (groupId) =>
            Boolean(
              managedClassArchive?.surfOptedIn(groupId) &&
              !managedClassArchive.automationPaused(groupId),
            ),
          getRecent: (groupId) => groupContextService.getRecent(groupId, 30),
          online: () => login.confirmAccount(config.BOT_QQ!),
          send: async (groupId, text) => {
            if (
              !groups.some((group) => group.id === groupId) ||
              !(await login.confirmAccount(config.BOT_QQ!)) ||
              !managedClassArchive?.surfOptedIn(groupId) ||
              managedClassArchive.automationPaused(groupId)
            )
              throw Error('当前账号或班群无法确认');
            const receipt = await sender.sendGroupMessage(groupId, [
              { type: 'text', data: { text } },
            ]);
            if (!receipt.messageId || receipt.messageId === '0') throw Error('群发未取得回执');
            return receipt.messageId;
          },
          noteSent: (groupId, text) => groupContextService.pushBotReply(groupId, text),
          log: (info) => logger.info(info, 'Echo 班群自主分享决策'),
        });
        groupSurf.start();
        logger.info({ classes: groups.map((group) => group.code) }, 'Echo 班群自主分享已启用');
      }
    }

    return {
      oneBotRouter,
      /**
       * Codex 6-7 的三条接口就在这一行落地：router 登记表（群消息 + 定时 tick）→
       * 日精进内部反思（TeachingAutomation.waitForInternalWork，内含 ReflectionAutomation）→
       * capture→drain 队列（ClassOpsService.waitForClassIdle），等完复查一轮，不干净再来；
       * 总时限 90s，超时抛错，绝不在还有活的时候往下走删数据。
       * waitClassIdle 是这份循环的唯一实现，这里只负责把三路来源交进去。
       */
      waitForClassIdle: (groupId: string) => waitClassIdle(classIdle, groupId, classIdleWaiters),
      debugRouter,
      debugSender,
      database,
      api,
      knowledgeFileCount: loadedKnowledge.files.length,
      knowledgeChunkCount: knowledgeIndex.size,
      librarySourceCount,
      official: api instanceof OfficialQqClient ? api : undefined,
      groupSurfEnabled: Boolean(groupSurf),
      classOps,
      teachingAutomation,
      maintenance,
      enrollment,
      close: async () => {
        await groupSurf?.close();
        await echoLife?.close();
        await Promise.all([oneBotRouter.close(), debugRouter.close()]);
        await dailyShare?.close();
        await Promise.all(insightSchedules.map((schedule) => schedule.close()));
        await Promise.all([...teachingAutomations.values()].map((item) => item.close()));
        // 维护任务可能正写到一半：先停定时器，再等这一轮收尾（最多 5 秒），最后才断开数据库。
        maintenance.close();
        await Promise.race([
          maintenance.idle(),
          new Promise<void>((resolve) => setTimeout(resolve, 5_000).unref()),
        ]);
        await classOps?.close();
        enrollment?.close();
        if (api instanceof OfficialQqClient) await api.stop();
        await database.disconnect();
      },
    };
  } catch (error) {
    await database.disconnect().catch(() => undefined);
    throw error;
  }
}
