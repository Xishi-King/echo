import { describe, expect, it } from 'vitest';

import { MockAudioPreprocessor } from '../src/audio/audio-preprocessor.js';
import { MockAsrProvider } from '../src/asr/mock-asr-provider.js';
import { LlmVoiceAssessor } from '../src/assessment/llm-voice-assessor.js';
import { MockVoiceAssessor } from '../src/assessment/mock-voice-assessor.js';
import { gradeForTotal } from '../src/assessment/rubric.js';
import { cleanTargetText, readingMatchMetrics } from '../src/assessment/text-similarity.js';
import {
  formatVoiceAssessmentReply,
  VoiceAssessmentService,
} from '../src/assessment/voice-assessment-service.js';
import { loadConfig } from '../src/config/env.js';
import type {
  KnowledgeChunk,
  KnowledgeLessonSummary,
  KnowledgeSearcher,
  KnowledgeSearchResult,
} from '../src/knowledge/types.js';
import type { LlmInput, LlmProvider } from '../src/llm/llm-provider.js';
import { createLogger } from '../src/logging/logger.js';
import type { OneBotMessageEvent } from '../src/onebot/types.js';
import { createTextTestHarness } from './helpers/test-harness.js';

function courseChunk(id: string, content: string, level = 'M1', lesson = '第一课'): KnowledgeChunk {
  return {
    id,
    content,
    metadata: {
      level,
      lesson,
      section: 'lesson_standard-chunk-1',
      type: 'teaching_markdown',
      version: 1,
      active: true,
      tags: [],
      sourceKind: 'curated',
      priority: 1,
      audience: 'student',
      answerMode: 'quote',
      sourcePath: `knowledge/${level}/${id}.md`,
    },
    score: 0,
  };
}

class ChunkListSearcher implements KnowledgeSearcher {
  public constructor(private readonly chunks: KnowledgeChunk[]) {}

  public async search(query: string): Promise<KnowledgeSearchResult> {
    return { chunks: this.chunks, hasHighRelevance: true, query };
  }

  public async allChunks(): Promise<KnowledgeChunk[]> {
    return this.chunks;
  }

  public async listLessons(): Promise<KnowledgeLessonSummary[]> {
    return [];
  }
}

class JsonLlmProvider implements LlmProvider {
  public callCount = 0;
  public lastInput?: LlmInput;

  public constructor(private readonly json: string) {}

  public async generateReply(input: LlmInput): Promise<{ text: string; provider: string }> {
    this.callCount += 1;
    this.lastInput = input;
    return { text: this.json, provider: 'fake-json' };
  }
}

const VALID_ASSESSMENT_JSON = JSON.stringify({
  mode: 'reading',
  chunkIndex: 0,
  expectedText: "I'm fine. But I'm not very good at this.",
  coverage: 'full',
  dimensions: {
    fluency: { score: 25, comment: '整体流畅，偶有停顿。' },
    pronunciation: { score: 17, comment: '大部分单词清晰。' },
    connectedSpeech: { score: 15, comment: '部分词组衔接自然。' },
    intonation: { score: 12, comment: '语调基本自然。' },
    stress: { score: 13, comment: '关键词重音基本到位。' },
  },
  strengths: ['发音清晰', '句意完整'],
  improvements: ['词尾辅音收得更干脆', '长句意群停顿'],
  saturationDrills: ['a little about yourself 慢速连读 10 遍', '词尾辅音跟读 5 遍'],
});

function createService(
  chunks: KnowledgeChunk[],
  assessor: LlmVoiceAssessor | MockVoiceAssessor,
  env: Record<string, string> = {},
) {
  const config = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent', ...env });
  return {
    config,
    service: new VoiceAssessmentService({
      config,
      knowledgeSearcher: new ChunkListSearcher(chunks),
      assessor,
      logger: createLogger(config),
    }),
  };
}

function privateVoiceEvent(mockText: string, messageId = 'assessment-voice'): OneBotMessageEvent {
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
        data: { file: 'voice.silk', mock_text: mockText },
      },
    ],
  };
}

