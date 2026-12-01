import type { FastifyBaseLogger } from 'fastify';

import { isUnverifiableFailureKind } from '../database/message-repository.js';
import type { MessageRepository } from '../database/message-repository.js';
import type { DeliveryJournal } from './delivery-journal.js';

export interface ReconcileOutcome {
  /** 本轮检查了多少条卡在"处理中"的记录。 */
  scanned: number;
  /** 回复其实已送达、只是没记上：补记成功，助教不用管。 */
  repaired: number;
  /** 发送结果未知：学生可能收到了，也可能没有，必须有人核实，绝不能重发。 */
  deliveryUnknown: number;
  /** 确定没送达（或根本没发出去）：这一条学生没收到回复。 */
  undelivered: number;
  /**
   * deliveryUnknown 里，因为台账本身不可用而无法核实的条数。
   * 结论同样是"需人工核实、不重发"，单独计数是为了不把它和"请求发出没等到确认"混在一起。
   */
  journalUnavailable: number;
}

export interface DeliveryReconcilerOptions {
  repository: Pick<MessageRepository, 'listUnsettled' | 'complete' | 'fail'>;
  journal: DeliveryJournal;
  logger: FastifyBaseLogger;
  /** 单轮最多核查多少条，避免积压时一次扫太久。 */
  limit?: number;
  /** 每判一条"结果未知"就通知一次，调用方据此在发送前拦住重投。 */
  onUnknown?: (messageId: string) => void;
}

/**
 * 投递核对。
 *
 * 数据库里停在"处理中"的消息有几种完全不同的真相，过去被一律标成"失败"：
 * 1. 回复已经发到学生手机上了，只是写库失败 → 按发送前记下的业务意图补记（完成 / 转人工 / 拦截）；
 * 2. 请求发出去了但没等到确认 → 标"结果未知"，交给人核实，绝不能重发；
 * 3. 进程在发送之前就崩了 → 学生确实没收到，标"未送达"。
 *
 * 第 3 条有个前提：**台账是可信的**。台账只在"发送前那一笔确实落了盘"的情况下，
 * 才能用"没有记录"证明"没发出去"。台账写不进、读不出，或者这条消息在台账里被标记过
 * "当时没记上"，都不能下"未送达"的结论——只能归到"结果未知"。
 *
 * 核对本身只改数据库状态，永远不触发任何发送。
 */
export class DeliveryReconciler {
  public constructor(private readonly options: DeliveryReconcilerOptions) {}

  public async sweep(olderThan: Date): Promise<ReconcileOutcome> {
    const outcome: ReconcileOutcome = {
      scanned: 0,
      repaired: 0,
      deliveryUnknown: 0,
      undelivered: 0,
      journalUnavailable: 0,
    };
    const rows = await this.options.repository.listUnsettled(olderThan, this.options.limit ?? 50);
    if (!rows.length) return outcome;

    // buildIndex 会顺带暴露读失败：读不出来时 health().degraded 为 true。
    const index = this.options.journal.buildIndex();
    const journalTrusted = !this.options.journal.health().degraded;
    for (const row of rows) {
      outcome.scanned += 1;
      const record = index.get(row.messageId);
      // 这条消息被标过"结果无法核实"（发送时台账没记上，或上次已判未知）：
      // 就算现在台账是好的、里面没有记录，也不能拿"没记录"说事。
      const flagged = isUnverifiableFailureKind(row.failureKind);
      try {
        if (record?.outcome === 'sent') {
          // 送到了。按发送前记下的业务意图还原，而不是一律记成"已完成"。
          const intent = record.intent;
          const status = intent?.status ?? 'COMPLETED';
          await this.options.repository.complete(row.messageId, {
            replyText: intent?.replyText ?? '',
            knowledgeChunkIds: intent?.knowledgeChunkIds ?? [],
            outboundMessageId: record.outboundMessageId,
            handedOff: status === 'HANDOFF',
            handoffReason: intent?.handoffReason,
            status,
            repaired: true,
          });
          outcome.repaired += 1;
          if (!intent)
            this.options.logger.warn(
              { messageId: row.messageId },
              '投递台账里这条记录没有业务意图（旧格式），补记只能按"已完成"处理',
            );
          this.options.logger.info(
            {
              messageId: row.messageId,
              outboundMessageId: record.outboundMessageId,
              status,
              handoffReason: intent?.handoffReason,
            },
            '回复已送达但未记账，已按投递台账补记',
          );
          continue;
        }

        if (record?.outcome === 'uncertain' || record?.outcome === 'attempting') {
          await this.markUnknown(
            row.messageId,
            'DELIVERY_UNKNOWN',
            '发送结果未知：请求已发出但未收到确认，需人工核实学生是否收到，不要重发',
          );
          outcome.deliveryUnknown += 1;
          continue;
        }

        if (record?.outcome === 'not_sent') {
          await this.options.repository.fail(
            row.messageId,
            'DELIVERY_NOT_SENT',
            '发送失败且未送达，处理中途结束',
            false,
            {
              kind: record.failureKind ?? 'unknown',
              retryable: true,
              needsHuman: true,
            },
          );
          outcome.undelivered += 1;
          continue;
        }

        // 台账里没有这条记录。只有台账可信时，这才等于"没发出去"。
        if (!journalTrusted || flagged || !this.options.journal.covers(row.messageTime.getTime())) {
          await this.markUnknown(
            row.messageId,
            'JOURNAL_UNAVAILABLE',
            flagged
              ? '发送时投递台账写不进去，无法核对这条回复有没有送达，需人工核实，不要重发'
              : '投递台账不可用，无法核对这条回复有没有送达，需人工核实，不要重发',
          );
          outcome.deliveryUnknown += 1;
          outcome.journalUnavailable += 1;
          this.options.logger.error(
            { messageId: row.messageId, flagged, journal: this.options.journal.health() },
            '投递台账无法作为依据：这条消息不能判定为未送达，已按结果未知处理',
          );
          continue;
        }

        // 台账可信且没有记录：发送前那一笔本该先落盘，没有就说明根本没走到发送。
        await this.options.repository.fail(
          row.messageId,
          'STALE_PROCESSING',
          '处理超时未完成，未确认发出，已由运行维护标记失败',
          false,
          { kind: 'unknown', retryable: true, needsHuman: true },
        );
        outcome.undelivered += 1;
      } catch (error) {
        // 单条写不进去不能拖垮整轮：剩下的记录还有机会被补对。
        this.options.logger.warn(
          { err: error, messageId: row.messageId },
          '单条投递核对未完成，下一轮再试',
        );
      }
    }
    return outcome;
  }

  private async markUnknown(messageId: string, errorType: string, errorMessage: string) {
    await this.options.repository.fail(messageId, errorType, errorMessage, false, {
      kind: 'delivery_uncertain',
      retryable: false,
      needsHuman: true,
    });
    this.options.onUnknown?.(messageId);
  }
}
