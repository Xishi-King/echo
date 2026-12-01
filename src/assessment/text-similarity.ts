const SPEAKER_LABEL_PATTERN = /^\s*(?:\([A-Za-z0-9]+\)\s*)?(?:[A-Za-z]{1,20}):\s*/u;
const LEADING_NUMBER_PATTERN = /^\s*\d+\s*[.)、]\s*/u;

/** 把课程片段清洗成“学生实际朗读的那句英文”，去掉说话人、编号和中文翻译。 */
export function cleanTargetText(raw: string): string {
  return raw
    .split(/\r?\n/u)
    .map((line) =>
      line
        .replace(/[’‘]/gu, "'")
        .replace(/[“”]/gu, '"')
        .replace(/[\p{Script=Han}，。！？；：（）《》【】、…—→←]/gu, ' ')
        .replace(/[^\x20-\x7E]/gu, ' ')
        .replace(LEADING_NUMBER_PATTERN, '')
        .replace(SPEAKER_LABEL_PATTERN, '')
        .replace(/\s+/gu, ' ')
        .trim(),
    )
    .filter(Boolean)
    .join(' ');
}

export function englishWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9']/gu, ' ')
    .split(/\s+/u)
    .map((word) => word.replace(/^'+|'+$/gu, ''))
    .filter(Boolean);
}

export interface ReadingMatchMetrics {
  coverage: number;
  dice: number;
  plausible: boolean;
  transcriptWordCount: number;
  targetWordCount: number;
}

export function readingMatchMetrics(
  transcript: string,
  rawTarget: string,
  minTranscriptWords: number,
): ReadingMatchMetrics {
  const transcriptTokens = englishWords(transcript);
  const targetTokens = englishWords(cleanTargetText(rawTarget));
  const targetCounts = new Map<string, number>();
  for (const token of targetTokens) targetCounts.set(token, (targetCounts.get(token) ?? 0) + 1);
  let intersection = 0;
  for (const word of transcriptTokens) {
    const remaining = targetCounts.get(word) ?? 0;
    if (remaining > 0) {
      intersection += 1;
      targetCounts.set(word, remaining - 1);
    }
  }
  const coverage = transcriptTokens.length === 0 ? 0 : intersection / transcriptTokens.length;
  const dice =
    transcriptTokens.length + targetTokens.length === 0
      ? 0
      : (2 * intersection) / (transcriptTokens.length + targetTokens.length);
  const requiredRun = Math.min(5, Math.max(2, Math.ceil(transcriptTokens.length * 0.55)));
  const targetSequence = ' ' + targetTokens.join(' ') + ' ';
  const plausible =
    transcriptTokens.length >= minTranscriptWords &&
    new Set(transcriptTokens).size >= 2 &&
    targetTokens.length >= 3 &&
    transcriptTokens.length <= targetTokens.length * 2 + 2 &&
    (coverage >= 0.75 || dice >= 0.6) &&
    transcriptTokens.some((_, index) =>
      index + requiredRun <= transcriptTokens.length &&
      targetSequence.includes(' ' + transcriptTokens.slice(index, index + requiredRun).join(' ') + ' '),
    );
  return {
    coverage,
    dice,
    plausible,
    transcriptWordCount: transcriptTokens.length,
    targetWordCount: targetTokens.length,
  };
}
