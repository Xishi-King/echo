import type { FastifyBaseLogger } from 'fastify';

import {
  cleanBotAddressing,
  extractAtMentions,
  extractFaceNames,
  extractReplyId,
  extractSpecialCards,
  extractText,
  hasAtAllSegment,
  normalizeMessageSegments,
} from '../onebot/event-parser.js';
import type { OneBotHttpApi, OneBotMessageEvent, OneBotMessageSegment } from '../onebot/types.js';
import type { GroupContextService } from '../conversation/group-context-service.js';
import type { MemberProfileService } from '../members/member-profile-service.js';
import type { ProcessUserTextService } from '../services/process-user-text.js';
import type { MentionedMember, ProcessUserTextOutput, SourceType } from '../services/types.js';
import type { VisionProvider } from '../vision/vision-provider.js';
import type { MessageRepository } from '../database/message-repository.js';
import { QuietTurnBuffer, quietWindowFor } from '../conversation/quiet-turn-buffer.js';
import { buildChatKey } from '../services/types.js';
import type { MessageHandlerContext } from './message-handler.js';

interface IncomingText {
  event: OneBotMessageEvent;
  segments: OneBotMessageSegment[];
  botId: string;
  attentionOnly?: boolean;
  recentImages?: RecentImages;
}

interface RecentImages {
  segments: OneBotMessageSegment[];
  at: number;
  messageId: string;
}

export function refersToRecentImage(text: string): boolean {
  return /(?:这|那|刚才|上[一面]|前面).{0,8}(?:图|截图|照片|表情包)|(?:图|截图|照片|表情包).{0,12}(?:什么意思|啥意思|怎么|什么|看|读|识别)|^(?:看看|看一下|看下|这是什么|这是啥|这个呢|你看懂了吗)[呀啊吗呢。！!？?～~]*$/u.test(
    text.trim(),
  );
}

export interface TextMessageHandlerDependencies {
  memberProfiles?: MemberProfileService;
  groupContextService?: GroupContextService;
  api?: OneBotHttpApi;
  visionProvider?: VisionProvider;
  logger?: FastifyBaseLogger;
  messageRepository?: MessageRepository;
  burstQuietMs?: number;
  burstMaxWaitMs?: number;
  maxInputLength?: number;
}

export class TextMessageHandler {
  private readonly turnBuffer?: QuietTurnBuffer<IncomingText, ProcessUserTextOutput>;
  private readonly recentImages = new Map<string, RecentImages>();
  public constructor(
    private readonly processor: ProcessUserTextService,
    private readonly dependencies: TextMessageHandlerDependencies = {},
  ) {
    if (dependencies.burstQuietMs && dependencies.messageRepository) {
      this.turnBuffer = new QuietTurnBuffer({
        quietMs: dependencies.burstQuietMs,
        maxWaitMs: dependencies.burstMaxWaitMs ?? 6000,
        handle: (items) => this.handleBatch(items),
      });
    }
  }

  public async close(): Promise<void> {
    await this.turnBuffer?.close();
    this.recentImages.clear();
  }

  public observeImages(event: OneBotMessageEvent, segments: OneBotMessageSegment[]): void {
    if (!this.dependencies.visionProvider) return;
    const images = segments.filter((segment) => segment.type === 'image');
    if (!images.length) return;
    const key = buildChatKey(
      String(event.user_id),
      event.message_type === 'group' ? String(event.group_id) : undefined,
    );
    for (const [storedKey, entry] of this.recentImages)
      if (Date.now() - entry.at > 10 * 60_000) this.recentImages.delete(storedKey);
    if (this.recentImages.size >= 200 && !this.recentImages.has(key))
      this.recentImages.delete(this.recentImages.keys().next().value!);
    this.recentImages.set(key, {
      segments: images,
      at: Date.now(),
      messageId: String(event.message_id),
    });
  }

  public clearImageContext(groupId: string, userId?: string): void {
    const prefix = `group:${groupId}:user:`;
    if (userId) this.recentImages.delete(prefix + userId);
    else
      for (const key of this.recentImages.keys())
        if (key.startsWith(prefix)) this.recentImages.delete(key);
  }

