import type { FastifyBaseLogger } from 'fastify';

import type { AppConfig } from '../config/env.js';
import type { KnowledgeChunk, KnowledgeSearcher } from '../knowledge/types.js';
import type { GroupLevelService } from '../members/group-level-service.js';
import { cleanTargetText, englishWords, readingMatchMetrics } from './text-similarity.js';
import { READING_TRANSCRIPT_MARKER, VOICE_SCORE_MARKER } from './markers.js';
import type {
  VoiceAssessmentDecision,
  VoiceAssessmentInput,
  VoiceAssessmentResult,
} from './types.js';
import type { VoiceAssessor, VoiceAssessmentCandidate } from './voice-assessor.js';

const ASSESSMENT_TYPES = new Set([
  'teaching_markdown',
  'course_text',
  'text',
  'sentence',
  'dialogue',
]);
const ASSESSMENT_SOURCE_KINDS = new Set(['curated', 'course_text', 'class_transcript']);

export interface VoiceAssessmentServiceOptions {
  config: AppConfig;
  knowledgeSearcher: KnowledgeSearcher;
  assessor: VoiceAssessor;
  groupLevelService?: GroupLevelService;
  logger: FastifyBaseLogger;
}

export class VoiceAssessmentService {
  public constructor(private readonly options: VoiceAssessmentServiceOptions) {}

  public async evaluate(input: VoiceAssessmentInput): Promise<VoiceAssessmentDecision> {
    const config = this.options.config;
    if (!config.VOICE_ASSESSMENT_ENABLED) return { mode: 'no_match', reason: 'disabled' };
    const transcript = input.transcript.trim();
    if (!transcript) return { mode: 'no_match', reason: 'empty_transcript' };
    const words = englishWords(transcript);
    if (new Set(words).size < 2) return { mode: 'no_match', reason: 'word_practice' };
    if (words.length > 240) return { mode: 'free_talk', reason: 'long_form' };

    const allChunks = (await this.options.knowledgeSearcher.allChunks?.()) ?? [];
    const groupLevel = input.groupId
      ? await this.options.groupLevelService?.getLevel(input.groupId)
      : undefined;
    const allowedLevels = this.options.groupLevelService?.allowedLevels(groupLevel);

    const scored = allChunks
      .filter((chunk) => this.isCandidateChunk(chunk, allowedLevels))
      .map((chunk) => ({
        chunk,
        targetText: cleanTargetText(chunk.content),
        metrics: readingMatchMetrics(
          transcript,
          chunk.content,
          config.VOICE_ASSESSMENT_MIN_TRANSCRIPT_WORDS,
        ),
      }))
      .filter((candidate) => candidate.metrics.plausible)
      .sort((left, right) => {
        const leftScore = Math.max(left.metrics.coverage, left.metrics.dice);
        const rightScore = Math.max(right.metrics.coverage, right.metrics.dice);
        if (rightScore !== leftScore) return rightScore - leftScore;
        return right.metrics.transcriptWordCount - left.metrics.transcriptWordCount;
      })
      .slice(0, config.VOICE_ASSESSMENT_MAX_CANDIDATES);

    if (scored.length === 0) return { mode: 'no_match', reason: 'no_text_match' };

    const bestScore = scored[0] ? Math.max(scored[0].metrics.coverage, scored[0].metrics.dice) : 0;
    if (bestScore < config.VOICE_ASSESSMENT_MIN_MATCH_SCORE) {
      return { mode: 'no_match', reason: 'weak_text_match' };
    }

    const candidates = scored.map(({ chunk, targetText }): VoiceAssessmentCandidate => ({
      chunk,
      targetText,
    }));
    const best = candidates[0];
    const wordCount = englishWords(transcript).length;
    const expectedWordCount = best ? englishWords(best.targetText).length : 0;
    const coverage =
      wordCount === 0 ? 0 : Math.round((wordCount / Math.max(1, expectedWordCount)) * 100) / 100;
    const speechRateWpm =
      input.audioDurationMs && input.audioDurationMs > 0
        ? Math.round(wordCount / (input.audioDurationMs / 60_000))
        : 0;
    const decision = await this.options.assessor.assess(
      {
        ...input,
        objective: {
          wordCount,
          expectedWordCount,
          speechRateWpm,
          coverage,
        },
      },
      candidates,
    );
    if (decision.mode !== 'reading') return decision;
    const target = candidates.find(
      (candidate) => candidate.chunk.id === decision.result.matchedChunk.id,
    );
    const expected = englishWords(decision.result.expectedText).join(' ');
    if (
      !target ||
      !expected ||
      !(' ' + englishWords(target.targetText).join(' ') + ' ').includes(' ' + expected + ' ')
    )
      return { mode: 'no_match', reason: 'unverified_reference' };
    return this.finalizeReading(input, decision.result, config);
  }

