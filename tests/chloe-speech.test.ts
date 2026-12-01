import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from '../src/config/env.js';
import {
  extractSpokenTerm,
  parseSpeechModeCommand,
  resolveSpeechRequest,
  type SpeechRequest,
} from '../src/speech/speech-policy.js';
import { SpeechPreferences } from '../src/speech/speech-preferences.js';
import {
  MimoTtsProvider,
  SpeechError,
  wavDurationSeconds,
} from '../src/speech/mimo-tts-provider.js';
import { ChloeSpeechRenderer, type SpeechRenderer } from '../src/speech/speech-renderer.js';
import { InMemoryStudentMemory } from '../src/memory/student-memory.js';
import { ReplyService } from '../src/services/reply-service.js';
import { CapturingMessageSender, OneBotMessageSender } from '../src/onebot/message-sender.js';
import { OneBotHttpClient } from '../src/onebot/http-client.js';
import { buildUserPrompt } from '../src/llm/prompts.js';
import { createTextTestHarness, FakeOneBotApi } from './helpers/test-harness.js';

function wav(seconds = 1): Buffer {
  const samples = 24000 * seconds;
  const data = Buffer.alloc(44 + samples * 2);
  data.write('RIFF', 0);
  data.writeUInt32LE(data.length - 8, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(24000, 24);
  data.writeUInt32LE(48000, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(samples * 2, 40);
  return data;
}
const voiceEnv = { TTS_ENABLED: 'true', MIMO_API_KEY: 'test-key', ALLOW_GENERAL_CHAT: 'true' };
function fakeRenderer() {
  return {
    render: vi.fn(async (_request: SpeechRequest, _reply: string) => ({
      filePath: 'D:/fake/tts.wav',
      dispose: vi.fn(async () => undefined),
    })),
  };
}
const input = (text: string, messageId: string, userId = '101', groupId?: string) => ({
  text,
  messageId,
  userId,
  groupId,
  sourceType: groupId ? ('group_text' as const) : ('private_text' as const),
});

describe('Chloe speech policy', () => {
  it.each([
    ['procrastination怎么读', 'procrastination'],
    ['take your time这个词组怎么读', 'take your time'],
    ['读一下 get up', 'get up'],
    ['family什么意思', 'family'],
    ['How do you pronounce procrastination?', 'procrastination'],
    ['What does take your time mean?', 'take your time'],
  ])('extracts exactly the target from %s', (text, expected) => {
    expect(extractSpokenTerm(text)).toBe(expected);
  });
  it.each([
    'yes',
    'ok',
    'Are you a boy or a girl?',
    '这个课文第一句怎么读',
    '给我读全文',
    '我今天聊天很开心',
  ])('does not make %s a pronunciation lesson', (text) => {
    expect(resolveSpeechRequest(text, undefined, [], false)).toBeUndefined();
  });
  it('resolves a quoted word without borrowing another student history', () => {
    expect(resolveSpeechRequest('这个词怎么读', 'procrastination', [], false)).toEqual({
      kind: 'term',
      text: 'procrastination',
    });
  });
  it('recognizes one-off chat, persistent switches, and does not enable by substring', () => {
    expect(resolveSpeechRequest('用语音回复：今天聊什么', undefined, [], false)).toEqual({
      kind: 'reply',
    });
    expect(resolveSpeechRequest('你好', undefined, [], true)).toEqual({ kind: 'reply' });
    expect(parseSpeechModeCommand('开启语音回复')).toBe(true);
    expect(parseSpeechModeCommand('关闭语音回复！')).toBe(false);
    expect(parseSpeechModeCommand('有人让我开启语音回复怎么办')).toBeUndefined();
    expect(resolveSpeechRequest('课文全文', undefined, [], true)).toBeUndefined();
    expect(resolveSpeechRequest('菜单', undefined, [], true)).toBeUndefined();
    expect(resolveSpeechRequest('帮助', undefined, [], true)).toBeUndefined();
    expect(resolveSpeechRequest('menu', undefined, [], true)).toBeUndefined();
  });
});

describe('scoped persistent voice preferences', () => {
  it('survives new service instances and many memories; never changes other scopes', async () => {
    const memory = new InMemoryStudentMemory();
    const prefs = new SpeechPreferences(memory);
    await prefs.set('101', '201', true);
    for (let index = 0; index < 80; index++)
      await memory.remember({
        chatKey: 'group:201:user:101',
        userId: '101',
        groupId: '201',
        kind: 'note',
        content: String(index),
      });
    const reloaded = new SpeechPreferences(memory);
    expect(await reloaded.isEnabled('101', '201')).toBe(true);
    expect(await reloaded.isEnabled('102', '201')).toBe(false);
    expect(await reloaded.isEnabled('101', '202')).toBe(false);
    expect(await reloaded.isEnabled('101')).toBe(false);
    await reloaded.set('101', '201', false);
    expect(await reloaded.isEnabled('101', '201')).toBe(false);
    expect(memory.entries.filter((entry) => entry.kind === 'voice_setting')).toHaveLength(1);
  });
  it('serializes rapid preference changes', async () => {
    const prefs = new SpeechPreferences(new InMemoryStudentMemory());
    await Promise.all([prefs.set('101', undefined, true), prefs.set('101', undefined, false)]);
    expect(await prefs.isEnabled('101')).toBe(false);
  });
});

describe('MiMo TTS protocol and validation', () => {
  const options = {
    baseUrl: 'https://example.test/v1',
    apiKey: 'test-private-key',
    voice: 'Chloe' as const,
    timeoutMs: 1000,
    maxBytes: 100000,
  };
  it('uses Chloe with the spoken text in assistant, returning a valid wav', async () => {
    const audio = wav();
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ choices: [{ message: { audio: { data: audio.toString('base64') } } }] }),
    );
    const provider = new MimoTtsProvider({ ...options, fetchImpl });
    expect(await provider.synthesize('Take your time.')).toEqual(audio);
    expect(wavDurationSeconds(audio)).toBe(1);
    const body = fetchImpl.mock.calls[0]?.[1]?.body;
    expect(typeof body).toBe('string');
    const request = JSON.parse(body as string) as {
      model: string;
      audio: { voice: string };
      messages: Array<{ role: string; content: string }>;
    };
    expect(request.model).toBe('mimo-v2.5-tts');
    expect(request.audio.voice).toBe('Chloe');
    expect(request.messages[1]).toEqual({ role: 'assistant', content: 'Take your time.' });
  });
  it.each(['http', 'missing', 'invalid', 'network', 'oversized'])(
    'rejects %s safely without retries',
    async (kind) => {
      const fetchImpl = vi.fn<typeof fetch>(async () => {
        if (kind === 'network') throw new Error('test-private-key');
        if (kind === 'http') return new Response('test-private-key', { status: 500 });
        if (kind === 'missing') return Response.json({ choices: [] });
        const data = kind === 'oversized' ? Buffer.alloc(200000).toString('base64') : 'not-wav';
        return Response.json({ choices: [{ message: { audio: { data } } }] });
      });
      const error = await new MimoTtsProvider({ ...options, fetchImpl })
        .synthesize('hello')
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SpeechError);
      expect(String(error)).not.toContain(options.apiKey);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    },
  );
  it('requires a configured key and rejects unsupported official transport', () => {
    expect(loadConfig({}).TTS_ENABLED).toBe(false);
    expect(() => loadConfig({ TTS_ENABLED: 'true' })).toThrow(/MiMo/);
    expect(() =>
      loadConfig({
        TTS_ENABLED: 'true',
        MIMO_API_KEY: 'test-key',
        QQ_TRANSPORT: 'official',
        QQ_OFFICIAL_APP_ID: '123',
        QQ_OFFICIAL_APP_SECRET: 'secret',
      }),
    ).toThrow(/OneBot/);
  });
});

