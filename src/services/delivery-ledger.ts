import type {
  DeliveryIntent,
  DeliveryJournal,
  DeliveryRecord,
} from '../runtime/delivery-journal.js';
import type { DeliveryVerdict } from '../database/message-repository.js';

/**
 * 发送前的"查账"环节。
 *
 * 要防的是三种情况：
 * 1. 同一个 messageId 被并发处理两次（网关重投、多个入口同时触发），只允许一个真的发出去；
 * 2. 进程重启后，上一条回复其实已经送达、只是数据库没记上，这时不能因为"库里还是处理中"
 *    就再发一遍；
 * 3. 上一条的结果根本没法核实（台账当时写不进去）——同样不能发第二遍。
 *
 * 三种结论：
 * - send：可以正常发；
 * - reuse：台账里已经确认送到，直接沿用上次结果，不发；
 * - blocked：上一次结果未知（可能已送达），必须拒绝重发，交给人核实。
 */

export type ClaimDecision =
  | { kind: 'send' }
  | { kind: 'reuse'; outboundMessageId?: string }
  | { kind: 'blocked'; previous: DeliveryRecord };

/** 上一次发送结果未知时抛出：调用方必须"不发、也不补降级提示"，把记录交给人工核实。 */
export class DeliverySuppressedError extends Error {
  public constructor(
    public readonly messageId: string,
    public readonly previous: DeliveryRecord,
  ) {
    super('该消息上一次发送结果未知，已阻止重发');
    this.name = 'DeliverySuppressedError';
  }
}

export interface DeliveryLedgerOptions {
  /**
   * 有一笔没写进台账时通知调用方。调用方应当把"这条无法核对"记进数据库——
   * 内存里的记录重启就没了，数据库里的标记才是下一次启动时还能看到的证据。
   */
  onWriteFailure?: (record: DeliveryRecord, error: string) => void;
  /**
   * 发送前问数据库：这条消息以前是不是已经判过"结果无法核实"。
   *
   * 台账写不进去的那段时间，根本没有记录可查；进程一重启，内存里的记忆也没了。
   * 这时数据库里的标记是唯一还在的证据，不问它就会把同一条消息再发一遍。
   */
  findPreviousVerdict?: (messageId: string) => Promise<DeliveryVerdict | undefined>;
}

export class DeliveryLedger {
  private readonly records = new Map<string, DeliveryRecord>();
  private readonly inflight = new Map<string, Promise<void>>();
  private loaded = false;

  public constructor(
    private readonly journal: DeliveryJournal,
    private readonly options: DeliveryLedgerOptions = {},
  ) {}

  /** 拿到"这条消息可以发"的许可。返回的 release 必须调用。 */
  public async claim(messageId: string): Promise<{ decision: ClaimDecision; release: () => void }> {
    // 有人在处理同一条消息：等它结束，然后**重新**看一眼有没有别人又占上了。
    // 只看一次不够：两个等待者会被同时放行，后醒来的那个必须再排一次队。
    let previous = this.inflight.get(messageId);
    while (previous) {
      await previous;
      previous = this.inflight.get(messageId);
    }

    this.load();
    const existing = this.records.get(messageId);
    if (existing?.outcome === 'sent')
      return {
        decision: { kind: 'reuse', outboundMessageId: existing.outboundMessageId },
        release: () => undefined,
      };
    if (existing?.outcome === 'uncertain' || existing?.outcome === 'attempting')
      return { decision: { kind: 'blocked', previous: existing }, release: () => undefined };

    // 占位必须在任何 await 之前立好。否则两条同号消息同时到达时，
    // 双方都还在等数据库、谁都还没占位，最后各发一遍。
    let unlock!: () => void;
    const chained = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    this.inflight.set(messageId, chained);
    const release = (): void => {
      unlock();
      if (this.inflight.get(messageId) === chained) this.inflight.delete(messageId);
    };

    // 台账里没有这条记录。不能直接当成"没发过"——数据库里可能留着"上次结果无法核实"的标记。
    // 这一步自己出错也一律不放行：查不清就不发。
    let verdict: DeliveryVerdict | undefined;
    try {
      verdict = await this.options.findPreviousVerdict?.(messageId);
    } catch (error) {
      release();
      throw error;
    }
    if (verdict === 'unverifiable') {
      const blocked: DeliveryRecord = {
        messageId,
        outcome: 'uncertain',
        at: Date.now(),
        errorType: 'JOURNAL_UNAVAILABLE',
      };
      this.records.set(messageId, blocked);
      release();
      return { decision: { kind: 'blocked', previous: blocked }, release: () => undefined };
    }
    // 台账会滚动清理，但数据库里真实的回执不能随之失效。
    if (verdict && typeof verdict === 'object') {
      release();
      return {
        decision: { kind: 'reuse', outboundMessageId: verdict.outboundMessageId },
        release: () => undefined,
      };
    }

    return { decision: { kind: 'send' }, release };
  }

  public attempt(messageId: string, intent?: DeliveryIntent): void {
    this.write({ messageId, outcome: 'attempting', intent });
  }

  public sent(messageId: string, outboundMessageId?: string): void {
    const intent = this.recordOf(messageId)?.intent;
    this.write({ messageId, outcome: 'sent', outboundMessageId, intent });
  }

  public uncertain(messageId: string, errorType?: string, failureKind?: string): void {
    const intent = this.recordOf(messageId)?.intent;
    this.write({ messageId, outcome: 'uncertain', errorType, failureKind, intent });
  }

  public notSent(messageId: string, errorType?: string, failureKind?: string): void {
    const intent = this.recordOf(messageId)?.intent;
    this.write({ messageId, outcome: 'not_sent', errorType, failureKind, intent });
  }

  /**
   * 由核对任务告知：这条消息上一轮的结果已判为"未知"。
   * 它的证据可能压根没进台账（台账当时写不进去），所以这里要在内存里立一条，
   * 本进程内再遇到重投才能拦住。已确认送达的记录不会被降级。
   */
  public markUnknown(messageId: string, errorType = 'DELIVERY_UNKNOWN'): void {
    this.load();
    const existing = this.records.get(messageId);
    if (existing?.outcome === 'sent' || existing?.outcome === 'uncertain') return;
    const record: DeliveryRecord = {
      messageId,
      outcome: 'uncertain',
      at: Date.now(),
      errorType,
      intent: existing?.intent,
    };
    this.records.set(messageId, record);
    // 尽力落盘，下次重启还能拦；写不上也不再重复告警（第一次失败时已经告过）。
    this.journal.record(record);
  }

  /** 只给测试和排查用。 */
  public recordOf(messageId: string): DeliveryRecord | undefined {
    this.load();
    return this.records.get(messageId);
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    for (const [messageId, record] of this.journal.buildIndex())
      this.records.set(messageId, record);
  }

  private write(entry: Omit<DeliveryRecord, 'at'>): void {
    const record: DeliveryRecord = { ...entry, at: Date.now() };
    // 先记进内存：哪怕落盘失败，本进程内这条消息也不会被发第二遍。
    this.records.set(record.messageId, record);
    if (!this.journal.record(record))
      this.options.onWriteFailure?.(record, this.journal.health().lastError ?? 'unknown');
    if (this.records.size > 5_000) this.trim();
  }

  /** 只保留最近一天半的记录，够覆盖一次重启核对。 */
  private trim(): void {
    const cutoff = Date.now() - 36 * 3600_000;
    for (const [messageId, record] of this.records) {
      if (record.at < cutoff) this.records.delete(messageId);
    }
  }
}
