import { z } from 'zod';

import type { OneBotMessageEvent, OneBotMessageSegment } from './types.js';
import { QQ_FACE_NAMES } from './qq-faces.js';

const idSchema = z.union([z.string(), z.number()]);
const messageSegmentSchema = z.object({
  type: z.string(),
  data: z.record(z.string(), z.unknown()).default({}),
});

const messageEventSchema = z.object({
  time: z.number().default(() => Math.floor(Date.now() / 1000)),
  self_id: idSchema,
  post_type: z.enum(['message', 'message_sent']),
  message_type: z.enum(['private', 'group']),
  sub_type: z.string().optional(),
  message_id: idSchema,
  user_id: idSchema,
  group_id: idSchema.optional(),
  message: z.union([z.string(), z.array(messageSegmentSchema)]),
  raw_message: z.string().optional(),
  sender: z
    .object({
      user_id: idSchema.optional(),
      nickname: z.string().optional(),
      card: z.string().optional(),
      role: z.string().optional(),
    })
    .optional(),
});

export function parseOneBotEvent(payload: unknown): OneBotMessageEvent | undefined {
  let candidate = payload;
  if (Buffer.isBuffer(candidate)) candidate = candidate.toString('utf8');
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate) as unknown;
    } catch {
      return undefined;
    }
  }

  const parsed = messageEventSchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}

const noticeEventSchema = z.object({
  time: z.number().default(() => Math.floor(Date.now() / 1000)),
  self_id: idSchema,
  post_type: z.literal('notice'),
  notice_type: z.string(),
  group_id: idSchema.optional(),
  user_id: idSchema.optional(),
  operator_id: idSchema.optional(),
});

export interface OneBotNoticeEvent {
  time: number;
  selfId: number | string;
  postType: 'notice';
  noticeType: string;
  groupId?: number | string;
  userId?: number | string;
  operatorId?: number | string;
}

export function parseOneBotNoticeEvent(payload: unknown): OneBotNoticeEvent | undefined {
  let candidate = payload;
  if (Buffer.isBuffer(candidate)) candidate = candidate.toString('utf8');
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate) as unknown;
    } catch {
      return undefined;
    }
  }

  const parsed = noticeEventSchema.safeParse(candidate);
  if (!parsed.success) return undefined;
  return {
    time: parsed.data.time,
    selfId: parsed.data.self_id,
    postType: parsed.data.post_type,
    noticeType: parsed.data.notice_type,
    groupId: parsed.data.group_id,
    userId: parsed.data.user_id,
    operatorId: parsed.data.operator_id,
  };
}

export function normalizeMessageSegments(
  message: OneBotMessageEvent['message'],
): OneBotMessageSegment[] {
  return typeof message === 'string' ? [{ type: 'text', data: { text: message } }] : message;
}

export function extractText(segments: OneBotMessageSegment[]): string {
  return segments
    .filter((segment) => segment.type === 'text')
    .map((segment) => (typeof segment.data.text === 'string' ? segment.data.text : ''))
    .join(' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function extractRecordSegment(
  segments: OneBotMessageSegment[],
): OneBotMessageSegment | undefined {
  return segments.find((segment) => segment.type === 'record');
}

export function extractFaceId(segments: OneBotMessageSegment[]): string | undefined {
  const face = segments.find((segment) => segment.type === 'face');
  const id = face?.data.id ?? face?.data.qq ?? face?.data.face;
  return typeof id === 'string' || typeof id === 'number' ? String(id) : undefined;
}

function resolveFaceName(segment: OneBotMessageSegment): string | undefined {
  if (segment.type !== 'face') return undefined;
  const inlineName = segment.data.text ?? segment.data.name;
  if (typeof inlineName === 'string' && inlineName.trim()) return inlineName.trim();
  const id = segment.data.id ?? segment.data.qq ?? segment.data.face;
  return typeof id === 'string' || typeof id === 'number' ? QQ_FACE_NAMES[String(id)] : undefined;
}

/** 提取消息里所有 QQ 表情的名称（用于让 AI 理解表情含义），未知表情会被跳过。 */
export function extractFaceNames(segments: OneBotMessageSegment[]): string[] {
  const names: string[] = [];
  for (const segment of segments) {
    if (segment.type !== 'face') continue;
    const name = resolveFaceName(segment);
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

export function hasImageSegment(segments: OneBotMessageSegment[]): boolean {
  return segments.some((segment) => segment.type === 'image');
}

export function extractReplyId(segments: OneBotMessageSegment[]): string | undefined {
  const reply = segments.find((segment) => segment.type === 'reply');
  const id = reply?.data.id ?? reply?.data.message_id;
  return typeof id === 'string' || typeof id === 'number' ? String(id) : undefined;
}

export function cleanBotAddressing(
  segments: OneBotMessageSegment[],
  botId: string,
): OneBotMessageSegment[] {
  return segments.filter((segment) => {
    if (segment.type === 'reply') return false;
    if (segment.type !== 'at') return true;
    const target = segment.data.qq ?? segment.data.user_id;
    return String(target) !== botId;
  });
}

export interface AtMention {
  qqId: string;
}

/** 提取消息中所有 @ 的人（排除 @all 这类群提醒），用于把“@别人”的信息传给大模型。 */
export function extractAtMentions(segments: OneBotMessageSegment[]): AtMention[] {
  const seen = new Set<string>();
  const mentions: AtMention[] = [];
  for (const segment of segments) {
    if (segment.type !== 'at') continue;
    const target = segment.data.qq ?? segment.data.user_id;
    const qqId =
      typeof target === 'string' || typeof target === 'number' ? String(target) : undefined;
    if (!qqId || qqId === 'all' || seen.has(qqId)) continue;
    seen.add(qqId);
    mentions.push({ qqId });
  }
  return mentions;
}

/** 判断消息里是否包含 @全体（qq=all 或 type=all）。 */
export function hasAtAllSegment(segments: OneBotMessageSegment[]): boolean {
  return segments.some((segment) => {
    if (segment.type !== 'at') return false;
    const target = segment.data.qq ?? segment.data.user_id ?? segment.data.type;
    return String(target).toLowerCase() === 'all';
  });
}

/** 识别 json 卡片里的特殊内容（目前只识别 QQ秀），用于让 AI 知道学生发的是什么东西。 */
export function extractSpecialCards(segments: OneBotMessageSegment[]): string[] {
  const names: string[] = [];
  for (const segment of segments) {
    if (segment.type !== 'json') continue;
    const raw = JSON.stringify(segment.data ?? {}).toLowerCase();
    if (/qqshow|qq秀/iu.test(raw) && !names.includes('QQ秀')) names.push('QQ秀');
  }
  return names;
}
