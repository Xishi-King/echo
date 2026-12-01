import type { KnowledgeChunk } from '../knowledge/types.js';
import type { VoiceAssessmentDecision, VoiceAssessmentInput } from './types.js';

export interface VoiceAssessmentCandidate {
  chunk: KnowledgeChunk;
  targetText: string;
}

export interface VoiceAssessor {
  assess(
    input: VoiceAssessmentInput,
    candidates: VoiceAssessmentCandidate[],
  ): Promise<VoiceAssessmentDecision>;
}
