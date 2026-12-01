import { describe, expect, it } from 'vitest';

import type {
  MessageSender,
  SendReplyInput,
  SendVoiceInput,
} from '../src/onebot/message-sender.js';
import { isMaybeDelivered } from '../src/utils/failure.js';
import { ReplyService } from '../src/services/reply-service.js';
import type { SpeechRenderer } from '../src/speech/speech-renderer.js';
import { createTextTestHarness } from './helpers/test-harness.js';

const aborted = (): Error => Object.assign(new Error('aborted'), { name: 'AbortError' });
const refused = (): Error => Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' });

type Step = 'ok' | 'uncertain' | 'refused';

/** 按剧本逐次失败的发送器，用来区分"确定没送到"和"不知道送没送到"。 */
class ScriptedSender implements MessageSender {
  public textCalls = 0;
  public voiceCalls = 0;
  private cursor = 0;

  public constructor(private readonly plan: Step[] = []) {}

  /** 语音和文字共用一条剧本，才能表达"语音失败后补文字"这种顺序。 */
  private next(): Step {
    const step = this.plan[this.cursor] ?? 'ok';
    this.cursor += 1;
    return step;
  }

  public async sendReply(_input: SendReplyInput): Promise<{ messageId: string }> {
    const step = this.next();
    this.textCalls += 1;
    if (step === 'uncertain') throw aborted();
    if (step === 'refused') throw refused();
    return { messageId: `text-${this.textCalls}` };
  }

  public async sendVoiceReply(_input: SendVoiceInput): Promise<{ messageId: string }> {
    const step = this.next();
    this.voiceCalls += 1;
    if (step === 'uncertain') throw aborted();
    if (step === 'refused') throw refused();
    return { messageId: `voice-${this.voiceCalls}` };
  }
}

const renderer = (fail = false): SpeechRenderer => ({
  render: async () => {
    if (fail) throw new Error('synthesis failed');
    return { filePath: 'C:/tmp/reply.wav', dispose: async () => undefined };
  },
});

describe('语音发送失败不重复', () => {
  it('语音结果未知时不再补一条文字：学生可能已经收到语音了', async () => {
    const sender = new ScriptedSender(['uncertain']);
    const service = new ReplyService(sender, renderer());

    // 没有任何"确定送到了"的东西，所以不能当成功返回：交待成"结果未知"。
    await expect(
      service.reply({
        text: '这段读得不错',
        userId: '10001',
        messageId: 'm-1',
        delivery: 'voice',
        speechRequest: { kind: 'reply' },
      }),
    ).rejects.toSatisfy(isMaybeDelivered);

    expect(sender.voiceCalls).toBe(1);
    expect(sender.textCalls).toBe(0);
  });

  it('语音确实没发出去时补一次文字', async () => {
    const sender = new ScriptedSender(['refused']);
    const service = new ReplyService(sender, renderer());

    await service.reply({
      text: '这段读得不错',
      userId: '10001',
      messageId: 'm-2',
      delivery: 'voice',
      speechRequest: { kind: 'reply' },
    });

    expect(sender.voiceCalls).toBe(1);
    expect(sender.textCalls).toBe(1);
  });

  it('语音合成失败时补一次文字', async () => {
    const sender = new ScriptedSender();
    const service = new ReplyService(sender, renderer(true));

    await service.reply({
      text: '这段读得不错',
      userId: '10001',
      messageId: 'm-3',
      delivery: 'voice',
      speechRequest: { kind: 'reply' },
    });

    expect(sender.voiceCalls).toBe(0);
    expect(sender.textCalls).toBe(1);
  });
});

describe('文字回复失败不补发矛盾内容', () => {
  it('发送结果未知时只发一次，不再补"我这边出错了"', async () => {
    const sender = new ScriptedSender(['uncertain']);
    const harness = createTextTestHarness({ senderOverride: sender });

    const result = await harness.processor.process({
      text: '老师今天讲了什么',
      userId: 'student-1',
      sourceType: 'private_text',
      messageId: 'unknown-delivery-1',
    });

    // 只尝试了一次：既没有重试，也没有补发降级提示。
    expect(sender.textCalls).toBe(1);
    // 记录不能写成"已完成"：没人知道学生收到没有，如实标成结果未知、需人工核实。
    expect(result.status).toBe('failed');
    expect(harness.repository.messages.get('unknown-delivery-1')).toMatchObject({
      status: 'FAILED',
      errorType: 'DELIVERY_UNKNOWN',
      failureKind: 'delivery_uncertain',
      failureNeedsHuman: true,
    });
  });

  it('确定没发出去时补一条降级提示', async () => {
    const sender = new ScriptedSender(['refused', 'ok']);
    const harness = createTextTestHarness({ senderOverride: sender });

    const result = await harness.processor.process({
      text: '老师今天讲了什么',
      userId: 'student-1',
      sourceType: 'private_text',
      messageId: 'definite-fail-1',
    });

    expect(sender.textCalls).toBe(2);
    expect(result.status).toBe('failed');
  });

  it('回复已经发到学生手机上、但记账失败时，不再补发第二条', async () => {
    const sender = new ScriptedSender();
    const harness = createTextTestHarness({ senderOverride: sender });
    Object.assign(harness.repository, {
      complete: async () => {
        throw new Error('database is locked');
      },
    });

    const result = await harness.processor.process({
      text: '老师今天讲了什么',
      userId: 'student-1',
      sourceType: 'private_text',
      messageId: 'bookkeeping-fail-1',
    });

    expect(sender.textCalls).toBe(1);
    expect(result.status).toBe('replied');
  });
});
