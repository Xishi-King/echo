import type { KnowledgeChunk } from '../knowledge/types.js';
import type { SourceType } from '../services/types.js';

export interface VoiceAssessmentInput {
  transcript: string;
  userId: string;
  groupId?: string;
  sourceType: SourceType;
  messageId: string;
  messageTime: Date;
  studentDisplayName?: string;
  /** 音频时长（毫秒），用于计算语速等客观指标。 */
  audioDurationMs?: number;
  /** 由代码计算的客观指标，供评分模型参考。 */
  objective?: VoiceObjectiveMetrics;
}

export interface VoiceObjectiveMetrics {
  wordCount: number;
  expectedWordCount: number;
  speechRateWpm: number;
  coverage: number;
}

export interface VoiceDimensionScore {
  score: number;
  max: number;
  comment: string;
}

export interface VoiceAssessmentResult {
  provider: string;
  matchedChunk: KnowledgeChunk;
  expectedText: string;
  coverage: 'full' | 'partial';
  coverageNote?: string;
  total: number;
  grade: string;
  gradeLabel: string;
  dimensions: {
    fluency: VoiceDimensionScore;
    pronunciation: VoiceDimensionScore;
    connectedSpeech: VoiceDimensionScore;
    intonation: VoiceDimensionScore;
    stress: VoiceDimensionScore;
  };
  strengths: string[];
  improvements: string[];
  saturationDrills: string[];
  note: string;
}

export type VoiceAssessmentDecision =
  | { mode: 'reading'; result: VoiceAssessmentResult }
  | { mode: 'question' | 'free_talk' | 'no_match'; reason?: string };
