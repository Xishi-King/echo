import { describe, expect, it } from 'vitest';

import {
  isVagueFeedback,
  needsCorrectionContract,
  stripEmptyPraise,
} from '../src/learning/feedback-contract.js';
import {
  advanceLearningState,
  detectPracticeSignal,
  type LearningState,
  renderLearningState,
} from '../src/learning/state.js';
import { buildLevelProfile, describeLevelProfile } from '../src/learning/level-profile.js';
import { loadConfig } from '../src/config/env.js';
import { createLogger } from '../src/logging/logger.js';
import type { LlmInput, LlmOutput, LlmProvider } from '../src/llm/llm-provider.js';
import type { KnowledgeChunk } from '../src/knowledge/types.js';
import { ReplyPipeline } from '../src/services/reply-pipeline.js';
import { createTextTestHarness } from './helpers/test-harness.js';

class ScriptedLlm implements LlmProvider {
  public callCount = 0;
  public readonly inputs: LlmInput[] = [];

  public constructor(private readonly replies: string[]) {}

  public async generateReply(input: LlmInput): Promise<LlmOutput> {
    const index = Math.min(this.callCount, this.replies.length - 1);
    this.callCount += 1;
    this.inputs.push(input);
    return {
      text: this.replies[index] ?? '',
      provider: 'mock',
      model: 'stage4-feedback',
    };
  }
}

function courseChunk(content: string, level = 'M1', lesson = '第1课'): KnowledgeChunk {
  return {
    id: `chunk-${level}-${lesson}`,
    content,
    metadata: {
      level,
      lesson,
      section: 'lesson_standard',
      type: 'teaching_markdown',
      version: 1,
      active: true,
      tags: [],
      sourceKind: 'curated',
      priority: 1,
      audience: 'student',
      answerMode: 'quote',
      sourcePath: `knowledge/${level}/x.md`,
    },
    score: 0,
  };
}

function buildPipeline(llm: LlmProvider): ReplyPipeline {
  const config = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent', BOT_QQ: '999' });
  return new ReplyPipeline({ config, llmProvider: llm, logger: createLogger(config) });
}

function baseInput(question: string): LlmInput {
  return {
    studentQuestion: question,
    sourceType: 'private_text',
    knowledgeChunks: [],
    hasHighRelevance: false,
    conversationHistory: [],
  };
}

