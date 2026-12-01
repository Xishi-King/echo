export const DEEPSEEK_CONTEXT_WINDOW = 1_048_576;
export type DeepSeekReasoningEffort = 'low' | 'high' | 'max';
export interface DeepSeekRequestPolicy {
  reasoningEffort?: DeepSeekReasoningEffort;
  thinkingMinTokens?: number;
}

/** Same policy for chat, management, group decisions, life mode, and vision. */
export function deepSeekThinking(
  endpoint: string,
  requestedTokens: number,
  timeoutMs: number,
  policy: DeepSeekRequestPolicy = {},
) {
  if (new URL(endpoint).hostname !== 'api.deepseek.com') return undefined;
  return {
    params: {
      thinking: { type: 'enabled' as const },
      reasoning_effort: policy.reasoningEffort ?? 'low',
    },
    maxTokens: Math.max(requestedTokens, policy.thinkingMinTokens ?? 4096),
    timeoutMs: Math.max(timeoutMs, 90_000),
  };
}
