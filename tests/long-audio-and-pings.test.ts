import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import { AudioDownloader } from '../src/audio/audio-downloader.js';
import { OneBotAudioPreprocessor, MockAudioPreprocessor } from '../src/audio/audio-preprocessor.js';
import { FfmpegConverter } from '../src/audio/ffmpeg-converter.js';
import type { OneBotHttpApi, OneBotMessageEvent } from '../src/onebot/types.js';
import { createTextTestHarness } from './helpers/test-harness.js';
import { buildUserPrompt } from '../src/llm/prompts.js';
import { requestsRecentVoiceAnalysis } from '../src/router/message-router.js';

afterEach(() => vi.useRealTimers());
function event(
  id: string,
  text = '',
  mention = false,
  user = '101',
  group = '201',
): OneBotMessageEvent {
  return {
    time: Math.floor(Date.now() / 1000),
    self_id: '999',
    post_type: 'message',
    message_type: 'group',
    user_id: user,
    group_id: group,
    message_id: id,
    message: [
      ...(mention ? [{ type: 'at', data: { qq: '999' } }] : []),
      ...(text ? [{ type: 'text', data: { text } }] : []),
    ],
  };
}
function voice(id: string, user = '101', group = '201') {
  return {
    ...event(id, '', false, user, group),
    message: [{ type: 'record', data: { file: 'voice.wav' } }],
  };
}

