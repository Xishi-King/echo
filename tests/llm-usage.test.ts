import { describe, expect, it } from 'vitest';
import { parseLlmUsage, notifyLlmUsage } from '../src/llm/usage.js';

describe('model usage accounting without conversation content', () => {
  it('reads actual token counters including cache and reasoning', () => {
    expect(
      parseLlmUsage({
        usage: {
          prompt_tokens: 100,
          prompt_cache_hit_tokens: 70,
          prompt_cache_miss_tokens: 30,
          completion_tokens: 20,
          total_tokens: 120,
          completion_tokens_details: { reasoning_tokens: 12 },
        },
      }),
    ).toEqual({
      inputTokens: 100,
      cacheHitTokens: 70,
      cacheMissTokens: 30,
      outputTokens: 20,
      totalTokens: 120,
      reasoningTokens: 12,
    });
  });
  it('does not turn unavailable or invalid usage into zero-cost observations', () => {
    expect(parseLlmUsage({ choices: [] })).toBeUndefined();
    expect(
      parseLlmUsage({ usage: { prompt_tokens: -1, completion_tokens: '20' } }),
    ).toBeUndefined();
    expect(parseLlmUsage({ usage: { completion_tokens: 0 } })).toEqual({ outputTokens: 0 });
  });
  it('supports the nested cached-token field without inventing missing counters', () => {
    expect(
      parseLlmUsage({
        usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 70 } },
      }),
    ).toEqual({ inputTokens: 100, cacheHitTokens: 70 });
  });
  it('a telemetry failure does not change delivery or cause another paid request', () => {
    expect(() =>
      notifyLlmUsage(
        () => {
          throw Error('logger unavailable');
        },
        {
          callId: 'synthetic-call',
          attempt: 1,
          requestId: 'synthetic',
          purpose: 'chat',
          model: 'test',
          elapsedMs: 1,
          status: 'response',
          usageAvailable: false,
        },
      ),
    ).not.toThrow();
  });
});