  private async describeImages(
    segments: OneBotMessageSegment[],
    question: string,
    label: string,
    messageId: string,
  ): Promise<string | undefined> {
    if (!this.dependencies.visionProvider || !this.dependencies.api) return undefined;
    const images = segments.filter((segment) => segment.type === 'image');
    if (!images.length) return undefined;
    const details = await Promise.all(
      images.slice(0, 4).map(async (segment, index) => {
        try {
          const reference = segment.data.file ?? segment.data.file_id;
          const providedUrl = typeof segment.data.url === 'string' ? segment.data.url : undefined;
          let image;
          if (typeof reference === 'string') {
            try {
              image = await this.dependencies.api!.getImage(reference);
            } catch {
              if (!providedUrl) throw new Error('图片缓存不可用');
            }
          }
          const recordFile = image?.file;
          const description = await this.dependencies.visionProvider!.describeImage({
            file: recordFile && !/^https?:/iu.test(recordFile) ? recordFile : undefined,
            url:
              image?.url ||
              (recordFile && /^https?:/iu.test(recordFile) ? recordFile : undefined) ||
              providedUrl,
            question,
          });
          return `${label}第${index + 1}张：${description}`;
        } catch {
          this.dependencies.logger?.warn(
            { messageId, imageIndex: index + 1 },
            '图片读取或识别未完成，不使用其他消息猜测',
          );
          return `${label}第${index + 1}张：图片未成功读取或识别，不能判断画面或文字；不得拿旁边的群消息冒充图片内容。`;
        }
      }),
    );
    if (images.length > 4)
      details.push(`本次只读取前4张，其余${images.length - 4}张尚未识别，不能声称已看完。`);
    return details.join('\n');
  }

  private async resolveMentionedMembers(
    segments: OneBotMessageSegment[],
    botId: string,
    groupId?: string,
  ): Promise<MentionedMember[] | undefined> {
    if (!groupId || !this.dependencies.memberProfiles) return undefined;
    const mentions = extractAtMentions(segments).filter((mention) => mention.qqId !== botId);
    if (mentions.length === 0) return undefined;
    const resolved: MentionedMember[] = [];
    for (const mention of mentions) {
      const displayName = await this.dependencies.memberProfiles.resolveDisplayName(
        mention.qqId,
        groupId,
      );
      resolved.push({ userId: mention.qqId, displayName });
    }
    return resolved;
  }

  public async handle(
    event: OneBotMessageEvent,
    segments: OneBotMessageSegment[] = normalizeMessageSegments(event.message),
    botId = String(event.self_id),
    context?: MessageHandlerContext,
  ): Promise<ProcessUserTextOutput> {
    const key = buildChatKey(
      String(event.user_id),
      event.message_type === 'group' ? String(event.group_id) : undefined,
    );
    // An empty ping must not jump past the answer already being prepared for this student.
    if (context?.attentionOnly && this.turnBuffer?.hasPending(key))
      return { status: 'blocked', reply: '', knowledgeChunkIds: [] };
    this.observeImages(event, segments);
    const item = {
      event,
      segments,
      botId,
      attentionOnly: context?.attentionOnly,
      recentImages: this.recentImages.get(key),
    };
    if (!this.turnBuffer) return this.handleBatch([item]);
    const text = extractText(segments);
    const canMerge =
      !normalizeMessageSegments(event.message).some((segment) => segment.type === 'reply') &&
      segments.every((segment) =>
        ['text', 'face', ...(this.dependencies.visionProvider ? ['image'] : [])].includes(
          segment.type,
        ),
      ) &&
      text.length <= (this.dependencies.maxInputLength ?? 4000) / 8 &&
      !/^(?:菜单|帮助|help|menu|评分标准)[。！？.!?]*$/iu.test(text.trim());
    return this.turnBuffer.enqueue(
      key,
      item,
      canMerge,
      context?.attentionOnly
        ? Math.max(2000, this.dependencies.burstQuietMs!)
        : quietWindowFor(text, this.dependencies.burstQuietMs!),
    );
  }

