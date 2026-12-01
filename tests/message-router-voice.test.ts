import { describe, expect, it } from 'vitest';

import { MockAudioPreprocessor } from '../src/audio/audio-preprocessor.js';
import { MockAsrProvider } from '../src/asr/mock-asr-provider.js';
import { ASR_FAILURE_REPLY } from '../src/handlers/voice-message-handler.js';
import { LocalLlmProvider } from '../src/llm/local-llm-provider.js';
import type { OneBotMessageEvent } from '../src/onebot/types.js';
import {
  createTextTestHarness,
  richVocabularyChunk,
  StaticKnowledgeSearcher,
} from './helpers/test-harness.js';

function privateVoiceEvent(messageId = 'pv-1'): OneBotMessageEvent {
  return {
    time: 1_754_000_000,
    self_id: 999,
    post_type: 'message',
    message_type: 'private',
    message_id: messageId,
    user_id: 10001,
    message: [
      {
        type: 'record',
        data: { file: 'voice.silk', mock_text: 'What does procrastination mean?' },
      },
    ],
  };
}

function groupVoiceEvent(messageId: string, mentioned: boolean): OneBotMessageEvent {
  return {
    time: 1_754_000_000,
    self_id: 999,
    post_type: 'message',
    message_type: 'group',
    message_id: messageId,
    user_id: 10001,
    group_id: 20001,
    message: [
      ...(mentioned ? [{ type: 'at', data: { qq: '999' } }] : []),
      {
        type: 'record',
        data: { file: 'voice.silk', mock_text: 'Explain procrastination please.' },
      },
    ],
  };
}

