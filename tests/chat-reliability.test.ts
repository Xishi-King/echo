import { describe, expect, it, vi } from 'vitest';
import { OpenAiCompatibleProvider } from '../src/llm/openai-compatible-provider.js';
import type { LlmInput } from '../src/llm/llm-provider.js';
import { ConcurrencyLimiter } from '../src/utils/concurrency-limiter.js';

const input: LlmInput = {
  studentQuestion: '你喜欢Echo这个名字吗',
  sourceType: 'private_text',
  knowledgeChunks: [],
  hasHighRelevance: false,
  conversationHistory: [],
  generalChatAllowed: true,
  deliveryControl: { defaultMode: 'voice' },
};

function provider(fetchImpl: (url: string, init?: RequestInit) => Promise<Response>) {
  return new OpenAiCompatibleProvider({
    baseUrl: 'https://example.test/v1',
    apiKey: 'test',
    model: 'mock',
    timeoutMs: 1000,
    maxTokens: 300,
    temperature: 0.7,
    retries: 2,
    fetchImpl,
  });
}
const response = (content: string | null) =>
  Response.json({
    choices: [{ message: { content, reasoning_content: 'PRIVATE_REASONING_MUST_NOT_BE_LOGGED' } }],
  });

describe('ordinary chat survives delivery-format failure', () => {
  it.each(['   ', '{"delivery":"voice"}', '{"reply":"broken'])(
    'falls back once for %s',
    async (first) => {
      const calls: Array<Record<string, unknown>> = [];
      const p = provider(async (_url, init) => {
        calls.push(JSON.parse(init!.body as string) as Record<string, unknown>);
        return response(calls.length === 1 ? first : '喜欢，叫起来顺口。');
      });
      expect(await p.generateReply(input)).toMatchObject({
        text: '喜欢，叫起来顺口。',
        delivery: 'voice',
      });
      expect(calls).toHaveLength(2);
      expect(calls[0]).toHaveProperty('response_format');
      expect(calls[1]).not.toHaveProperty('response_format');
      expect(JSON.stringify(calls[1])).toContain('不要输出 JSON');
    },
  );
  it('keeps a text-only preference and handoff sentinel on the plain fallback', async () => {
    let calls = 0;
    const p = provider(async () => response(++calls === 1 ? '' : '[[NEEDS_HUMAN_CONFIRMATION]]'));
    expect(
      await p.generateReply({
        ...input,
        deliveryControl: { defaultMode: 'voice', textOnly: true },
      }),
    ).toMatchObject({ needsHumanHandoff: true, delivery: 'text' });
  });
  it('stops after two invalid format attempts and never logs reasoning or private body', async () => {
    const fetch = vi.fn(async () => response('   '));
    const result = await provider(fetch)
      .generateReply(input)
      .catch((error) => error as Error);
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).not.toContain('PRIVATE_REASONING');
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it.each([{ defaultMode: 'text' as const, allowSilence: true }, undefined])(
    'does not turn a structured decision into an unsolicited plain reply',
    async (deliveryControl) => {
      const fetch = vi.fn(async () => response(' '));
      const p = new OpenAiCompatibleProvider({
        baseUrl: 'https://example.test',
        apiKey: 'test',
        model: 'mock',
        timeoutMs: 1000,
        maxTokens: 300,
        temperature: 0.7,
        retries: 0,
        fetchImpl: fetch,
      });
      await expect(
        p.generateReply({ ...input, deliveryControl, jsonOutput: true }),
      ).rejects.toThrow();
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );
});

describe('queued model concurrency permits', () => {
  it('recovers every permit after repeated overload, including failures', async () => {
    const limiter = new ConcurrencyLimiter(3);
    let active = 0;
    let peak = 0;
    for (let wave = 0; wave < 3; wave++) {
      const tasks = Array.from({ length: 12 }, (_, index) =>
        limiter.run(async () => {
          active++;
          peak = Math.max(active, peak);
          await new Promise((resolve) => setTimeout(resolve, 1));
          active--;
          if (index === 4) throw new Error('expected');
        }),
      );
      const results = await Promise.allSettled(tasks);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(11);
      expect(active).toBe(0);
    }
    expect(peak).toBe(3);
    await expect(limiter.run(async () => 'still alive')).resolves.toBe('still alive');
  });
});
