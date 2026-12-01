export type OneBotId = string | number;

export interface OneBotMessageSegment {
  type: string;
  data: Record<string, unknown>;
}

export interface OneBotSenderInfo {
  user_id?: OneBotId;
  nickname?: string;
  card?: string;
  role?: string;
}

export interface OneBotMessageEvent {
  time: number;
  self_id: OneBotId;
  post_type: 'message' | 'message_sent';
  message_type: 'private' | 'group';
  sub_type?: string;
  message_id: OneBotId;
  user_id: OneBotId;
  group_id?: OneBotId;
  message: OneBotMessageSegment[] | string;
  raw_message?: string;
  sender?: OneBotSenderInfo;
}

export interface OneBotSentMessage {
  messageId?: string;
}

export interface OneBotRecordInfo {
  file?: string;
  url?: string;
  fileSize?: number;
  /** Some OneBot gateways return the converted audio inline, not at file/url. */
  base64?: string;
  outFormat?: string;
}

export interface OneBotReferencedMessage {
  userId?: string;
  senderUserId?: string;
  text?: string;
  segments?: OneBotMessageSegment[];
}

export interface OneBotGroupMemberInfo {
  userId: string;
  nickname?: string;
  card?: string;
}

export interface OneBotStrangerInfo {
  userId: string;
  nickname?: string;
}

export interface OneBotGroupInfo {
  groupId: string;
  name?: string;
}

export interface OneBotHttpApi {
  sendPrivateMessage(
    userId: string,
    message: OneBotMessageSegment[],
    replyToMessageId?: string,
  ): Promise<OneBotSentMessage>;
  sendGroupMessage(groupId: string, message: OneBotMessageSegment[]): Promise<OneBotSentMessage>;
  getRecord(file: string): Promise<OneBotRecordInfo>;
  getImage(file: string): Promise<OneBotRecordInfo>;
  getMessage(messageId: string): Promise<OneBotReferencedMessage>;
  getGroupMemberList(groupId: string): Promise<OneBotGroupMemberInfo[]>;
  getStrangerInfo(userId: string): Promise<OneBotStrangerInfo>;
  getGroupInfo(groupId: string): Promise<OneBotGroupInfo>;
  leaveGroup?(groupId: string): Promise<void>;
}

export function normalizeOneBotId(value: OneBotId | undefined): string | undefined {
  return value === undefined ? undefined : String(value);
}

export function toOneBotRequestId(value: string): string | number {
  if (/^\d+$/u.test(value)) {
    const numeric = Number(value);
    if (Number.isSafeInteger(numeric)) return numeric;
  }
  return value;
}
