import type { MessageSender } from '../onebot/message-sender.js';
import { enforceStudentFacingReplyPolicy } from '../safety/human-handoff.js';
import type { SpeechRequest } from '../speech/speech-policy.js';
import type { SpeechRenderer, RenderedSpeech } from '../speech/speech-renderer.js';
import { SpeechError } from '../speech/mimo-tts-provider.js';
import type { ReplyDelivery } from '../speech/reply-delivery.js';
import { AppError } from '../utils/errors.js';
import { classifyFailure, isMaybeDelivered } from '../utils/failure.js';
import type { DeliveryIntent } from '../runtime/delivery-journal.js';
import { DeliverySuppressedError, type DeliveryLedger } from './delivery-ledger.js';

export interface ReplyInput {
  text: string;
  userId: string;
  groupId?: string;
  messageId: string;
  faceId?: string;
  speechRequest?: SpeechRequest;
  delivery?: ReplyDelivery;
  /**
   * 这条回复送达后，业务记录本该写成什么样（普通回复 / 转人工 / 拦截）。
   * 发送前写进投递台账；万一"发成功了但记账失败"，核对任务照它原样补记。
   */
  intent?: DeliveryIntent;
}

// A delivery chunk size, not an answer limit. Reassemble the chunks verbatim.
const textChunkSize = 1_400;
export function splitReplyForDelivery(text: string): string[] {
  const points = [...text];
  if (points.length <= textChunkSize) return [text];
  const parts: string[] = [];
  let start = 0;
  while (points.length - start > textChunkSize) {
    const end = start + textChunkSize;
    const floor = start + Math.floor(textChunkSize * 0.6);
    let cut = end;
    for (const boundary of [/\n/u, /[。！？!?；]/u, /\s/u]) {
      let found = false;
      for (let i = end - 1; i >= floor; i--) {
        if (!boundary.test(points[i]!)) continue;
        cut = i + 1;
        found = true;
        break;
      }
      if (found) break;
    }
    parts.push(points.slice(start, cut).join(''));
    start = cut;
  }
  parts.push(points.slice(start).join(''));
  return parts;
}

export class ReplyService {
  public constructor(
    private readonly sender: MessageSender,
    private readonly speechRenderer?: SpeechRenderer,
    private readonly onSpeechFailure?: (reason: string) => void,
    /** 投递台账。装上以后，同一条消息不会被发两遍（包括重启之后）。 */
    private readonly ledger?: DeliveryLedger,
  ) {}

  public get speechAvailable(): boolean {
    return Boolean(this.speechRenderer && typeof this.sender.sendVoiceReply === 'function');
  }

  public async reply(input: ReplyInput): Promise<string | undefined> {
    if (!this.ledger) return this.deliver(input);

    const { decision, release } = await this.ledger.claim(input.messageId);
    // 台账里已经确认送到过：沿用上次结果，不再发第二遍。
    if (decision.kind === 'reuse') return decision.outboundMessageId;
    // 上一次结果未知：不能发，也不能让调用方以为"没发出去"而去补降级提示。
    if (decision.kind === 'blocked') {
      release();
      throw new DeliverySuppressedError(input.messageId, decision.previous);
    }
    try {
      this.ledger.attempt(input.messageId, input.intent);
      const outboundMessageId = await this.deliver(input);
      this.ledger.sent(input.messageId, outboundMessageId);
      return outboundMessageId;
    } catch (error) {
      const failure = classifyFailure(error);
      const code = failure.code ? String(failure.code) : undefined;
      if (isMaybeDelivered(error)) this.ledger.uncertain(input.messageId, code, failure.kind);
      else this.ledger.notSent(input.messageId, code, failure.kind);
      throw error;
    } finally {
      release();
    }
  }

  private async deliver(input: ReplyInput): Promise<string | undefined> {
    const policy = enforceStudentFacingReplyPolicy(input.text);
    const safeText = policy.text;
    const sendText = async () => {
      const parts = splitReplyForDelivery(safeText);
      let firstId: string | undefined;
      let sentParts = 0;
      try {
        for (const [index, text] of parts.entries()) {
          const result = await this.sender.sendReply({
            userId: input.userId,
            groupId: input.groupId,
            replyToMessageId: index === 0 ? input.messageId : '',
            text,
            faceId: index === parts.length - 1 ? input.faceId : undefined,
          });
          if (!result.messageId?.trim())
            throw new AppError('ONEBOT_ERROR', '文字回复发送结果未知：网关未返回消息ID', {
              deliveryUncertain: true,
            });
          if (index === 0) firstId = result.messageId;
          sentParts += 1;
        }
      } catch (error) {
        // 长回复会拆成多条发。前一截已经出去了，后面的失败就不能说"没送到"——
        // 否则外层会补一条完整的降级提示，学生先看到半段答案再看到一句"出错了"。
        if (sentParts > 0)
          throw new AppError('ONEBOT_ERROR', '回复分段发送中途失败，部分内容可能已送达', {
            deliveryUncertain: true,
            cause: error,
          });
        throw error;
      }
      return firstId;
    };
    const mode = input.delivery ?? (input.speechRequest ? 'both' : 'text');
    const canSpeak = mode !== 'text' && !policy.replaced && this.speechAvailable;
    let textMessageId: string | undefined;
    if (!canSpeak || mode === 'both') {
      textMessageId = await sendText();
      if (!canSpeak) return textMessageId;
    }
    if (canSpeak && !policy.replaced && this.speechRenderer && this.sender.sendVoiceReply) {
      let audio: RenderedSpeech | undefined;
      try {
        audio = await this.speechRenderer.render(
          input.speechRequest ?? { kind: 'reply' },
          safeText,
        );
        const voice = await this.sender.sendVoiceReply({
          userId: input.userId,
          groupId: input.groupId,
          audioFilePath: audio.filePath,
        });
        if (!voice.messageId?.trim())
          throw new AppError('ONEBOT_ERROR', '语音回复发送结果未知：网关未返回消息ID', {
            deliveryUncertain: true,
          });
        return mode === 'both' ? textMessageId : voice.messageId;
      } catch (error) {
        const reason = error instanceof SpeechError ? error.reason : 'send_or_render';
        this.onSpeechFailure?.(reason);
        // An uncertain voice upload is never retried. Text fallback happens once,
        // and only when we know the voice did not reach the student: otherwise the
        // student gets the same answer twice, once as voice and once as text.
        // 纯语音模式下语音结果未知：手上没有任何"确定送到了"的东西，不能当成功返回，
        // 否则台账会记成"已送达"、记录会写成"已完成"，而实际上没人知道学生收到没有。
        if (mode === 'voice' && isMaybeDelivered(error))
          throw new AppError('NETWORK_ERROR', '语音回复发送结果未知', {
            deliveryUncertain: true,
            cause: error,
          });
        if (mode === 'voice') textMessageId = await sendText();
      } finally {
        await audio?.dispose().catch(() => undefined);
      }
    }
    return textMessageId;
  }
}
