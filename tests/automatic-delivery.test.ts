import { describe, expect, it, vi } from 'vitest';
import { automaticSpeechPlan, wantsTextOnly } from '../src/speech/speech-policy.js';
import { parseDeliveryEnvelope } from '../src/speech/reply-delivery.js';
import { CapturingMessageSender } from '../src/onebot/message-sender.js';
import { ReplyService } from '../src/services/reply-service.js';
import { SpeechError } from '../src/speech/mimo-tts-provider.js';
import { OpenAiCompatibleProvider } from '../src/llm/openai-compatible-provider.js';
import { HUMAN_CONFIRMATION_SENTINEL } from '../src/llm/prompts.js';
import { createTextTestHarness } from './helpers/test-harness.js';
import type { ProcessUserTextInput } from '../src/services/types.js';
const env = { TTS_ENABLED: 'true', MIMO_API_KEY: 'test-key', ALLOW_GENERAL_CHAT: 'true' };
function renderer() {
  return {
    render: vi.fn(async () => ({ filePath: 'D:/fake.wav', dispose: vi.fn(async () => undefined) })),
  };
}
function message(text: string, voice = false): ProcessUserTextInput {
  return {
    text,
    userId: '101',
    messageId: 'auto-' + text,
    sourceType: voice ? 'private_voice' : 'private_text',
  };
}

describe('automatic reply delivery', () => {
  it('prefers voice for incoming voice chat without any switch', () => {
    expect(
      automaticSpeechPlan('今天有点累，陪我聊聊', undefined, [], 'private_voice'),
    ).toMatchObject({ mode: 'voice', request: { kind: 'reply' } });
    expect(automaticSpeechPlan('今天有点累', undefined, [], 'private_text').mode).toBe('text');
    expect(automaticSpeechPlan('只发语音，get up怎么读', undefined, [], 'private_text').mode).toBe(
      'voice',
    );
    expect(
      automaticSpeechPlan('我终于把课文背完了，好开心', undefined, [], 'private_voice').mode,
    ).toBe('voice');
    expect(
      automaticSpeechPlan('take your time怎么读', undefined, [], 'private_text'),
    ).toMatchObject({ mode: 'both', request: { kind: 'term', text: 'take your time' } });
  });
  it('respects natural text-only preferences rather than requiring a command', () => {
    expect(wantsTextOnly('只发文字')).toBe(true);
    const history = [
      {
        userText: '我不方便听，只用文字回复',
        assistantText: '行',
        messageTime: new Date(),
        sourceType: 'private_text' as const,
      },
    ];
    expect(automaticSpeechPlan('今天有点累', undefined, history, 'private_voice').mode).toBe(
      'text',
    );
    expect(
      automaticSpeechPlan('用语音回复：讲个笑话', undefined, history, 'private_text').mode,
    ).toBe('voice');
    expect(
      automaticSpeechPlan('只用文字回复，get up怎么读', undefined, [], 'private_voice').mode,
    ).toBe('text');
  });
  it.each(['voice', 'both'] as const)(
    'sends mode %s without unwanted duplicates',
    async (delivery) => {
      const sender = new CapturingMessageSender();
      const service = new ReplyService(sender, renderer());
      const id = await service.reply({
        userId: '101',
        messageId: '1',
        text: '我在，慢慢说。',
        delivery,
      });
      expect(sender.voiceSent).toHaveLength(1);
      expect(sender.sent).toHaveLength(delivery === 'both' ? 1 : 0);
      expect(id).toBe(delivery === 'both' ? 'captured-1' : 'captured-voice-1');
    },
  );
  it('falls back to one text message on voice failure and preserves readable history', async () => {
    const sender = new CapturingMessageSender();
    const service = new ReplyService(sender, {
      render: async () => {
        throw new SpeechError('generation');
      },
    });
    await service.reply({ userId: '101', messageId: '1', text: '我在呢。', delivery: 'voice' });
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]?.text).toBe('我在呢。');
  });
  it('lets the model choose voice for a text message', async () => {
    const h = createTextTestHarness({ env, speechRenderer: renderer() });
    vi.spyOn(h.llm, 'generateReply').mockResolvedValue({
      text: '我在，慢慢说。',
      provider: 'mock',
      delivery: 'voice',
    });
    await h.processor.process(message('能不能哄我一句'));
    expect(h.sender.voiceSent).toHaveLength(1);
    expect(h.sender.sent).toHaveLength(0);
    expect(h.repository.messages.get('auto-能不能哄我一句')?.replyText).toBe('我在，慢慢说。');
  });
  it('uses voice input automatically, with no repeated text response', async () => {
    const h = createTextTestHarness({ env, speechRenderer: renderer() });
    await h.processor.process(message('今天过得怎么样', true));
    expect(h.sender.voiceSent).toHaveLength(1);
    expect(h.sender.sent).toHaveLength(0);
    expect(h.llm.inputs.at(-1)?.deliveryControl?.defaultMode).toBe('voice');
  });
  it('enforces explicit text-only even if model asks for audio', async () => {
    const h = createTextTestHarness({ env, speechRenderer: renderer() });
    vi.spyOn(h.llm, 'generateReply').mockResolvedValue({
      text: '行，发文字。',
      provider: 'mock',
      delivery: 'voice',
    });
    await h.processor.process(message('只发文字，我这边不方便听', true));
    expect(h.sender.voiceSent).toHaveLength(0);
    expect(h.sender.sent).toHaveLength(1);
  });
  it('does not answer a simple greeting with the fixed help-menu template', async () => {
    const h = createTextTestHarness({ env, speechRenderer: renderer() });
    await h.processor.process(message('你好'));
    expect(h.llm.callCount).toBe(1);
    expect(h.sender.sent[0]?.text).not.toContain('发送“帮助”');
  });
  it('never turns a group broadcast response into unsolicited audio', async () => {
    const h = createTextTestHarness({ env, speechRenderer: renderer() });
    vi.spyOn(h.llm, 'generateReply').mockResolvedValue({
      text: '大家冲！',
      provider: 'mock',
      delivery: 'voice',
    });
    await h.processor.process({
      ...message('大家准备好晚上上课啦'),
      atAll: true,
      groupId: '201',
      sourceType: 'group_text',
    });
    expect(h.sender.voiceSent).toHaveLength(0);
    expect(h.sender.sent).toHaveLength(1);
  });
});

