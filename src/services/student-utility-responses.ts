import { needsCorrectionContract } from '../learning/feedback-contract.js';

/**
 * 学生这句话“可能在问什么”。这里只给模型一个提示，不再直接产出固定回复。
 * 固定话术只保留在模型失败时的极短兜底（fallbackUtilityReply）。
 */
export type TurnHintKind =
  | 'greeting'
  | 'thanks'
  | 'farewell'
  | 'ack'
  | 'identity'
  | 'capabilities'
  | 'voice_capability'
  | 'scoring'
  | 'free_talk_help'
  | 'study_method'
  | 'discourage'
  | 'cheer'
  | 'correction'
  | 'ambiguous'
  | 'menu';

const HINT_TEXT: Record<TurnHintKind, string> = {
  greeting: '这是打招呼/开场。自然接一句就好，不用介绍功能，也不要每次都问“想聊什么”。',
  thanks: '这是致谢。一句接住即可，不要展开说教。',
  farewell: '这是告别/结束。自然收尾，不要再安排练习，也不要追问。',
  ack: '这是确认/应答。一句接住即可，除非上文正在练习，否则不要主动展开。',
  identity: '学生在问你是谁。用自己的名字和性格自然回答，不要背功能清单。',
  capabilities:
    '学生在问你能做什么。挑当下最相关的两三点，用自己的话说；不要念菜单，也不要把全部能力列一遍。',
  voice_capability:
    '学生在问能不能发语音。直接说可以，发语音会自动转成文字；读课文还能给参考评分。不要说自己收不了语音。',
  scoring:
    '学生在问口语评分。可以说明 100 分制的构成（流利 30、发音 20、连读 20、语调 15、重音 15），并说明这是基于转写的参考评分。',
  free_talk_help:
    '学生在问 Free Talk。用一句话说明这是自由表达练习，可以直接邀请他发一段英语；不要长篇解释流程。',
  study_method:
    '学生在问练习方法。给 1—2 个具体、今天就能做的动作，结合他的水平；不要背长计划，也不要一次给四条。',
  discourage: '学生在求鼓励或说累。先接住情绪，不要立刻转成教学、讲道理或布置任务。',
  cheer: '学生在给你打气或说“加油”。一句自然接住就好，不要转成教学，也不要反过来布置练习。',
  correction: '学生要改错/点评表达。按纠错三件套：引用原句片段 → 给改法 → 说明原因，最多 3 处。',
  ambiguous:
    '学生只说了“什么意思/怎么读/给个例句”，但没给具体词或句子。先看上文有没有目标；没有就用一句自然的话问清是哪个词、哪一句。不要在没目标时硬编。',
  menu: '学生可能在找功能入口。用一两句话给最相关的入口，不要发整张菜单，也不要让他“发对应指令”。',
};

function compactText(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[\s，。！？、,.!?]/gu, '');
}

function isAmbiguousLearningRequest(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  return [
    /^(?:这个|那个)?(?:单词|词|表达|短语|句子)?(?:是)?什么意思[？?]?$/u,
    /^(?:这个|那个)?(?:单词|词)?(?:怎么|如何)读[？?]?$/u,
    /^(?:音标是什么|重音在哪(?:里)?)[？?]?$/u,
    /^(?:怎么|如何)造句[？?]?$/u,
    /^(?:再)?(?:给|举|来)(?:我)?(?:一|两|几)?个(?:例句|例子)[吧。！!？?]?$/u,
    /^(?:what does it mean|how do you pronounce it|give me an example|use it in a sentence)[?.!]?$/iu,
  ].some((pattern) => pattern.test(normalized));
}