describe('阶段四：英语学习与反馈', () => {
  it('把“长英文句 + 问号”与“要评价”区分开，不误判成纠错请求', () => {
    expect(needsCorrectionContract('What is the homework for lesson 19?')).toBe(false);
    expect(needsCorrectionContract('Lesson 19 has three paragraphs?')).toBe(false);
    expect(needsCorrectionContract('帮我改一下这段话')).toBe(true);
    expect(needsCorrectionContract('Is this sentence natural?')).toBe(true);
    expect(needsCorrectionContract('I go to school yesterday by bus, is this right?')).toBe(true);
  });

  it('学生要反馈但模型只回空泛表扬时，自动带上更严的要求重试一次', async () => {
    const llm = new ScriptedLlm([
      '说得很好，继续加油！',
      '你说 “I go to school yesterday”，这里 yesterday 是过去时间，动词应该用 went 而不是 go。改法：I went to school yesterday by bus。原因：一般过去时要用过去式。',
    ]);
    const pipeline = buildPipeline(llm);

    const result = await pipeline.generate({
      llmInput: baseInput('帮我看看这句话对不对：I go to school yesterday by bus'),
      correctionRequested: true,
    });

    expect(llm.callCount).toBe(2);
    expect(llm.inputs[1]?.correctionStrict).toBe(true);
    expect(result.output.text).toContain('went');
    expect(isVagueFeedback(result.output.text)).toBe(false);
  });

  it('重试后仍然空泛时，只去掉空话，不编造具体错误', async () => {
    const llm = new ScriptedLlm(['很好', '不错']);
    const pipeline = buildPipeline(llm);

    const result = await pipeline.generate({
      llmInput: baseInput('帮我改一下这段英语'),
      correctionRequested: true,
    });

    expect(isVagueFeedback(result.output.text)).toBe(true);
    expect(result.output.text).not.toContain('went');
    expect(stripEmptyPraise('很好\n需要注意时态')).toBe('需要注意时态');
  });

  it('按班级上限压住学生抬高的自述级别，连续高分才升一档', () => {
    const clamped = buildLevelProfile({ groupLevel: 'M1', selfReport: 'M4' });
    expect(clamped.target).toBe('M1');
    expect(clamped.source).toBe('self_report');

    // 自述偏低、连续高分 → 在班级上限内往上提一档。
    const steady = buildLevelProfile({
      groupLevel: 'M3',
      selfReport: 'M2',
      assessments: [{ grade: 'A' }, { grade: 'A' }, { grade: 'A' }],
    });
    expect(steady.target).toBe('M3');
    expect(steady.source).toBe('assessment');

    const struggling = buildLevelProfile({
      groupLevel: 'M3',
      assessments: [{ grade: 'D' }, { grade: 'E' }, { total: 50 }],
    });
    expect(struggling.target).toBe('M2');

    expect(buildLevelProfile({}).source).toBe('unknown');
    expect(describeLevelProfile(buildLevelProfile({ groupLevel: 'M1' }))).toContain('班级上限 M1');
  });

  it('围绕同一知识点持续练习：说“继续”推进句子游标，换话题不硬拉回来', () => {
    const first = advanceLearningState(undefined, '练一下第一课第一句', {
      level: 'M1',
      lesson: '第1课',
    });
    expect(first.state?.goalKind).toBe('lesson_sentence');
    expect(first.state?.sentenceIndex).toBe(1);

    const next = advanceLearningState(first.state, '继续', undefined);
    expect(next.state?.sentenceIndex).toBe(2);
    expect(next.state?.lesson).toBe('第1课');

    const drifted = advanceLearningState(next.state, '今天食堂好难吃', undefined);
    expect(drifted.state?.goalKind).toBe('lesson_sentence');
    expect(drifted.state?.turnsSincePractice).toBe(1);

    const ended = advanceLearningState(drifted.state, '不练了，先这样', undefined);
    expect(ended.cleared).toBe(true);
    expect(ended.state).toBeUndefined();
  });

  it('练习停了一会儿就不再主动推，只说“从这里接上”', () => {
    const state: LearningState = {
      goalKind: 'lesson_sentence',
      level: 'M2',
      lesson: '第3课',
      sentenceIndex: 4,
      startedAt: new Date('2026-01-01T00:00:00Z').toISOString(),
      lastTouchedAt: new Date('2026-01-01T00:00:00Z').toISOString(),
      turnsSincePractice: 0,
    };

    const fresh = renderLearningState(state, new Date('2026-01-01T00:05:00Z'));
    expect(fresh).toContain('M2');
    expect(fresh).toContain('第3课');
    expect(fresh).toContain('第4句');
    expect(fresh).toContain('跟着新话题走');

    const stale = renderLearningState(state, new Date('2026-01-02T00:00:00Z'));
    expect(stale).toContain('不要再推');

    expect(renderLearningState(undefined)).toBeUndefined();
  });

  it('识别练习起点时不被普通聊天带偏', () => {
    expect(detectPracticeSignal('今天学了什么')).toBeUndefined();
    expect(
      detectPracticeSignal('练一下第二课第三句', { level: 'M1', lesson: '第2课' })?.sentenceIndex,
    ).toBe(3);
    expect(detectPracticeSignal('来段 free talk，聊聊周末')?.topic).toBe('周末');
  });

  it('学生问超出本班级别的内容时，只说明范围，不展开更高等级课文', async () => {
    const harness = createTextTestHarness({ groupNames: { '20001': 'M1 周三班' } });

    const result = await harness.processor.process({
      text: 'M4 第3课讲了什么',
      userId: 'student-1',
      groupId: '20001',
      sourceType: 'group_text',
      messageId: 'out-of-level-1',
    });

    expect(result.status).toBe('replied');
    expect(harness.llm.inputs[0]?.outOfLevel).toEqual({ requested: 'M4', ceiling: 'M1' });
  });

  it('课程资料命中时以资料为准，并把片段带进上下文', async () => {
    const harness = createTextTestHarness({
      knowledgeSearcher: {
        search: async (query: string) => ({
          query,
          chunks: [courseChunk('Lesson 1 重点句型：Could you tell me how to get to the library?')],
          hasHighRelevance: true,
        }),
      },
    });

    const result = await harness.processor.process({
      text: '第一课的重点句型是什么',
      userId: 'student-1',
      sourceType: 'private_text',
      messageId: 'course-1',
    });

    expect(result.status).toBe('replied');
    expect(harness.llm.inputs[0]?.hasHighRelevance).toBe(true);
    expect(harness.llm.inputs[0]?.knowledgeChunks).toHaveLength(1);
    expect(result.knowledgeChunkIds).toEqual(['chunk-M1-第1课']);
    expect(harness.llm.inputs[0]?.levelProfile).toBeDefined();
  });
});
