import { Prisma, PrismaClient } from '@prisma/client';
import { estimateTurnTokens, safeLongContextTurn } from '../conversation/context-budget.js';

import type {
  AddConversationTurnInput,
  ConversationService,
  ConversationTurn,
} from '../conversation/conversation-service.js';
import type { MessageDeduplicator } from '../router/message-deduplicator.js';
import type {
  DeliveryVerdict,
  MessageCompletionInput,
  MessageFailureRecord,
  MessageRepository,
  MessageStartInput,
  UnsettledMessage,
} from './message-repository.js';
import { isUnverifiableEvidence } from './message-repository.js';

export class PrismaService implements MessageRepository, ConversationService, MessageDeduplicator {
  public readonly client: PrismaClient;

  public constructor(
    private readonly dedupTtlMs: number,
    databaseUrl?: string,
    client?: PrismaClient,
  ) {
    this.client =
      client ??
      new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);
  }

  public async connect(): Promise<void> {
    await this.client.$connect();
  }

  public async disconnect(): Promise<void> {
    await this.client.$disconnect();
  }

  public async verifySchema(): Promise<void> {
    await this.client.processedMessage.count();
    // 新代码连旧库是最危险的一种"看起来能跑"：发消息正常，一旦出错要写失败记录时
    // 才发现字段不存在。所以在接消息之前就把需要的字段查清楚。
    const columns = await this.client.$queryRaw<
      Array<{ name: string }>
    >`PRAGMA table_info('MessageLog')`;
    const present = new Set(columns.map((column) => column.name));
    const missing = ['failureKind', 'failureRetryable', 'failureNeedsHuman'].filter(
      (name) => !present.has(name),
    );
    if (missing.length) {
      throw new Error(`MessageLog 缺少字段：${missing.join('、')}`);
    }
  }

  private async upsertIdentity(userId: string, groupId?: string): Promise<void> {
    await this.client.user.upsert({
      where: { qqId: userId },
      create: { qqId: userId },
      update: {},
    });
    if (groupId) {
      await this.client.group.upsert({
        where: { qqId: groupId },
        create: { qqId: groupId },
        update: {},
      });
    }
  }

  public async start(input: MessageStartInput): Promise<void> {
    await this.upsertIdentity(input.userId, input.groupId);
    const previous = await this.client.messageLog.findUnique({
      where: { onebotMessageId: input.messageId },
      select: {
        errorType: true,
        failureKind: true,
        failureRetryable: true,
        failureNeedsHuman: true,
      },
    });
    const unverifiable = isUnverifiableEvidence(previous?.failureKind, previous?.errorType);
    await this.client.messageLog.upsert({
      where: { onebotMessageId: input.messageId },
      create: {
        onebotMessageId: input.messageId,
        userId: input.userId,
        groupId: input.groupId,
        chatKey: input.chatKey,
        sourceType: input.sourceType,
        originalText: input.originalText,
        transcriptText: input.transcriptText,
        messageTime: input.messageTime,
        status: 'PROCESSING',
      },
      update: {
        originalText: input.originalText,
        transcriptText: input.transcriptText,
        sourceType: input.sourceType,
        status: 'PROCESSING',
        // "结果无法核实"的证据要留着：擦掉它，重投就会再发一遍。
        errorType: unverifiable ? previous?.errorType : null,
        errorMessage: null,
        ...(unverifiable
          ? {
              failureKind: previous?.failureKind,
              failureRetryable: previous?.failureRetryable,
              failureNeedsHuman: previous?.failureNeedsHuman,
            }
          : {
              failureKind: null,
              failureRetryable: null,
              failureNeedsHuman: null,
            }),
      },
    });
  }

  /**
   * 写"完成"。转人工的回复要同时写两处：消息记录本身，和一条转人工记录。
   * 这两处必须同生同死——以前是分两步写，第二步失败时消息已经是"完成"、
   * 转人工记录却没写上，而核对任务只看"处理中"的记录，这种永远补不回来。
   */
  public async complete(messageId: string, input: MessageCompletionInput): Promise<void> {
    const data = {
      replyText: input.replyText,
      knowledgeChunkIds: JSON.stringify(input.knowledgeChunkIds),
      outboundMessageId: input.outboundMessageId,
      handedOff: input.handedOff ?? false,
      handoffReason: input.handoffReason,
      status: input.status ?? (input.handedOff ? 'HANDOFF' : 'COMPLETED'),
      failureKind: null,
      failureRetryable: null,
      failureNeedsHuman: null,
      ...(input.repaired
        ? {
            errorType: 'RECORD_REPAIRED',
            errorMessage: '回复已送达，数据库记账失败，已按投递台账补记',
          }
        : {}),
    };
    if (input.handedOff && input.handoffReason) {
      await this.client.$transaction(async (tx) => {
        const message = await tx.messageLog.update({
          where: { onebotMessageId: messageId },
          data,
        });
        await tx.handoffRecord.upsert({
          where: { messageLogId: message.id },
          create: {
            messageLogId: message.id,
            userId: message.userId,
            groupId: message.groupId,
            reason: input.handoffReason!,
          },
          update: { reason: input.handoffReason! },
        });
      });
      return;
    }
    await this.client.messageLog.update({ where: { onebotMessageId: messageId }, data });
  }

  public async fail(
    messageId: string,
    errorType: string,
    errorMessage: string,
    handedOff: boolean,
    failure?: MessageFailureRecord,
  ): Promise<void> {
    const safeError = [...errorMessage].slice(0, 1000).join('');
    const data = {
      status: 'FAILED',
      errorType,
      errorMessage: safeError,
      handedOff,
      handoffReason: handedOff ? errorType.toLowerCase() : null,
      ...(failure
        ? {
            failureKind: failure.kind,
            failureRetryable: failure.retryable,
            failureNeedsHuman: failure.needsHuman,
          }
        : {}),
    };
    if (handedOff) {
      // 同 complete：失败记录和转人工记录同生同死。
      await this.client.$transaction(async (tx) => {
        const message = await tx.messageLog.update({
          where: { onebotMessageId: messageId },
          data,
        });
        await tx.handoffRecord.upsert({
          where: { messageLogId: message.id },
          create: {
            messageLogId: message.id,
            userId: message.userId,
            groupId: message.groupId,
            reason: errorType.toLowerCase(),
          },
          update: { reason: errorType.toLowerCase() },
        });
      });
      return;
    }
    await this.client.messageLog.update({ where: { onebotMessageId: messageId }, data });
  }

  public async getRecentTurns(
    chatKey: string,
    limit: number,
    since: Date,
  ): Promise<ConversationTurn[]> {
    const rows = await this.client.conversationTurn.findMany({
      where: { chatKey, messageTime: { gte: since } },
      orderBy: { messageTime: 'desc' },
      take: limit,
      select: {
        userText: true,
        assistantText: true,
        sourceType: true,
        messageTime: true,
      },
    });
    return rows.reverse().map((row) => ({
      ...row,
      sourceType: row.sourceType as ConversationTurn['sourceType'],
    }));
  }

  public async getContextTurns(
    chatKey: string,
    before: Date,
    maxTokens: number,
  ): Promise<ConversationTurn[]> {
    const result: ConversationTurn[] = [];
    let last: { messageTime: Date; id: string } | undefined;
    let used = 0;
    while (used < maxTokens) {
      const rows = await this.client.conversationTurn.findMany({
        where: {
          chatKey,
          ...(last
            ? {
                OR: [
                  { messageTime: { lt: last.messageTime } },
                  { messageTime: last.messageTime, id: { lt: last.id } },
                ],
              }
            : { messageTime: { lt: before } }),
        },
        orderBy: [{ messageTime: 'desc' }, { id: 'desc' }],
        take: 128,
        select: {
          id: true,
          userText: true,
          assistantText: true,
          messageTime: true,
          sourceType: true,
        },
      });
      for (const { id: _, ...row } of rows) {
        const turn = { ...row, sourceType: row.sourceType as ConversationTurn['sourceType'] };
        if (!safeLongContextTurn(turn)) continue;
        used += estimateTurnTokens(turn);
        if (used > maxTokens) return result.reverse();
        result.push(turn);
      }
      if (rows.length < 128) break;
      last = rows.at(-1);
    }
    return result.reverse();
  }

  public async addTurn(input: AddConversationTurnInput): Promise<void> {
    await this.upsertIdentity(input.userId, input.groupId);
    await this.client.conversationTurn.create({
      data: {
        chatKey: input.chatKey,
        userId: input.userId,
        groupId: input.groupId,
        userText: input.userText,
        assistantText: input.assistantText,
        sourceType: input.sourceType,
        messageTime: input.messageTime,
      },
    });
  }

  public async hasSeenOrMark(messageId: string): Promise<boolean> {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + this.dedupTtlMs);
    try {
      await this.client.processedMessage.create({ data: { messageId, expiresAt } });
      return false;
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
        throw error;
      }
    }

    const existing = await this.client.processedMessage.findUnique({ where: { messageId } });
    if (existing && existing.expiresAt > now) return true;
    await this.client.processedMessage.update({ where: { messageId }, data: { expiresAt } });
    return false;
  }

  public async deleteExpiredDeduplicationRows(): Promise<number> {
    const result = await this.client.processedMessage.deleteMany({
      where: { expiresAt: { lte: new Date() } },
    });
    return result.count;
  }

  public async recoverStaleProcessing(
    olderThan: Date,
    errorType: string,
    errorMessage: string,
  ): Promise<number> {
    const result = await this.client.messageLog.updateMany({
      where: {
        status: 'PROCESSING',
        messageTime: { lt: olderThan },
      },
      data: {
        status: 'FAILED',
        errorType,
        errorMessage: [...errorMessage].slice(0, 1000).join(''),
        failureKind: 'unknown',
        failureRetryable: false,
        failureNeedsHuman: true,
      },
    });
    return result.count;
  }

  /**
   * 只捞"还停在处理中、且已经超时"的记录。核对任务按投递台账判断它们到底是
   * 已送达、发送结果未知，还是根本没发出去——不能一律标失败。
   */
  public async listUnsettled(olderThan: Date, limit: number): Promise<UnsettledMessage[]> {
    const rows = await this.client.messageLog.findMany({
      where: { status: 'PROCESSING', messageTime: { lt: olderThan } },
      orderBy: { messageTime: 'asc' },
      take: limit,
      select: {
        onebotMessageId: true,
        userId: true,
        groupId: true,
        chatKey: true,
        sourceType: true,
        messageTime: true,
        failureKind: true,
      },
    });
    return rows.map((row) => ({
      messageId: row.onebotMessageId,
      userId: row.userId,
      groupId: row.groupId ?? undefined,
      chatKey: row.chatKey,
      sourceType: row.sourceType as UnsettledMessage['sourceType'],
      messageTime: row.messageTime,
      failureKind: row.failureKind ?? undefined,
    }));
  }

  /** 台账没记上某条消息：在还停在"处理中"的记录上留标记，不改状态。 */
  public async flagJournalUnavailable(messageId: string): Promise<void> {
    await this.client.messageLog.updateMany({
      where: { onebotMessageId: messageId, status: 'PROCESSING' },
      data: {
        failureKind: 'journal_unavailable',
        failureRetryable: false,
        failureNeedsHuman: true,
      },
    });
  }

  /** 发送前问一句：这条消息以前是不是已经判过"结果无法核实"。 */
  public async getDeliveryVerdict(messageId: string): Promise<DeliveryVerdict | undefined> {
    const row = await this.client.messageLog.findUnique({
      where: { onebotMessageId: messageId },
      select: { errorType: true, failureKind: true, outboundMessageId: true },
    });
    return row && isUnverifiableEvidence(row.failureKind, row.errorType)
      ? 'unverifiable'
      : row?.outboundMessageId
        ? { outboundMessageId: row.outboundMessageId }
        : undefined;
  }
}
