export type HandoffReason =
  | 'explicit_request'
  | 'sensitive_administrative'
  | 'urgent_safety'
  | 'mental_family_privacy'
  | 'formal_teaching_judgement'
  | 'knowledge_not_found'
  | 'pronunciation_material_missing'
  | 'asr_failure'
  | 'llm_failure';

const handoffReplies: Record<HandoffReason, string> = {
  explicit_request: '好的，我已经为你记录转人工请求。你也可以直接联系班级助教。',
  sensitive_administrative: '这个事项需要班级助教进一步确认，我已经为你记录。请直接联系班级助教。',
  urgent_safety:
    '听起来你现在可能正处在危险或非常难受的状态。请先不要独自承受，立即联系身边可信任的成年人、家人或老师；如果有马上伤害自己的危险，请立即联系当地急救或报警服务。我会记录这条消息，但系统不会自动通知助教，请不要等待机器人处理。',
  mental_family_privacy:
    '这涉及个人情况或隐私，不适合由机器人判断。我已经为你记录，请联系班级助教进一步沟通。',
  formal_teaching_judgement:
    '这需要老师或助教进行正式教学判断，我目前不能代替老师下结论。我已经为你记录，请联系班级助教。',
  knowledge_not_found:
    '我查过目前已加载的课程资料，但没有找到足够可靠的答案。为了避免答错，这个问题需要助教进一步确认，我已经为你记录。',
  pronunciation_material_missing:
    '这句话的连读/音变标注我这边还没有录入，我不想凭感觉给你编。我已经记下来了，等助教确认后补上；你也可以先把具体是哪一句、哪个词发给我。',
  asr_failure:
    '刚才那段我没听准。你把想核对的那一句单独发一下，我帮你对。可以重新录一遍，或者发文字。',
  llm_failure: '回答服务暂时没有成功完成。我已经为你记录，你可以稍后重试，或者直接联系班级助教。',
};

export const LEAVE_HANDOFF_REPLY = '请假需要班级助教确认，我已经为你记录。请直接联系班级助教。';
export const NEUTRAL_ADMINISTRATIVE_HANDOFF_REPLY = handoffReplies.sensitive_administrative;

const prohibitedStudentFacingAdministrativeTerms = /退费|退款|退课|投诉/iu;

export function containsProhibitedStudentFacingAdministrativeTerms(text: string): boolean {
  return prohibitedStudentFacingAdministrativeTerms.test(text);
}

export function enforceStudentFacingReplyPolicy(reply: string): {
  text: string;
  replaced: boolean;
} {
  if (containsProhibitedStudentFacingAdministrativeTerms(reply)) {
    return { text: NEUTRAL_ADMINISTRATIVE_HANDOFF_REPLY, replaced: true };
  }
  return { text: reply, replaced: false };
}

export function getHandoffReply(reason: HandoffReason, studentText = ''): string {
  if (reason === 'sensitive_administrative') {
    const asksOnlyAboutLeave =
      /请假/u.test(studentText) && !containsProhibitedStudentFacingAdministrativeTerms(studentText);
    return asksOnlyAboutLeave ? LEAVE_HANDOFF_REPLY : NEUTRAL_ADMINISTRATIVE_HANDOFF_REPLY;
  }
  return handoffReplies[reason];
}

export const HUMAN_HANDOFF_REPLY = handoffReplies.knowledge_not_found;

