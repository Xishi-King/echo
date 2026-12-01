/**
 * 英语表达反馈的“最低证据要求”。
 *
 * 学生要的是“哪里不对、怎么改、为什么”，不是“很好，继续加油”。
 * 这里只提供 prompt 约束和一个轻量的空泛检测；不靠正则判断对错。
 */
export const CORRECTION_CONTRACT = `学生要的是可核对的具体反馈，不是评价。按这个顺序说：
1. 先点出原句里具体的一段（可以引用 3—12 个词），不要只说“整体不错”；
2. 给出改法，保留学生原本想表达的意思；
3. 说明原因，落到语法、搭配、时态、语气或自然度中的一项；
最多讲 3 处，按影响大小排序。没有问题时直接说“这句没问题”，并指出一个用得好的具体表达；不要为了凑数硬挑错。`;

export const STRICT_CORRECTION_CONTRACT = `这一次必须给出可核对的具体反馈。禁止使用“很好/不错/很棒/继续努力/多练练/整体可以”这类没有依据的评价作为主体。至少包含：一处原文片段 + 一处改法 + 一条原因。如果确实没有错误，就明确指出哪个词或结构用得好，并给一个更自然的替代表达。`;

const CORRECTION_REQUEST =
  /帮我改|帮我检查|帮我看看|修改一下|改一下|润色|批改|点评|纠错|有没有错|哪里错|自然吗|地道吗|对不对|这段英语|我写的|free\s*talk|口语表达|\b(?:correct|check|polish|proofread|sound natural|is this (?:right|correct|natural))\b/iu;

const ENGLISH_SENTENCE = /[A-Za-z]+(?:\s+[A-Za-z']+){3,}/u;

/**
 * 学生贴出一段英文时，只有同时出现“评价/修改”的意图才算要反馈。
 * 只看问号会把 “What is the homework for lesson 19?” 这类课程提问误判成纠错。
 */
const ENGLISH_SENTENCE_INTENT =
  /对(?:吗|不对)|自然吗|地道吗|有(?:没有)?错|哪里错|错在哪|怎么改|改一下|改改|润色|批改|点评|这么说|这么写|这样写|这么表达|\bis (?:this|it|that)(?:\s+\S+){0,2}\s+(?:ok|okay|right|correct|natural|grammatical)\b|\bdoes (?:this|it|that)(?:\s+\S+){0,2}\s+sound\b|\bany (?:mistakes?|errors?)\b|\bhow does (?:this|it) sound\b/iu;

export function needsCorrectionContract(text: string): boolean {
  const normalized = text.trim();
  if (!normalized) return false;
  if (CORRECTION_REQUEST.test(normalized)) return true;
  return ENGLISH_SENTENCE.test(normalized) && ENGLISH_SENTENCE_INTENT.test(normalized);
}

/**
 * 空泛表扬在真实回复里常常连成一句（“说得很好，继续加油！”），
 * 所以按标点切段判断，而不是整行匹配。
 */
const PRAISE_SEGMENT =
  /^(?:嗯|哦|好|好的|行|可以|不错|挺好|很好|非常好|好极了|棒|很棒|真棒|太棒|优秀|很优秀|没问题|整体不错|表达清楚|继续努力|继续保持|继续加油|加油|多练练|多练习|保持|保持下去|再接再厉|做得不错)$/u;
const PRAISE_QUALIFIER = /^(?:说得|写的|表达得|讲得|读得|做得|答得)/u;

function isPraiseSegment(segment: string): boolean {
  const trimmed = segment.trim();
  if (!trimmed) return true;
  return PRAISE_SEGMENT.test(trimmed.replace(PRAISE_QUALIFIER, ''));
}

/** 只有空泛评价、没有任何可核对内容。只应在“学生明确要反馈”的回合调用。 */
export function isVagueFeedback(reply: string): boolean {
  const normalized = reply.replace(/\s+/gu, ' ').trim();
  if (!normalized) return true;
  const hasEnglishEvidence = /[A-Za-z]{2,}/u.test(normalized);
  if (hasEnglishEvidence && normalized.length > 60) return false;

  const segments = normalized
    .split(/[\n。！!？?，,、；;]+/u)
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (segments.length === 0) return true;
  return segments.every(isPraiseSegment);
}

/** 去掉单独成句的空泛表扬，保留真正的内容。 */
export function stripEmptyPraise(reply: string): string {
  const kept = reply
    .split('\n')
    .filter((line) => {
      const segments = line
        .split(/[。！!？?，,、；;]+/u)
        .map((segment) => segment.trim())
        .filter(Boolean);
      return segments.length > 0 && !segments.every(isPraiseSegment);
    })
    .join('\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
  return kept || reply.trim();
}