describe('语音朗读评分', () => {
  it('清洗课程片段：去掉说话人、编号、箭头和中文翻译', () => {
    expect(cleanTargetText('8. A: Oh, I’m really sorry. Are you OK? → 中文翻译内容')).toBe(
      "Oh, I'm really sorry. Are you OK?",
    );
  });

  it('能识别完整朗读、部分朗读和不匹配内容', () => {
    const target = "A: I'm fine. But I'm not very good at this.";
    expect(readingMatchMetrics("I'm fine but I'm not very good at this", target, 3).plausible).toBe(
      true,
    );
    expect(readingMatchMetrics("I'm fine", target, 2).plausible).toBe(true);
    expect(readingMatchMetrics('今天天气不错', target, 2).plausible).toBe(false);
    expect(readingMatchMetrics('what does procrastination mean', target, 2).plausible).toBe(false);
  });

  it('按总分给出正确等级', () => {
    expect(gradeForTotal(95).grade).toBe('A');
    expect(gradeForTotal(82).grade).toBe('B');
    expect(gradeForTotal(75).grade).toBe('C');
    expect(gradeForTotal(65).grade).toBe('D');
    expect(gradeForTotal(50).grade).toBe('E');
  });

  it('does not turn a repeated single word or disordered vocabulary into a reading score', async () => {
    const source = courseChunk('m1-weather', 'Good thinking. I hate being cold without a scarf.');
    const assessor = new MockVoiceAssessor();
    const { service } = createService([source], assessor);
    expect(await service.evaluate({
      transcript: 'Hate, hate.', userId: '10001', sourceType: 'group_voice',
      messageId: 'word-drill', messageTime: new Date(),
    })).toMatchObject({ mode: 'no_match', reason: 'word_practice' });
    expect(readingMatchMetrics('Scarf hate thinking cold being.', source.content, 2).plausible).toBe(false);
  });

  it('Mock 评分服务返回朗读报告', async () => {
    const chunk = courseChunk('m1-lesson-1', "A: I'm fine. But I'm not very good at this.");
    const { service } = createService([chunk], new MockVoiceAssessor());
    const decision = await service.evaluate({
      transcript: "I'm fine but I'm not very good at this.",
      userId: '10001',
      sourceType: 'private_voice',
      messageId: 'm1',
      messageTime: new Date(),
    });
    expect(decision.mode).toBe('reading');
    if (decision.mode !== 'reading') return;
    expect(decision.result.matchedChunk.id).toBe('m1-lesson-1');
    expect(decision.result.total).toBe(82);
    expect(decision.result.grade).toBe('B');
    expect(decision.result.coverage).toBe('full');
    const reply = formatVoiceAssessmentReply(decision.result);
    expect(reply).toContain('总分 82 分');
    expect(reply).toContain('流利度 25/30');
    expect(reply).toContain('需要提升');
    expect(reply).toContain('饱和攻击');
  });

  it('部分朗读时标记 partial 并保留普通提示', async () => {
    const chunk = courseChunk('m1-lesson-1', "A: I'm fine. But I'm not very good at this.");
    const { service } = createService([chunk], new MockVoiceAssessor());
    const decision = await service.evaluate({
      transcript: "I'm fine",
      userId: '10001',
      sourceType: 'private_voice',
      messageId: 'm1',
      messageTime: new Date(),
    });
    expect(decision.mode).toBe('reading');
    if (decision.mode !== 'reading') return;
    expect(decision.result.coverage).toBe('partial');
  });

  it('LLM 评分模型能解析合法 JSON 并计算总分', async () => {
    const chunk = courseChunk('m1-lesson-1', "A: I'm fine. But I'm not very good at this.");
    const config = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent' });
    const llm = new JsonLlmProvider(VALID_ASSESSMENT_JSON);
    const assessor = new LlmVoiceAssessor({
      config,
      llmProvider: llm,
      logger: createLogger(config),
    });
    const decision = await assessor.assess(
      {
        transcript: "I'm fine but I'm not very good at this.",
        userId: '10001',
        sourceType: 'private_voice',
        messageId: 'm1',
        messageTime: new Date(),
        audioDurationMs: 6000,
        objective: {
          wordCount: 10,
          expectedWordCount: 10,
          speechRateWpm: 100,
          coverage: 1,
        },
      },
      [{ chunk, targetText: "I'm fine. But I'm not very good at this." }],
    );
    expect(decision.mode).toBe('reading');
    if (decision.mode !== 'reading') return;
    expect(decision.result.total).toBe(82);
    expect(decision.result.dimensions.fluency.score).toBe(25);
    expect(decision.result.note).toContain('参考评分');
    expect(formatVoiceAssessmentReply(decision.result)).toContain('仅凭转写');
    expect(formatVoiceAssessmentReply(decision.result)).not.toContain('总分');
    expect(llm.callCount).toBe(1);
    expect(llm.lastInput?.systemPromptOverride).toContain('流利度');
    expect(llm.lastInput?.userPromptOverride).toContain('<voice_transcript>');
    expect(llm.lastInput?.userPromptOverride).toContain('词/分钟');
  });

  it('模型判定为提问时不做评分', async () => {
    const config = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent' });
    const llm = new JsonLlmProvider(JSON.stringify({ mode: 'question' }));
    const assessor = new LlmVoiceAssessor({
      config,
      llmProvider: llm,
      logger: createLogger(config),
    });
    const decision = await assessor.assess(
      {
        transcript: '这句话怎么读',
        userId: '10001',
        sourceType: 'private_voice',
        messageId: 'm1',
        messageTime: new Date(),
      },
      [{ chunk: courseChunk('c1', 'Hello world.'), targetText: 'Hello world.' }],
    );
    expect(decision).toEqual({ mode: 'question', reason: 'llm_classified' });
  });

  it('模型返回非法内容时降级为不评分', async () => {
    const config = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent' });
    const llm = new JsonLlmProvider('不是 JSON');
    const assessor = new LlmVoiceAssessor({
      config,
      llmProvider: llm,
      logger: createLogger(config),
    });
    const decision = await assessor.assess(
      {
        transcript: 'Hello world',
        userId: '10001',
        sourceType: 'private_voice',
        messageId: 'm1',
        messageTime: new Date(),
      },
      [{ chunk: courseChunk('c1', 'Hello world.'), targetText: 'Hello world.' }],
    );
    expect(decision).toMatchObject({ mode: 'no_match', reason: 'llm_failure' });
  });

  it('私聊语音匹配课文时直接回复评分，不再调用普通大模型', async () => {
    const chunk = courseChunk('m1-lesson-1', "A: I'm fine. But I'm not very good at this.");
    const { service } = createService([chunk], new MockVoiceAssessor());
    const harness = createTextTestHarness({
      asrProvider: new MockAsrProvider('fallback'),
      audioPreprocessor: new MockAudioPreprocessor(),
      voiceAssessor: service,
    });
    expect(
      await harness.router.handleEvent(
        privateVoiceEvent("I'm fine but I'm not very good at this.", 'assessment-voice-1'),
      ),
    ).toBe('handled_voice');
    expect(harness.llm.callCount).toBe(0);
    expect(harness.sender.sent[0]?.text).toContain('语音评分');
    expect(harness.sender.sent[0]?.text).toContain('饱和攻击');
    expect(harness.repository.messages.get('assessment-voice-1')).toMatchObject({
      status: 'COMPLETED',
    });
  });

  it('语音内容不匹配课文时走普通回复', async () => {
    const chunk = courseChunk('m1-lesson-1', "A: I'm fine. But I'm not very good at this.");
    const { service } = createService([chunk], new MockVoiceAssessor());
    const harness = createTextTestHarness({
      asrProvider: new MockAsrProvider('fallback'),
      audioPreprocessor: new MockAudioPreprocessor(),
      voiceAssessor: service,
    });
    expect(await harness.router.handleEvent(privateVoiceEvent('今天早餐吃什么'))).toBe(
      'handled_voice',
    );
    expect(harness.llm.callCount).toBe(1);
    expect(harness.sender.sent[0]?.text).not.toContain('语音评分');
  });

  it('评分功能关闭时不影响普通语音回复', async () => {
    const chunk = courseChunk('m1-lesson-1', "A: I'm fine. But I'm not very good at this.");
    const { service } = createService([chunk], new MockVoiceAssessor(), {
      VOICE_ASSESSMENT_ENABLED: 'false',
    });
    const harness = createTextTestHarness({
      asrProvider: new MockAsrProvider('fallback'),
      audioPreprocessor: new MockAudioPreprocessor(),
      voiceAssessor: service,
    });
    expect(
      await harness.router.handleEvent(
        privateVoiceEvent("I'm fine but I'm not very good at this.", 'assessment-disabled'),
      ),
    ).toBe('handled_voice');
    expect(harness.llm.callCount).toBe(1);
  });
});