describe('delivery envelope parsing', () => {
  it('extracts text and mode without leaking control JSON', () => {
    expect(parseDeliveryEnvelope('{"reply":"在呢。","delivery":"voice"}')).toEqual({
      text: '在呢。',
      delivery: 'voice',
    });
    expect(parseDeliveryEnvelope('{"reply":"在呢。","delivery":"bad"}')).toEqual({
      text: '在呢。',
    });
    expect(parseDeliveryEnvelope('你好')).toEqual({ text: '你好' });
    expect(() => parseDeliveryEnvelope('{"delivery":"voice"}')).toThrow();
    expect(() => parseDeliveryEnvelope('{"reply":"在呢')).toThrow();
  });
  it.each([false, true])(
    'integrates model output and handoff correctly (handoff=%s)',
    async (handoff) => {
      const provider = new OpenAiCompatibleProvider({
        baseUrl: 'https://example.test/v1',
        apiKey: 'test-key',
        model: 'mock',
        timeoutMs: 1000,
        retries: 0,
        maxTokens: 200,
        temperature: 0.7,
        fetchImpl: async (_url, init) => {
          const request = JSON.parse(init?.body as string) as {
            messages: Array<{ content: string }>;
          };
          expect(request.messages[0]?.content).toContain('本轮可以自主选择回复形式');
          return Response.json({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    reply: handoff ? HUMAN_CONFIRMATION_SENTINEL : '在呢。',
                    delivery: 'voice',
                  }),
                },
              },
            ],
          });
        },
      });
      const result = await provider.generateReply({
        studentQuestion: '你好',
        sourceType: 'private_voice',
        knowledgeChunks: [],
        hasHighRelevance: false,
        conversationHistory: [],
        deliveryControl: { defaultMode: 'voice' },
      });
      if (handoff) expect(result.needsHumanHandoff).toBe(true);
      else expect(result).toMatchObject({ text: '在呢。', delivery: 'voice' });
    },
  );
});
