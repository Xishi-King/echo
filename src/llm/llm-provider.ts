import type { ConversationTurn } from '../conversation/conversation-service.js';
import type { GroupContextEntry } from '../conversation/group-context-service.js';
import type { KnowledgeChunk } from '../knowledge/types.js';
import type { PronunciationInfo } from '../search/pronunciation.js';
import type { WebSearchResult } from '../search/web-search.js';
import type { MentionedMember, SourceType, VoiceEvidence } from '../services/types.js';
import type { ReplyDelivery } from '../speech/reply-delivery.js';

export interface LlmInput {
  /** Non-personal request category for token accounting, never user-controlled authority. */
  purpose?: string;
  /** Owner-private-only verified operational facts and available actions. Never exposed in student chats. */
  operationsContext?: string;
  attentionOnly?: boolean;
  voicePractice?: { feedbackRequested: boolean; audioDurationMs?: number; wordCount: number };
  deliveryControl?: { defaultMode: ReplyDelivery; textOnly?: boolean; allowSilence?: boolean };
  jsonOutput?: boolean;
  /** This turn will additionally be synthesized using the configured Chloe voice. */
  speechReplyRequested?: boolean;
  studentQuestion: string;
  sourceType: SourceType;
  knowledgeChunks: KnowledgeChunk[];
  hasHighRelevance: boolean;
  /** 学生是否明确指向了某课/课文/作业等课程内容。 */
  courseReferenced?: boolean;
  /** 覆盖默认系统提示词（例如语音评分专用提示词）。 */
  systemPromptOverride?: string;
  /** 覆盖默认用户提示词，与 systemPromptOverride 配套使用。 */
  userPromptOverride?: string;
  /** 覆盖单次调用的最大输出 token 数。 */
  maxTokensOverride?: number;
  /** 覆盖单次调用的采样温度。 */
  temperatureOverride?: number;
  conversationHistory: ConversationTurn[];
  /** 群里最近几条消息（可能是其他学生说的），只在当前问题有指代时才提供。 */
  groupContext?: GroupContextEntry[];
  /** 学生引用的上一条消息文字内容。 */
  quotedText?: string;
  /** 消息里被 @ 的其他群成员（机器人不是他们中的任何一位）。 */
  mentionedMembers?: MentionedMember[];
  /** 系统解析后的 @ 指代提示（例如“消息里的他指林小禾.Ansel”），优先级高于群聊历史。 */
  mentionHint?: string;
  /** 跨会话人物关系提示（例如谁在另一段对话提到过谁、谁刚加了好友），用于认人和接话。 */
  personHints?: string[];
  /** 本条消息里 QQ 表情的名称，供 AI 理解表情含义。 */
  faceNames?: string[];
  /** 本条消息是否 @ 了全体（群通知/任务/催办）。 */
  atAll?: boolean;
  /** 本条消息附带几张图片。 */
  imageCount?: number;
  /** 本条消息附带的特殊卡片（例如“QQ秀”）。 */
  specialCards?: string[];
  /** 视觉识别出的图片内容描述（未开启视觉识别时为 undefined）。 */
  imageDescription?: string;
  /** 允许大模型在课程/联网资料都缺失时，用自身语言知识回答并注明来源待确认。 */
  searchFallback?: boolean;
  memoryNotes?: string[];
  webResults?: WebSearchResult[];
  /** 学生在群里/私聊里的称呼。 */
  studentDisplayName?: string;
  /** 机器人当前配置的名字（BOT_NAME），用于介绍自己。 */
  botName?: string;
  /**
   * 词典查到的标准音标与真人发音链接（美式为主）。
   * 只在学生问“怎么读/音标/重音”时提供，供大模型回答读音类问题。
   */
  pronunciationInfo?: PronunciationInfo;
  /**
   * 允许大模型在知识库没有高相关资料时，用常识自然回答日常/闲聊问题；
   * 课程作业、课文、教学要求和敏感事务仍然必须转人工。
   */
  generalChatAllowed?: boolean;
  /** 这一句可能在问什么（身份/功能/评分标准/Free Talk 等）。只是提示，不是固定回复。 */
  turnHints?: string[];
  /** 当前练习目标的可读说明；没有练习目标时不传。 */
  learningState?: string;
  /** 学生当前适合的表达难度与班级上限。 */
  levelProfile?: string;
  /** 语音消息的真实证据；没有语音时不传。 */
  voiceEvidence?: VoiceEvidence;
  /** 模型按需检索回来的证据（由服务端格式化，已经去掉内部路径）。 */
  lookupNotes?: string[];
  /** 是否允许模型发起一次按需检索。 */
  retrievalAllowed?: boolean;
  /** 第二次生成时要求给出可核对的具体纠错。 */
  correctionStrict?: boolean;
  /** 学生这一轮明确要改错/点评；首轮就挂纠错合同，而不是等重试。 */
  correctionRequested?: boolean;
  /** 可以给建议，但不能给正式分数/等级/升班结论。 */
  noOfficialJudgement?: boolean;
  /** 学生问的内容超出本班级别；不要展开具体课文，只说明范围并给本班内替代。 */
  outOfLevel?: { requested: string; ceiling: string };
  /** 视觉服务本次不可用（不是永久不能看图）。 */
  mediaUnavailable?: boolean;
}

export interface LlmOutput {
  shouldReply?: boolean;
  delivery?: ReplyDelivery;
  text: string;
  provider: string;
  model?: string;
  needsHumanHandoff?: boolean;
  handoffReason?: 'knowledge_not_found' | 'formal_teaching_judgement';
}

export interface LlmProvider {
  generateReply(input: LlmInput): Promise<LlmOutput>;
}