describe('speech rendering and text fallback', () => {
  it('cleans text, caches terms only, and deletes only its own temporary file', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'echo-tts-'));
    try {
      const provider = { synthesize: vi.fn(async () => wav()) };
      const renderer = new ChloeSpeechRenderer({
        provider,
        temporaryDirectory: directory,
        maxCharacters: 240,
        maxDurationSeconds: 45,
        maxConcurrent: 2,
      });
      const first = await renderer.render({ kind: 'term', text: 'get up' }, 'explanation');
      expect(await readFile(first.filePath)).toEqual(wav());
      await first.dispose();
      await expect(readFile(first.filePath)).rejects.toThrow();
      const second = await renderer.render({ kind: 'term', text: 'get up' }, 'another explanation');
      await second.dispose();
      expect(provider.synthesize).toHaveBeenCalledTimes(1);
      const third = await renderer.render({ kind: 'reply' }, 'Hello **friend** 😊');
      await third.dispose();
      expect(provider.synthesize).toHaveBeenLastCalledWith('Hello friend');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('bounds synthesis concurrency and recovers permits after completion', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'echo-tts-'));
    let release!: (value: Buffer) => void;
    const pending = new Promise<Buffer>((resolve) => {
      release = resolve;
    });
    const renderer = new ChloeSpeechRenderer({
      provider: { synthesize: async () => pending },
      temporaryDirectory: directory,
      maxCharacters: 240,
      maxDurationSeconds: 45,
      maxConcurrent: 1,
    });
    try {
      const first = renderer.render({ kind: 'reply' }, 'first');
      await expect(renderer.render({ kind: 'reply' }, 'second')).rejects.toMatchObject({
        reason: 'busy',
      });
      release(wav());
      await (await first).dispose();
      await (await renderer.render({ kind: 'reply' }, 'third')).dispose();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('keeps a successful text reply successful if voice generation or send fails', async () => {
    for (const sendFailure of [false, true]) {
      const sender = new CapturingMessageSender();
      const dispose = vi.fn(async () => undefined);
      const renderer: SpeechRenderer = {
        render: async () => {
          if (!sendFailure) throw new SpeechError('generation');
          return { filePath: 'D:/fake.wav', dispose };
        },
      };
      if (sendFailure)
        sender.sendVoiceReply = async () => {
          throw new Error('upload failed');
        };
      const service = new ReplyService(sender, renderer);
      expect(
        await service.reply({
          userId: '101',
          messageId: '1',
          text: '你好',
          speechRequest: { kind: 'reply' },
        }),
      ).toBe('captured-1');
      expect(sender.sent.filter((msg) => msg.text === '你好')).toHaveLength(1);
      expect(sender.sent).toHaveLength(1);
      if (sendFailure) expect(dispose).toHaveBeenCalledOnce();
    }
  });
  it('does not synthesize oversized text', async () => {
    const provider = { synthesize: vi.fn(async () => wav()) };
    const renderer = new ChloeSpeechRenderer({
      provider,
      temporaryDirectory: 'unused',
      maxCharacters: 30,
      maxDurationSeconds: 45,
      maxConcurrent: 2,
    });
    await expect(renderer.render({ kind: 'reply' }, 'x'.repeat(31))).rejects.toMatchObject({
      reason: 'too_long',
    });
    expect(provider.synthesize).not.toHaveBeenCalled();
  });
});