describe('OneBot voice routing', () => {
  it('transcribes private voice and reuses processUserText', async () => {
    const asr = new MockAsrProvider('fallback transcript');
    const audio = new MockAudioPreprocessor();
    const harness = createTextTestHarness({ asrProvider: asr, audioPreprocessor: audio });

    const status = await harness.router.handleEvent(privateVoiceEvent());

    expect(status).toBe('handled_voice');
    expect(asr.callCount).toBe(1);
    expect(harness.llm.callCount).toBe(1);
    expect(harness.llm.inputs[0]).toMatchObject({
      studentQuestion: 'What does procrastination mean?',
      sourceType: 'private_voice',
    });
    expect(harness.repository.messages.get('pv-1')).toMatchObject({
      transcriptText: 'What does procrastination mean?',
      status: 'COMPLETED',
    });
    expect(audio.cleanupCount).toBe(1);
  });

  it('handles an at-mentioned group voice and replies in the same group', async () => {
    const asr = new MockAsrProvider('Explain procrastination please.');
    const audio = new MockAudioPreprocessor();
    const harness = createTextTestHarness({ asrProvider: asr, audioPreprocessor: audio });

    expect(await harness.router.handleEvent(groupVoiceEvent('gv-1', true))).toBe('handled_voice');
    expect(harness.llm.inputs[0]?.sourceType).toBe('group_voice');
    expect(harness.sender.sent[0]).toMatchObject({ groupId: '20001', replyToMessageId: 'gv-1' });
    expect(audio.cleanupCount).toBe(1);
  });

  it('routes a voice transcript through the knowledge index and local assistant', async () => {
    const asr = new MockAsrProvider('fallback transcript');
    const audio = new MockAudioPreprocessor();
    const llm = new LocalLlmProvider();
    const harness = createTextTestHarness({
      asrProvider: asr,
      audioPreprocessor: audio,
      knowledgeSearcher: new StaticKnowledgeSearcher({
        chunks: [richVocabularyChunk],
        hasHighRelevance: true,
        query: '',
      }),
      llmProvider: llm,
    });
    const event = privateVoiceEvent('voice-real-knowledge');
    if (!Array.isArray(event.message)) throw new Error('测试事件必须使用数组消息格式');
    const record = event.message[0];
    if (record?.type === 'record') record.data.mock_text = 'procrastination怎么读？';

    expect(await harness.router.handleEvent(event)).toBe('handled_voice');
    expect(asr.callCount).toBe(1);
    expect(llm.inputs[0]).toMatchObject({
      studentQuestion: 'procrastination怎么读？',
      sourceType: 'private_voice',
    });
    expect(harness.sender.sent[0]?.text).toContain('/proʊˌkræs.təˈneɪ.ʃən/');
    expect(audio.cleanupCount).toBe(1);
  });

  it('keeps quiet for group voice without at or bot reply', async () => {
    const asr = new MockAsrProvider('Explain procrastination please.');
    const audio = new MockAudioPreprocessor();
    const harness = createTextTestHarness({ asrProvider: asr, audioPreprocessor: audio });

    expect(await harness.router.handleEvent(groupVoiceEvent('gv-quiet', false))).toBe(
      'ignored_not_triggered',
    );
    expect(asr.callCount).toBe(0);
    expect(audio.prepareCount).toBe(0);
    expect(harness.sender.sent).toHaveLength(0);
  });

  it('processes group voice without mention when ALLOW_GROUP_VOICE_ALWAYS is enabled', async () => {
    const asr = new MockAsrProvider('Explain procrastination please.');
    const audio = new MockAudioPreprocessor();
    const harness = createTextTestHarness({
      asrProvider: asr,
      audioPreprocessor: audio,
      env: { ALLOW_GROUP_VOICE_ALWAYS: 'true' },
    });

    expect(await harness.router.handleEvent(groupVoiceEvent('gv-auto', false))).toBe(
      'handled_voice',
    );
    expect(asr.callCount).toBe(1);
    expect(harness.llm.inputs[0]?.sourceType).toBe('group_voice');
    expect(audio.cleanupCount).toBe(1);
  });

  it('keeps group text strict even when ALLOW_GROUP_VOICE_ALWAYS is enabled', async () => {
    const harness = createTextTestHarness({ env: { ALLOW_GROUP_VOICE_ALWAYS: 'true' } });
    const event: OneBotMessageEvent = {
      time: 1_754_000_000,
      self_id: 999,
      post_type: 'message',
      message_type: 'group',
      message_id: 'gt-strict',
      user_id: 10001,
      group_id: 20001,
      message: [{ type: 'text', data: { text: 'hello without at' } }],
    };

    expect(await harness.router.handleEvent(event)).toBe('ignored_not_triggered');
    expect(harness.sender.sent).toHaveLength(0);
  });

  it('cleans temporary audio and sends a natural prompt when ASR fails', async () => {
    const asr = new MockAsrProvider('unused', true);
    const audio = new MockAudioPreprocessor(3);
    const harness = createTextTestHarness({ asrProvider: asr, audioPreprocessor: audio });

    expect(await harness.router.handleEvent(privateVoiceEvent('asr-fail'))).toBe('handled_voice');
    expect(harness.llm.callCount).toBe(0);
    expect(harness.sender.sent[0]?.text).toBe(ASR_FAILURE_REPLY);
    expect(audio.cleanupCount).toBe(1);
    expect(harness.repository.messages.get('asr-fail')).toMatchObject({
      status: 'FAILED',
      errorType: 'ASR_FAILURE',
      handedOff: true,
    });
  });

  it('gives a friendly short-audio hint when ASR fails on a very short clip', async () => {
    const asr = new MockAsrProvider('unused', true);
    const audio = new MockAudioPreprocessor();
    const harness = createTextTestHarness({ asrProvider: asr, audioPreprocessor: audio });

    expect(await harness.router.handleEvent(privateVoiceEvent('short-voice'))).toBe(
      'handled_voice',
    );
    expect(harness.sender.sent[0]?.text).toContain('太短或太安静');
    expect(harness.sender.sent[0]?.text).not.toBe(ASR_FAILURE_REPLY);
    expect(audio.cleanupCount).toBe(1);
  });

  it('never invokes ASR for a text message', async () => {
    const asr = new MockAsrProvider('must not be called');
    const audio = new MockAudioPreprocessor();
    const harness = createTextTestHarness({ asrProvider: asr, audioPreprocessor: audio });
    const textEvent: OneBotMessageEvent = {
      ...privateVoiceEvent('text-no-asr'),
      message: [{ type: 'text', data: { text: 'What does procrastination mean?' } }],
    };

    expect(await harness.router.handleEvent(textEvent)).toBe('handled_text');
    expect(asr.callCount).toBe(0);
    expect(audio.prepareCount).toBe(0);
  });
});
