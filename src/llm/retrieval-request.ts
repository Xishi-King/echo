export type LookupKind = 'knowledge' | 'web' | 'lesson' | 'word';

export interface LookupRequest {
  kind: LookupKind;
  query: string;
}

const LOOKUP_PATTERN =
  /\[\[\s*LOOKUP\s*[:：]\s*(knowledge|web|lesson|word)\s*[|｜]\s*([^\]\n]{1,160})\s*\]\]/iu;

const ALL_LOOKUPS = /\[\[\s*LOOKUP\s*[:：][^\]]*\]\]/giu;

/** 模型主动请求一次检索。解析失败一律当作没有请求，不影响正常回复。 */
export function parseLookupRequest(text: string): LookupRequest | undefined {
  const match = text.match(LOOKUP_PATTERN);
  const rawKind = match?.[1]?.toLowerCase();
  const rawQuery = match?.[2]?.trim();
  if (rawKind !== 'knowledge' && rawKind !== 'web' && rawKind !== 'lesson' && rawKind !== 'word') {
    return undefined;
  }
  if (!rawQuery || /https?:\/\//iu.test(rawQuery)) return undefined;
  return { kind: rawKind, query: rawQuery };
}

export function containsLookupRequest(text: string): boolean {
  return Boolean(parseLookupRequest(text));
}

/** 最终发给学生前，必须把检索标记清掉。 */
export function stripLookupRequest(text: string): string {
  return text
    .replace(ALL_LOOKUPS, '')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}
