import { z } from 'zod';

const booleanFromString = (defaultValue: boolean) =>
  z
    .enum(['true', 'false'])
    .default(defaultValue ? 'true' : 'false')
    .transform((value) => value === 'true');

const optionalTrimmedString = z
  .string()
  .optional()
  .transform((value) => value?.trim() || undefined);

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    QQ_TRANSPORT: z.enum(['onebot', 'official']).default('onebot'),
    QQ_OFFICIAL_APP_ID: optionalTrimmedString,
    QQ_OFFICIAL_APP_SECRET: optionalTrimmedString,
    QQ_OFFICIAL_PROFILES: z.string().default('./data/official-profiles.json'),
    ONEBOT_WS_HOST: z.string().default('127.0.0.1'),
    ONEBOT_WS_PORT: z.coerce.number().int().min(1).max(65_535).default(6100),
    ONEBOT_WS_PATH: z.string().startsWith('/').default('/onebot/v11/ws'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    DEBUG_ENABLED: booleanFromString(true),
    ADMIN_ENABLED: booleanFromString(false),
    ADMIN_PUBLIC_NO_LOGIN: booleanFromString(false),
    ADMIN_HOST: z.string().default('127.0.0.1'),
    ADMIN_PORT: z.coerce.number().int().min(1).max(65_535).default(6101),
    ADMIN_OWNER_LOCAL_PORT: z.coerce.number().int().min(1).max(65_535).optional(),
    ADMIN_STAFF_CREDENTIALS_PATH: optionalTrimmedString,
    ADMIN_USERNAME: z.string().default('admin'),
    ADMIN_PASSWORD: optionalTrimmedString,
    TEAM_ACCESS_KEY: z
      .string()
      .regex(/^[A-Za-z0-9_-]{43,128}$/u)
      .optional(),
    ZOOM_CHAT_DIR: z.string().default('./data/zoom'),
    /** 投递台账：记录每条消息"发了/没发/不确定"，用于发送后核对，独立于数据库。 */
    DELIVERY_JOURNAL_DIR: z.string().default('./data/delivery-journal'),
    DELIVERY_JOURNAL_RETENTION_DAYS: z.coerce.number().int().min(1).max(90).default(7),
    CLASS_OPS_CONFIG_PATH: z.string().default('./data/class-ops-config.json'),
    CLASS_OPS_DB_PATH: z.string().default('./data/class-ops.db'),
    TEACHING_SITE_CONFIG_PATH: z.string().default('./data/teaching-integration.json'),

    BOT_QQ: optionalTrimmedString,
    BOT_NAME: z.string().trim().min(1).max(30).default('Echo'),
    ONEBOT_HTTP_BASE_URL: z.string().url().default('http://127.0.0.1:3000'),
    ONEBOT_ACCESS_TOKEN: optionalTrimmedString,
    ONEBOT_HTTP_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(10_000),
    /** 只允许明确只读的 OneBot 动作；不是数据库隔离或按班回退。 */
    ONEBOT_READ_ONLY: booleanFromString(false),

    ASR_PROVIDER: z.enum(['mock', 'tencent', 'mimo']).default('mock'),
    MOCK_ASR_TEXT: z.string().default('What does procrastination mean?'),
    TENCENT_SECRET_ID: optionalTrimmedString,
    TENCENT_SECRET_KEY: optionalTrimmedString,
    TENCENT_REGION: optionalTrimmedString,
    TENCENT_ASR_ENGINE_MODEL_TYPE: z.string().default('16k_en'),
    TENCENT_ASR_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(15_000),
    MIMO_API_KEY: optionalTrimmedString,
    MIMO_BASE_URL: z.string().url().default('https://api.xiaomimimo.com/v1'),
    MIMO_ASR_MODEL: z.enum(['mimo-v2.5-asr', 'mimo-v2.6-pro']).default('mimo-v2.5-asr'),
    MIMO_ASR_LANGUAGE: z.enum(['auto', 'zh', 'en']).default('auto'),
    MIMO_ASR_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(20_000),

    LLM_PROVIDER: z.enum(['local', 'mock', 'openai-compatible']).default('local'),
    LLM_BASE_URL: z.string().url().default('https://api.example.com/v1'),
    LLM_API_KEY: optionalTrimmedString,
    LLM_MODEL: optionalTrimmedString,
    LLM_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(20_000),
    LLM_MAX_TOKENS: z.coerce.number().int().min(64).max(65_536).default(1024),
    LLM_CONTEXT_WINDOW_TOKENS: z.coerce.number().int().min(0).max(1_048_576).default(0),
    LLM_HISTORY_MAX_TOKENS: z.coerce.number().int().min(0).max(1_048_576).default(32_768),
    LLM_MAX_CONCURRENT_CALLS: z.coerce.number().int().min(1).max(50).default(10),
    LLM_BREAKER_THRESHOLD: z.coerce.number().int().min(1).max(20).default(3),
    LLM_BREAKER_COOLDOWN_MS: z.coerce.number().int().min(0).max(600_000).default(30_000),
    LLM_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.8),
    LLM_REASONING_EFFORT: z.enum(['low', 'high', 'max']).default('low'),
    LLM_THINKING_MIN_TOKENS: z.coerce.number().int().min(1024).max(65_536).default(4096),
    LLM_STRUCTURED_MIN_TOKENS: z.coerce.number().int().min(4096).max(65_536).default(16_384),
    ALLOW_GENERAL_CHAT: booleanFromString(false),
    ALLOW_GROUP_VOICE_ALWAYS: booleanFromString(false),
    CHAT_BURST_QUIET_MS: z.coerce.number().int().min(0).max(5000).default(1500),
    CHAT_BURST_MAX_WAIT_MS: z.coerce.number().int().min(1000).max(15000).default(6000),
    GROUP_FOLLOW_UP_MS: z.coerce.number().int().min(0).max(600000).default(300000),
    GROUP_REPLY_AT_ALL: booleanFromString(true),
    GROUP_TEXT_REPLY_WITHOUT_AT: z.enum(['off', 'greetings', 'all']).default('off'),
    GROUP_SMART_PARTICIPATION_ENABLED: booleanFromString(false),
    GROUP_SURF_ENABLED: booleanFromString(false),
    GROUP_SURF_GROUP_IDS: z
      .string()
      .regex(/^(?:\d+(?:,\d+)*)?$/u)
      .default(''),
    GROUP_PARTICIPATION_DEBOUNCE_MS: z.coerce.number().int().min(100).max(30_000).default(6000),
    GROUP_PARTICIPATION_CHECK_INTERVAL_MS: z.coerce
      .number()
      .int()
      .min(1000)
      .max(600_000)
      .default(120_000),
    GROUP_PARTICIPATION_COOLDOWN_MS: z.coerce
      .number()
      .int()
      .min(60_000)
      .max(3_600_000)
      .default(900_000),
    GROUP_PARTICIPATION_DAILY_LIMIT: z.coerce.number().int().min(1).max(24).default(6),
    GROUP_VOICE_IGNORE_OTHER_PEOPLE: booleanFromString(true),
    BOT_ALIASES: z.string().default('老师,助教,机器人,小助手'),
    PROFILE_TTL_MINUTES: z.coerce.number().int().min(5).max(43_200).default(720),
    STUDENT_MEMORY_ENABLED: booleanFromString(true),
    STUDENT_MEMORY_MAX_NOTES: z.coerce.number().int().min(1).max(500).default(50),
    /** 第四阶段自然回合管线；关闭后回到“规则闸门优先”的旧行为。 */
    STUDENT_NATURAL_TURN_ENABLED: booleanFromString(true),
    /** 两份名单都为空时全开放；任一非空时，群与私信分别只按对应名单开放。 */
    STUDENT_NATURAL_TURN_GROUP_IDS: z
      .string()
      .regex(/^(?:\d+(?:,\d+)*)?$/u)
      .default(''),
    STUDENT_NATURAL_TURN_USER_IDS: z
      .string()
      .regex(/^(?:\d+(?:,\d+)*)?$/u)
      .default(''),
    /** 仅控制新增的 00:05 学情日报，不影响原有班级自动任务。 */
    INSIGHTS_DAILY_ENABLED: booleanFromString(true),
    INSIGHTS_DAILY_GROUP_IDS: z
      .string()
      .regex(/^(?:\d+(?:,\d+)*)?$/u)
      .default(''),
    /** 记住当前练习目标（复用 StudentMemory，不新增表）。 */
    LEARNING_STATE_ENABLED: booleanFromString(true),
    /** 允许模型在一次回复里主动请求一次检索。 */
    ON_DEMAND_RETRIEVAL_ENABLED: booleanFromString(true),
    WEB_SEARCH_ENABLED: booleanFromString(false),
    WEB_SEARCH_API_KEY: optionalTrimmedString,
    WEB_SEARCH_PROVIDER: z.enum(['auto', 'tavily', 'duckduckgo']).default('auto'),
    WEB_SEARCH_MAX_RESULTS: z.coerce.number().int().min(1).max(10).default(5),
    WEB_SEARCH_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(15_000),
    PRONUNCIATION_ENABLED: booleanFromString(true),
    PRONUNCIATION_PROVIDER: z.enum(['free', 'mock']).default('free'),
    PRONUNCIATION_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(10_000),
    VISION_ENABLED: booleanFromString(false),
    VISION_PROVIDER: z.enum(['mock', 'openai-compatible', 'deepseek']).default('mock'),
    /** 默认不把 mock 视觉结果当成真的看到了图片。 */
    VISION_ALLOW_MOCK: booleanFromString(false),
    VISION_BASE_URL: z.string().url().default('https://api.example.com/v1'),
    VISION_API_KEY: optionalTrimmedString,
    VISION_MODEL: optionalTrimmedString,
    VISION_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(20_000),
    VISION_MAX_IMAGE_BYTES: z.coerce.number().int().min(10_000).max(20_000_000).default(20_000_000),
    VOICE_ASSESSMENT_ENABLED: booleanFromString(true),
    VOICE_ASSESSMENT_PROVIDER: z.enum(['llm', 'mock']).default('llm'),
    VOICE_ASSESSMENT_DISCLAIMER: booleanFromString(true),
    VOICE_ASSESSMENT_MIN_TRANSCRIPT_WORDS: z.coerce.number().int().min(2).max(20).default(2),
    VOICE_ASSESSMENT_MAX_CANDIDATES: z.coerce.number().int().min(1).max(10).default(3),
    /** 文本匹配低于这个分数就不调用评测模型，避免每条语音都多花一次调用。 */
    VOICE_ASSESSMENT_MIN_MATCH_SCORE: z.coerce.number().min(0).max(1).default(0.5),
    VOICE_ASSESSMENT_MAX_TOKENS: z.coerce.number().int().min(256).max(8192).default(2048),
    VOICE_ASSESSMENT_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.3),
    MOCK_LLM_REPLY: optionalTrimmedString,

    DATABASE_URL: z.string().default('file:../data/milestone.db'),
    KNOWLEDGE_DIR: z.string().default('./knowledge'),
    KNOWLEDGE_TOP_K: z.coerce.number().int().min(1).max(10).default(4),
    KNOWLEDGE_MIN_SCORE: z.coerce.number().min(0).default(0.18),
    MILESTONE_LIBRARY_ENABLED: booleanFromString(true),
    MILESTONE_LIBRARY_DIR: z.string().default('./data/course-library'),
    CONTEXT_MAX_TURNS: z.coerce.number().int().min(1).max(20).default(8),
    CONTEXT_TTL_MINUTES: z.coerce.number().int().min(1).default(1440),

    RATE_LIMIT_USER_PER_MINUTE: z.coerce.number().int().min(1).default(10),
    RATE_LIMIT_GROUP_PER_MINUTE: z.coerce.number().int().min(1).default(30),
    MESSAGE_DEDUP_TTL_MINUTES: z.coerce.number().int().min(1).default(60),
    MAX_INPUT_LENGTH: z.coerce.number().int().min(1).max(20_000).default(4000),
    MAX_AUDIO_BYTES: z.coerce.number().int().min(1024).max(3_000_000).default(2_000_000),
    // MAX_AUDIO_BYTES bounds each recognition chunk, not a whole QQ recording.
    MAX_AUDIO_INPUT_BYTES: z.coerce.number().int().min(1024).max(128_000_000).default(64_000_000),
    MAX_AUDIO_DURATION_SECONDS: z.coerce.number().int().min(1).max(1800).default(1800),
    EXTERNAL_RETRY_COUNT: z.coerce.number().int().min(0).max(5).default(2),

    FFMPEG_PATH: z.string().default('ffmpeg'),
    FFPROBE_PATH: z.string().default('ffprobe'),
    TEMP_AUDIO_DIR: z.string().default('./data/temp-audio'),
    TTS_ENABLED: booleanFromString(false),
    TTS_PROVIDER: z.enum(['mimo', 'doubao']).default('mimo'),
    TTS_VOICE: z.literal('Chloe').default('Chloe'),
    DOUBAO_TTS_API_KEY: optionalTrimmedString,
    TTS_TIMEOUT_MS: z.coerce.number().int().min(1000).max(90_000).default(30_000),
    TTS_MAX_CHARACTERS: z.coerce.number().int().min(20).max(500).default(240),
    TTS_MAX_AUDIO_BYTES: z.coerce.number().int().min(1024).max(5_000_000).default(3_000_000),
    TTS_MAX_DURATION_SECONDS: z.coerce.number().int().min(1).max(60).default(45),
    TTS_MAX_CONCURRENT: z.coerce.number().int().min(1).max(5).default(2),
    TEMP_TTS_DIR: z.string().default('./data/temp-tts'),
  })
  .superRefine((env, context) => {
    if (
      env.VISION_ENABLED &&
      env.VISION_PROVIDER === 'deepseek' &&
      (!env.LLM_API_KEY || new URL(env.LLM_BASE_URL).hostname !== 'api.deepseek.com')
    ) {
      context.addIssue({
        code: 'custom',
        path: ['VISION_PROVIDER'],
        message: 'DeepSeek视觉复用模式需要现有DeepSeek官方接口与LLM_API_KEY',
      });
    }
    if (
      env.VISION_ENABLED &&
      env.VISION_PROVIDER === 'openai-compatible' &&
      (!env.VISION_API_KEY || !env.VISION_MODEL)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['VISION_PROVIDER'],
        message: '自定义视觉接口必须配置VISION_API_KEY和VISION_MODEL',
      });
    }
    if (
      env.TTS_ENABLED &&
      (env.QQ_TRANSPORT !== 'onebot' ||
        (env.TTS_PROVIDER === 'doubao' ? !env.DOUBAO_TTS_API_KEY : !env.MIMO_API_KEY))
    ) {
      context.addIssue({
        code: 'custom',
        path: ['TTS_ENABLED'],
        message:
          env.TTS_PROVIDER === 'doubao'
            ? '豆包语音回复需要 DOUBAO_TTS_API_KEY 和 OneBot 接入'
            : 'Chloe 语音回复需要 MiMo API Key 和 OneBot 接入',
      });
    }
    if (env.QQ_TRANSPORT === 'official') {
      if (env.ONEBOT_READ_ONLY) {
        context.addIssue({
          code: 'custom',
          path: ['ONEBOT_READ_ONLY'],
          message:
            '官方 QQ 接入不支持 ONEBOT_READ_ONLY；请使用独立假 OneBot 与虚构数据库进行隔离测试',
        });
      }
      for (const key of ['QQ_OFFICIAL_APP_ID', 'QQ_OFFICIAL_APP_SECRET'] as const) {
        if (!env[key])
          context.addIssue({ code: 'custom', path: [key], message: '官方 QQ 接入需要此凭证' });
      }
      if (env.BOT_QQ && env.BOT_QQ !== `official-bot:${env.QQ_OFFICIAL_APP_ID}`) {
        context.addIssue({
          code: 'custom',
          path: ['BOT_QQ'],
          message: '官方模式请留空 BOT_QQ，不能沿用普通 QQ 号',
        });
      }
    }
    if (env.ASR_PROVIDER === 'tencent') {
      if (!env.TENCENT_SECRET_ID) {
        context.addIssue({
          code: 'custom',
          path: ['TENCENT_SECRET_ID'],
          message: '腾讯云 ASR 模式需要 SecretId',
        });
      }
      if (!env.TENCENT_SECRET_KEY) {
        context.addIssue({
          code: 'custom',
          path: ['TENCENT_SECRET_KEY'],
          message: '腾讯云 ASR 模式需要 SecretKey',
        });
      }
    }

    if (env.ASR_PROVIDER === 'mimo') {
      if (!env.MIMO_API_KEY) {
        context.addIssue({
          code: 'custom',
          path: ['MIMO_API_KEY'],
          message: 'MiMo ASR 模式需要 API Key',
        });
      }
    }

    if (env.WEB_SEARCH_ENABLED && env.WEB_SEARCH_PROVIDER === 'tavily' && !env.WEB_SEARCH_API_KEY) {
      context.addIssue({
        code: 'custom',
        path: ['WEB_SEARCH_API_KEY'],
        message: 'Tavily 联网搜索模式需要 API Key',
      });
    }

    if (env.ADMIN_ENABLED && !env.ADMIN_PUBLIC_NO_LOGIN && !env.ADMIN_PASSWORD) {
      context.addIssue({
        code: 'custom',
        path: ['ADMIN_PASSWORD'],
        message: '开启公开管理端时需要设置 ADMIN_PASSWORD，或用 ADMIN_PUBLIC_NO_LOGIN=true 免登录',
      });
    }

    if (env.LLM_PROVIDER === 'openai-compatible') {
      if (!env.LLM_API_KEY) {
        context.addIssue({
          code: 'custom',
          path: ['LLM_API_KEY'],
          message: 'OpenAI 兼容模式需要 API Key',
        });
      }
      if (!env.LLM_MODEL) {
        context.addIssue({
          code: 'custom',
          path: ['LLM_MODEL'],
          message: 'OpenAI 兼容模式需要模型名',
        });
      }
    }
  });

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '环境变量'}: ${issue.message}`)
      .join('; ');
    throw new Error(`环境变量校验失败：${details}`);
  }
  if (parsed.data.QQ_TRANSPORT === 'official') {
    parsed.data.BOT_QQ = `official-bot:${parsed.data.QQ_OFFICIAL_APP_ID}`;
  }
  return parsed.data;
}
