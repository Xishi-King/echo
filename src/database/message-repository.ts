import type { SourceType } from '../services/types.js';

export interface MessageStartInput {
  messageId: string;
  userId: string;
  groupId?: string;
  chatKey: string;
  sourceType: SourceType;
  originalText?: string;
  transcriptText?: string;
  messageTime: Date;
}

export interface MessageCompletionInput {
  replyText: string;
  knowledgeChunkIds: string[];
  outboundMessageId?: string;
  handedOff?: boolean;
  handoffReason?: string;
  status?: 'COMPLETED' | 'HANDOFF' | 'BLOCKED';
  /**
   * true 表示这条是"事后补记"：回复早已送达，只是当时数据库没写进去。
   * 与正常完成区分开，避免把补记算成这一轮又回复了一次。
   */
  repaired?: boolean;
}

/** 落到失败记录上的故障分类，来自 classifyFailure。 */
export interface MessageFailureRecord {
  kind: string;
  retryable: boolean;
  needsHuman: boolean;
  code?: string;
}

export interface StoredMessage
  extends MessageStartInput, Partial<Omit<MessageCompletionInput, 'status'>> {
  status: 'PROCESSING' | 'COMPLETED' | 'HANDOFF' | 'BLOCKED' | 'FAILED';
  errorType?: string;
  errorMessage?: string;
  failureKind?: string;
  failureRetryable?: boolean;
  failureNeedsHuman?: boolean;
}

export interface UnsettledMessage {
  messageId: string;
  userId: string;
  groupId?: string;
  chatKey: string;
  sourceType: SourceType;
  messageTime: Date;
  /** 处理中期间被打过的标记。`journal_unavailable` 表示发送时台账没记上，结果无法核对。 */
  failureKind?: string;
}

/**
 * 这两种标记说明"这条消息上一次的发送结果无法核实"。
 *
 * 它们是进程重启之后唯一还在的证据（内存里的台账重启就没了，投递台账当时可能根本没写上）。
 * 所以任何"重新开始处理这条消息"的动作都不能把它们擦掉——擦掉了，
 * 网关重投时就会当成一条新消息再发一遍。
 */
export function isUnverifiableFailureKind(kind: string | null | undefined): boolean {
  return kind === 'delivery_uncertain' || kind === 'journal_unavailable';
}

/**
 * 查证据时多认一条路：除了分类标记，错误码是"结果未知"的也算。
 * 回滚会把三个分类列整个去掉、再升级回来时它们是空的，而错误码那一列一直都在。
 */
export function isUnverifiableEvidence(
  kind: string | null | undefined,
  errorType: string | null | undefined,
): boolean {
  return (
    isUnverifiableFailureKind(kind) ||
    errorType === 'DELIVERY_UNKNOWN' ||
    errorType === 'JOURNAL_UNAVAILABLE'
  );
}

/** 发送前查数据库得到的结论：这条消息以前是不是已经判过"结果无法核实"。 */
export type DeliveryVerdict = 'unverifiable' | { outboundMessageId: string };

export interface MessageRepository {
  start(input: MessageStartInput): Promise<void>;
  complete(messageId: string, input: MessageCompletionInput): Promise<void>;
  fail(
    messageId: string,
    errorType: string,
    errorMessage: string,
    handedOff: boolean,
    failure?: MessageFailureRecord,
  ): Promise<void>;
  recoverStaleProcessing(olderThan: Date, errorType: string, errorMessage: string): Promise<number>;
  /** 仍然停在"处理中"、且已超过时限的消息，供投递台账核对。 */
  listUnsettled(olderThan: Date, limit: number): Promise<UnsettledMessage[]>;
  /**
   * 台账没记上某条消息时，在记录上留个标记（不改状态）。
   * 这是给下一次启动看的证据：内存里的台账重启就没了，只有数据库里的标记还在。
   */
  flagJournalUnavailable(messageId: string): Promise<void>;
  /**
   * 发送前问一句数据库：这条消息以前是不是已经判过"结果无法核实"。
   * 投递台账里查不到时（当时写不进去），这是唯一还能拦住重发的依据。
   */
  getDeliveryVerdict(messageId: string): Promise<DeliveryVerdict | undefined>;
}

export class InMemoryMessageRepository implements MessageRepository {
  public readonly messages = new Map<string, StoredMessage>();

