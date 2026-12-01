export type ErrorCode =
  | 'INVALID_INPUT'
  | 'RATE_LIMITED'
  | 'ONEBOT_ERROR'
  | 'AUDIO_DOWNLOAD_ERROR'
  | 'AUDIO_VALIDATION_ERROR'
  | 'FFMPEG_ERROR'
  | 'ASR_ERROR'
  | 'LLM_ERROR'
  | 'LLM_OUTPUT_TRUNCATED'
  | 'LLM_CIRCUIT_OPEN'
  | 'VISION_ERROR'
  | 'DATABASE_ERROR'
  | 'KNOWLEDGE_ERROR'
  | 'SPEECH_ERROR'
  | 'TIMEOUT'
  | 'NETWORK_ERROR';

export interface AppErrorOptions {
  retryable?: boolean;
  cause?: unknown;
  /** 服务端明确要求的等待时间（毫秒）。 */
  retryAfterMs?: number;
  /**
   * 请求可能已经到达对端，只是我们没等到确认。
   * 发送类操作遇到它只能记"结果未知"，绝不能自动重发。
   */
  deliveryUncertain?: boolean;
}

export class AppError extends Error {
  public readonly code: ErrorCode;
  public readonly retryable: boolean;
  public override readonly cause?: unknown;
  public readonly retryAfterMs?: number;
  public readonly deliveryUncertain: boolean;

  public constructor(code: ErrorCode, message: string, options: AppErrorOptions = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.cause = options.cause;
    this.retryAfterMs = options.retryAfterMs;
    this.deliveryUncertain = options.deliveryUncertain ?? false;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
