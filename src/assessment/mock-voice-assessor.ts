import { gradeForTotal } from './rubric.js';
import type { VoiceAssessmentDecision, VoiceAssessmentInput } from './types.js';
import type { VoiceAssessor, VoiceAssessmentCandidate } from './voice-assessor.js';

export class MockVoiceAssessor implements VoiceAssessor {
  public constructor(private readonly mode: 'reading' | 'question' | 'no_match' = 'reading') {}

  public async assess(
    input: VoiceAssessmentInput,
    candidates: VoiceAssessmentCandidate[],
  ): Promise<VoiceAssessmentDecision> {
    if (this.mode !== 'reading' || candidates.length === 0) {
      return {
        mode: this.mode === 'question' ? 'question' : 'no_match',
        reason: 'mock_assessor',
      };
    }
    const first = candidates[0];
    if (!first) return { mode: 'no_match', reason: 'no_candidates' };
    const total = 82;
    const grade = gradeForTotal(total);
    return {
      mode: 'reading',
      result: {
        provider: 'mock-assessment',
        matchedChunk: first.chunk,
        expectedText: first.targetText,
        coverage: 'full',
        total,
        grade: grade.grade,
        gradeLabel: grade.label,
        dimensions: {
          fluency: { score: 25, max: 30, comment: '整体流畅，偶有停顿。' },
          pronunciation: { score: 17, max: 20, comment: '大部分单词清晰。' },
          connectedSpeech: { score: 15, max: 20, comment: '部分词组衔接自然。' },
          intonation: { score: 12, max: 15, comment: '语调基本自然。' },
          stress: { score: 13, max: 15, comment: '关键词重音基本到位。' },
        },
        strengths: ['发音清晰，单词基本准确。', '整体节奏自然，句意完整。'],
        improvements: [
          '个别辅音（如词尾 /t/、/d/）可以收得更干脆。',
          '长句中间可以再注意意群停顿。',
        ],
        saturationDrills: [
          '把“a little about yourself”慢速连读 10 遍。',
          '词尾辅音结尾的单词每天跟读 5 遍。',
        ],
        note: '',
      },
    };
  }
}