  public async start(input: MessageStartInput): Promise<void> {
    const previous = this.messages.get(input.messageId);
    const unverifiable = isUnverifiableEvidence(previous?.failureKind, previous?.errorType);
    this.messages.set(input.messageId, {
      ...previous,
      ...input,
      status: 'PROCESSING',
      // "结果无法核实"的证据要留着：擦掉它，重投就会再发一遍。
      errorType: unverifiable ? previous?.errorType : undefined,
      errorMessage: undefined,
      ...(unverifiable
        ? {
            failureKind: previous?.failureKind,
            failureRetryable: previous?.failureRetryable,
            failureNeedsHuman: previous?.failureNeedsHuman,
          }
        : {
            failureKind: undefined,
            failureRetryable: undefined,
            failureNeedsHuman: undefined,
          }),
    });
  }

  public async complete(messageId: string, input: MessageCompletionInput): Promise<void> {
    const previous = this.messages.get(messageId);
    if (!previous) throw new Error(`消息 ${messageId} 尚未开始记录`);
    this.messages.set(messageId, {
      ...previous,
      ...input,
      status: input.status ?? (input.handedOff ? 'HANDOFF' : 'COMPLETED'),
      // 上一轮若留下过失败分类，这次完成了就清掉，不能同时显示"已完成"和旧故障。
      errorType: undefined,
      failureKind: undefined,
      failureRetryable: undefined,
      failureNeedsHuman: undefined,
      ...(input.repaired
        ? {
            errorType: 'RECORD_REPAIRED',
            errorMessage: '回复已送达，数据库记账失败，已按投递台账补记',
          }
        : {}),
    });
  }

  public async fail(
    messageId: string,
    errorType: string,
    errorMessage: string,
    handedOff: boolean,
    failure?: MessageFailureRecord,
  ): Promise<void> {
    const previous = this.messages.get(messageId);
    if (!previous) throw new Error(`消息 ${messageId} 尚未开始记录`);
    this.messages.set(messageId, {
      ...previous,
      status: 'FAILED',
      errorType,
      errorMessage,
      handedOff,
      ...(failure
        ? {
            failureKind: failure.kind,
            failureRetryable: failure.retryable,
            failureNeedsHuman: failure.needsHuman,
          }
        : {}),
    });
  }

  public async listUnsettled(olderThan: Date, limit: number): Promise<UnsettledMessage[]> {
    const rows: UnsettledMessage[] = [];
    for (const message of this.messages.values()) {
      if (message.status !== 'PROCESSING' || message.messageTime >= olderThan) continue;
      rows.push({
        messageId: message.messageId,
        userId: message.userId,
        groupId: message.groupId,
        chatKey: message.chatKey,
        sourceType: message.sourceType,
        messageTime: message.messageTime,
        failureKind: message.failureKind,
      });
      if (rows.length >= limit) break;
    }
    return rows;
  }

  public async flagJournalUnavailable(messageId: string): Promise<void> {
    const message = this.messages.get(messageId);
    // 已经落定（完成/失败）的记录不需要标记：它不靠台账核对。
    if (!message || message.status !== 'PROCESSING') return;
    this.messages.set(messageId, {
      ...message,
      failureKind: 'journal_unavailable',
      failureRetryable: false,
      failureNeedsHuman: true,
    });
  }

  public async getDeliveryVerdict(messageId: string): Promise<DeliveryVerdict | undefined> {
    const previous = this.messages.get(messageId);
    return isUnverifiableEvidence(previous?.failureKind, previous?.errorType)
      ? 'unverifiable'
      : previous?.outboundMessageId
        ? { outboundMessageId: previous.outboundMessageId }
        : undefined;
  }

  public async recoverStaleProcessing(
    olderThan: Date,
    errorType: string,
    errorMessage: string,
  ): Promise<number> {
    let recovered = 0;
    for (const message of this.messages.values()) {
      if (message.status !== 'PROCESSING' || message.messageTime >= olderThan) continue;
      this.messages.set(message.messageId, {
        ...message,
        status: 'FAILED',
        errorType,
        errorMessage,
        failureKind: 'unknown',
        failureRetryable: false,
        failureNeedsHuman: true,
      });
      recovered += 1;
    }
    return recovered;
  }
}
