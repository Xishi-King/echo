import { describe, expect, it, vi } from 'vitest';
import { OpenAiCompatibleProvider } from '../src/llm/openai-compatible-provider.js';
import { OpenAiCompatibleVisionProvider } from '../src/vision/vision-provider.js';
import { cacheFriendlyOperationsInput, LlmOpsInterpreter } from '../src/class-ops/model.js';
import { buildUserPrompt } from '../src/llm/prompts.js';
import type { LlmInput } from '../src/llm/llm-provider.js';
import type { LlmUsageEvent } from '../src/llm/usage.js';
import { loadConfig } from '../src/config/env.js';

const input: LlmInput = {
  studentQuestion: '你好',
  sourceType: 'private_text',
  knowledgeChunks: [],
  hasHighRelevance: false,
  generalChatAllowed: true,
  conversationHistory: [],
};
const opts = {
  baseUrl: 'https://api.deepseek.com/v1',
  apiKey: 'SYNTHETIC_SECRET',
  model: 'deepseek-flash',
  timeoutMs: 1000,
  maxTokens: 180,
  temperature: 0.8,
  retries: 0,
};
const completion = (content = '在呢。', extra: Record<string, unknown> = {}) => ({
  choices: [
    { finish_reason: 'stop', message: { content, reasoning_content: 'NEVER_LOG_REASONING' } },
  ],
  ...extra,
});
const usage = {
  prompt_tokens: 100,
  prompt_cache_hit_tokens: 75,
  prompt_cache_miss_tokens: 25,
  completion_tokens: 20,
  total_tokens: 120,
  completion_tokens_details: { reasoning_tokens: 10 },
};
const prefix = (a: string, b: string) => {
  let n = 0;
  while (n < Math.min(a.length, b.length) && a[n] === b[n]) n++;
  return n;
};

