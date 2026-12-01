import type { OneBotMessageEvent, OneBotMessageSegment } from '../onebot/types.js';
import type { FollowUpDecision } from '../conversation/follow-up-judge.js';

export interface MessageHandlerContext {
  attentionOnly?: boolean;
  assessmentRequested?: boolean;
  unprompted?: boolean;
  judgeFollowUp?: (transcript: string) => Promise<FollowUpDecision>;
  onDialogueReply?: (studentText: string, botReply: string, spokenDirectCall?: boolean) => void;
}

export interface MessageHandler {
  observeImages?(event: OneBotMessageEvent, segments: OneBotMessageSegment[]): void;
  clearImageContext?(groupId: string, userId?: string): void;
  close?(): Promise<void>;
  hasRecentVoice?(event: OneBotMessageEvent): boolean;
  handlePreviousVoice?(event: OneBotMessageEvent, botId: string): Promise<unknown>;
  handle(
    event: OneBotMessageEvent,
    segments: OneBotMessageSegment[],
    botId: string,
    context?: MessageHandlerContext,
  ): Promise<unknown>;
}