  private async handleBatch(items: IncomingText[]): Promise<ProcessUserTextOutput> {
    const last = items.at(-1)!;
    const botId = last.botId;
    const event: OneBotMessageEvent =
      items.length === 1
        ? last.event
        : {
            ...last.event,
            message: items.flatMap((item, index) => [
              ...(index ? [{ type: 'text', data: { text: '\n' } }] : []),
              ...item.segments,
            ]),
          };
    const segments = items.length === 1 ? last.segments : normalizeMessageSegments(event.message);
    const cleaned = cleanBotAddressing(segments, botId);
    const attentionOnly = items.every((item) => item.attentionOnly);
    const text = attentionOnly
      ? '@Echo'
      : items.length > 1
        ? items
            .filter((item) => !item.attentionOnly)
            .map((item) => extractText(cleanBotAddressing(item.segments, botId)))
            .join('\n')
        : extractText(cleaned);
    const groupId =
      event.message_type === 'group' && event.group_id !== undefined
        ? String(event.group_id)
        : undefined;
    const mentionedMembers = await this.resolveMentionedMembers(
      normalizeMessageSegments(event.message),
      botId,
      groupId,
    );
    const faceNames = extractFaceNames(normalizeMessageSegments(event.message));
    const atAll = hasAtAllSegment(normalizeMessageSegments(event.message));
    const segmentsForMedia = normalizeMessageSegments(event.message);
    const imageCount = segmentsForMedia.filter((segment) => segment.type === 'image').length;
    const specialCards = extractSpecialCards(segmentsForMedia);
    let imageDescription = await this.describeImages(
      segmentsForMedia,
      text,
      '当前图片',
      String(event.message_id),
    );
    const hasQuote = Boolean(extractReplyId(segmentsForMedia));
    const recent = last.recentImages;
    if (
      !imageCount &&
      !hasQuote &&
      recent &&
      Date.now() - recent.at < 10 * 60_000 &&
      (refersToRecentImage(text) || Date.now() - recent.at < 30_000)
    )
      imageDescription = await this.describeImages(
        recent.segments,
        text,
        '当前学生刚才发送的图片（非本条新图）',
        String(event.message_id),
      );
    const sourceType: SourceType = groupId ? 'group_text' : 'private_text';
    const studentDisplayName = await this.dependencies.memberProfiles?.resolveDisplayName(
      String(event.user_id),
      groupId,
      { nickname: event.sender?.nickname, card: event.sender?.card },
    );
    let quotedText: string | undefined;
    const replyId = extractReplyId(normalizeMessageSegments(event.message));
    if (replyId && this.dependencies.api) {
      try {
        const referenced = await this.dependencies.api.getMessage(replyId);
        quotedText = referenced.text;
        const quotedImages =
          referenced.segments?.filter((segment) => segment.type === 'image') ?? [];
        if (quotedImages.length) {
          if (this.dependencies.visionProvider) {
            const description = await this.describeImages(
              quotedImages,
              text,
              '引用图片',
              String(event.message_id),
            );
            quotedText = [quotedText, `引用图片内容：${description}`].filter(Boolean).join('\n');
          } else {
            quotedText = [
              quotedText,
              '引用了一张图片，但当前没有开启图片识别。不要根据群聊历史猜测图片内容。',
            ]
              .filter(Boolean)
              .join('\n');
          }
        } else if (!quotedText) {
          quotedText = '引用消息没有可读取的文字内容。不要根据群聊历史猜测其内容。';
        }
      } catch (error) {
        this.dependencies.logger?.warn({ err: error, replyId }, '获取引用内容失败');
        quotedText = '引用内容暂时无法读取。不要根据群聊历史猜测其内容。';
      }
    }

    if (groupId) {
      for (const item of items)
        await this.dependencies.groupContextService?.pushStudentText(groupId, {
          userId: String(event.user_id),
          displayName: studentDisplayName,
          text: extractText(item.segments),
        });
    }

    // Keep every original message for the teacher archive; only the final one owns the reply.
    for (const item of items.slice(0, -1)) {
      await this.dependencies.messageRepository?.start({
        messageId: String(item.event.message_id),
        userId: String(event.user_id),
        groupId,
        chatKey: buildChatKey(String(event.user_id), groupId),
        sourceType,
        originalText: extractText(item.segments),
        messageTime: new Date(item.event.time * 1000),
      });
    }

    const result = await this.processor.process({
      text,
      attentionOnly,
      originalText: items.length > 1 ? extractText(last.segments) : undefined,
      userId: String(event.user_id),
      groupId,
      sourceType,
      messageId: String(event.message_id),
      messageTime: new Date(event.time * 1000),
      studentDisplayName,
      quotedText,
      mentionedMembers,
      faceNames,
      atAll,
      imageCount,
      specialCards,
      imageDescription,
    });
    for (const item of items.slice(0, -1)) {
      if (result.status === 'failed') {
        await this.dependencies.messageRepository?.fail(
          String(item.event.message_id),
          'MERGED_TURN_FAILURE',
          '同一轮连续消息未完成',
          false,
        );
        continue;
      }
      await this.dependencies.messageRepository?.complete(String(item.event.message_id), {
        status: result.status === 'blocked' ? 'BLOCKED' : 'COMPLETED',
        replyText: '',
        knowledgeChunkIds: [],
      });
    }
    if (groupId && result.reply?.trim()) {
      await this.dependencies.groupContextService?.pushBotReply(groupId, result.reply);
    }
    return result;
  }
}
