import type { SpeechRequest } from '../speech/speech-policy.js';
import type { ReplyDelivery } from '../speech/reply-delivery.js';
export type SourceType = 'private_text' | 'private_voice' | 'group_text' | 'group_voice';

export interface MentionedMember {
  userId: string;
  displayName?: string;
}

/**
 * 语音消息里“系统真的知道”的事实。
 * 只有转写文本、时长、词数和 ASR 置信度；没有音素、音高或共振峰数据。
 */
export interface VoiceEvidence {
  audioDurationMs?: number;
  wordCount: number;
  speechRateWpm?: number;
  asrConfidence?: number;
  asrProvider?: string;
}

export interface ProcessUserTextInput {
  /** Internal: an empty @ is a social cue, not a missing question error. */
  attentionOnly?: boolean;
  voicePractice?: { feedbackRequested: boolean; audioDurationMs?: number; wordCount: number };
  /** 这一条语音的可核对事实（时长、词数、语速、转写置信度）。 */
  voiceEvidence?: VoiceEvidence;
  /** Internal output plan; set by the processor, never accepts student file paths. */
  speechRequest?: SpeechRequest;
  delivery?: ReplyDelivery;
  textOnly?: boolean;
  /** Internal: ambient group voice may be directed to someone else. */
  allowSilence?: boolean;
  ambientApproved?: boolean;
  text: string;
  /** Internal: preserve the final raw message while text contains an accumulated turn. */
  originalText?: string;
  userId: string;
  groupId?: string;
  sourceType: SourceType;
  messageId: string;
  messageTime?: Date;
  /** 学生当前在群里的称呼（群名片优先，其次 QQ 昵称），用于个性化回复。 */
  studentDisplayName?: string;
  /** 学生引用的上一条消息文字内容（引用机器人消息继续提问时使用）。 */
  quotedText?: string;
  /** 消息里被 @ 的其他群成员（不包含机器人自身）。 */
  mentionedMembers?: MentionedMember[];
  /** 消息里 QQ 表情的名称（例如“期待”“撇嘴”），供 AI 理解表情含义。 */
  faceNames?: string[];
  /** 本条消息是否 @ 了全体。 */
  atAll?: boolean;
  /** 本条消息附带几张图片。 */
  imageCount?: number;
  /** 本条消息附带的特殊卡片（例如“QQ秀”）。 */
  specialCards?: string[];
  /** 视觉识别出的图片内容描述（未开启视觉识别时为 undefined）。 */
  imageDescription?: string;
}

export interface ProcessUserTextOutput {
  status: 'replied' | 'handed_off' | 'blocked' | 'failed';
  reply: string;
  outboundMessageId?: string;
  knowledgeChunkIds: string[];
  handoffReason?: string;
}

export function buildChatKey(userId: string, groupId?: string): string {
  return groupId ? `group:${groupId}:user:${userId}` : `private:${userId}`;
}
