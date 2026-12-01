import type { FastifyBaseLogger } from 'fastify';

import type { ReconcileOutcome } from './delivery-reconciler.js';
import type { JournalHealth } from './delivery-journal.js';

export interface MaintenanceStats {
  runs: number;
  failures: number;
  lastRunAt?: number;
  lastError?: string;
  /** 统计窗口，默认 24 小时（与助教日报一致）。 */
  windowHours: number;
  /** 真正恢复成功：回复早已送达，只是没记上，已按台账补记。 */
  repaired: number;
  /** 发送结果未知：学生可能收到了，也可能没有，必须人工核实、不能重发。 */
  deliveryUnknown: number;
  /** 确定没送到：进程在处理中途结束，学生没收到回复。 */
  undelivered: number;
  /** 例行清理的过期去重记录——这是家务，不是"恢复了什么"。 */
  dedupRows: number;
  /** 清理掉的过期投递台账文件数。 */
  journalPurged: number;
  /** 投递台账此刻是否不可信（写不进或读不出）。 */
  journalDegraded: boolean;
  /** 统计窗口内有多少笔投递记录没能写进台账。 */
  journalWriteFailures: number;
  journalError?: string;
}

/** 给助教汇总用的三类结论，必须分开，不能混成一句"已自动处理"。 */
export interface MaintenanceReport {
  /** 真正自动恢复、不需要人跟进。 */
  recovered: string[];
  /** 需要人看一眼的。 */
  needsHuman: string[];
  /** 例行家务，既不报喜也不报忧，只给后台看。 */
  housekeeping: string[];
}

export interface MaintenanceSweeper {
  sweep(olderThan: Date): Promise<ReconcileOutcome>;
}

export interface MaintenanceJournal {
  purgeExpired(): number;
  health?(): JournalHealth;
}

export interface RuntimeMaintenanceOptions {
  database: {
    /** 没有装投递核对时的兜底：一律按超时收回处理。 */
    recoverStaleProcessing?(
      olderThan: Date,
      errorType: string,
      errorMessage: string,
    ): Promise<number>;
    deleteExpiredDeduplicationRows(): Promise<number>;
  };
  /** 装了以后，卡住的消息会按投递台账分别补记 / 标未知 / 标未送达。 */
  reconcile?: MaintenanceSweeper;
  journal?: MaintenanceJournal;
  logger: FastifyBaseLogger;
  /** 多久跑一次，默认 5 分钟。 */
  intervalMs?: number;
  /** 处理超过多久算卡死，默认 10 分钟。比单轮最长处理时间留足余量。 */
  staleAfterMs?: number;
  now?: () => number;
  startTimer?: boolean;
  /** 统计窗口，默认 24 小时。 */
  windowMs?: number;
}

interface SweepSample {
  at: number;
  repaired: number;
  deliveryUnknown: number;
  undelivered: number;
  journalWriteFailures: number;
}

const HOUR = 3600_000;

/**
 * 长期运行的维护任务。
 *
 * 原来「清理卡住的 PROCESSING」只发生在进程启动那一刻：只要服务连续跑着不重启，
 * 一条中途崩掉的消息就会永远停在"处理中"，后台看不到失败、也没有人来管。
 *
 * 这里把它变成周期性动作。关键是三件事不能混：
 * - 已送达只是没记账 → 补记（真正的自动恢复）；
 * - 发送结果未知 → 交人核实，绝不重发；
 * - 处理超时没发出 → 学生没收到回复，要人看。
 * 去重记录清理只是例行家务，不算"恢复了什么"。
 */
export class RuntimeMaintenance {
  private timer?: ReturnType<typeof setInterval>;
  private current?: Promise<void>;
  private runs = 0;
  private failures = 0;
  private lastRunAt?: number;
  private lastError?: string;
  private samples: SweepSample[] = [];
  private dedupRows = 0;
  private journalPurged = 0;
  private journalDegraded = false;
  private journalError?: string;
  /** 上一次统计时台账的累计写失败次数，用来算这一轮新增了多少。 */
  private journalFailuresSeen = 0;

  public constructor(private readonly options: RuntimeMaintenanceOptions) {
    if (options.startTimer !== false) {
      this.timer = setInterval(
        () => {
          void this.tick().catch((error) =>
            this.options.logger.error({ err: error }, '运行维护任务失败，下一轮再试'),
          );
        },
        options.intervalMs ?? 5 * 60_000,
      );
      this.timer.unref();
    }
  }

  public snapshot(): MaintenanceStats {
    const windowMs = this.options.windowMs ?? 24 * HOUR;
    const now = this.options.now?.() ?? Date.now();
    this.pruneSamples(now - windowMs);
    const sum = (key: keyof Omit<SweepSample, 'at'>): number =>
      this.samples.reduce((total, sample) => total + sample[key], 0);
    return {
      runs: this.runs,
      failures: this.failures,
      lastRunAt: this.lastRunAt,
      lastError: this.lastError,
      windowHours: Math.max(1, Math.round(windowMs / HOUR)),
      repaired: sum('repaired'),
      deliveryUnknown: sum('deliveryUnknown'),
      undelivered: sum('undelivered'),
      dedupRows: this.dedupRows,
      journalPurged: this.journalPurged,
      journalDegraded: this.journalDegraded,
      journalWriteFailures: sum('journalWriteFailures'),
      journalError: this.journalError,
    };
  }