describe('long homework recordings', () => {
  it('does not transcribe or answer teacher group audio, even with a reply or @, but keeps student audio and teacher private audio', async () => {
    const transcribe = vi.fn(async () => ({
      text: 'Here is my voice practice today.',
      provider: 'mock',
    }));
    const h = createTextTestHarness({
      env: { ALLOW_GROUP_VOICE_ALWAYS: 'true', ALLOW_GENERAL_CHAT: 'true' },
      classOps: {
        capture: vi.fn(),
        handleAdmin: async () => false,
        close: async () => undefined,
        isGroupStaff: (groupId, userId) => groupId === '201' && userId === '700',
      },
      asrProvider: { transcribe },
      audioPreprocessor: new MockAudioPreprocessor(),
    });
    const audio = voice('teacher-correction', '700');
    const correction: OneBotMessageEvent = {
      ...audio,
      message: [
        { type: 'reply', data: { id: '123' } },
        { type: 'at', data: { qq: '999' } },
        ...audio.message,
      ],
    };
    expect(await h.router.handleEvent(correction)).toBe('ignored_not_triggered');
    expect(transcribe).not.toHaveBeenCalled();
    expect(h.sender.sent).toHaveLength(0);

    expect(await h.router.handleEvent(voice('student-practice'))).toBe('handled_voice');
    const privateVoice: OneBotMessageEvent = {
      ...voice('teacher-private', '700'),
      message_type: 'private',
    };
    delete privateVoice.group_id;
    expect(await h.router.handleEvent(privateVoice)).toBe('handled_voice');
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(h.sender.sent).toHaveLength(2);
  });

  it('normalizes a 66 second 3MB gateway WAV, splits it losslessly and cleans every temporary file', async () => {
    const root = './data/test-audio';
    await mkdir(root, { recursive: true });
    const dir = await mkdtemp(path.join(root, 'audio-test-'));
    try {
      const samples = 24000 * 66;
      const wav = Buffer.alloc(44 + samples * 2);
      wav.write('RIFF');
      wav.writeUInt32LE(wav.length - 8, 4);
      wav.write('WAVEfmt ', 8);
      wav.writeUInt32LE(16, 16);
      wav.writeUInt16LE(1, 20);
      wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(24000, 24);
      wav.writeUInt32LE(48000, 28);
      wav.writeUInt16LE(2, 32);
      wav.writeUInt16LE(16, 34);
      wav.write('data', 36);
      wav.writeUInt32LE(samples * 2, 40);
      const downloader = new AudioDownloader({
        temporaryDirectory: dir,
        maxBytes: 64_000_000,
        timeoutMs: 5000,
      });
      const converter = new FfmpegConverter({
        ffmpegPath: 'ffmpeg',
        ffprobePath: 'ffprobe',
        temporaryDirectory: dir,
        timeoutMs: 15000,
        maxDurationSeconds: 1800,
        maxOutputBytes: 64_000_000,
      });
      const api = {
        getRecord: async () => ({ base64: wav.toString('base64'), outFormat: 'wav' }),
      } as unknown as OneBotHttpApi;
      const logger = { warn: vi.fn() } as unknown as FastifyBaseLogger;
      const audio = await new OneBotAudioPreprocessor(
        api,
        downloader,
        converter,
        dir,
        logger,
        2_000_000,
      ).prepare('voice');
      expect(audio.durationSeconds).toBeCloseTo(66, 1);
      expect(audio.audioFilePaths).toHaveLength(2);
      let total = 0;
      for (const file of audio.audioFilePaths!) {
        expect((await stat(file)).size).toBeLessThan(2_000_000);
        const bytes = await readFile(file);
        expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
        total += await converter.probeDuration(file);
      }
      expect(total).toBeCloseTo(66, 1);
      await audio.cleanup();
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30000);

  it('joins all recognition chunks in order and analyzes only once with full recording duration', async () => {
    const transcribe = vi
      .fn()
      .mockResolvedValueOnce({ text: 'First part.', provider: 'mock' })
      .mockResolvedValueOnce({ text: 'Second part.', provider: 'mock' });
    const cleanup = vi.fn();
    const evaluate = vi.fn(async () => ({ mode: 'no_match' as const }));
    const h = createTextTestHarness({
      env: { ALLOW_GROUP_VOICE_ALWAYS: 'true', ALLOW_GENERAL_CHAT: 'true' },
      asrProvider: { transcribe },
      voiceAssessor: { evaluate } as never,
      audioPreprocessor: {
        prepare: async () => ({
          audioFilePath: 'full.wav',
          audioFilePaths: ['a.wav', 'b.wav'],
          durationSeconds: 66,
          cleanup,
        }),
      },
    });
    await h.router.handleEvent(voice('long'));
    expect(transcribe.mock.calls.map((call) => call[0].audioFilePath)).toEqual(['a.wav', 'b.wav']);
    expect(evaluate).toHaveBeenCalledWith(
      expect.objectContaining({ transcript: 'First part. Second part.', audioDurationMs: 66000 }),
    );
    expect(h.llm.inputs[0]?.studentQuestion).toBe('First part. Second part.');
    expect(h.sender.sent).toHaveLength(1);
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('does not analyze the first half as if the whole recording succeeded when a later chunk fails', async () => {
    const cleanup = vi.fn();
    const transcribe = vi
      .fn()
      .mockResolvedValueOnce({ text: 'First part.', provider: 'mock' })
      .mockRejectedValueOnce(new Error('second part unavailable'));
    const h = createTextTestHarness({
      asrProvider: { transcribe },
      audioPreprocessor: {
        prepare: async () => ({
          audioFilePath: 'full.wav',
          audioFilePaths: ['a.wav', 'b.wav'],
          cleanup,
        }),
      },
    });
    const e = voice('partial');
    e.message_type = 'private';
    delete e.group_id;
    await h.router.handleEvent(e);
    expect(h.llm.callCount).toBe(0);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(h.repository.messages.get('partial')?.status).toBe('FAILED');
    expect(h.sender.sent[0]?.text).toContain('我没听准');
    expect(h.sender.sent[0]?.text).toContain('那一句单独发');
  });

  it('can explicitly request feedback for the same student previous voice, never another student or group', async () => {
    const transcribe = vi.fn(async () => ({ text: 'I am sharing my ideas.', provider: 'mock' }));
    const h = createTextTestHarness({
      env: { ALLOW_GROUP_VOICE_ALWAYS: 'true', ALLOW_GENERAL_CHAT: 'true' },
      asrProvider: { transcribe },
      audioPreprocessor: new MockAudioPreprocessor(),
    });
    await h.router.handleEvent(voice('previous'));
    expect(await h.router.handleEvent(event('other', '帮我打分', false, '202'))).toBe(
      'ignored_not_triggered',
    );
    expect(await h.router.handleEvent(event('elsewhere', '帮我打分', false, '101', '202'))).toBe(
      'ignored_not_triggered',
    );
    expect(await h.router.handleEvent(event('request', '帮我分析一下刚才的语音'))).toBe(
      'handled_voice',
    );
    expect(h.llm.inputs.at(-1)?.quotedText).toContain('不得凭转写编造');
    expect(h.llm.inputs.at(-1)?.voicePractice?.feedbackRequested).toBe(true);
    expect(buildUserPrompt(h.llm.inputs.at(-1)!)).toContain('没有匹配课文不是拒绝分析的理由');
    expect(h.llm.inputs.at(-1)?.deliveryControl?.allowSilence).not.toBe(true);
    expect(transcribe).toHaveBeenCalledTimes(2);
  });

  it('does not interpret a general capability question as an order to re-score a voice', () => {
    expect(requestsRecentVoiceAnalysis('这个机器人是会帮我们打分吗？')).toBe(false);
    expect(requestsRecentVoiceAnalysis('帮我分析一下这道数学题')).toBe(false);
    expect(requestsRecentVoiceAnalysis('帮我点评刚才的语音')).toBe(true);
    expect(requestsRecentVoiceAnalysis('分析一下')).toBe(true);
  });
});

describe('empty mentions are contextual and cannot overtake a pending response', () => {
  it('suppresses an empty @ while that student answer is pending, but does not block other students', async () => {
    vi.useFakeTimers();
    const h = createTextTestHarness({
      naturalTurnFlow: true,
      env: { ALLOW_GENERAL_CHAT: 'true', CHAT_BURST_QUIET_MS: '1000' },
    });
    let resolve!: (value: { text: string; provider: string }) => void;
    vi.spyOn(h.llm, 'generateReply').mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const answer = h.router.handleEvent(event('first', '太不讲道理了你', true));
    await vi.advanceTimersByTimeAsync(1000);
    const ping = h.router.handleEvent(event('ping', '', true));
    await vi.advanceTimersByTimeAsync(1);
    await ping;
    expect(h.sender.sent).toHaveLength(0);
    const other = h.router.handleEvent(event('other', '你好呀', true, '202'));
    await vi.advanceTimersByTimeAsync(1000);
    await other;
    expect(h.sender.sent).toHaveLength(1);
    resolve({ text: '就偏你这边，行了吧。', provider: 'mock' });
    await vi.advanceTimersByTimeAsync(1);
    await answer;
    expect(h.sender.sent).toHaveLength(2);
    expect(h.sender.sent.some((row) => row.replyToMessageId === 'ping')).toBe(false);
    await h.router.close();
  });

  it('uses the actual conversation and persona for a standalone empty @ without the old template', async () => {
    const h = createTextTestHarness({ env: { ALLOW_GENERAL_CHAT: 'true' } });
    await h.conversation.addTurn({
      chatKey: 'group:201:user:101',
      userId: '101',
      groupId: '201',
      userText: '太不讲道理了你',
      assistantText: '就偏你这边。',
      sourceType: 'group_text',
      messageTime: new Date(),
    });
    await h.router.handleEvent(event('empty', '', true));
    expect(h.llm.inputs[0]?.attentionOnly).toBe(true);
    expect(h.llm.inputs[0]?.conversationHistory[0]?.userText).toBe('太不讲道理了你');
    expect(buildUserPrompt(h.llm.inputs[0]!)).toContain('不是提交空题');
    expect(h.sender.sent[0]?.text).not.toContain('我收到啦');
  });

  it('combines an initial @ with a subsequent real message into one reply', async () => {
    vi.useFakeTimers();
    const h = createTextTestHarness({
      naturalTurnFlow: true,
      env: { ALLOW_GENERAL_CHAT: 'true', CHAT_BURST_QUIET_MS: '1000' },
    });
    const ping = h.router.handleEvent(event('ping', '', true));
    await vi.advanceTimersByTimeAsync(300);
    const text = h.router.handleEvent(event('text', '你还在不在', false));
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([ping, text]);
    expect(h.llm.callCount).toBe(1);
    expect(h.llm.inputs[0]?.attentionOnly).toBe(false);
    expect(h.llm.inputs[0]?.studentQuestion).toBe('你还在不在');
    await h.router.close();
  });
});
