import { AppError } from './errors.js';
import { classifyFailure } from './failure.js';

export interface RetryOptions {
  retries: number;
  timeoutMs: number;
  operationName: string;
  baseDelayMs?: number;
  /** 0-1，给退避加随机抖动，避免多个群同时重试撞在一起。默认 0.2。 */
  jitterRatio?: number;
  /** 整轮重试的总时间预算；超了就不再开下一次尝试。不填表示不限。 */
  budgetMs?: number;
  shouldRetry?: (error: unknown) => boolean;
  /** 每次失败后回调，用于运行监测计数。 */
  onAttempt?: (attempt: number, error: unknown, willRetry: boolean) => void;
  /** 可注入的等待实现，测试用。 */
  wait?: (milliseconds: number) => Promise<void>;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  operationName: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new AppError('TIMEOUT', `${operationName}超时（${timeoutMs}ms）`, {
            retryable: true,
          }),
        ),
      timeoutMs,
    );
  });

  try {
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function backoffMs(attempt: number, baseDelayMs: number, jitterRatio: number): number {
  const raw = baseDelayMs * 2 ** attempt;
  if (jitterRatio <= 0) return raw;
  // 只向下抖：宁可早一点重试，不要把退避拖得更长。
  const spread = raw * Math.min(jitterRatio, 1);
  return Math.round(raw - Math.random() * spread);
}

export async function withRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  let lastError: unknown;
  const baseDelayMs = options.baseDelayMs ?? 250;
  const jitterRatio = options.jitterRatio ?? 0.2;
  const wait = options.wait ?? delay;
  const startedAt = Date.now();

  for (let attempt = 0; attempt <= options.retries; attempt += 1) {
    try {
      // 单次超时要扣掉已经消耗的时间，否则 3 次重试的最坏耗时是 3 倍。
      const remaining =
        options.budgetMs === undefined
          ? options.timeoutMs
          : Math.max(1_000, options.budgetMs - (Date.now() - startedAt));
      return await withTimeout(
        operation(attempt),
        Math.min(options.timeoutMs, remaining),
        options.operationName,
      );
    } catch (error) {
      lastError = error;
      const withinBudget =
        options.budgetMs === undefined || Date.now() - startedAt < options.budgetMs;
      const canRetry =
        attempt < options.retries &&
        withinBudget &&
        (options.shouldRetry ? options.shouldRetry(error) : true);
      options.onAttempt?.(attempt, error, canRetry);
      if (!canRetry) break;
      const suggested = classifyFailure(error).retryAfterMs;
      const pause = suggested ?? backoffMs(attempt, baseDelayMs, jitterRatio);
      if (options.budgetMs !== undefined && Date.now() - startedAt + pause >= options.budgetMs)
        break;
      await wait(pause);
    }
  }

  throw lastError;
}