describe('DeepSeek efficiency without a second business implementation', () => {
  it('retains the explicit other-person target instead of treating an @mention as Echo', () => {
    const prompt = buildUserPrompt({
      ...input,
      studentQuestion: '催他一下',
      mentionedMembers: [{ userId: 'synthetic-other', displayName: '虚构同学甲' }],
      mentionHint: '“他”指被@的虚构同学甲，不是你本人。',
    });
    expect(prompt).toContain('虚构同学甲');
    expect(prompt).toContain('不是你本人');
    expect(prompt.indexOf('<mentioned_members>')).toBeLessThan(
      prompt.indexOf('<student_question>'),
    );
  });
  it('validates configurable low thinking and separate structured budget defaults', () => {
    const config = loadConfig({ LLM_PROVIDER: 'mock' });
    expect(config).toMatchObject({
      LLM_REASONING_EFFORT: 'low',
      LLM_THINKING_MIN_TOKENS: 4096,
      LLM_STRUCTURED_MIN_TOKENS: 16_384,
    });
    expect(() => loadConfig({ LLM_PROVIDER: 'mock', LLM_REASONING_EFFORT: 'medium' })).toThrow();
    expect(() => loadConfig({ LLM_PROVIDER: 'mock', LLM_THINKING_MIN_TOKENS: '1' })).toThrow();
  });
  it.each([
    'operations.admin',
    'collection.chain',
    'collection.submission',
    'enrollment',
    'voice.assessment',
  ])('keeps structural answer space for %s while lowering reasoning effort', async (purpose) => {
    const provider = new OpenAiCompatibleProvider({
      ...opts,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init?.body as string) as {
          max_tokens: number;
          reasoning_effort: string;
        };
        expect(body.max_tokens).toBe(16_384);
        expect(body.reasoning_effort).toBe('low');
        return Response.json(completion());
      },
    });
    await provider.generateReply({ ...input, purpose });
  });
  it('allows explicit high/old reserve recovery without changing compatible third-party requests', async () => {
    const request = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(init?.body as string) as Record<string, unknown>;
      expect(body).toMatchObject({ reasoning_effort: 'high', max_tokens: 16_384 });
      return Response.json(completion());
    });
    await new OpenAiCompatibleProvider({
      ...opts,
      reasoningEffort: 'high',
      thinkingMinTokens: 16_384,
      fetchImpl: request,
    }).generateReply(input);
    expect(request).toHaveBeenCalledOnce();
  });
  it('records each HTTP attempt, actual counters and unknown usage without exposing content', async () => {
    const events: LlmUsageEvent[] = [];
    let calls = 0;
    const provider = new OpenAiCompatibleProvider({
      ...opts,
      retries: 1,
      onUsage: (e) => events.push(e),
      fetchImpl: async () =>
        ++calls === 1
          ? new Response('fail', { status: 500 })
          : Response.json(completion('PRIVATE_STUDENT_TEXT', { usage })),
    });
    await provider.generateReply({
      ...input,
      purpose: 'chat.private',
      studentQuestion: 'PRIVATE_STUDENT_INPUT',
    });
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ status: 'http_error', usageAvailable: false });
    expect(events[0]?.requestId).not.toBe(events[1]?.requestId);
    expect(events[0]?.callId).toBe(events[1]?.callId);
    expect(events.map((e) => e.attempt)).toEqual([1, 2]);
    expect(events[1]).toMatchObject({
      status: 'response',
      purpose: 'chat.private',
      usageAvailable: true,
      usage: { inputTokens: 100, cacheHitTokens: 75, cacheMissTokens: 25, reasoningTokens: 10 },
    });
    for (const secret of [
      'PRIVATE_STUDENT_TEXT',
      'PRIVATE_STUDENT_INPUT',
      'SYNTHETIC_SECRET',
      'NEVER_LOG_REASONING',
    ])
      expect(JSON.stringify(events)).not.toContain(secret);
  });
  it('records billed format failures before recovery instead of hiding the first call', async () => {
    const events: LlmUsageEvent[] = [];
    let calls = 0;
    const provider = new OpenAiCompatibleProvider({
      ...opts,
      onUsage: (e) => events.push(e),
      fetchImpl: async () =>
        Response.json(completion(++calls === 1 ? 'NOT_JSON' : '{"action":"none"}', { usage })),
    });
    expect(await new LlmOpsInterpreter(provider).admin('虚构请求', {})).toMatchObject({
      action: 'none',
    });
    expect(events).toHaveLength(2);
    expect(events.every((e) => e.usage?.inputTokens === 100)).toBe(true);
  });
  it('does not retry truncated JSON with the same parameters or accept it as success', async () => {
    const events: LlmUsageEvent[] = [];
    const request = vi.fn(async () =>
      Response.json({
        choices: [{ finish_reason: 'length', message: { content: '{"action":' } }],
        usage,
      }),
    );
    const provider = new OpenAiCompatibleProvider({
      ...opts,
      retries: 2,
      fetchImpl: request,
      onUsage: (e) => events.push(e),
    });
    await expect(new LlmOpsInterpreter(provider).admin('修改虚构名单', {})).rejects.toMatchObject({
      code: 'LLM_OUTPUT_TRUNCATED',
    });
    expect(request).toHaveBeenCalledOnce();
    expect(events[0]).toMatchObject({
      status: 'truncated',
      finishReason: 'length',
      usageAvailable: true,
    });
  });
  it('a broken usage sink does not duplicate a successful call', async () => {
    const request = vi.fn(async () => Response.json(completion('在呢。', { usage })));
    const provider = new OpenAiCompatibleProvider({
      ...opts,
      retries: 2,
      fetchImpl: request,
      onUsage: () => {
        throw Error('log failure');
      },
    });
    expect((await provider.generateReply(input)).text).toBe('在呢。');
    expect(request).toHaveBeenCalledOnce();
  });
  it('distinguishes invalid JSON transport responses from missing counters', async () => {
    const events: LlmUsageEvent[] = [];
    const provider = new OpenAiCompatibleProvider({
      ...opts,
      fetchImpl: async () => new Response('not-json'),
      onUsage: (e) => events.push(e),
    });
    await expect(provider.generateReply(input)).rejects.toThrow('非 JSON');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ status: 'invalid_json', usageAvailable: false });
  });
  it('preserves all operation values while moving clock/current text after reusable evidence', () => {
    const roster = [{ groupId: '100', students: [{ name: '虚构甲', active: true }] }];
    const first = {
      text: '查名单',
      context: {
        chinaTime: '2026-11-28 23:59:58',
        chinaDate: '2026-11-28',
        roster,
        groups: [{ id: '100' }],
        previous: { selection: ['虚构乙'] },
        history: [{ user: '旧同意不授权' }],
      },
    };
    const second = {
      text: '换成明天',
      context: { ...first.context, chinaTime: '2026-11-28 23:59:59' },
    };
    const stable = cacheFriendlyOperationsInput(first);
    expect(stable).toEqual(first);
    expect(first.context.chinaTime).toBe('2026-11-28 23:59:58');
    const a = JSON.stringify(stable),
      b = JSON.stringify(cacheFriendlyOperationsInput(second));
    expect(a.indexOf('roster')).toBeLessThan(a.indexOf('chinaTime'));
    expect(a.indexOf('history')).toBeLessThan(a.indexOf('chinaTime'));
    expect(Object.keys(stable as object).at(-1)).toBe('text');
    expect(prefix(a, b)).toBeGreaterThan(a.indexOf('旧同意不授权'));
    const updated = {
      ...first,
      context: {
        ...first.context,
        roster: [{ groupId: '100', students: [{ name: '虚构甲', active: false }] }],
      },
    };
    expect(JSON.stringify(cacheFriendlyOperationsInput(updated))).not.toBe(a);
  });
  it('reduces the empty chat envelope while preserving query, identity and current-state markers', () => {
    const prompt = buildUserPrompt({ ...input, studentDisplayName: '虚构同学' });
    expect(prompt.length).toBeLessThan(1700); // Baseline synthetic user envelope: 3,568 characters.
    expect(prompt).toContain('当前学生称呼：虚构同学');
    expect(prompt).toContain('当前没有进行中的练习');
    expect(prompt).not.toContain('<media_context>');
    expect(prompt).not.toContain('<group_recent_context>');
    expect(prompt.indexOf('<student_question>')).toBeGreaterThan(
      prompt.indexOf('<student_profile>'),
    );
    expect(prompt).toContain('旧回复不代表本轮已经查证或执行');
  });
  it('keeps large course evidence before changing user metadata and retains all relevant contexts', () => {
    const common = {
      ...input,
      knowledgeChunks: [
        {
          id: 'synthetic',
          content: '共享课程证据'.repeat(100),
          metadata: {
            level: 'M1',
            lesson: '虚构课',
            section: '1',
            sourceKind: 'course',
            audience: 'student',
          },
        } as unknown as LlmInput['knowledgeChunks'][number],
      ],
      memoryNotes: ['当前学生记忆'],
      quotedText: '引用原文',
      groupContext: [{ role: 'student' as const, text: '群聊原文', messageTime: new Date() }],
    };
    const a = buildUserPrompt({ ...common, studentDisplayName: '虚构甲' });
    const b = buildUserPrompt({ ...common, studentDisplayName: '虚构乙' });
    expect(prefix(a, b)).toBeGreaterThan(a.indexOf('</course_knowledge>'));
    for (const fact of ['当前学生记忆', '引用原文', '群聊原文', '共享课程证据'])
      expect(a).toContain(fact);
  });
  it('records vision usage once; identical cached image/question does not create a second charge event', async () => {
    const events: LlmUsageEvent[] = [];
    const inline =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
    const request = vi.fn(async () => Response.json(completion('虚构图片描述', { usage })));
    const vision = new OpenAiCompatibleVisionProvider({
      ...opts,
      maxImageBytes: 10000,
      fetchImpl: request,
      onUsage: (e) => events.push(e),
    });
    await vision.describeImage({ url: inline, question: '虚构图片是什么' });
    await vision.describeImage({ url: inline, question: '虚构图片是什么' });
    expect(request).toHaveBeenCalledOnce();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      purpose: 'vision',
      usageAvailable: true,
      usage: { cacheMissTokens: 25 },
    });
  });
  it('rejects truncated vision output without caching it or blindly retrying', async () => {
    const events: LlmUsageEvent[] = [];
    const inline =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
    const request = vi.fn(async () =>
      Response.json({
        choices: [{ finish_reason: 'length', message: { content: '残缺描述' } }],
        usage,
      }),
    );
    const vision = new OpenAiCompatibleVisionProvider({
      ...opts,
      retries: 2,
      maxImageBytes: 10000,
      fetchImpl: request,
      onUsage: (e) => events.push(e),
    });
    await expect(vision.describeImage({ url: inline, question: '虚构图片' })).rejects.toMatchObject(
      { code: 'LLM_OUTPUT_TRUNCATED' },
    );
    expect(request).toHaveBeenCalledOnce();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      status: 'truncated',
      finishReason: 'length',
      usageAvailable: true,
    });
  });
});