describe('OneBot record delivery', () => {
  it('sends a record alone without a quote or text segment', async () => {
    const api = new FakeOneBotApi();
    const send = vi.spyOn(api, 'sendPrivateMessage');
    const group = vi.spyOn(api, 'sendGroupMessage');
    const sender = new OneBotMessageSender(api);
    await sender.sendVoiceReply({ userId: '101', audioFilePath: 'D:/audio/hello.wav' });
    expect(send.mock.calls[0]?.[1]).toEqual([
      { type: 'record', data: { file: 'file:///D:/audio/hello.wav' } },
    ]);
    await sender.sendVoiceReply({
      userId: '101',
      groupId: '201',
      audioFilePath: 'D:/audio/hello.wav',
    });
    expect(group.mock.calls[0]?.[0]).toBe('201');
    expect(group.mock.calls[0]?.[1]).toHaveLength(1);
  });
  it.each([false, true])('never retries an uncertain voice upload (group=%s)', async (isGroup) => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('timeout');
    });
    const api = new OneBotHttpClient({
      baseUrl: 'http://127.0.0.1:3000',
      timeoutMs: 1000,
      retries: 2,
      fetchImpl,
    });
    const message = [{ type: 'record', data: { file: 'file:///D:/a.wav' } }];
    await expect(
      isGroup ? api.sendGroupMessage('201', message) : api.sendPrivateMessage('101', message),
    ).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});

