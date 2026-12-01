import { afterEach, describe, expect, it, vi } from 'vitest';
import { SemanticFollowUpJudge, type FollowUpJudge } from '../src/conversation/follow-up-judge.js';
import { InMemoryGroupContextService } from '../src/conversation/group-context-service.js';
import type { LlmInput } from '../src/llm/llm-provider.js';
import { createTextTestHarness } from './helpers/test-harness.js';
import type { OneBotMessageEvent } from '../src/onebot/types.js';
import { MockAsrProvider } from '../src/asr/mock-asr-provider.js';
import { MockAudioPreprocessor } from '../src/audio/audio-preprocessor.js';

afterEach(() => vi.useRealTimers());
const yes = { addressed: true, ending: false, reason: 'follow_up' as const };
const no = { addressed: false, ending: false, reason: 'other_person' as const };
const dialogue = {
  studentText: 'totally',
  botReply: 'totally表示完全、非常。',
  lastInteractionAt: Date.now(),
  until: Date.now() + 300000,
  pending: false,
  revision: 1,
};
function message(
  id: string,
  text: string,
  userId = '101',
  groupId = '201',
  mention = false,
): OneBotMessageEvent {
  return {
    time: Math.floor(Date.now() / 1000),
    self_id: '999',
    post_type: 'message',
    message_type: 'group',
    user_id: userId,
    group_id: groupId,
    message_id: id,
    message: [
      ...(mention ? [{ type: 'at', data: { qq: '999' } }] : []),
      { type: 'text', data: { text } },
    ],
  };
}
function harness(judge: FollowUpJudge = { judge: async () => yes }) {
  return createTextTestHarness({
    naturalTurnFlow: true,
    followUpJudge: judge,
    env: { ALLOW_GENERAL_CHAT: 'true', CHAT_BURST_QUIET_MS: '0' },
    groupParticipation: { schedule: vi.fn(), cancel: vi.fn(), close: vi.fn() },
  });
}

describe('semantic follow-up decision service', () => {
  it.each([
    '这个词啥意思',
    '换个例句',
    'Could you say it more simply',
    '这句话有一点长'.repeat(30),
  ])('sends arbitrary wording to a contextual decision, not a prefix list: %s', async (text) => {
    const context = new InMemoryGroupContextService();
    await context.pushStudentText('201', { userId: '101', text: 'totally' });
    await context.pushStudentText('other', { userId: '303', text: 'OTHER_GROUP_PRIVATE_CONTEXT' });
    const calls: LlmInput[] = [];
    const judge = new SemanticFollowUpJudge(
      {
        generateReply: async (input) => {
          calls.push(input);
          return { text: '{"target":"echo","ending":false,"confidence":0.95}', provider: 'mock' };
        },
      },
      context,
    );
    expect(await judge.judge({ groupId: '201', userId: '101', text, dialogue })).toEqual(yes);
    expect(calls[0]?.userPromptOverride).toContain('totally');
    expect(calls[0]?.userPromptOverride).not.toContain('OTHER_GROUP_PRIVATE_CONTEXT');
    expect(calls[0]?.conversationHistory).toEqual([]);
  });
  it('recovers malformed JSON once without turning an invalid decision into a reply', async () => {
    const inputs: LlmInput[] = [];
    const judge = new SemanticFollowUpJudge(
      {
        generateReply: async (input) => {
          inputs.push(input);
          return {
            text: inputs.length === 1 ? 'bad' : '{"target":"other","confidence":0.99}',
            provider: 'mock',
          };
        },
      },
      new InMemoryGroupContextService(),
    );
    expect(
      await judge.judge({ groupId: '201', userId: '101', text: '小王你来一下', dialogue }),
    ).toEqual(no);
    expect(inputs.map((input) => input.jsonOutput)).toEqual([true, false]);
  });
  it('fails closed on service failures and uncertain targets', async () => {
    const provider = {
      generateReply: vi.fn(async () => {
        throw new Error('offline');
      }),
    };
    const judge = new SemanticFollowUpJudge(provider, new InMemoryGroupContextService());
    expect(
      (await judge.judge({ groupId: '201', userId: '101', text: '继续', dialogue })).reason,
    ).toBe('follow_up');
    expect(
      (await judge.judge({ groupId: '201', userId: '101', text: '小王你来一下', dialogue })).reason,
    ).toBe('judgment_failed');
    expect(provider.generateReply).toHaveBeenCalledTimes(4);
  });
  it('recognizes an ending without requiring fixed goodbye spelling', async () => {
    const judge = new SemanticFollowUpJudge(
      {
        generateReply: async () => ({
          text: '{"target":"echo","ending":true,"confidence":0.96}',
          provider: 'mock',
        }),
      },
      new InMemoryGroupContextService(),
    );
    expect(
      await judge.judge({ groupId: '201', userId: '101', text: '那今天咱先聊到这儿', dialogue }),
    ).toMatchObject({ addressed: true, ending: true });
  });
});

