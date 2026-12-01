import { extractFaceId, hasImageSegment } from '../onebot/event-parser.js';
import type { OneBotMessageEvent, OneBotMessageSegment } from '../onebot/types.js';
import type { ReplyService } from '../services/reply-service.js';

export class UnsupportedMessageHandler {
  public constructor(private readonly replyService: ReplyService) {}

  public async handle(
    event: OneBotMessageEvent,
    segments: OneBotMessageSegment[] = [],
  ): Promise<void> {
    const faceId = extractFaceId(segments);
    const hasSticker = hasImageSegment(segments);
    const text = faceId
      ? '收到你的表情啦～ 😊'
      : hasSticker
        ? '这张图我这边没读到，可以发张清晰点的原图，或者用文字说一下图里是什么。'
        : '目前支持文字和语音消息。';
    await this.replyService.reply({
      text,
      userId: String(event.user_id),
      groupId:
        event.message_type === 'group' && event.group_id !== undefined
          ? String(event.group_id)
          : undefined,
      messageId: String(event.message_id),
      faceId,
    });
  }
}