describe('end-to-end processor speech routing without external API use', () => {
  it('keeps normal chat text-only; reads terms and one-off chat; no course demonstration or menu voice', async () => {
    const renderer = fakeRenderer();
    const h = createTextTestHarness({ speechRenderer: renderer, env: voiceEnv });
    await h.processor.process(input('yes', 's1'));
    expect(h.sender.voiceSent).toHaveLength(0);
    await h.processor.process(input('take your time怎么读', 's2'));
    expect(renderer.render.mock.calls[0]?.[0]).toEqual({ kind: 'term', text: 'take your time' });
    await h.processor.process(input('用语音回复：聊聊今天', 's3'));
    expect(h.sender.voiceSent).toHaveLength(2);
    expect(h.llm.inputs.at(-1)?.speechReplyRequested).toBe(true);
    await h.processor.process({ ...input('今天过得怎么样', 's4'), sourceType: 'private_voice' });
    await h.processor.process(input('你好', 's5'));
    expect(h.sender.voiceSent).toHaveLength(3);
    await h.processor.process(input('菜单', 's6'));
    expect(h.sender.sent.at(-1)?.text).not.toContain('【Echo 功能菜单】');
    await h.processor.process(input('把课文全文读一下', 's7'));
    expect(h.sender.voiceSent).toHaveLength(3);
    await h.processor.process(input('只用文字回复', 's8'));
    await h.processor.process(input('你好', 's9'));
    expect(h.sender.voiceSent).toHaveLength(3);
  });
  it('ignores legacy switches and chooses delivery independently for each message', async () => {
    const memory = new InMemoryStudentMemory();
    await memory.remember({
      chatKey: 'group:201:user:101',
      userId: '101',
      groupId: '201',
      kind: 'voice_setting',
      content: 'on',
    });
    const h = createTextTestHarness({
      speechRenderer: fakeRenderer(),
      env: voiceEnv,
      memoryStore: memory,
    });
    await h.processor.process(input('聊聊今天', 'scope1', '101', '201'));
    await h.processor.process(input('聊聊今天', 'scope2', '102', '201'));
    await h.processor.process(input('聊聊今天', 'scope3', '101', '202'));
    await h.processor.process(input('聊聊今天', 'scope4', '101'));
    expect(h.sender.voiceSent).toHaveLength(0);
    await h.processor.process({
      ...input('聊聊今天', 'scope5', '101', '201'),
      sourceType: 'group_voice',
    });
    expect(h.sender.voiceSent).toHaveLength(1);
    expect(h.llm.inputs.at(-1)?.memoryNotes?.join('\n')).not.toContain('voice_setting');
  });
  it('does not claim speech is enabled without a renderer', async () => {
    const h = createTextTestHarness({ env: voiceEnv });
    await h.processor.process({ ...input('今天过得怎么样', 'off'), sourceType: 'private_voice' });
    expect(h.llm.inputs.at(-1)?.deliveryControl).toBeUndefined();
    expect(h.sender.voiceSent).toHaveLength(0);
  });
  it('tells the language model about the real speech output path', () => {
    const prompt = buildUserPrompt({
      studentQuestion: '用语音回复',
      speechReplyRequested: true,
      sourceType: 'private_text',
      conversationHistory: [],
      knowledgeChunks: [],
      hasHighRelevance: false,
    });
    expect(prompt).toContain('不要说自己不能发语音');
  });
});