describe('semantic group follow-up routing', () => {
  it('opens a normal dialogue after an actual spontaneous reply without using the spontaneous cooldown for follow-ups', async () => {
    let observed:
      | ((groupId: string, userId: string, studentText: string, botReply: string) => void)
      | undefined;
    const coordinator = {
      schedule: vi.fn(),
      cancel: vi.fn(),
      close: vi.fn(),
      setReplyObserver: (fn: typeof observed) => {
        observed = fn;
      },
    };
    const h = createTextTestHarness({
      naturalTurnFlow: true,
      followUpJudge: { judge: async () => yes },
      groupParticipation: coordinator,
      env: { CHAT_BURST_QUIET_MS: '0', ALLOW_GENERAL_CHAT: 'true' },
    });
    observed?.('201', '101', '我的猫把我的闹钟叼走了', '它这是想帮你请假吧。');
    expect(await h.router.handleEvent(message('reply-to-spontaneous', '那你说怎么办'))).toBe(
      'handled_text',
    );
    expect(coordinator.schedule).not.toHaveBeenCalled();
    expect(h.sender.sent).toHaveLength(1);
    await h.router.close();
  });
  it('answers the exact missed screenshot phrase without @ or a question mark', async () => {
    const judge = { judge: vi.fn(async () => yes) };
    const h = harness(judge);
    await h.router.handleEvent(message('first', 'totally', '101', '201', true));
    expect(await h.router.handleEvent(message('missed', '这个词啥意思'))).toBe('handled_text');
    expect(h.sender.sent).toHaveLength(2);
    expect(judge.judge).toHaveBeenCalledOnce();
    expect(h.llm.inputs.at(-1)?.conversationHistory[0]?.userText).toBe('totally');
    await h.router.close();
  });
  it('maintains separate active students and does not stop at the third follow-up', async () => {
    const h = harness();
    await h.router.handleEvent(message('a1', 'totally', '101', '201', true));
    await h.router.handleEvent(message('b1', 'hello', '202', '201', true));
    await h.router.handleEvent(message('idle', '我去吃饭了', '303'));
    for (let i = 0; i < 4; i++)
      expect(await h.router.handleEvent(message('a-next' + i, '这个词再举个例子'))).toBe(
        'handled_text',
      );
    expect(await h.router.handleEvent(message('b-next', '再简单点', '202'))).toBe('handled_text');
    const bInput = h.llm.inputs.at(-1)!;
    expect(bInput.conversationHistory.map((turn) => turn.userText)).toEqual(['hello']);
    expect(h.sender.sent).toHaveLength(7);
    await h.router.close();
  });
  it('renews the five-minute idle window on each valid reply and ends on a farewell', async () => {
    vi.useFakeTimers();
    const h = harness({
      judge: async (input) =>
        input.text === '我先去忙了，回头聊'
          ? { addressed: true, ending: true, reason: 'ending' }
          : yes,
    });
    await h.router.handleEvent(message('start', 'totally', '101', '201', true));
    await vi.advanceTimersByTimeAsync(240000);
    expect(await h.router.handleEvent(message('follow', '这个词啥意思'))).toBe('handled_text');
    await vi.advanceTimersByTimeAsync(240000);
    expect(await h.router.handleEvent(message('again', '换个例句'))).toBe('handled_text');
    expect(await h.router.handleEvent(message('bye', '我先去忙了，回头聊'))).toBe('handled_text');
    expect(await h.router.handleEvent(message('after-bye', '这个词啥意思'))).toBe(
      'ignored_not_triggered',
    );
    await h.router.close();
  });
  it('does not reply to another recipient or call the judge for structural @/quote evidence', async () => {
    const judge = { judge: vi.fn(async () => yes) };
    const h = harness(judge);
    await h.router.handleEvent(message('start', 'totally', '101', '201', true));
    const other = message('other', '这个词啥意思');
    other.message = [
      { type: 'at', data: { qq: '202' } },
      { type: 'text', data: { text: '这个词啥意思' } },
    ];
    expect(await h.router.handleEvent(other)).toBe('ignored_not_triggered');
    h.api.referencedMessages.set('other-message', { senderUserId: '202', text: '别人的消息' });
    const quote = message('quote', '你几点来');
    quote.message = [
      { type: 'reply', data: { id: 'other-message' } },
      { type: 'text', data: { text: '你几点来' } },
    ];
    expect(await h.router.handleEvent(quote)).toBe('ignored_not_triggered');
    expect(judge.judge).not.toHaveBeenCalled();
    expect(h.sender.sent).toHaveLength(1);
    await h.router.close();
  });
  it('still responds when Echo and another student are both explicitly mentioned', async () => {
    const h = harness();
    const e = message('both', '让他解释一下', '101', '201', true);
    e.message = [
      { type: 'at', data: { qq: '999' } },
      { type: 'at', data: { qq: '202' } },
      { type: 'text', data: { text: '你觉得他讲得如何' } },
    ];
    expect(await h.router.handleEvent(e)).toBe('handled_text');
    expect(h.sender.sent).toHaveLength(1);
    await h.router.close();
  });
  it('stays quiet on a semantic other-person decision or a failed judgment, without retrying through proactive chat', async () => {
    const judge = { judge: vi.fn(async () => no) };
    const h = harness(judge);
    await h.router.handleEvent(message('start', 'totally', '101', '201', true));
    expect(await h.router.handleEvent(message('elsewhere', 'Sia姐你来一下'))).toBe(
      'ignored_not_triggered',
    );
    expect(h.sender.sent).toHaveLength(1);
    expect(h.repository.messages.has('elsewhere')).toBe(false);
    await h.router.close();
  });
  it('does not let a duplicate or another member leaving erase an active student dialogue', async () => {
    const h = harness();
    await h.router.handleEvent(message('start', 'totally', '101', '201', true));
    await h.router.handleEvent(message('other', '我去吃饭了', '202'));
    expect(await h.router.handleEvent(message('other', '我去吃饭了', '202'))).toBe(
      'ignored_duplicate',
    );
    await h.router.handlePayload({
      time: Math.floor(Date.now() / 1000),
      post_type: 'notice',
      notice_type: 'group_decrease',
      self_id: '999',
      user_id: '202',
      group_id: '201',
    });
    expect(await h.router.handleEvent(message('next', '这个词啥意思'))).toBe('handled_text');
    await h.router.close();
  });
});

