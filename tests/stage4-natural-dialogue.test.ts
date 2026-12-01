import { describe, expect, it } from 'vitest';

import type { LlmInput, LlmOutput, LlmProvider } from '../src/llm/llm-provider.js';
import {
  detectTurnKinds,
  fallbackUtilityReply,
  isConversationalTurn,
  turnHintsFor,
} from '../src/services/student-utility-responses.js';
import { InMemoryStudentMemory } from '../src/memory/student-memory.js';
import { createTextTestHarness } from './helpers/test-harness.js';

/** 只回固定内容，但保留调用记录；用于检查“这一轮到底交给模型还是被拦下”。 */
class RecordingLlm implements LlmProvider {
  public callCount = 0;
  public readonly inputs: LlmInput[] = [];

  public constructor(private readonly reply = '嗯，我在。') {}

  public async generateReply(input: LlmInput): Promise<LlmOutput> {
    this.callCount += 1;
    this.inputs.push(input);
    return { text: this.reply, provider: 'mock', model: 'stage4-natural' };
  }
}

class FailingLlm implements LlmProvider {
  public callCount = 0;
  public readonly inputs: LlmInput[] = [];

  public async generateReply(): Promise<LlmOutput> {
    this.callCount += 1;
    throw new Error('provider down');
  }
}

describe('阶段四：自然对话回合', () => {
  it('把问候、致谢、告别、应答、打气都当对话处理，而不是“资料不足”', async () => {
    const cases: Array<[string, string]> = [
      ['你好', 'greeting'],
      ['谢谢', 'thanks'],
      ['晚安', 'farewell'],
      ['收到', 'ack'],
      ['加油', 'cheer'],
    ];

    for (const [text, id] of cases) {
      const llm = new RecordingLlm();
      const harness = createTextTestHarness({ llmProvider: llm });
      const result = await harness.processor.process({
        text,
        userId: 'student-1',
        sourceType: 'private_text',
        messageId: `natural-${id}`,
      });

      expect(result.status, text).toBe('replied');
      expect(llm.callCount, text).toBe(1);
      expect(llm.inputs[0]?.turnHints?.length, text).toBeGreaterThan(0);
      expect(harness.sender.sent[0]?.text, text).toBe('嗯，我在。');
    }
  });

  it('问“你能做什么”时不把整张功能清单塞回给学生', async () => {
    const llm = new RecordingLlm('能陪你练口语，也能查词、讲课文。想从哪个开始？');
    const harness = createTextTestHarness({ llmProvider: llm });

    const result = await harness.processor.process({
      text: '你能做什么',
      userId: 'student-1',
      sourceType: 'private_text',
      messageId: 'capabilities-1',
    });

    expect(result.status).toBe('replied');
    expect(llm.inputs[0]?.turnHints).toContainEqual(expect.stringContaining('不要念菜单'));
    expect(result.reply).not.toContain('发送「');
  });

  it('连续追问沿用上一轮话题，新问题不继承旧话题', async () => {
    const llm = new RecordingLlm();
    const harness = createTextTestHarness({ llmProvider: llm });

    await harness.processor.process({
      text: 'procrastination 是什么意思',
      userId: 'student-2',
      sourceType: 'private_text',
      messageId: 'follow-1',
    });
    await harness.processor.process({
      text: '那再给我一个例句',
      userId: 'student-2',
      sourceType: 'private_text',
      messageId: 'follow-2',
    });
    await harness.processor.process({
      text: '今天天气怎么样',
      userId: 'student-2',
      sourceType: 'private_text',
      messageId: 'follow-3',
    });

    const second = llm.inputs[1];
    const third = llm.inputs[2];
    expect(second?.conversationHistory.length).toBeGreaterThan(0);
    expect(second?.conversationHistory.map((turn) => turn.userText).join('')).toContain(
      'procrastination',
    );
    // 第三个是新问题：历史仍然给模型看，但检索查询不能沿用旧话题。
    expect(third?.studentQuestion).toBe('今天天气怎么样');
  });

  it('学生说“不练了”就自然收尾，不布置新任务也不转人工', async () => {
    const llm = new RecordingLlm('行，那先到这儿。');
    const harness = createTextTestHarness({ llmProvider: llm });

    await harness.processor.process({
      text: '练一下第一课第一句',
      userId: 'student-3',
      sourceType: 'private_text',
      messageId: 'end-1',
    });
    const result = await harness.processor.process({
      text: '不想练了，先这样',
      userId: 'student-3',
      sourceType: 'private_text',
      messageId: 'end-2',
    });

    expect(result.status).toBe('replied');
    // 收尾这一轮不带着“当前练习目标”继续推。
    expect(llm.inputs[1]?.learningState).toBeUndefined();
  });

  it('模型挂掉时只给极短兜底，不回到固定功能话术', async () => {
    const llm = new FailingLlm();
    const harness = createTextTestHarness({ llmProvider: llm });

    const result = await harness.processor.process({
      text: '你好',
      userId: 'student-4',
      sourceType: 'private_text',
      messageId: 'fallback-1',
    });

    expect(llm.callCount).toBe(1);
    expect(result.status).toBe('failed');
    expect(result.reply).not.toContain('功能');
    expect(result.reply).not.toContain('菜单');
    expect(result.reply.length).toBeLessThan(80);
  });

  it('对话内回合的判定集合与兜底话术都很短', () => {
    expect(isConversationalTurn(detectTurnKinds('谢谢'))).toBe(true);
    expect(isConversationalTurn(detectTurnKinds('帮我看看这句话对不对'))).toBe(true);
    expect(isConversationalTurn(detectTurnKinds('M1 第一课讲了什么'))).toBe(false);

    expect(fallbackUtilityReply('你好')).toBe('在呢。');
    expect(fallbackUtilityReply('谢谢')).toBe('不客气。');
    expect(fallbackUtilityReply('M1 第一课讲了什么')).toBeUndefined();
    for (const kind of detectTurnKinds('你好')) {
      expect(turnHintsFor([kind])[0]?.length ?? 0).toBeLessThan(120);
    }
  });

  it('连续打招呼每次都单独回应，并且历史逐轮累积', async () => {
    const llm = new RecordingLlm();
    const memory = new InMemoryStudentMemory();
    const harness = createTextTestHarness({ llmProvider: llm, memoryStore: memory });

    await harness.processor.process({
      text: '你好',
      userId: 'student-5',
      sourceType: 'private_text',
      messageId: 'repeat-1',
    });
    await harness.processor.process({
      text: '你好',
      userId: 'student-5',
      sourceType: 'private_text',
      messageId: 'repeat-2',
    });
    await harness.processor.process({
      text: '你好',
      userId: 'student-5',
      sourceType: 'private_text',
      messageId: 'repeat-3',
    });

    expect(llm.callCount).toBe(3);
    expect(llm.inputs[0]?.conversationHistory).toHaveLength(0);
    expect(llm.inputs[1]?.conversationHistory).toHaveLength(1);
    expect(llm.inputs[2]?.conversationHistory).toHaveLength(2);
  });
});