export function detectTurnKinds(
  text: string,
  _options: { hasHistory?: boolean } = {},
): TurnHintKind[] {
  const kinds: TurnHintKind[] = [];
  const compact = compactText(text);
  const normalized = text.trim();

  if (
    [
      '你好',
      '你好呀',
      '您好',
      '哈喽',
      '嗨',
      'hello',
      'hi',
      'hey',
      '在吗',
      '机器人在吗',
      '早上好',
      '上午好',
      '中午好',
      '下午好',
      '晚上好',
      '你好吗',
      '最近怎么样',
      'howareyou',
      'howareyoudoing',
    ].includes(compact)
  ) {
    kinds.push('greeting');
  }

  if (['谢谢', '多谢', 'thankyou', 'thanks'].includes(compact)) kinds.push('thanks');

  if (['再见', '拜拜', 'bye', 'goodbye', '晚安', 'goodnight'].includes(compact)) {
    kinds.push('farewell');
  }

  if (['好的', '好', '收到', '明白了', '知道了', 'ok', 'okay', '嗯', '嗯嗯'].includes(compact)) {
    kinds.push('ack');
  }

  if (['你是谁', '你叫什么', '机器人是谁'].includes(compact)) kinds.push('identity');

  if (
    /你可以干什么|你有什么功能|你能做什么|会什么功能|能干什么|有哪些功能|你会什么/iu.test(
      normalized,
    )
  ) {
    kinds.push('capabilities');
  }

  if (
    /^(?:不能|可以|支持|能|会)?(?:发|用)?语音(?:吗|嘛|聊天|对话)?[？?！!]?$|语音(?:消息|功能).*(?:吗|嘛)/iu.test(
      normalized,
    )
  ) {
    kinds.push('voice_capability');
  }

  if (/评分标准|怎么打分|详细打分|打分细则|评分细则|口语考核/iu.test(normalized)) {
    kinds.push('scoring');
  }

  if (
    /(?:什么是|啥是|是什么意思|怎么练|怎么做|如何练|如何做|怎么开始|如何开始)\s*(?:free\s*talk|口语练习|自由表达)/iu.test(
      normalized,
    ) ||
    /^(?:我想要|我要|想|要)?(?:练|做)?(?:free\s*talk|口语练习|自由表达)[吗？?]?$/iu.test(normalized)
  ) {
    kinds.push('free_talk_help');
  }

  if (
    /怎么练英语|如何学英语|怎么学英语|如何提高英语|怎么提高英语|提高口语|练口语|英语怎么学/iu.test(
      normalized,
    ) ||
    /基础(?:太|很|比较)?(?:差|弱|薄弱)|跟不上|没(?:有)?进步|没时间|坚持不下去/iu.test(normalized)
  ) {
    kinds.push('study_method');
  }

  if (/夸夸我|你真棒|求夸|我需要鼓励|我好累|好累|累了|不想学|坚持不住/u.test(normalized)) {
    kinds.push('discourage');
  }

  if (/^(?:一起)?加油[！!。.～~]*$|^fighting[！!。.～~]*$/iu.test(normalized)) {
    kinds.push('cheer');
  }

  if (needsCorrectionContract(normalized)) kinds.push('correction');

  if (isAmbiguousLearningRequest(normalized)) kinds.push('ambiguous');

  if (['菜单', '帮助', '功能', '功能列表', 'help', 'menu'].includes(compact)) kinds.push('menu');

  return kinds;
}

export function turnHintsFor(kinds: TurnHintKind[]): string[] {
  return kinds.map((kind) => HINT_TEXT[kind]);
}

export function detectTurnHints(text: string, options: { hasHistory?: boolean } = {}): string[] {
  return turnHintsFor(detectTurnKinds(text, options));
}

/** 这些回合不需要课程资料也应该由模型自然回应，而不是走“资料不足”转人工。 */
export function isConversationalTurn(kinds: TurnHintKind[]): boolean {
  return kinds.length > 0;
}

/**
 * 仅在模型失败或返回空内容时使用。故意保持极短，不包含任何功能清单，
 * 避免又变成“无论问什么都回同一段话”。
 */
export function fallbackUtilityReply(text: string): string | undefined {
  const compact = compactText(text);
  if (['你好', '你好呀', '您好', '哈喽', '嗨', 'hello', 'hi', 'hey', '在吗'].includes(compact)) {
    return '在呢。';
  }
  if (['谢谢', '多谢', 'thankyou', 'thanks'].includes(compact)) return '不客气。';
  if (['再见', '拜拜', 'bye', 'goodbye', '晚安', 'goodnight'].includes(compact)) return '回见。';
  if (['好的', '好', '收到', '明白了', '知道了', 'ok', 'okay', '嗯', '嗯嗯'].includes(compact)) {
    return '好。';
  }
  return undefined;
}

const GROUP_GREETING_WITHOUT_AT = new Set([
  '你好',
  '你好啊',
  '您好',
  '哈喽',
  '嗯',
  'hello',
  'hi',
  'hey',
  '在吗',
  '机器人在吗',
  '早上好',
  '上午好',
  '中午好',
  '下午好',
  '晚上好',
  '你好呀',
  '最近怎么样',
  'howareyou',
  'howareyoudoing',
  '谢谢',
  '多谢',
  'thankyou',
  'thanks',
  '再见',
  '拜拜',
  'bye',
  'goodbye',
  '晚安',
  'goodnight',
  '好的',
  '好',
  '收到',
  '明白了',
  '知道了',
  'ok',
  'okay',
  '嗯嗯',
  '加油',
  '一起加油',
  '你真聪明',
  '你真厉害',
  '机器人真聪明',
  '夸夸你',
  '你是谁',
  '你叫什么',
  '机器人是谁',
  '菜单',
  '帮助',
  '功能',
  '功能列表',
  'help',
  'menu',
]);

/** 判断一条没有 @ 机器人的群消息是否属于“打招呼/社交”类，可用于免 @ 回复模式。 */
export function isGroupGreetingWithoutAt(text: string): boolean {
  return GROUP_GREETING_WITHOUT_AT.has(compactText(text));
}

/** 保留给需要判断“这句话是不是只打了个招呼”的调用方。 */
export function isGreetingOnly(text: string): boolean {
  const compact = compactText(text);
  return ['你好', '你好呀', '您好', '哈喽', '嗨', 'hello', 'hi', 'hey', '在吗'].includes(compact);
}
