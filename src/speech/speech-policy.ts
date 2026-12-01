import type { ConversationTurn } from '../conversation/conversation-service.js';
import type { SourceType } from '../services/types.js';
import type { ReplyDelivery } from './reply-delivery.js';

export interface SpeechRequest {
  kind: 'term' | 'reply';
  text?: string;
}

export function parseSpeechModeCommand(text: string): boolean | undefined {
  const compact = text.trim().replace(/[\s。！!？?]/gu, '');
  if (/^(?:开启|打开|启用)语音(?:回复|聊天|模式)$/u.test(compact)) return true;
  if (/^(?:关闭|关掉|停用)语音(?:回复|聊天|模式)$/u.test(compact)) return false;
  return undefined;
}

const COURSE_AUDIO =
  /课文|原文|全文|整段|整篇|文本|第\s*[\d一二三四五六七八九十百]+\s*句|\b(?:lesson|unit)\s*\d+/iu;
const WORD_INTENT =
  /怎么读|怎么念|如何读|怎么发音|如何发音|怎么连读|如何连读|哪里连读|读一下|读一遍|念一下|发音|音标|什么意思|啥意思|词组|短语|单词|\bpronounce\b|\bpronunciation\b|\bwhat does\b.*\bmean\b/iu;
const ONCE =
  /(?:用|发|来|给我)(?:一条|个|条)?语音(?:回复|回答|说|读|聊)?|语音(?:回复|回答|聊天)|\b(?:voice reply|reply (?:with|in) (?:a )?(?:voice|audio))\b/iu;

function cleanTerm(value: string): string | undefined {
  const cleaned = value
    .trim()
    .replace(/^[“"'‘]+|[”"'’.,!?。！？]+$/gu, '')
    .trim();
  if (!/^[A-Za-z]+(?:['’-][A-Za-z]+)*(?:\s+[A-Za-z]+(?:['’-][A-Za-z]+)*){0,7}$/u.test(cleaned))
    return undefined;
  if (
    cleaned.length > 100 ||
    /^(?:it|this|that|the word|the phrase|how|what|please)$/iu.test(cleaned)
  )
    return undefined;
  return cleaned;
}

export function extractSpokenTerm(text: string): string | undefined {
  if (!WORD_INTENT.test(text) || COURSE_AUDIO.test(text)) return undefined;
  const englishQuestion =
    text.match(
      /(?:how (?:do (?:you|I)|to) pronounce|pronunciation of)\s+[“"']?(.+?)[”"'?!.]*$/iu,
    ) ?? text.match(/what does\s+[“"']?(.+?)[”"']?\s+mean[?.!]*$/iu);
  if (englishQuestion) return cleanTerm(englishQuestion[1] ?? '');
  // Chinese questions contain the exact English word/phrase as a contiguous span.
  if (!/[\u3400-\u9fff]/u.test(text)) return undefined;
  const spans =
    text.match(/[A-Za-z]+(?:['’-][A-Za-z]+)*(?:[ \t]+[A-Za-z]+(?:['’-][A-Za-z]+)*)*/gu) ?? [];
  return spans.map(cleanTerm).find((term) => term && !/^(?:Echo|M[1-5])$/iu.test(term));
}

export function resolveSpeechRequest(
  text: string,
  quotedText: string | undefined,
  history: ConversationTurn[],
  voiceMode: boolean,
): SpeechRequest | undefined {
  // No new full-course demonstration reading; students use their existing app.
  if (/^(?:菜单|帮助|功能|功能列表|help|menu)[。！？.!?]*$/iu.test(text.trim())) return undefined;
  if (COURSE_AUDIO.test(text) || /菜单|功能列表|评分标准|打分细则/u.test(text))
    return undefined;
  let term = extractSpokenTerm(text);
  if (
    !term &&
    /这个词|那个词|这个词组|这个短语|\b(?:it|this word|that word)\b/iu.test(text) &&
    WORD_INTENT.test(text)
  ) {
    if (quotedText) term = cleanTerm(quotedText) ?? extractSpokenTerm(quotedText);
    if (!term) {
      const previous = history.at(-1)?.userText;
      if (previous) term = extractSpokenTerm(previous) ?? cleanTerm(previous);
    }
  }
  if (term) return { kind: 'term', text: term };
  if (voiceMode || ONCE.test(text)) return { kind: 'reply' };
  return undefined;
}

export function wantsTextOnly(text: string, history: ConversationTurn[] = []): boolean {
  const textRequest =
    /只(?:用|要|发)?文字|(?:改用|请用)文字(?:回|说|就|吧|聊)|不要(?:再)?(?:发|用)?语音|别(?:再)?发语音|不方便听|不想听语音|不用(?:发)?语音|不需要语音|关闭语音(?:回复|聊天|模式)/iu;
  if (textRequest.test(text)) return true;
  if (ONCE.test(text) || WORD_INTENT.test(text)) return false;
  for (const turn of [...history].reverse()) {
    if (textRequest.test(turn.userText)) return true;
    if (ONCE.test(turn.userText)) return false;
  }
  return false;
}

export function isFullCourseReadingRequest(text: string): boolean {
  return (
    COURSE_AUDIO.test(text) &&
    /读一下|读一遍|读出来|朗读|念一下|念一遍|(?:请|帮我|给我|能不能|想听).*(?:读|念)|(?:课文|原文|文本|全文|整篇).*(?:语音|音频|示范)/u.test(
      text,
    )
  );
}

export function automaticSpeechPlan(
  text: string,
  quotedText: string | undefined,
  history: ConversationTurn[],
  sourceType: SourceType,
): {
  request?: SpeechRequest;
  mode: ReplyDelivery;
  textOnly: boolean;
} {
  const textOnly = wantsTextOnly(text, history);
  const voiceOnly = /只(?:用|要|发)?语音|不要文字|别发文字/u.test(text);
  if (
    textOnly ||
    isFullCourseReadingRequest(text) ||
    /^(?:菜单|帮助|功能|功能列表|help|menu|评分标准)[。！？.!?]*$/iu.test(text.trim())
  ) {
    return { mode: 'text', textOnly: true };
  }
  const term = resolveSpeechRequest(text, quotedText, history, false);
  if (term?.kind === 'term')
    return { request: term, mode: voiceOnly ? 'voice' : 'both', textOnly: false };
  if (voiceOnly || sourceType.endsWith('_voice') || ONCE.test(text))
    return { request: { kind: 'reply' }, mode: 'voice', textOnly: false };
  return { mode: 'text', textOnly: false };
}

export function textForSpeech(text: string): string {
  return text
    .replace(/https?:\/\/\S+/giu, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/\[CQ:[^\]]+\]/gu, '')
    .replace(/\[表情[^\]]*\]/gu, '')
    .replace(/\/[^/\n]{1,100}\//gu, '')
    .replace(/[*#_`>]/gu, '')
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}
