import type { FastifyBaseLogger } from 'fastify';

import { extractReplyId, extractText, hasAtAllSegment } from '../onebot/event-parser.js';
import type { OneBotHttpApi, OneBotMessageEvent, OneBotMessageSegment } from '../onebot/types.js';
import { normalizeOneBotId } from '../onebot/types.js';

export class TriggerChecker {
  public constructor(
    private readonly api: OneBotHttpApi,
    private readonly configuredBotId: string | undefined,
    private readonly logger: FastifyBaseLogger,
    private readonly replyToAtAll = false,
  ) {}

  public botIdFor(event: OneBotMessageEvent): string {
    return this.configuredBotId ?? String(event.self_id);
  }

  public async isTriggered(
    event: OneBotMessageEvent,
    segments: OneBotMessageSegment[],
  ): Promise<boolean> {
    if (event.message_type === 'private') return true;

    const botId = this.botIdFor(event);
    if (this.replyToAtAll && hasAtAllSegment(segments)) return true;

    const mentioned = segments.some((segment) => {
      if (segment.type !== 'at') return false;
      return String(segment.data.qq ?? segment.data.user_id) === botId;
    });
    if (mentioned) return true;

    const replySegment = segments.find((segment) => segment.type === 'reply');
    if (!replySegment) {
      const hasOtherMention = segments.some((segment) => segment.type === 'at');
      return (
        !hasOtherMention && /^\s*(?:echo|小比熊)\s*[，,:：、]\s*\S/iu.test(extractText(segments))
      );
    }
    const embeddedSender = replySegment.data.user_id ?? replySegment.data.qq;
    if (
      (typeof embeddedSender === 'string' || typeof embeddedSender === 'number') &&
      String(embeddedSender) === botId
    ) {
      return true;
    }

    const replyId = extractReplyId(segments);
    if (!replyId) return false;
    try {
      const referenced = await this.api.getMessage(replyId);
      return (
        normalizeOneBotId(referenced.senderUserId) === botId ||
        normalizeOneBotId(referenced.userId) === botId
      );
    } catch (error) {
      this.logger.warn({ err: error, replyId }, '无法核验被引用消息，群聊保持安静');
      return false;
    }
  }
}
