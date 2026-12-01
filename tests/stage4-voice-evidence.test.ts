import { describe, expect, it } from 'vitest';

import { MockAudioPreprocessor } from '../src/audio/audio-preprocessor.js';
import {
  isVoiceAssessmentReply,
  READING_TRANSCRIPT_MARKER,
  VOICE_SCORE_MARKER,
} from '../src/assessment/markers.js';
import type { VoiceAssessmentDecision, VoiceAssessmentInput } from '../src/assessment/types.js';
import type { VoiceAssessmentCandidate, VoiceAssessor } from '../src/assessment/voice-assessor.js';
import { VoiceAssessmentService } from '../src/assessment/voice-assessment-service.js';
import { loadConfig } from '../src/config/env.js';
import { createLogger } from '../src/logging/logger.js';
import type { AsrOutput, AsrProvider } from '../src/asr/asr-provider.js';
import { buildUserPrompt, SYSTEM_PROMPT } from '../src/llm/prompts.js';
import type { OneBotMessageEvent } from '../src/onebot/types.js';
import type {
  KnowledgeChunk,
  KnowledgeSearcher,
  KnowledgeSearchResult,
} from '../src/knowledge/types.js';
import { createTextTestHarness } from './helpers/test-harness.js';

/** 让评分服务真的走到“调用评测 provider”这一步。 */
class MatchingCourseSearcher implements KnowledgeSearcher {
  private readonly chunks: KnowledgeChunk[] = [
    {
      id: 'm1-reading-1',
      content: 'I went to the park',
      metadata: {
        level: 'M1',
        lesson: '第1课',
        section: 'lesson_standard',
        type: 'teaching_markdown',
        version: 1,
        active: true,
        tags: [],
        sourceKind: 'curated',
        priority: 1,
        audience: 'student',
        answerMode: 'quote',
        sourcePath: 'knowledge/M1/reading.md',
      },
      score: 0,
    },
  ];

  public async search(query: string): Promise<KnowledgeSearchResult> {
    return { query, chunks: this.chunks, hasHighRelevance: true };
  }

  public async allChunks(): Promise<KnowledgeChunk[]> {
    return this.chunks;
  }
}

class ThrowingAssessor implements VoiceAssessor {
  public async assess(
    _input: VoiceAssessmentInput,
    _candidates: VoiceAssessmentCandidate[],
  ): Promise<VoiceAssessmentDecision> {
    throw new Error('assessment provider down');
  }
}

class FixedConfidenceAsr implements AsrProvider {
  public callCount = 0;

  public constructor(
    private readonly text: string,
    private readonly confidence?: number,
  ) {}

  public async transcribe(): Promise<AsrOutput> {
    this.callCount += 1;
    return {
      text: this.text,
      provider: 'stage4-asr',
      confidence: this.confidence,
      audioDurationMs: 12_000,
    };
  }
}

function privateVoiceEvent(messageId: string, mockText: string): OneBotMessageEvent {
  return {
    time: 1_754_000_000,
    self_id: 999,
    post_type: 'message',
    message_type: 'private',
    message_id: messageId,
    user_id: 10001,
    message: [{ type: 'record', data: { file: 'voice.silk', mock_text: mockText } }],
  };
}

describe('阶段四：语音理解与证据边界', () => {
  it('把时长、词数、语速和转写置信度交给模型，并明确没有音素数据', async () => {
    const asr = new FixedConfidenceAsr('I went to the park with my friends yesterday', 0.92);
    const harness = createTextTestHarness({
      asrProvider: asr,
      audioPreprocessor: new MockAudioPreprocessor(),
    });

    const status = await harness.router.handleEvent(
      privateVoiceEvent('v-evidence-1', 'I went to the park with my friends yesterday'),
    );

    expect(status).toBe('handled_voice');
    const evidence = harness.llm.inputs[0]?.voiceEvidence;
    expect(evidence?.wordCount).toBe(9);
    expect(evidence?.asrConfidence).toBe(0.92);
    expect(evidence?.asrProvider).toBe('stage4-asr');
    expect(evidence?.audioDurationMs).toBeGreaterThan(0);
    expect(evidence?.speechRateWpm).toBeGreaterThan(0);

    const prompt = buildUserPrompt(harness.llm.inputs[0]!);
    expect(prompt).toContain('<voice_evidence>');
    expect(prompt).toContain('转写词数：9');
    expect(prompt).toContain('语速：约');
    expect(prompt).toContain('转写置信度：0.92');
    expect(prompt).toContain('没有音素、音高、共振峰或声学评分数据');
  });

  it('置信度偏低时标注可能听错，未提供时不编一个数字', () => {
    const low = buildUserPrompt({
      studentQuestion: 'I read the text',
      sourceType: 'private_voice',
      knowledgeChunks: [],
      hasHighRelevance: false,
      conversationHistory: [],
      voiceEvidence: { wordCount: 4, asrConfidence: 0.41 },
    });
    expect(low).toContain('可能有听错');

    const unknown = buildUserPrompt({
      studentQuestion: 'I read the text',
      sourceType: 'private_voice',
      knowledgeChunks: [],
      hasHighRelevance: false,
      conversationHistory: [],
      voiceEvidence: { wordCount: 4 },
    });
    expect(unknown).toContain('转写置信度：未提供');

    const notVoice = buildUserPrompt({
      studentQuestion: 'I read the text',
      sourceType: 'private_text',
      knowledgeChunks: [],
      hasHighRelevance: false,
      conversationHistory: [],
    });
    expect(notVoice).toContain('无（本条不是语音消息）');
  });

  it('禁止凭转写编造发音结论的约束写在系统提示里', () => {
    expect(SYSTEM_PROMPT).toContain('音素');
    expect(SYSTEM_PROMPT).toContain('声学');
  });

  it('评分标记统一后，同一段语音不会因为前缀对不上被重复评分', () => {
    expect(isVoiceAssessmentReply(`${VOICE_SCORE_MARKER}\n总分 82`)).toBe(true);
    expect(isVoiceAssessmentReply(`  ${READING_TRANSCRIPT_MARKER}\n原文对照`)).toBe(true);
    expect(isVoiceAssessmentReply('这段读得不错')).toBe(false);
  });

  it('学生明确要评分但评测服务失败时，直接说明这次没做成，不给假分数', async () => {
    const asr = new FixedConfidenceAsr('I went to the park', 0.88);
    const harness = createTextTestHarness({
      asrProvider: asr,
      audioPreprocessor: new MockAudioPreprocessor(),
      voiceAssessor: new VoiceAssessmentService({
        config: loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent', BOT_QQ: '999' }),
        knowledgeSearcher: new MatchingCourseSearcher(),
        assessor: new ThrowingAssessor(),
        logger: createLogger(loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent', BOT_QQ: '999' })),
      }),
    });

    const event = privateVoiceEvent('v-score-fail-1', 'I went to the park');
    await harness.router.handleEvent(event);
    const retry = await harness.voiceHandler!.handlePreviousVoice(event, '999');

    expect(retry.reply).toContain('这次评分没做成');
    expect(retry.reply).not.toMatch(/\b\d{2,3}\s*分/u);
    expect(retry.reply).toContain('I went to the park');
  });
});