describe('voice and text share the same student dialogue', () => {
  it('accepts a voice follow-up even with ambient voice globally disabled, without a second silence judgment', async () => {
    const h = createTextTestHarness({
      naturalTurnFlow: true,
      followUpJudge: { judge: async () => yes },
      env: {
        CHAT_BURST_QUIET_MS: '0',
        ALLOW_GENERAL_CHAT: 'true',
        ALLOW_GROUP_VOICE_ALWAYS: 'false',
      },
      asrProvider: new MockAsrProvider('那怎么读'),
      audioPreprocessor: new MockAudioPreprocessor(),
    });
    await h.router.handleEvent(message('start', 'totally', '101', '201', true));
    const v = message('voice', '');
    v.message = [{ type: 'record', data: { file: 'mock.wav', mock_text: '那怎么读' } }];
    expect(await h.router.handleEvent(v)).toBe('handled_voice');
    expect(h.llm.inputs.at(-1)?.studentQuestion).toBe('那怎么读');
    expect(h.llm.inputs.at(-1)?.deliveryControl?.allowSilence).not.toBe(true);
    expect(h.sender.sent).toHaveLength(2);
    expect(await h.router.handleEvent(message('after-voice', '这个词啥意思'))).toBe('handled_text');
    await h.router.close();
  });
  it('does not assess or reply when a voice is judged to be calling someone else', async () => {
    const judge = { judge: vi.fn(async () => no) };
    const h = createTextTestHarness({
      naturalTurnFlow: true,
      followUpJudge: judge,
      env: { CHAT_BURST_QUIET_MS: '0', ALLOW_GENERAL_CHAT: 'true' },
      asrProvider: new MockAsrProvider('Sia姐你快来'),
      audioPreprocessor: new MockAudioPreprocessor(),
    });
    await h.router.handleEvent(message('start', 'totally', '101', '201', true));
    const v = message('voice', '');
    v.message = [{ type: 'record', data: { file: 'mock.wav', mock_text: 'Sia姐你快来' } }];
    await h.router.handleEvent(v);
    expect(h.sender.sent).toHaveLength(1);
    expect(h.repository.messages.get('voice')?.transcriptText).toBe('Sia姐你快来');
    expect(h.repository.messages.get('voice')?.status).toBe('BLOCKED');
    await h.router.close();
  });
});
