import fs from 'node:fs';
import path from 'node:path';

/**
 * 投递台账：一行一条 JSON，只追加、不改写。
 *
 * 存在的理由很具体：消息已经发到学生手机上，但把「已完成」写进数据库失败时，
 * 数据库里那条记录会停在"处理中"，维护任务随后会把它标成"失败"——
 * 学生明明收到了回复，后台却显示失败，下一次人工排查时很可能再发一遍。
 *
 * 台账不放在 SQLite 里，正是因为要防的恰恰是"SQLite 写不进去"。它只做一件事：
 * 在发消息前后把事实写到一个永远能追加的地方，让核对任务事后能把库里的状态补对。
 *
 * 台账自己也会坏（磁盘满、目录没权限）。这时候最重要的一条是：
 * **「台账里没有这条记录」不再等于「这条没发出去」**。
 * 所以台账必须把自己的健康状况说清楚，核对任务才知道什么时候不能下"未送达"的结论。
 */

export type DeliveryOutcome = 'attempting' | 'sent' | 'uncertain' | 'not_sent';

/**
 * 发送前记下的业务意图：这条回复如果送达了，记录本该写成什么样。
 * 补记时照这个还原，而不是一律记成"已完成"——转人工的回复送达后仍是转人工。
 */
export interface DeliveryIntent {
  status: 'COMPLETED' | 'HANDOFF' | 'BLOCKED';
  handoffReason?: string;
  replyText: string;
  knowledgeChunkIds: string[];
}

export interface DeliveryRecord {
  messageId: string;
  outcome: DeliveryOutcome;
  /** 毫秒时间戳。 */
  at: number;
  outboundMessageId?: string;
  errorType?: string;
  failureKind?: string;
  /** 旧格式字段，仅用于读回历史台账；新记录写 intent。 */
  replyChars?: number;
  /** 发送前记下的业务意图，补记时据此还原原始状态。 */
  intent?: DeliveryIntent;
}

export type JournalHealthEvent = 'write_failed' | 'read_failed' | 'recovered';

export interface JournalHealth {
  /**
   * 台账当前是否不可信。
   * 为 true 时，「没有记录」只说明没查到，不能说明没发出去。
   */
  degraded: boolean;
  /** 本进程内累计写失败的次数（恢复后不清零，供统计窗口使用）。 */
  writeFailures: number;
  /** 本进程内累计读失败的次数。 */
  readFailures: number;
  lastError?: string;
  lastFailedAt?: number;
  lastRecoveredAt?: number;
}

export interface DeliveryJournalOptions {
  dir: string;
  now?: () => number;
  /** 台账保留天数，默认 7 天。核对只需要最近两天，留 7 天是给人查。 */
  retentionDays?: number;
  /**
   * 健康状况变化时通知：变坏（write_failed / read_failed）与恢复（recovered）各通知一次。
   * 连续失败不重复通知，避免磁盘满时刷屏；但第一次失败必须有人知道。
   */
  onHealthChange?: (event: JournalHealthEvent, health: JournalHealth) => void;
}

const FILE_PREFIX = 'delivery-';
const FILE_SUFFIX = '.jsonl';

const dayKey = (at: number): string => new Date(at).toISOString().slice(0, 10);

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const errorCode = (error: unknown): string | undefined =>
  typeof error === 'object' && error && 'code' in error ? String(error.code) : undefined;

/**
 * 追加写并落盘。故意用同步 API：发送前后的顺序必须确定，
 * 异步写入会让"发送成功"和"记下已发送"之间出现可被崩溃打断的空档。
 */
