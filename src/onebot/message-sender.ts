import { pathToFileURL } from 'node:url';
import type { OneBotHttpApi, OneBotMessageSegment } from './types.js';

export interface SendVoiceInput {
  userId: string;
  groupId?: string;
  audioFilePath: string;
}

export interface SendReplyInput {
  userId: string;
  groupId?: string;
  replyToMessageId: string;
  text: string;
  faceId?: string;
}

export interface MessageSender {
  sendReply(input: SendReplyInput): Promise<{ messageId?: string }>;
  sendVoiceReply?(input: SendVoiceInput): Promise<{ messageId?: string }>;
}

export class OneBotMessageSender implements MessageSender {
  public constructor(private readonly api: OneBotHttpApi) {}

  public async sendVoiceReply(input: SendVoiceInput): Promise<{ messageId?: string }> {
    // Record is an independent message: no text/reply segment or invalid MsgId=0.
    const message: OneBotMessageSegment[] = [
      { type: 'record', data: { file: pathToFileURL(input.audioFilePath).href } },
    ];
    return input.groupId
      ? this.api.sendGroupMessage(input.groupId, message)
      : this.api.sendPrivateMessage(input.userId, message);
  }

  public async sendReply(input: SendReplyInput): Promise<{ messageId?: string }> {
    const textSegment: OneBotMessageSegment = { type: 'text', data: { text: input.text } };
    const faceSegment: OneBotMessageSegment | undefined = input.faceId
      ? { type: 'face', data: { id: input.faceId } }
      : undefined;
    if (input.groupId) {
      const replySegment: OneBotMessageSegment[] =
        input.replyToMessageId && input.replyToMessageId !== '0'
          ? [{ type: 'reply', data: { id: input.replyToMessageId } }]
          : [];
      const result = await this.api.sendGroupMessage(input.groupId, [
        ...replySegment,
        textSegment,
        ...(faceSegment ? [faceSegment] : []),
      ]);
      return { messageId: result.messageId };
    }
    return this.api.sendPrivateMessage(
      input.userId,
      [textSegment, ...(faceSegment ? [faceSegment] : [])],
      input.replyToMessageId,
    );
  }
}

export class CapturingMessageSender implements MessageSender {
  public readonly sent: Array<SendReplyInput & { messageId: string }> = [];
  public readonly voiceSent: Array<SendVoiceInput & { messageId: string }> = [];

  public async sendVoiceReply(input: SendVoiceInput): Promise<{ messageId: string }> {
    const messageId = `captured-voice-${this.voiceSent.length + 1}`;
    this.voiceSent.push({ ...input, messageId });
    return { messageId };
  }

  public async sendReply(input: SendReplyInput): Promise<{ messageId: string }> {
    const messageId = `captured-${this.sent.length + 1}`;
    this.sent.push({ ...input, messageId });
    return { messageId };
  }
}
