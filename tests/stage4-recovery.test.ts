import { describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config/env.js';
import type { KnowledgeSearcher } from '../src/knowledge/types.js';
import { createLogger } from '../src/logging/logger.js';
import type { LlmInput, LlmOutput, LlmProvider } from '../src/llm/llm-provider.js';
import type { OnDemandRetrieval } from '../src/services/on-demand-retrieval.js';
import { ReplyPipeline } from '../src/services/reply-pipeline.js';
import type { LearningStateStore } from '../src/learning/state.js';
import { createTextTestHarness } from './helpers/test-harness.js';

class FailingLlm implements LlmProvider {
  public callCount = 0;
  public readonly inputs: LlmInput[] = [];

  public async generateReply(): Promise<LlmOutput> {
    this.callCount += 1;
    throw new Error('provider down');
  }
}

class ScriptedLlm implements LlmProvider {
  public callCount = 0;
  public readonly inputs: LlmInput[] = [];

  public constructor(private readonly replies: string[]) {}

  public async generateReply(input: LlmInput): Promise<LlmOutput> {
    const index = Math.min(this.callCount, this.replies.length - 1);
    this.callCount += 1;
    this.inputs.push(input);
    return { text: this.replies[index] ?? '', provider: 'mock', model: 'stage4-recovery' };
  }
}

class ThrowingLearningStateStore implements LearningStateStore {
  public async load(): Promise<never> {
    throw new Error('state store down');
  }

  public async save(): Promise<never> {
    throw new Error('state store down');
  }

  public async clear(): Promise<never> {
    throw new Error('state store down');
  }
}

function buildPipeline(llm: LlmProvider, retrieval?: OnDemandRetrieval): ReplyPipeline {
  const config = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent', BOT_QQ: '999' });
  return new ReplyPipeline({ config, llmProvider: llm, retrieval, logger: createLogger(config) });
}

function baseInput(question: string): LlmInput {
  return {
    studentQuestion: question,
    sourceType: 'private_text',
    knowledgeChunks: [],
    hasHighRelevance: false,
    conversationHistory: [],
    retrievalAllowed: true,
  };
}

describe('阶段四：异常恢复', () => {
  it('模型整体失败时记录并明确转人工，不静默丢消息', async () => {
    const llm = new FailingLlm();
    const harness = createTextTestHarness({ llmProvider: llm });

    const result = await harness.processor.process({
      text: '帮我讲讲第三课的句型',
      userId: 'student-1',
      sourceType: 'private_text',
      messageId: 'recover-1',
    });

    expect(llm.callCount).toBe(1);
    expect(result.status).toBe('failed');
    expect(result.reply).toContain('暂时');
    expect(harness.repository.messages.get('recover-1')?.status).toBe('FAILED');
  });

  it('按需检索抛错时按“没有结果”继续，不把整轮拖垮', async () => {
    const llm = new ScriptedLlm([
      '我查一下。[[LOOKUP:knowledge|第三课 重点句型]]',
      '第三课重点句型我没查到确切原文，先按常见用法说。',
    ]);
    const brokenRetrieval = {
      run: async () => {
        throw new Error('retrieval down');
      },
    } as unknown as OnDemandRetrieval;
    const pipeline = buildPipeline(llm, brokenRetrieval);

    const result = await pipeline.generate({ llmInput: baseInput('第三课重点句型是什么') });

    expect(result.output.text).toBe('我查一下。');
    expect(result.output.text).not.toContain('LOOKUP');
    expect(llm.callCount).toBe(1);
  });

  it('检索没有结果时也继续回答，并把“没找到”交给模型说明', async () => {
    const llm = new ScriptedLlm([
      '我查一下。[[LOOKUP:lesson|第四课 原文]]',
      '第四课原文我这边没有可靠资料，不敢替课程下结论。',
    ]);
    const emptyRetrieval = {
      run: async () => ({ knowledgeChunks: [], webResults: [], notes: ['[按需检索] 没有找到'] }),
    } as unknown as OnDemandRetrieval;
    const pipeline = buildPipeline(llm, emptyRetrieval);

    const result = await pipeline.generate({ llmInput: baseInput('第四课原文是什么') });

    expect(result.usedLookup).toBe(true);
    expect(llm.callCount).toBe(2);
    expect(llm.inputs[1]?.lookupNotes).toContain('[按需检索] 没有找到');
    expect(llm.inputs[1]?.retrievalAllowed).toBe(false);
    expect(result.output.text).toContain('不敢替课程下结论');
  });

  it('检索标记绝不能漏给学生看到', async () => {
    const llm = new ScriptedLlm(['给你。[[LOOKUP:word|procrastination]]']);
    const pipeline = buildPipeline(llm);

    const result = await pipeline.generate({ llmInput: baseInput('procrastination 怎么读') });

    expect(result.output.text).toBe('给你。');
    expect(result.output.text).not.toContain('[[');
  });

  it('学习状态存储坏掉时照常回复，不影响这一轮', async () => {
    const harness = createTextTestHarness({ learningStateStore: new ThrowingLearningStateStore() });

    const result = await harness.processor.process({
      text: '继续练第一课第一句',
      userId: 'student-1',
      sourceType: 'private_text',
      messageId: 'recover-state-1',
    });

    expect(result.status).toBe('replied');
    expect(result.reply).toBe('Mock course reply');
    // 存不下状态不影响这一轮：本轮的练习目标仍然成立，只是下一轮从空开始。
    expect(harness.llm.inputs[0]?.learningState).toContain('第1句');
  });

  it('知识检索整体抛错时按无资料处理，仍然给出回复或明确转人工', async () => {
    const brokenSearcher: KnowledgeSearcher = {
      search: async () => {
        throw new Error('index broken');
      },
    };
    const harness = createTextTestHarness({ knowledgeSearcher: brokenSearcher });

    const result = await harness.processor.process({
      text: '你好',
      userId: 'student-1',
      sourceType: 'private_text',
      messageId: 'recover-kb-1',
    });

    expect(result.status).toBe('replied');
    expect(result.reply).toBe('Mock course reply');
  });

  it('开关关掉后回到旧行为，可以一键回滚', async () => {
    const harness = createTextTestHarness({
      env: { STUDENT_NATURAL_TURN_ENABLED: 'false', ON_DEMAND_RETRIEVAL_ENABLED: 'false' },
    });

    const result = await harness.processor.process({
      text: '你好',
      userId: 'student-1',
      sourceType: 'private_text',
      messageId: 'rollback-1',
    });

    expect(result.status).toBe('replied');
    expect(harness.llm.inputs[0]?.turnHints).toEqual([]);
    expect(harness.llm.inputs[0]?.retrievalAllowed).toBe(false);
  });
});