function appendDurable(file: string, line: string): void {
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, line);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export class DeliveryJournal {
  private readonly dir: string;
  private readonly now: () => number;
  private readonly retentionDays: number;
  private readonly onHealthChange?: (event: JournalHealthEvent, health: JournalHealth) => void;
  private degraded = false;
  private readDegraded = false;
  private writeDegraded = false;
  private writeFailures = 0;
  private readFailures = 0;
  private lastError?: string;
  private lastFailedAt?: number;
  private lastRecoveredAt?: number;

  public constructor(options: DeliveryJournalOptions | string) {
    this.dir = typeof options === 'string' ? options : options.dir;
    this.now = typeof options === 'string' ? Date.now : (options.now ?? Date.now);
    this.retentionDays = typeof options === 'string' ? 7 : (options.retentionDays ?? 7);
    this.onHealthChange = typeof options === 'string' ? undefined : options.onHealthChange;
  }

  public get directory(): string {
    return this.dir;
  }

  public health(): JournalHealth {
    return {
      degraded: this.degraded,
      writeFailures: this.writeFailures,
      readFailures: this.readFailures,
      lastError: this.lastError,
      lastFailedAt: this.lastFailedAt,
      lastRecoveredAt: this.lastRecoveredAt,
    };
  }

  /**
   * 启动自检：现在到底能不能写。不往台账里加内容，只确认"能打开并落盘"。
   * 进程一启动就知道台账是不是好的，核对任务据此决定"没有记录"能不能当成"没发出去"。
   */
  public probe(): boolean {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      appendDurable(this.fileFor(this.now()), '');
      this.writeDegraded = false;
      this.markHealthy();
      return true;
    } catch (error) {
      this.markDegraded('write_failed', error);
      return false;
    }
  }

  /**
   * 记一笔。永远不抛：台账本身坏了，也不能让已经成功的发送变成一次失败。
   * 返回 false 表示这一笔没有落盘——调用方必须把它当成"这条发送结果无法核对"。
   */
  public record(entry: Omit<DeliveryRecord, 'at'> & { at?: number }): boolean {
    const record: DeliveryRecord = { ...entry, at: entry.at ?? this.now() };
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      appendDurable(this.fileFor(record.at), `${JSON.stringify(record)}\n`);
      this.writeDegraded = false;
      this.markHealthy();
      return true;
    } catch (error) {
      this.markDegraded('write_failed', error);
      return false;
    }
  }

  /** 同一个消息的最后一条记录才算数：后写的覆盖先写的。 */
  public lookup(messageId: string, days = this.retentionDays): DeliveryRecord | undefined {
    return this.buildIndex(days).get(messageId);
  }

  /**
   * 一次读出最近几天的台账。核对任务要对几十条记录做判断，
   * 逐条读文件会把一次扫描变成几十次磁盘读。
   * 读不出来不会抛，但会让台账变成"不可信"，由 health() 反映。
   */
  public buildIndex(days = this.retentionDays): Map<string, DeliveryRecord> {
    const index = new Map<string, DeliveryRecord>();
    // 只有完整重读成功才能撤销读故障；新文件写成功不能修复旧文件的损坏。
    this.readDegraded = false;
    const now = this.now();
    for (let offset = days - 1; offset >= 0; offset -= 1) {
      const at = now - offset * 86_400_000;
      for (const record of this.readDay(at)) index.set(record.messageId, record);
    }
    if (!this.readDegraded) this.markHealthy();
    return index;
  }

  /** 按实际读取的 UTC 日窗口判断，不拿超出覆盖期的“没记录”证明未发送。 */
  public covers(at: number): boolean {
    const firstDay = dayKey(this.now() - (this.retentionDays - 1) * 86_400_000);
    return at >= Date.parse(`${firstDay}T00:00:00.000Z`);
  }

  /** 清掉超过保留期的台账文件，返回删除数量。 */
  public purgeExpired(): number {
    let removed = 0;
    let files: string[];
    try {
      files = fs.readdirSync(this.dir);
    } catch {
      return 0;
    }
    const cutoff = this.now() - this.retentionDays * 86_400_000;
    for (const name of files) {
      if (!name.startsWith(FILE_PREFIX) || !name.endsWith(FILE_SUFFIX)) continue;
      const day = name.slice(FILE_PREFIX.length, -FILE_SUFFIX.length);
      const at = Date.parse(`${day}T00:00:00.000Z`);
      if (!Number.isFinite(at) || at >= cutoff) continue;
      try {
        fs.rmSync(path.join(this.dir, name));
        removed += 1;
      } catch {
        // 删不掉就留着，下一轮再试。
      }
    }
    return removed;
  }

  private markHealthy(): void {
    if (this.readDegraded || this.writeDegraded) return;
    if (!this.degraded) return;
    this.degraded = false;
    this.lastRecoveredAt = this.now();
    this.onHealthChange?.('recovered', this.health());
  }

  private markDegraded(event: 'write_failed' | 'read_failed', error: unknown): void {
    if (event === 'read_failed') this.readDegraded = true;
    else this.writeDegraded = true;
    const first = !this.degraded;
    this.degraded = true;
    if (event === 'write_failed') this.writeFailures += 1;
    else this.readFailures += 1;
    this.lastError = describe(error);
    this.lastFailedAt = this.now();
    if (first) this.onHealthChange?.(event, this.health());
  }

  private fileFor(at: number): string {
    return path.join(this.dir, `${FILE_PREFIX}${dayKey(at)}${FILE_SUFFIX}`);
  }

  private readDay(at: number): DeliveryRecord[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.fileFor(at), 'utf8');
    } catch (error) {
      // 文件不存在是正常的（那天没有消息）；其它读失败说明台账本身有问题，
      // 必须让台账变成"不可信"，否则读不出会被当成"没有记录"。
      if (errorCode(error) !== 'ENOENT') this.markDegraded('read_failed', error);
      return [];
    }
    const records: DeliveryRecord[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as DeliveryRecord;
        if (
          typeof parsed.messageId !== 'string' ||
          !parsed.messageId ||
          !['attempting', 'sent', 'uncertain', 'not_sent'].includes(parsed.outcome) ||
          !Number.isFinite(parsed.at)
        )
          throw new Error('投递台账记录结构损坏');
        records.push(
          parsed.outcome === 'sent' && !parsed.outboundMessageId?.trim()
            ? { ...parsed, outcome: 'uncertain', errorType: 'DELIVERY_UNKNOWN' }
            : parsed,
        );
      } catch {
        // 保留其它完整证据，但半行可能正是一次已发生的发送，不能默默当作没发。
        this.markDegraded(
          'read_failed',
          new Error('投递台账含损坏或不完整记录，缺失证据不代表未发送'),
        );
      }
    }
    return records;
  }
}
