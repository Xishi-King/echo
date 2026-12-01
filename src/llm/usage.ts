export interface LlmTokenUsage {
  inputTokens?: number;
  cacheHitTokens?: number;
  cacheMissTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  reasoningTokens?: number;
}

export interface LlmUsageEvent {
  callId: string;
  attempt: number;
  requestId: string;
  purpose: string;
  model: string;
  elapsedMs: number;
  status: 'response' | 'truncated' | 'network_error' | 'http_error' | 'invalid_json';
  httpStatus?: number;
  reasoningEffort?: string;
  outputBudget?: number;
  finishReason?: string;
  usageAvailable: boolean;
  usage?: LlmTokenUsage;
}
export type LlmUsageObserver = (event: LlmUsageEvent) => void;

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}
function counter(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
export function parseLlmUsage(response: unknown): LlmTokenUsage | undefined {
  const usage = object(object(response).usage);
  const values: LlmTokenUsage = {
    inputTokens: counter(usage.prompt_tokens),
    cacheHitTokens:
      counter(usage.prompt_cache_hit_tokens) ??
      counter(object(usage.prompt_tokens_details).cached_tokens),
    cacheMissTokens: counter(usage.prompt_cache_miss_tokens),
    outputTokens: counter(usage.completion_tokens),
    totalTokens: counter(usage.total_tokens),
    reasoningTokens: counter(object(usage.completion_tokens_details).reasoning_tokens),
  };
  const known = Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined),
  );
  return Object.keys(known).length ? known : undefined;
}
export function completionFinishReason(response: unknown): string | undefined {
  const choices = object(response).choices;
  if (!Array.isArray(choices)) return undefined;
  const reason = object(choices[0]).finish_reason;
  return typeof reason === 'string'
    ? ['stop', 'length', 'tool_calls', 'content_filter'].includes(reason)
      ? reason
      : 'other'
    : undefined;
}
export function notifyLlmUsage(observer: LlmUsageObserver | undefined, event: LlmUsageEvent): void {
  // Never repeat a paid model request because a logging sink failed.
  try {
    observer?.(event);
  } catch {
    /* Telemetry must not change business results. */
  }
}
