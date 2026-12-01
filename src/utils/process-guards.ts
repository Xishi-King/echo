import fs from 'node:fs';
import type { FastifyBaseLogger } from 'fastify';

export interface ProcessGuardOptions {
  logger: Pick<FastifyBaseLogger, 'fatal' | 'error'>;
  /** 测试注入用，默认真正结束进程（不是只改 exitCode）。 */
  exit?: (code: number) => void;
  /** 测试注入用，默认把崩溃原因同步直写到出错输出和标准输出。 */
  writeEmergency?: (line: string) => void;
  now?: () => number;
  /** 未处理的 Promise 拒绝在窗口内累计到这个次数，就认为状态不可信，默认 3。 */
  rejectionLimit?: number;
  rejectionWindowMs?: number;
}

/** 给排查用的最短一行崩溃记录：出错原因 + 退出原因。 */
export function emergencyRecord(reason: unknown, message: string, at: number): string {
  const error =
    reason instanceof Error
      ? { name: reason.name, message: reason.message, stack: reason.stack }
      : { message: String(reason) };
  return `${JSON.stringify({ level: 60, time: at, msg: message, err: error })}\n`;
}

/**
 * 崩溃原因直接写进出错输出和标准输出，绕开日志库的缓冲。
 *
 * 进程马上就要退出了，这时最不能丢的就是"为什么退出"。
 * 日志库写标准输出可能经过缓冲，缓冲里的内容会随进程一起消失；
 * 这里用一次同步写入，写完才退出。
 */
export function writeEmergencyRecord(line: string): void {
  for (const fd of [2, 1]) {
    try {
      fs.writeSync(fd, line);
    } catch {
      // 某一路输出不可用时不影响另一路。
    }
  }
}

/**
 * 进程级最后一道防线。
 *
 * 策略在第五阶段收尾时改过，理由是一次真实的教训：
 *
 * - **未捕获的同步异常：记录后立即退出。** 它意味着某段代码执行到一半中断，
 *   内存里可能留下半截状态（比如"已经发了消息但以为没发"）。带着这种状态继续
 *   给学生发消息，比下线几十秒危险得多。交给守护进程重启，状态从数据库和台账重建。
 * - **未处理的 Promise 拒绝：先记录并继续。** 单个后台任务失败不该拖垮整台机器；
 *   但短时间反复出现，同样说明状态不可信，退出重启。
 *
 * 旧实现默认只设 `process.exitCode`，进程并不会停——等于"说要退出但没退"，
 * 这是那次一并修掉的 bug。
 */
export function installProcessGuards(options: ProcessGuardOptions): () => void {
  const handlers = createProcessGuardHandlers(options);
  process.on('uncaughtException', handlers.onUncaught);
  process.on('unhandledRejection', handlers.onRejection);
  return () => {
    process.off('uncaughtException', handlers.onUncaught);
    process.off('unhandledRejection', handlers.onRejection);
  };
}

/** 单独导出处理函数，测试可以直接调用，不必真的往 process 上抛异常。 */
export function createProcessGuardHandlers(options: ProcessGuardOptions): {
  onUncaught: (error: unknown) => void;
  onRejection: (reason: unknown) => void;
} {
  const now = options.now ?? Date.now;
  const writeEmergency = options.writeEmergency ?? writeEmergencyRecord;
  const rejectionLimit = options.rejectionLimit ?? 3;
  const rejectionWindowMs = options.rejectionWindowMs ?? 60_000;
  let rejectionWindowStart = 0;
  let rejectionsInWindow = 0;

  /**
   * 退出前把原因记两遍：一遍走日志库（格式统一），一遍同步直写（保证不丢）。
   * 顺序固定：先落盘，再退出。不管退出动作是不是被替换过，落盘都不能省——
   * 以前"替换了退出动作就不落盘"，等于测试里从没验证过这个顺序。
   */
  const halt = (reason: unknown, message: string, extra: Record<string, unknown>): void => {
    options.logger.fatal({ err: reason, ...extra }, message);
    writeEmergency(emergencyRecord(reason, message, now()));
    if (options.exit) {
      options.exit(1);
      return;
    }
    process.exit(1);
  };

  const onUncaught = (error: unknown): void => {
    halt(error, '未捕获异常：当前操作已中断，进程状态不可信，立即退出并交给守护进程重启', {});
  };

  const onRejection = (reason: unknown): void => {
    const at = now();
    if (at - rejectionWindowStart > rejectionWindowMs) {
      rejectionWindowStart = at;
      rejectionsInWindow = 0;
    }
    rejectionsInWindow += 1;
    if (rejectionsInWindow >= rejectionLimit) {
      halt(reason, '未处理的 Promise 拒绝反复出现，进程状态不可信，退出并交给守护进程重启', {
        rejections: rejectionsInWindow,
      });
      // 已经决定退出，不能再往下走那句"进程继续运行"。
      return;
    }
    options.logger.error({ err: reason }, '未处理的 Promise 拒绝，已拦下，进程继续运行');
  };

  return { onUncaught, onRejection };
}
