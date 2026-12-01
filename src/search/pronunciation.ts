export interface PronunciationInfo {
  word: string;
  phonetic?: string;
  usAudioUrl?: string;
  ukAudioUrl?: string;
}

export interface PronunciationProvider {
  lookup(word: string): Promise<PronunciationInfo | undefined>;
}

interface DictionaryApiEntry {
  word?: string;
  phonetic?: string;
  phonetics?: Array<{
    text?: string;
    audio?: string;
  }>;
}

/**
 * Free Dictionary API（https://dictionaryapi.dev，免费、无需密钥）
 * 返回标准音标与真人发音音频链接；按文件名中的 -us/-uk 区分美式/英式。
 */
export class FreeDictionaryPronunciation implements PronunciationProvider {
  private readonly fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;

  public constructor(fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>) {
    this.fetchImpl = fetchImpl ?? ((url, init) => fetch(url, init));
  }

  public async lookup(word: string): Promise<PronunciationInfo | undefined> {
    const cleaned = word.trim().toLowerCase();
    if (!cleaned) return undefined;
    const response = await this.fetchImpl(
      `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(cleaned)}`,
      { signal: AbortSignal.timeout(10_000) },
    );
    if (!response.ok) return undefined;

    const parsed = (await response.json()) as DictionaryApiEntry[];
    const entry = Array.isArray(parsed) ? parsed[0] : undefined;
    if (!entry?.word) return undefined;

    const phonetics = entry.phonetics ?? [];
    const usAudio = phonetics.find((item) => item.audio?.includes('-us.'));
    const ukAudio = phonetics.find((item) => item.audio?.includes('-uk.'));
    const firstAudio = phonetics.find((item) => item.audio);
    const firstText = phonetics.find((item) => item.text);

    return {
      word: entry.word,
      phonetic: entry.phonetic?.trim() || firstText?.text?.trim() || undefined,
      usAudioUrl: usAudio?.audio || undefined,
      ukAudioUrl: ukAudio?.audio || undefined,
      ...(usAudio || ukAudio || firstAudio ? {} : { usAudioUrl: undefined, ukAudioUrl: undefined }),
    };
  }
}

export class MockPronunciation implements PronunciationProvider {
  public readonly lookups: string[] = [];

  public constructor(
    private readonly result: PronunciationInfo | undefined = {
      word: 'procrastination',
      phonetic: '/prəˌkræstɪˈneɪʃən/',
      usAudioUrl: 'https://api.dictionaryapi.dev/media/pronunciations/en/procrastination-us.mp3',
    },
  ) {}

  public async lookup(word: string): Promise<PronunciationInfo | undefined> {
    this.lookups.push(word);
    return this.result ? { ...this.result } : undefined;
  }
}

const ENGLISH_TOKEN = /[A-Za-z][A-Za-z'’-]*/gu;

/**
 * 从问题里挑一个最可能是查询目标的英文单词（取最长的字母词），
 * 供词典接口查音标；没有英文单词时返回 undefined。
 */
export function extractEnglishWord(text: string): string | undefined {
  const tokens = [...text.matchAll(ENGLISH_TOKEN)].map((match) => match[0]);
  const candidates = tokens.filter((token) => token.length >= 2 && !/^[a-z]{1,2}$/iu.test(token));
  if (candidates.length === 0) return undefined;
  return candidates.sort((left, right) => right.length - left.length)[0];
}

export const PRONUNCIATION_QUESTION_PATTERN =
  /(?:怎么读|怎么发音|如何读|如何发音|发音|音标|重音|读不准|发不好|不会读|读成|口音|语调|连读|弱读|省读|略读|音变)/iu;

export function isPronunciationQuestion(text: string): boolean {
  return PRONUNCIATION_QUESTION_PATTERN.test(text.trim());
}