  private isCandidateChunk(chunk: KnowledgeChunk, allowedLevels?: Set<string>): boolean {
    const { metadata } = chunk;
    if (!metadata.active) return false;
    if (allowedLevels && !allowedLevels.has(metadata.level)) return false;
    const typeOk = ASSESSMENT_TYPES.has(metadata.type) || metadata.sourceKind === 'course_text';
    const sourceOk =
      ASSESSMENT_SOURCE_KINDS.has(metadata.sourceKind) || metadata.type === 'teaching_markdown';
    return typeOk && sourceOk;
  }

  private finalizeReading(
    input: VoiceAssessmentInput,
    result: VoiceAssessmentResult,
    config: AppConfig,
  ): VoiceAssessmentDecision {
    const metrics = readingMatchMetrics(
      input.transcript,
      result.expectedText,
      config.VOICE_ASSESSMENT_MIN_TRANSCRIPT_WORDS,
    );
    if (!metrics.plausible) return { mode: 'no_match', reason: 'unverified_reading_match' };
    const full =
      metrics.transcriptWordCount >= metrics.targetWordCount * 0.8 && metrics.coverage >= 0.8;
    const coverage: 'full' | 'partial' = full ? 'full' : 'partial';
    const coverageNote =
      result.coverageNote ??
      (full
        ? undefined
        : `你大约读了 ${metrics.transcriptWordCount}/${metrics.targetWordCount} 个词`);
    return {
      mode: 'reading',
      result: { ...result, coverage, coverageNote },
    };
  }
}

export function formatVoiceAssessmentReply(result: VoiceAssessmentResult): string {
  const { metadata } = result.matchedChunk;
  if (result.provider === 'llm-assessment') {
    return [
      `${READING_TRANSCRIPT_MARKER} · ${metadata.level} ${metadata.lesson}`,
      `对照原文：${truncate(result.expectedText, 160)}`,
      result.coverage === 'full'
        ? '这段转写和原文基本对得上。'
        : '这段转写与原文有部分对应；短练习不按整句漏读扣分。',
      '可以对照课文音频复听一遍。仅凭转写不能判断具体发音、连读或语调，这次不打发音分。',
    ].join('\n');
  }
  const lines = [
    `${VOICE_SCORE_MARKER} · ${metadata.level} ${metadata.lesson}`,
    `🎤 你读的：${truncate(result.expectedText, 160)}`,
  ];
  if (result.coverage === 'partial') {
    lines.push(
      `⚠️ 你只读了部分内容${result.coverageNote ? `：${result.coverageNote}` : '，下次可以尝试读完整句。'}`,
    );
  }
  lines.push(
    '',
    `总分 ${result.total} 分 · ${result.grade} ${result.gradeLabel}`,
    formatDimensionLine('流利度', result.dimensions.fluency),
    formatDimensionLine('发音准确度', result.dimensions.pronunciation),
    formatDimensionLine('连读与语流衔接', result.dimensions.connectedSpeech),
    formatDimensionLine('语音语调与节奏', result.dimensions.intonation),
    formatDimensionLine('重音', result.dimensions.stress),
  );
  if (result.strengths.length > 0) {
    lines.push('', '✅ 亮点：', ...result.strengths.map((item) => `- ${item}`));
  }
  if (result.improvements.length > 0) {
    lines.push('', '⚠️ 需要提升：', ...result.improvements.map((item) => `- ${item}`));
  }
  if (result.saturationDrills.length > 0) {
    lines.push('', '🔁 建议饱和攻击：', ...result.saturationDrills.map((item) => `- ${item}`));
  }
  if (result.note) lines.push('', result.note);
  return lines.join('\n');
}

function truncate(text: string, max: number): string {
  const normalized = text.replace(/\s+/gu, ' ').trim();
  return normalized.length > max ? `${normalized.slice(0, max)}…` : normalized;
}

function formatDimensionLine(
  label: string,
  dimension: { score: number; max: number; comment: string },
): string {
  const comment = dimension.comment.trim();
  return `${label} ${dimension.score}/${dimension.max}${comment ? `（${comment}）` : ''}`;
}
