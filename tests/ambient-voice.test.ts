import { describe, expect, it, vi } from 'vitest';
import { createTextTestHarness } from './helpers/test-harness.js';
import { MockAsrProvider } from '../src/asr/mock-asr-provider.js';
import { MockAudioPreprocessor } from '../src/audio/audio-preprocessor.js';
import { parseDeliveryEnvelope } from '../src/speech/reply-delivery.js';
import type { OneBotMessageEvent } from '../src/onebot/types.js';

function voice(mention = false): OneBotMessageEvent {
  return {
    time: Math.floor(Date.now() / 1000),
    self_id: '999',
    user_id: '101',
    group_id: '201',
    post_type: 'message',
    message_type: 'group',
    message_id: mention ? 'direct' : 'ambient',
    message: [
      ...(mention ? [{ type: 'at', data: { qq: '999' } }] : []),
      { type: 'record', data: { file: 'mock.wav', mock_text: '同学们我们接着讲下一个单词' } },
    ],
  };
}
function harness() {
  return createTextTestHarness({
    env: {
      ALLOW_GROUP_VOICE_ALWAYS: 'true',
      ALLOW_GENERAL_CHAT: 'true',
      TTS_ENABLED: 'true',
      MIMO_API_KEY: 'test-key',
    },
    speechRenderer: {
      render: async () => ({ filePath: 'D:/fake.wav', dispose: async () => undefined }),
    },
    asrProvider: new MockAsrProvider('同学们我们接着讲下一个单词'),
    audioPreprocessor: new MockAudioPreprocessor(),
  });
}
describe('ambient group voice is not always addressed to Echo', () => {
  it('parses an explicit quiet decision without exposing metadata', () => {
    expect(parseDeliveryEnvelope('{"reply":"","delivery":"text","shouldReply":false}')).toEqual({
      text: '',
      delivery: 'text',
      shouldReply: false,
    });
  });
  it('stays silent when a recognized group voice is meant for the class, not Echo', async () => {
    const h = harness();
    vi.spyOn(h.llm, 'generateReply').mockResolvedValue({
      text: '',
      provider: 'mock',
      shouldReply: false,
    });
    await h.router.handleEvent(voice());
    expect(h.sender.sent).toHaveLength(0);
    expect(h.sender.voiceSent).toHaveLength(0);
    expect(h.repository.messages.get('ambient')?.status).toBe('BLOCKED');
  });
  it('answers an ambient voice once the AI judges that it is addressed to Echo', async () => {
    const h = harness();
    vi.spyOn(h.llm, 'generateReply').mockResolvedValue({
      text: '在呢，你说。',
      provider: 'mock',
      shouldReply: true,
      delivery: 'voice',
    });
    await h.router.handleEvent(voice());
    expect(h.sender.sent).toHaveLength(0);
    expect(h.sender.voiceSent).toHaveLength(1);
  });
  it('does not make silence an option for directly mentioned or private voice', async () => {
    const h = harness();
    await h.router.handleEvent(voice(true));
    expect(h.llm.inputs.at(-1)?.deliveryControl?.allowSilence).toBe(false);
    const p = voice();
    p.message_type = 'private';
    delete p.group_id;
    p.message_id = 'private';
    await h.router.handleEvent(p);
    expect(h.llm.inputs.at(-1)?.deliveryControl?.allowSilence).toBe(false);
  });
  it('does not post a service error into a group when ambient judgment fails', async () => {
    const h = harness();
    vi.spyOn(h.llm, 'generateReply').mockRejectedValue(new Error('model temporarily unavailable'));
    await h.router.handleEvent(voice());
    expect(h.sender.sent).toHaveLength(0);
    expect(h.sender.voiceSent).toHaveLength(0);
    expect(h.repository.messages.get('ambient')?.handedOff).toBe(false);
  });
  it('does not post recognition errors for unaddressed ambient audio', async () => {
    const other = createTextTestHarness({
      env: { ALLOW_GROUP_VOICE_ALWAYS: 'true' },
      asrProvider: {
        transcribe: async () => {
          throw new Error('unintelligible');
        },
      },
      audioPreprocessor: new MockAudioPreprocessor(),
    });
    await other.router.handleEvent(voice());
    expect(other.sender.sent).toHaveLength(0);
    expect(other.repository.messages.get('ambient')?.handedOff).toBe(false);
  });
  it('treats its spoken name as a direct call even without an at-segment', async () => {
    const h = harness();
    const e = voice();
    e.message = [{ type: 'record', data: { file: 'mock.wav', mock_text: 'Echo，你今天怎么样呀' } }];
    await h.router.handleEvent(e);
    expect(h.llm.inputs.at(-1)?.deliveryControl?.allowSilence).toBe(false);
    expect(h.sender.voiceSent).toHaveLength(1);
  });
});