  /** 等正在进行的这一轮跑完。关停时先等它，再断开数据库，避免半截写入。 */
  public idle(): Promise<void> {
    return this.current ?? Promise.resolve();
  }

  /** 防重入：上一轮没跑完时直接复用同一个 Promise。 */
  public tick(): Promise<void> {
    if (this.current) return this.current;
    this.current = this.run().finally(() => {
      this.current = undefined;
    });
    return this.current;
  }

  private async run(): Promise<void> {
    const now = this.options.now?.() ?? Date.now();
    try {
      const olderThan = new Date(now - (this.options.staleAfterMs ?? 10 * 60_000));
      const outcome = this.options.reconcile
        ? await this.options.reconcile.sweep(olderThan)
        : {
            scanned: 0,
            repaired: 0,
            deliveryUnknown: 0,
            undelivered:
              (await this.options.database.recoverStaleProcessing?.(
                olderThan,
                'STALE_PROCESSING',
                '处理超时未完成，已由运行维护标记失败',
              )) ?? 0,
          };
      const dedupRows = await this.options.database.deleteExpiredDeduplicationRows();
      const journalPurged = this.options.journal?.purgeExpired() ?? 0;
      const health = this.options.journal?.health?.();
      // 台账坏着的时候，没有记录不能当成没发出去，所以它的健康必须进统计。
      const journalWriteFailures = health
        ? Math.max(0, health.writeFailures - this.journalFailuresSeen)
        : 0;
      this.journalFailuresSeen = health?.writeFailures ?? 0;
      this.journalDegraded = health?.degraded ?? false;
      this.journalError = health?.degraded ? health.lastError : undefined;

      this.runs += 1;
      this.lastRunAt = now;
      this.lastError = undefined;
      this.dedupRows += dedupRows;
      this.journalPurged += journalPurged;
      this.samples.push({
        at: now,
        repaired: outcome.repaired,
        deliveryUnknown: outcome.deliveryUnknown,
        undelivered: outcome.undelivered,
        journalWriteFailures,
      });
      this.pruneSamples(now - (this.options.windowMs ?? 24 * HOUR));

      if (outcome.repaired > 0)
        this.options.logger.info(
          { repaired: outcome.repaired },
          '回复已送达但未记账，已按投递台账补记',
        );
      if (outcome.deliveryUnknown > 0)
        this.options.logger.warn(
          { deliveryUnknown: outcome.deliveryUnknown },
          '存在发送结果未知的消息，需人工核实学生是否收到，禁止重发',
        );
      if (outcome.undelivered > 0)
        this.options.logger.warn(
          { undelivered: outcome.undelivered },
          '有消息处理中断且未发出回复，学生没有收到',
        );
    } catch (error) {
      this.runs += 1;
      this.failures += 1;
      this.lastRunAt = now;
      this.lastError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  private pruneSamples(cutoff: number): void {
    if (!this.samples.length) return;
    const firstKept = this.samples.findIndex((sample) => sample.at >= cutoff);
    if (firstKept === 0) return;
    this.samples = firstKept === -1 ? [] : this.samples.slice(firstKept);
  }

  public close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}

/**
 * 把维护结果翻译成助教能看懂的话。
 * 「已自动处理」只放真的自动恢复；超时收回意味着学生没收到回复，必须进「需人工」。
 */
export function maintenanceReport(stats: MaintenanceStats): MaintenanceReport {
  const report: MaintenanceReport = { recovered: [], needsHuman: [], housekeeping: [] };
  if (stats.repaired > 0)
    report.recovered.push(
      `${stats.repaired} 条回复当时已送达，只是记录没写上，已自动补记（学生不用再问一遍）`,
    );
  if (stats.deliveryUnknown > 0)
    report.needsHuman.push(
      `${stats.deliveryUnknown} 条消息发送结果未知，请核实学生是否收到，不要直接重发`,
    );
  if (stats.undelivered > 0)
    report.needsHuman.push(`${stats.undelivered} 条消息处理中断、回复没发出去，需要人工补答`);
  if (stats.failures > 0)
    report.needsHuman.push(
      `自动维护有 ${stats.failures} 轮未完成，最近错误：${stats.lastError ?? '未记录'}`,
    );
  if (stats.journalDegraded)
    report.needsHuman.push(
      `投递台账当前写不进去（${stats.journalError ?? '未记录错误'}），之后发出的回复若记账失败将无法自动核对，一律按“待核实”处理且不会重发，请尽快检查磁盘空间和目录权限`,
    );
  if (stats.journalWriteFailures > 0)
    report.needsHuman.push(
      `过去 ${stats.windowHours} 小时有 ${stats.journalWriteFailures} 笔投递记录没写进台账，相关消息已按“结果未知、需人工核实”处理`,
    );
  if (stats.dedupRows > 0) report.housekeeping.push(`清理 ${stats.dedupRows} 条过期去重记录`);
  if (stats.journalPurged > 0)
    report.housekeeping.push(`清理 ${stats.journalPurged} 个过期投递台账文件`);
  return report;
}
