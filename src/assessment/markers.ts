/**
 * 语音评分回复的统一标记。
 *
 * 评分回复有两种形态：数值 rubric（旧版/本地评测）和“朗读转写对照”（LLM 评测）。
 * 之前“打个分”的重试判定只认第一种，导致学生每说一次就重新下载、重新评分。
 * 生产端和消费端都从这里取标记，避免再次漂移。
 */
export const VOICE_SCORE_MARKER = '📊 语音评分';
export const READING_TRANSCRIPT_MARKER = '🎤 朗读转写对照';

export function isVoiceAssessmentReply(text: string): boolean {
  const trimmed = text.trimStart();
  return trimmed.startsWith(VOICE_SCORE_MARKER) || trimmed.startsWith(READING_TRANSCRIPT_MARKER);
}
