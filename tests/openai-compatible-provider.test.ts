import { describe, expect, it } from 'vitest';

import type { LlmInput } from '../src/llm/llm-provider.js';
import { OpenAiCompatibleProvider } from '../src/llm/openai-compatible-provider.js';
import { estimateTextTokens } from '../src/conversation/context-budget.js';
import { DEEPSEEK_CONTEXT_WINDOW } from '../src/llm/deepseek-request.js';

const baseInput: LlmInput = {
  studentQuestion: '你好',
  sourceType: 'private_text',
  knowledgeChunks: [],
  hasHighRelevance: false,
  conversationHistory: [],
};

describe('OpenAiCompatibleProvider', () => {
  it('repairs a missing ambient decision once rather than silently dropping a useful answer or assuming consent', async () => {
    let calls = 0;
    const provider = new OpenAiCompatibleProvider({
      baseUrl: 'https://example.com/v1',
      apiKey: 'test',
      model: 'mock',
      timeoutMs: 1000,
      maxTokens: 200,
      temperature: 0.5,
      retries: 0,
      fetchImpl: async (_url, init) => {
        calls++;
        if (calls === 2) expect(String(init?.body)).toContain('格式修正');
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    reply: '主语是复数，这里用look。',
                    delivery: 'text',
                    ...(calls === 2 ? { shouldReply: true } : {}),
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    const output = await provider.generateReply({
      ...baseInput,
      deliveryControl: { defaultMode: 'text', allowSilence: true },
    });
    expect(calls).toBe(2);
    expect(output.shouldReply).toBe(true);
  });
  it('defaults to low thinking with a reduced but nonzero reasoning reserve for short decisions', async () => {
    const provider = new OpenAiCompatibleProvider({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'test-key',
      model: 'deepseek-v4-flash',
      timeoutMs: 1000,
      maxTokens: 180,
      temperature: 0.5,
      retries: 0,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        expect(body.thinking).toEqual({ type: 'enabled' });
        expect(body.reasoning_effort).toBe('low');
        expect(body.max_tokens).toBe(4096);
        expect(body).not.toHaveProperty('temperature');
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '在。', reasoning_content: '内部内容' } }],
          }),
          {
            status: 200,
          },
        );
      },
    });
    expect((await provider.generateReply(baseInput)).text).toBe('在。');
  });

  it('packs well beyond 128k, reserves output in a 1M window, and retains the newest turns', async () => {
    const provider = new OpenAiCompatibleProvider({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'test-key',
      model: 'deepseek-flash',
      timeoutMs: 1000,
      maxTokens: 16_384,
      temperature: 0.5,
      retries: 0,
      contextWindowTokens: DEEPSEEK_CONTEXT_WINDOW,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        const [system, user] = body.messages.map((item: { content: string }) => item.content);
        const tokens = estimateTextTokens(system) + estimateTextTokens(user);
        expect(tokens).toBeGreaterThan(900_000);
        expect(tokens + body.max_tokens).toBeLessThan(DEEPSEEK_CONTEXT_WINDOW);
        expect(user).not.toContain('HISTORY_MARKER_0;');
        expect(user).toContain('HISTORY_MARKER_29;');
        expect(user).toContain('CURRENT_QUESTION');
        return Response.json({ choices: [{ message: { content: '在。' } }] });
      },
    });
    await provider.generateReply({
      ...baseInput,
      studentQuestion: 'CURRENT_QUESTION',
      conversationHistory: Array.from({ length: 30 }, (_, i) => ({
        userText: `HISTORY_MARKER_${i};` + '中文内容'.repeat(12_500),
        assistantText: '旧回复',
        sourceType: 'private_text',
        messageTime: new Date(i),
      })),
    });
  });

  it('does not send DeepSeek-specific thinking controls to other compatible providers', async () => {
    const provider = new OpenAiCompatibleProvider({
      baseUrl: 'https://example.com/v1',
      apiKey: 'test-key',
      model: 'deepseek-v4-flash',
      timeoutMs: 1000,
      maxTokens: 180,
      temperature: 0.5,
      retries: 0,
      fetchImpl: async (_url, init) => {
        expect(JSON.parse(String(init?.body))).not.toHaveProperty('thinking');
        return new Response(JSON.stringify({ choices: [{ message: { content: '在。' } }] }), {
          status: 200,
        });
      },
    });
    await provider.generateReply(baseInput);
  });
  it('returns the model text from a normal completion', async () => {
    const provider = new OpenAiCompatibleProvider({
      baseUrl: 'https://example.com/v1',
      apiKey: 'test-key',
      model: 'deepseek-v4-flash',
      timeoutMs: 5000,
      maxTokens: 1024,
      temperature: 0.8,
      retries: 0,
      fetchImpl: async (url, init) => {
        expect(url).toBe('https://example.com/v1/chat/completions');
        const body = JSON.parse(init?.body as string) as { model?: string };
        expect(body.model).toBe('deepseek-v4-flash');
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: '你好呀' } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    await expect(provider.generateReply(baseInput)).resolves.toMatchObject({ text: '你好呀' });
  });

  it('retries and reports a useful error when the model returns empty content', async () => {
    let calls = 0;
    const provider = new OpenAiCompatibleProvider({
      baseUrl: 'https://example.com/v1',
      apiKey: 'test-key',
      model: 'deepseek-v4-flash',
      timeoutMs: 5000,
      maxTokens: 1024,
      temperature: 0.8,
      retries: 1,
      fetchImpl: async () => {
        calls += 1;
        return new Response(
          JSON.stringify({ choices: [{ message: { role: 'assistant', content: null } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    await expect(provider.generateReply(baseInput)).rejects.toThrow(/返回格式无效或回复为空/);
    expect(calls).toBe(2);
  });

  it('opens the circuit after repeated failures and stops hitting the network', async () => {
    let calls = 0;
    const provider = new OpenAiCompatibleProvider({
      baseUrl: 'https://example.com/v1',
      apiKey: 'test-key',
      model: 'deepseek-v4-flash',
      timeoutMs: 5000,
      maxTokens: 1024,
      temperature: 0.8,
      retries: 0,
      breakerThreshold: 3,
      breakerCooldownMs: 60_000,
      fetchImpl: async () => {
        calls += 1;
        return new Response('boom', { status: 500 });
      },
    });

    await expect(provider.generateReply(baseInput)).rejects.toThrow();
    await expect(provider.generateReply(baseInput)).rejects.toThrow();
    await expect(provider.generateReply(baseInput)).rejects.toThrow();
    expect(calls).toBe(3);
    await expect(provider.generateReply(baseInput)).rejects.toThrow(/熔断/);
    expect(calls).toBe(3);
  });

  it('appends a recovery note on the first success after repeated failures', async () => {
    let calls = 0;
    const provider = new OpenAiCompatibleProvider({
      baseUrl: 'https://example.com/v1',
      apiKey: 'test-key',
      model: 'deepseek-v4-flash',
      timeoutMs: 5000,
      maxTokens: 1024,
      temperature: 0.8,
      retries: 0,
      breakerThreshold: 3,
      breakerCooldownMs: 0,
      fetchImpl: async () => {
        calls += 1;
        if (calls <= 3) return new Response('boom', { status: 500 });
        return new Response(
          JSON.stringify({ choices: [{ message: { role: 'assistant', content: '正常回复' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    await expect(provider.generateReply(baseInput)).rejects.toThrow();
    await expect(provider.generateReply(baseInput)).rejects.toThrow();
    await expect(provider.generateReply(baseInput)).rejects.toThrow();
    const result = await provider.generateReply(baseInput);
    expect(result.text).toContain('正常回复');
    expect(result.text).toContain('刚才服务卡了一下');
  });
});
