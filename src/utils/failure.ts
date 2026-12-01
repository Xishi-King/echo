import { AppError, type ErrorCode } from './errors.js';

/**
 * 故障的"可恢复性"分类。只回答两个问题：
 * 1. 这次失败重试有没有意义（retryable）；
 * 2. 人工要不要介入（needsHuman）。
 *
 * 身份、权限、数据缺失这三类永远归到 needsHuman：宁可直接说清楚，
 * 也不靠猜测试探去"修好"它。
 */
export type FailureKind =
  | 'timeout'
  | 'network'
  | 'rate_limited'
  | 'server_error'
  | 'auth'
  | 'permission'
  | 'data_invalid'
  /** 请求发出去了，但没等到确认——学生到底收到没有，只有人能核实。 */
  | 'delivery_uncertain'
  | 'unknown';

export interface FailureInfo {
  kind: FailureKind;
  retryable: boolean;
  needsHuman: boolean;
  /** 服务端明确要求的等待时间（Retry-After），没有就不给。 */
  retryAfterMs?: number;
  /** 已知错误码优先，其次是底层 errno / 异常名。`string & {}` 保留字面量提示又允许任意串。 */
  code?: ErrorCode | (string & {});
}

const CONNECTION_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** 请求可能已经到达对端，只是没等到回应。用于发送类操作判定"结果未知"。 */
const UNCERTAIN_CODES = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET']);

function errorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as { code?: unknown; cause?: unknown; name?: unknown };
  if (typeof record.code === 'string') return record.code;
  if (record.cause && typeof record.cause === 'object') {
    const nested = (record.cause as { code?: unknown }).code;
    if (typeof nested === 'string') return nested;
  }
  if (typeof record.name === 'string') return record.name;
  return undefined;
}

/** 连接是否确定没建立起来。只有这种失败，发送类操作才允许重试。 */
export function isDefinitelyUndelivered(error: unknown): boolean {
  if (error instanceof AppError && error.code === 'NETWORK_ERROR') {
    return isDefinitelyUndelivered(error.cause);
  }
  const code = errorCodeOf(error);
  return Boolean(code && CONNECTION_CODES.has(code));
}

/** 请求可能已经到达对端（超时、连接被重置）。发送类操作遇到这种只能记"结果未知"。 */
export function isMaybeDelivered(error: unknown): boolean {
  if (error instanceof AppError) {
    if (error.deliveryUncertain) return true;
    if (error.code === 'TIMEOUT') return true;
    if (error.code === 'NETWORK_ERROR') return isMaybeDelivered(error.cause);
  }
  const code = errorCodeOf(error);
  if (code && UNCERTAIN_CODES.has(code)) return true;
  return error instanceof Error && error.name === 'AbortError';
}

function parseRetryAfter(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const value = (error as { retryAfterMs?: unknown }).retryAfterMs;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function classifyFailure(error: unknown): FailureInfo {
  const retryAfterMs = parseRetryAfter(error);

  // 「发出去了但没等到确认」必须在其它分支之前判：否则一个超时或 5xx 会被归成
  // network/timeout（retryable=true, needsHuman=false），而实际上这条消息学生可能
  // 已经收到了，既不能再发，也不能当成网络抖动自己咽下去——要有人去核实。
  if (error instanceof AppError && error.deliveryUncertain) {
    return {
      kind: 'delivery_uncertain',
      retryable: false,
      needsHuman: true,
      retryAfterMs,
      code: error.code,
    };
  }

  if (error instanceof AppError) {
    switch (error.code) {
      case 'TIMEOUT':
        return {
          kind: 'timeout',
          retryable: true,
          needsHuman: false,
          retryAfterMs,
          code: error.code,
        };
      case 'NETWORK_ERROR':
        return {
          kind: 'network',
          retryable: true,
          needsHuman: false,
          retryAfterMs,
          code: error.code,
        };
      case 'LLM_CIRCUIT_OPEN':
        return { kind: 'server_error', retryable: false, needsHuman: false, code: error.code };
      case 'LLM_OUTPUT_TRUNCATED':
        return { kind: 'server_error', retryable: false, needsHuman: true, code: error.code };
      case 'RATE_LIMITED':
        return {
          kind: 'rate_limited',
          retryable: true,
          needsHuman: false,
          retryAfterMs,
          code: error.code,
        };
      default:
        return {
          kind: 'data_invalid',
          retryable: error.retryable,
          needsHuman: !error.retryable,
          retryAfterMs,
          code: error.code,
        };
    }
  }

  const code = errorCodeOf(error);
  if (code && CONNECTION_CODES.has(code)) {
    return { kind: 'network', retryable: true, needsHuman: false, retryAfterMs, code };
  }
  if (code && UNCERTAIN_CODES.has(code)) {
    return { kind: 'timeout', retryable: true, needsHuman: false, retryAfterMs, code };
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return {
      kind: 'timeout',
      retryable: true,
      needsHuman: false,
      retryAfterMs,
      code: 'AbortError',
    };
  }

  const message = error instanceof Error ? error.message : String(error);
  if (/401|403|unauthorized|forbidden|invalid[_ ]token|鉴权|认证失败|密钥/iu.test(message)) {
    return { kind: 'auth', retryable: false, needsHuman: true, code };
  }
  if (/permission denied|not permitted|无权|权限不足|不允许/iu.test(message)) {
    return { kind: 'permission', retryable: false, needsHuman: true, code };
  }
  if (/429|rate limit|too many requests|限流|频率限制/iu.test(message)) {
    return { kind: 'rate_limited', retryable: true, needsHuman: false, retryAfterMs, code };
  }
  if (/\b5\d{2}\b|service unavailable|bad gateway|gateway timeout/iu.test(message)) {
    return { kind: 'server_error', retryable: true, needsHuman: false, retryAfterMs, code };
  }
  if (/timeout|timed out|超时/iu.test(message)) {
    return { kind: 'timeout', retryable: true, needsHuman: false, retryAfterMs, code };
  }

  return { kind: 'unknown', retryable: false, needsHuman: false, retryAfterMs, code };
}

/** 给日志和监测用的短标签，例如 timeout/network。 */
export function failureLabel(error: unknown): string {
  return classifyFailure(error).kind;
}

/**
 * 落到业务失败记录上的最小集合。
 *
 * 以前的失败记录只有一个自己起的 errorType（如 LLM_OR_PROCESSING_FAILURE），
 * 后台看不出"这是等一会儿会自己好，还是必须有人去处理"。这个函数把
 * classifyFailure 的结论压成三个字段，直接写进消息记录。
 */
export interface FailureRecord {
  kind: FailureKind;
  retryable: boolean;
  needsHuman: boolean;
  code?: string;
}

export function failureRecord(error: unknown): FailureRecord {
  const info = classifyFailure(error);
  return {
    kind: info.kind,
    retryable: info.retryable,
    needsHuman: info.needsHuman,
    ...(info.code === undefined ? {} : { code: String(info.code) }),
  };
}