const explicitRequestPatterns = [
  /找助教/u,
  /(?:找|问|联系|转)(?:老师|班主任)/u,
  /转人工/u,
  /人工客服/u,
  /human\s*(support|assistant)/iu,
];
const sensitiveAdministrativePatterns = [
  /请假/u,
  /退费/u,
  /退款/u,
  /投诉/u,
  /退课/u,
  /\brefund(?:s|ed|ing)?\b/iu,
  /\bwithdraw(?:al|als)?\b/iu,
  /\bcomplain(?:t|ts)?\b/iu,
  /\b(?:ask|apply|request)(?:ing)? for (?:a )?leave\b/iu,
];
const urgentSafetyPatterns = [
  /自杀/u,
  /不想活/u,
  /想死/u,
  /伤害自己/u,
  /自残/u,
  /结束生命/u,
  /suicid/iu,
  /kill myself/iu,
  /self[- ]?harm/iu,
];
const mentalFamilyPrivacyPatterns = [
  /抑郁/u,
  /焦虑症/u,
  /心理(问题|咨询|状态)/u,
  /家庭暴力/u,
  /家里.*(矛盾|问题)/u,
  /个人隐私/u,
  /身份证/u,
  /家庭住址/u,
];
const formalTeachingPatterns = [
  /正式(评分|评定|判断)/u,
  /最终(评分|成绩|等级)/u,
  /老师.*(判定|确认)/u,
  /能不能(升班|毕业)/u,
  /(?:能不能|可不可以|会不会|能否)(?:升|进)(?:到|入)?\s*(?:M[1-5]|下一?级)/iu,
  /(我的|这个|这段).{0,12}(发音|口音).{0,12}(对不对|准确|问题|错误|评分|评估)/u,
  /(具体音素|口型|词尾辅音).{0,12}(错误|问题|判断|分析)/u,
];

function matchesAny(text: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

export function detectHandoffReason(text: string): HandoffReason | undefined {
  if (matchesAny(text, explicitRequestPatterns)) return 'explicit_request';
  if (matchesAny(text, sensitiveAdministrativePatterns)) return 'sensitive_administrative';
  if (matchesAny(text, urgentSafetyPatterns)) return 'urgent_safety';
  if (matchesAny(text, mentalFamilyPrivacyPatterns)) return 'mental_family_privacy';
  if (matchesAny(text, formalTeachingPatterns)) return 'formal_teaching_judgement';
  return undefined;
}

export type HardHandoffReason =
  'explicit_request' | 'sensitive_administrative' | 'urgent_safety' | 'mental_family_privacy';

/**
 * 必须整条转人工的原因：现实危险、明确要求转人工、敏感行政、心理/家庭隐私。
 * 正式教学判断不在这里——它可以由模型给“可核对建议”，只是不能下正式结论。
 */
export function detectHardHandoff(text: string): HardHandoffReason | undefined {
  const reason = detectHandoffReason(text);
  if (
    reason === 'explicit_request' ||
    reason === 'sensitive_administrative' ||
    reason === 'urgent_safety' ||
    reason === 'mental_family_privacy'
  ) {
    return reason;
  }
  return undefined;
}

/** 涉及正式评分、等级、升班或老师结论：给建议可以，下结论不行。 */
export function isFormalJudgementTopic(text: string): boolean {
  return matchesAny(text, formalTeachingPatterns);
}

const LEARNING_REQUEST =
  /怎么读|怎么念|什么意思|啥意思|造句|例句|翻译|练习|练一下|语法|发音|音标|重音|第\s*[一二两三四五六七八九十\d]+\s*[句课]|课文|原文|单词|词组|表达|朗读|free\s*talk|口语/iu;

/** 英文消息里的学习诉求必须明确指向语言本身，不能只因为“英文词多”就算学习。 */
const ENGLISH_LEARNING_REQUEST =
  /\b(?:pronounce|pronunciation|phonetic|stress|grammar|sentence|phrase|vocabulary|example sentence|translate|translation|meaning of|what does .{1,30} mean|how do (?:i|you) (?:read|say|pronounce)|correct my|check my (?:english|sentence|writing))\b/iu;

/**
 * 一条消息里是否还有真正的学习请求。
 * 只用于“行政 + 学习”混合消息的救援，不作为正常回复的前置条件。
 */
export function hasLearningPart(text: string): boolean {
  return LEARNING_REQUEST.test(text) || ENGLISH_LEARNING_REQUEST.test(text);
}
