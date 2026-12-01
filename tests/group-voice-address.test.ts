import { describe, expect, it } from 'vitest';

import { MockAudioPreprocessor } from '../src/audio/audio-preprocessor.js';
import { MockAsrProvider } from '../src/asr/mock-asr-provider.js';
import type { OneBotMessageEvent } from '../src/onebot/types.js';
import { createTextTestHarness } from './helpers/test-harness.js';

function groupVoiceEvent(messageId: string, mockText: string): OneBotMessageEvent {
  return {
    time: 1_754_000_000,
    self_id: 999,
    post_type: 'message',
    message_type: 'group',
    message_id: messageId,
    user_id: 10001,
    group_id: 20001,
    sender: { user_id: 10001, nickname: '小明', card: '思雅姐' },
    message: [
      {
        type: 'record',
        data: { file: 'voice.silk', mock_text: mockText },
      },
    ],
  };
}

describe('group voice address awareness', () => {
  function harnessWithMembers() {
    return createTextTestHarness({
      asrProvider: new MockAsrProvider('unused'),
      audioPreprocessor: new MockAudioPreprocessor(),
      env: { ALLOW_GROUP_VOICE_ALWAYS: 'true' },
      groupMembers: {
        '20001': [
          { userId: '999', nickname: '机器人本机', card: 'Milestone' },
          { userId: '10001', nickname: '小明', card: '思雅姐' },
        ],
      },
    });
  }

  it('ignores a group voice that calls another member', async () => {
    const harness = harnessWithMembers();

    await harness.router.handleEvent(groupVoiceEvent('gv-other-1', '思雅姐你快来'));

    expect(harness.llm.callCount).toBe(0);
    expect(harness.sender.sent).toHaveLength(0);
    expect(harness.repository.messages.get('gv-other-1')).toMatchObject({ status: 'BLOCKED' });
  });

  it('replies when the bot alias is mentioned', async () => {
    const asr = new MockAsrProvider('小助手，第一句怎么读');
    const audio = new MockAudioPreprocessor();
    const harness = createTextTestHarness({
      asrProvider: asr,
      audioPreprocessor: audio,
      env: { ALLOW_GROUP_VOICE_ALWAYS: 'true' },
      groupMembers: {
        '20001': [
          { userId: '999', nickname: '机器人本机', card: 'Milestone' },
          { userId: '10001', nickname: '小明', card: '思雅姐' },
        ],
      },
    });

    await harness.router.handleEvent(groupVoiceEvent('gv-bot-1', '小助手，第一句怎么读'));

    expect(harness.llm.callCount).toBe(1);
    expect(harness.llm.inputs[0]?.studentDisplayName).toBe('思雅姐');
  });

  it('still replies to a plain group voice question without names', async () => {
    const asr = new MockAsrProvider('第一句怎么读');
    const audio = new MockAudioPreprocessor();
    const harness = createTextTestHarness({
      asrProvider: asr,
      audioPreprocessor: audio,
      env: { ALLOW_GROUP_VOICE_ALWAYS: 'true' },
      groupMembers: {
        '20001': [
          { userId: '999', nickname: '机器人本机', card: 'Milestone' },
          { userId: '10001', nickname: '小明', card: '思雅姐' },
        ],
      },
    });

    await harness.router.handleEvent(groupVoiceEvent('gv-plain-1', '第一句怎么读'));

    expect(harness.llm.callCount).toBe(1);
  });
});
