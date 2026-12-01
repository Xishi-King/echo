import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';

import type { AppConfig } from '../config/env.js';
import type { LlmProvider } from '../llm/llm-provider.js';
import { errorMessage } from '../utils/errors.js';
import { buildAssessmentSystemPrompt, buildAssessmentUserPrompt } from './prompts.js';
import { gradeForTotal, maxForDimension } from './rubric.js';
import type {
  VoiceAssessmentDecision,
  VoiceAssessmentInput,
  VoiceDimensionScore,
} from './types.js';
import type { VoiceAssessor, VoiceAssessmentCandidate } from './voice-assessor.js';

const dimensionPayloadSchema = z.object({
  score: z.number(),
  comment: z.string().max(300).default(''),
});

const assessmentPayloadSchema = z
  .object({
    mode: z.enum(['reading', 'question', 'free_talk', 'no_match']),
    chunkIndex: z.number().int().min(0).max(9).optional(),
    expectedText: z.string().max(1000).optional(),
    coverage: z.enum(['full', 'partial']).optional(),
    coverageNote: z.string().max(300).optional(),
    dimensions: z
      .object({
        fluency: dimensionPayloadSchema,
        pronunciation: dimensionPayloadSchema,
        connectedSpeech: dimensionPayloadSchema,
        intonation: dimensionPayloadSchema,
        stress: dimensionPayloadSchema,
      })
      .optional(),
    strengths: z.array(z.string().max(300)).max(5).optional(),
    improvements: z.array(z.string().max(300)).max(5).optional(),
    saturationDrills: z.array(z.string().max(300)).max(5).optional(),
  })
  .superRefine((payload, context) => {
    if (payload.mode !== 'reading') return;
    if (!payload.expectedText?.trim()) {
      context.addIssue({
        code: 'custom',
        path: ['expectedText'],
        message: 'reading 模式需要 expectedText',
      });
    }
    if (!payload.dimensions) {
      context.addIssue({
        code: 'custom',
        path: ['dimensions'],
        message: 'reading 模式需要 dimensions',
      });
    }
    if (payload.coverage !== 'full' && payload.coverage !== 'partial') {
      context.addIssue({
        code: 'custom',
        path: ['coverage'],
        message: 'reading 模式需要 coverage',
      });
    }
  });

export interface LlmVoiceAssessorOptions {
  config: AppConfig;
  llmProvider: LlmProvider;
  logger: FastifyBaseLogger;
}

export class LlmVoiceAssessor implements VoiceAssessor {
  public constructor(private readonly options: LlmVoiceAssessorOptions) {}

  public async assess(
    input: VoiceAssessmentInput,
    candidates: VoiceAssessmentCandidate[],
  ): Promise<VoiceAssessmentDecision> {
    if (candidates.length === 0) return { mode: 'no_match', reason: 'no_candidates' };
    try {
      const output = await this.options.llmProvider.generateReply({
        purpose: 'voice.assessment',
        studentQuestion: input.transcript,
        sourceType: input.sourceType,
        knowledgeChunks: candidates.map((candidate) => candidate.chunk),
        hasHighRelevance: true,
        conversationHistory: [],
        userPromptOverride: buildAssessmentUserPrompt(input, candidates),
        systemPromptOverride: buildAssessmentSystemPrompt(
          this.options.config.VOICE_ASSESSMENT_DISCLAIMER,
        ),
        maxTokensOverride: this.options.config.VOICE_ASSESSMENT_MAX_TOKENS,
        temperatureOverride: this.options.config.VOICE_ASSESSMENT_TEMPERATURE,
      });
      const payload = parseAssessmentPayload(output.text);
      if (payload.mode !== 'reading') {
        return { mode: payload.mode, reason: 'llm_classified' };
      }
      const candidate = candidates[payload.chunkIndex ?? 0];
      const dimensions = payload.dimensions;
      if (!candidate || !dimensions) {
        return { mode: 'no_match', reason: 'invalid_reading_payload' };
      }
      const fluency = normalizeDimension(dimensions.fluency, maxForDimension('fluency'));
      const pronunciation = normalizeDimension(
        dimensions.pronunciation,
        maxForDimension('pronunciation'),
      );
      const connectedSpeech = normalizeDimension(
        dimensions.connectedSpeech,
        maxForDimension('connectedSpeech'),
      );
      const intonation = normalizeDimension(dimensions.intonation, maxForDimension('intonation'));
      const stress = normalizeDimension(dimensions.stress, maxForDimension('stress'));
      const total =
        fluency.score +
        pronunciation.score +
        connectedSpeech.score +
        intonation.score +
        stress.score;
      const grade = gradeForTotal(total);
      const note = this.options.config.VOICE_ASSESSMENT_DISCLAIMER
        ? '（说明：评分由 AI 根据语音转写文本对照课程原文生成，为参考评分；精确音素、口型评测需要专业口语评测接口。）'
        : '';
      return {
        mode: 'reading',
        result: {
          provider: 'llm-assessment',
          matchedChunk: candidate.chunk,
          expectedText: payload.expectedText?.trim() || candidate.targetText,
          coverage: payload.coverage === 'partial' ? 'partial' : 'full',
          coverageNote: payload.coverageNote,
          total,
          grade: grade.grade,
          gradeLabel: grade.label,
          dimensions: {
            fluency,
            pronunciation,
            connectedSpeech,
            intonation,
            stress,
          },
          strengths: payload.strengths ?? [],
          improvements: payload.improvements ?? [],
          saturationDrills: payload.saturationDrills ?? [],
          note,
        },
      };
    } catch (error) {
      this.options.logger.warn(
        { err: errorMessage(error), messageId: input.messageId },
        '语音评分模型调用失败，降级为普通语音回复',
      );
      return { mode: 'no_match', reason: 'llm_failure' };
    }
  }
}

function normalizeDimension(
  payload: z.infer<typeof dimensionPayloadSchema>,
  max: number,
): VoiceDimensionScore {
  return {
    score: Math.round(Math.min(max, Math.max(0, payload.score))),
    max,
    comment: payload.comment.trim(),
  };
}

function extractJsonPayload(text: string): string {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/u)?.[1];
  const candidate = fenced ?? text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('模型未返回 JSON');
  }
  return candidate.slice(start, end + 1);
}

function parseAssessmentPayload(text: string): z.infer<typeof assessmentPayloadSchema> {
  const raw = extractJsonPayload(text);
  const parsed = JSON.parse(raw) as unknown;
  const result = assessmentPayloadSchema.safeParse(parsed);
  if (!result.success) {
    const paths = result.error.issues.map((issue) => issue.path.join('.') || 'payload').join(', ');
    throw new Error(`模型返回结构不合法: ${paths}`);
  }
  return result.data;
}
