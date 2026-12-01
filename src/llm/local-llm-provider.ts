import type { KnowledgeChunk } from '../knowledge/types.js';
import type { LlmInput, LlmOutput, LlmProvider } from './llm-provider.js';

type LearningIntent =
  | 'definition'
  | 'pronunciation'
  | 'stress'
  | 'word-family'
  | 'example'
  | 'expression'
  | 'reason'
  | 'free-talk'
  | 'homework'
  | 'grammar'
  | 'translation'
  | 'course-text'
  | 'summary'
  | 'review'
  | 'study-support'
  | 'unknown';

interface LocalAnswer {
  text: string;
  needsHumanHandoff?: boolean;
  handoffReason?: 'knowledge_not_found' | 'formal_teaching_judgement';
}

const markdownDecoration = /^(?:#{1,6}\s+)|\*\*/gu;

function cleanLine(line: string): string {
  return line.replace(markdownDecoration, '').trim();
}

function cleanValue(value: string): string {
  return value
    .trim()
    .replace(/^\*\*|\*\*$/gu, '')
    .trim();
}

function withoutTrailingPeriod(value: string): string {
  return value.replace(/[.。]+$/u, '').trim();
}

type SmallTalkKind =
  | 'greeting'
  | 'thanks'
  | 'farewell'
  | 'ack'
  | 'identity'
  | 'capabilities'
  | 'scoring'
  | 'free-talk-help'
  | 'discourage'
  | 'cheer'
  | 'ambiguous';

function detectSmallTalk(question: string): SmallTalkKind | undefined {
  const q = question.trim();
  const compact = q.toLowerCase().replace(/[\s，。！？、,.!?]/gu, '');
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
      '早上好',
      '上午好',
      '中午好',
      '下午好',
      '晚上好',
    ].includes(compact)
  ) {
    return 'greeting';
  }
  if (['谢谢', '多谢', 'thankyou', 'thanks'].includes(compact)) return 'thanks';
  if (['再见', '拜拜', 'bye', 'goodbye', '晚安', 'goodnight'].includes(compact)) return 'farewell';
  if (['好的', '好', '收到', '明白了', '知道了', 'ok', 'okay', '嗯', '嗯嗯'].includes(compact)) {
    return 'ack';
  }
  if (/你是谁|你叫什么|机器人是谁/u.test(q)) return 'identity';
  if (/你可以干什么|你有什么功能|你能做什么|会什么功能|能干什么|有哪些功能|你会什么/u.test(q)) {
    return 'capabilities';
  }
  if (/评分标准|怎么打分|打分细则|评分细则|口语考核/u.test(q)) return 'scoring';
  if (/(?:什么是|啥是|怎么练|如何练|怎么开始).{0,6}(?:free\s*talk|自由表达|口语练习)/iu.test(q)) {
    return 'free-talk-help';
  }
  if (/夸夸我|求夸|我好累|好累|累了|不想学|坚持不住|求鼓励/u.test(q)) return 'discourage';
  if (/^(?:加油|一起加油)[！!。.]*$/u.test(q)) return 'cheer';
  if (
    /^(?:这个|那个)?(?:单词|词|表达|短语|句子)?(?:是)?什么意思[？?]?$/u.test(q) ||
    /^(?:这个|那个)?(?:单词|词)?(?:怎么|如何)读[？?]?$/u.test(q)
  ) {
    return 'ambiguous';
  }
  return undefined;
}

function smallTalkAnswer(kind: SmallTalkKind, input: LlmInput): string {
  switch (kind) {
    case 'greeting': {
      const variants = ['在呢。', '来了。', '嗯，在。'];
      return variants[input.conversationHistory.length % variants.length] ?? '在呢。';
    }
    case 'thanks':
      return '不客气。';
    case 'farewell':
      return input.conversationHistory.length > 0 ? '行，回头聊。' : '回见。';
    case 'ack':
      return '好。';
    case 'identity':
      return '我叫Echo。平时爱接梗，正事也不掉链子。';
    case 'capabilities':
      return '陪你聊、查单词、讲课文、练口语都行。你现在想弄哪个？';
    case 'scoring':
      return '口语评分是 100 分制：流利 30、发音 20、连读 20、语调 15、重音 15。分数是拿转写和课程原文对照出来的参考分，不是声学评测。';
    case 'free-talk-help':
      return 'Free Talk 就是随便说一段英语，我帮你看语法、用词和表达；文字或语音都行。';
    case 'discourage':
      return '先歇会儿吧，别硬撑。想说的时候再练，我这边不着急。';
    case 'cheer':
      return '一起加油。';
    case 'ambiguous':
      return '你想问哪个词？把它发给我，我帮你看。';
  }
}

function detectIntent(question: string): LearningIntent {
  const normalized = question.toLowerCase();
  if (/作业|homework|assignment/iu.test(normalized)) return 'homework';
  if (/free\s*talk|口语(?:题|练习)|话题|prompt/iu.test(normalized)) return 'free-talk';
  if (
    /帮我改|帮我检查|修改这|批改|润色|自然(?:吗|度)|对不对|有没有错|correct (?:this|my)|check my|sound natural/iu.test(
      normalized,
    )
  ) {
    return 'review';
  }
  if (
    /英语怎么学|怎么学英语|如何学英语|提高英语|提升英语|提高口语|提升口语|怎么练|如何练|练习方法|练习步骤|精听|滚雪球|影子跟读|长句.{0,10}(?:练|拆|读)|不知道怎么学|不会学|基础(?:很|太)?(?:差|弱|薄弱)|零基础|跟不上|学不会|进步不明显|没有进步|没进步|没效果|期末(?:周)?|考试(?:很)?忙|没时间|时间不够|坚持不下去|不想练|想放弃|总是拖延|拖延怎么办|不敢开口|害怕说错|口语紧张|没有自信|记不住|背不下来|忘得快|数据不达标|没有打卡|忘记打卡|app练习|环境影响|宿舍太吵|无法专注|不专注|注意力|how can i improve my english|how (?:should|can) i (?:study|practice)(?: english)?|struggle to (?:study|practice)|keep procrastinating/iu.test(
      normalized,
    )
  ) {
    return 'study-support';
  }
  if (/课文|原文|第.{0,5}段|paragraph|course\s*text|passage/iu.test(normalized)) {
    return 'course-text';
  }
  if (/翻译|译成|中文怎么说|英文怎么说|用英语怎么说|translate/iu.test(normalized)) {
    return 'translation';
  }
  if (/\bput(?:ting)?\b.{0,20}\boff\b|短语|表达|phrase|expression/iu.test(normalized)) {
    return 'expression';
  }
  if (
    /区别|不同|词性|动词形式|名词形式|difference|word\s*family|verb|noun|\bvs\.?\b/iu.test(
      normalized,
    )
  ) {
    return 'word-family';
  }
  if (/重音|stress/iu.test(normalized)) return 'stress';
  if (/怎么读|发音|音标|pronounc/iu.test(normalized)) return 'pronunciation';
  if (
    /语法|句型|语句结构|时态|语态|一般过去|现在完成|过去完成|现在进行|将来时|被动|虚拟语气|从句|冠词|介词|grammar|tense|passive|conditional|relative\s+clause|article|preposition|sentence\s+pattern/iu.test(
      normalized,
    )
  ) {
    return 'grammar';
  }
  if (
    /造句|例句|举例|怎么用|如何使用|有哪些用法|example|how (?:do|can) i use|use .+ in (?:a )?sentence/iu.test(
      normalized,
    )
  ) {
    return 'example';
  }
  if (/为什么|原因|why/iu.test(normalized)) return 'reason';
  if (
    /讲了什么|讲啥|主要内容|总结|概括|summary|what is this lesson about|tell me about/iu.test(
      normalized,
    )
  ) {
    return 'summary';
  }
  if (
    /是什么意思|是什么|指什么|啥意思|意思|释义|定义|中文意思|what is|explain|mean|meaning|definition/iu.test(
      normalized,
    )
  ) {
    return 'definition';
  }
  return 'unknown';
}

function fieldValue(chunks: KnowledgeChunk[], labels: string[]): string | undefined {
  const normalizedLabels = labels.map((label) => label.toLowerCase());
  for (const chunk of chunks) {
    for (const rawLine of chunk.content.split(/\r?\n/u)) {
      const line = cleanLine(rawLine);
      const separatorIndex = line.search(/[:：]/u);
      if (separatorIndex < 1) continue;
      const label = line.slice(0, separatorIndex).trim().toLowerCase();
      if (!normalizedLabels.includes(label)) continue;
      const value = cleanValue(line.slice(separatorIndex + 1));
      if (value) return value;
    }
  }
  return undefined;
}

function partOfSpeechInChinese(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const normalized = value.toLowerCase().replace(/[.。]$/u, '');
  const names: Record<string, string> = {
    noun: '名词',
    verb: '动词',
    adjective: '形容词',
    adverb: '副词',
    phrase: '短语',
  };
  return names[normalized] ?? value;
}

function lessonReference(chunks: KnowledgeChunk[]): string {
  const first = chunks[0];
  return first ? `${first.metadata.level}「${first.metadata.lesson}」` : '课程资料';
}

function lessonName(chunks: KnowledgeChunk[]): string {
  return chunks[0]?.metadata.lesson ?? '这个词';
}

function contextForTopic(input: LlmInput): string {
  const previousQuestion = input.conversationHistory.at(-1)?.userText ?? '';
  return `${previousQuestion}\n${input.studentQuestion}`.toLowerCase();
}

function hasKnownTopic(input: LlmInput): boolean {
  const context = contextForTopic(input);
  return input.knowledgeChunks.some((chunk) => {
    if (context.includes(chunk.metadata.lesson.toLowerCase())) return true;
    return chunk.metadata.tags.some((tag) => {
      const normalizedTag = tag.trim().toLowerCase();
      return (
        normalizedTag.length >= 2 &&
        !/^m\d+$/iu.test(normalizedTag) &&
        context.includes(normalizedTag)
      );
    });
  });
}

function definitionAnswer(input: LlmInput): LocalAnswer {
  if (!hasKnownTopic(input)) return { text: '', needsHumanHandoff: true };
  const chunks = input.knowledgeChunks;
  const chineseMeaning = fieldValue(chunks, ['Chinese meaning', '中文释义', '中文意思']);
  const englishDefinition = fieldValue(chunks, ['English definition', 'Definition']);
  const chineseExplanation = fieldValue(chunks, ['Chinese explanation', '中文说明']);
  const partOfSpeech = partOfSpeechInChinese(fieldValue(chunks, ['Part of speech', '词性']));
  if (!chineseMeaning && !englishDefinition) return { text: '', needsHumanHandoff: true };

  const firstLine = `${lessonName(chunks)}${partOfSpeech ? `（${partOfSpeech}）` : ''}${chineseMeaning ? `，中文意思是${chineseMeaning}` : ''}`;
  return {
    text: `${firstLine}${chineseExplanation ? `\n简单说：${chineseExplanation}` : ''}${englishDefinition ? `\n英文释义：${englishDefinition}` : ''}`,
  };
}

function pronunciationAnswer(chunks: KnowledgeChunk[]): LocalAnswer {
  const pronunciation = fieldValue(chunks, ['American pronunciation', 'Pronunciation', '美式音标']);
  const stress = fieldValue(chunks, ['Main stress', 'Stress', '重音']);
  if (!pronunciation) return { text: '', needsHumanHandoff: true };
  return {
    text: `${lessonName(chunks)} 的美式音标是 ${withoutTrailingPeriod(pronunciation)}。${stress ? `\n重音在 ${withoutTrailingPeriod(stress)}。` : ''}`,
  };
}

function stressAnswer(chunks: KnowledgeChunk[]): LocalAnswer {
  const stress = fieldValue(chunks, ['Main stress', 'Stress', '重音']);
  const pronunciation = fieldValue(chunks, ['American pronunciation', 'Pronunciation', '美式音标']);
  if (!stress) return { text: '', needsHumanHandoff: true };
  return {
    text: `${lessonName(chunks)} 的重音在 ${withoutTrailingPeriod(stress)}。${pronunciation ? `\n完整美式音标：${withoutTrailingPeriod(pronunciation)}` : ''}`,
  };
}

function wordFamilyAnswer(chunks: KnowledgeChunk[]): LocalAnswer {
  const relatedVerb = fieldValue(chunks, ['Related verb', '相关动词']);
  const relatedVerbMeaning = fieldValue(chunks, ['Related verb meaning', '相关动词意思']);
  const partOfSpeech = partOfSpeechInChinese(fieldValue(chunks, ['Part of speech', '词性']));
  const chineseMeaning = fieldValue(chunks, ['Chinese meaning', '中文释义', '中文意思']);
  if (!relatedVerb) return { text: '', needsHumanHandoff: true };
  const normalizedMeaning = chineseMeaning ? withoutTrailingPeriod(chineseMeaning) : undefined;
  const normalizedRelatedMeaning = relatedVerbMeaning
    ? withoutTrailingPeriod(relatedVerbMeaning)
    : undefined;
  return {
    text: `${lessonName(chunks)}${partOfSpeech ? ` 是${partOfSpeech}` : ''}${normalizedMeaning ? `，表示${normalizedMeaning}` : ''}。\n${withoutTrailingPeriod(relatedVerb)} 是相关动词${normalizedRelatedMeaning ? `，表示${normalizedRelatedMeaning}` : ''}。`,
  };
}

function exampleAnswer(chunks: KnowledgeChunk[]): LocalAnswer {
  const example = fieldValue(chunks, ['English example', 'Example', '例句']);
  const translation = fieldValue(chunks, ['Chinese translation', '中文翻译']);
  const usage = fieldValue(chunks, ['Usage', '用法']);
  if (!example) return { text: '', needsHumanHandoff: true };
  return {
    text: `例句：${example}${translation ? `\n中文：${translation}` : ''}${usage ? `\n用法：${usage}` : ''}`,
  };
}

function expressionAnswer(chunks: KnowledgeChunk[]): LocalAnswer {
  const expression = fieldValue(chunks, ['Expression', '表达', '短语']);
  const meaning = fieldValue(chunks, ['Meaning', '中文意思']);
  const courseExpression = fieldValue(chunks, ['Course expression', '课程表达']);
  if (!expression || !meaning) return { text: '', needsHumanHandoff: true };
  return {
    text: `${withoutTrailingPeriod(expression)}：${meaning}${courseExpression ? `\n课程中的表达：${courseExpression}` : ''}`,
  };
}

function reasonAnswer(chunks: KnowledgeChunk[]): LocalAnswer {
  const explanation = fieldValue(chunks, ['Chinese explanation', '中文说明', '原因']);
  const definition = fieldValue(chunks, ['English definition', 'Definition']);
  if (!explanation && !definition) return { text: '', needsHumanHandoff: true };
  return {
    text: explanation ?? definition!,
  };
}

function freeTalkAnswer(chunks: KnowledgeChunk[]): LocalAnswer {
  const prompt = fieldValue(chunks, ['Prompt', 'Free Talk prompt', '口语题目']);
  if (!prompt) return { text: '', needsHumanHandoff: true };
  return {
    text: `Free Talk 题目：${prompt}\n可以按照题目中的要求依次展开，每一点说 1～2 句。`,
  };
}

function homeworkAnswer(chunks: KnowledgeChunk[]): LocalAnswer {
  const homework = fieldValue(chunks, ['Homework', 'Assignment', '作业', '作业要求']);
  if (!homework) return { text: '', needsHumanHandoff: true };
  return { text: `根据 ${lessonReference(chunks)}，作业要求：${homework}` };
}

function grammarAnswer(chunks: KnowledgeChunk[]): LocalAnswer {
  const rule = fieldValue(chunks, ['Grammar rule', 'Rule', '语法规则']);
  const pattern = fieldValue(chunks, ['Pattern', 'Structure', 'Sentence pattern', '句型', '结构']);
  const example = fieldValue(chunks, ['Grammar example', 'English example', '语法例句']);
  const translation = fieldValue(chunks, ['Chinese translation', '中文翻译']);
  if (!rule && !pattern) return { text: '', needsHumanHandoff: true };
  return {
    text: `根据 ${lessonReference(chunks)}：${rule ?? ''}${pattern ? `\n结构：${pattern}` : ''}${example ? `\n例句：${example}` : ''}${translation ? `\n中文：${translation}` : ''}`,
  };
}

function translationAnswer(input: LlmInput): LocalAnswer {
  const chunks = input.knowledgeChunks;
  const question = input.studentQuestion.toLowerCase();
  const chineseMeaning = fieldValue(chunks, ['Chinese meaning', '中文释义', '中文意思']);
  const englishExample = fieldValue(chunks, ['English example', 'English text', 'Source text']);
  const chineseTranslation = fieldValue(chunks, ['Chinese translation', 'Translation', '中文翻译']);
  if (/英文怎么说|用英语怎么说|译成英语|translate.+(?:english|into english)/iu.test(question)) {
    return { text: `根据 ${lessonReference(chunks)}，对应英语可以说：${lessonName(chunks)}。` };
  }
  if (/中文|汉语|译成中文|translate.+(?:chinese|into chinese)/iu.test(question)) {
    if (chineseMeaning) {
      return { text: `${lessonName(chunks)} 的中文意思是${chineseMeaning}` };
    }
    if (chineseTranslation) {
      return {
        text: `${englishExample ? `课程原句：${englishExample}\n` : ''}中文翻译：${chineseTranslation}`,
      };
    }
  }
  if (englishExample && chineseTranslation) {
    return { text: `课程原句：${englishExample}\n中文翻译：${chineseTranslation}` };
  }
  return { text: '', needsHumanHandoff: true };
}

function sectionBody(chunks: KnowledgeChunk[], heading: RegExp): string | undefined {
  for (const chunk of chunks) {
    const lines = chunk.content.split(/\r?\n/u);
    const headingIndex = lines.findIndex((line) => /^#{1,6}\s+/u.test(line) && heading.test(line));
    if (headingIndex < 0) continue;
    const body = lines
      .slice(headingIndex + 1)
      .filter((line) => !/^#{1,6}\s+/u.test(line))
      .join('\n')
      .trim();
    if (body) return body;
  }
  return undefined;
}

function courseTextAnswer(chunks: KnowledgeChunk[]): LocalAnswer {
  const courseText =
    fieldValue(chunks, ['Course text', 'Text', '课文正文', '原文']) ??
    sectionBody(chunks, /course\s*text|课程正文|课文|原文/iu);
  if (!courseText) return { text: '', needsHumanHandoff: true };
  const source = chunks.find((chunk) => chunk.content.includes(courseText)) ?? chunks[0];
  const section = source?.metadata.section ? `，资料段落 ${source.metadata.section}` : '';
  return { text: `根据 ${lessonReference(chunks)}${section}：\n${courseText}` };
}

function summaryAnswer(chunks: KnowledgeChunk[]): LocalAnswer {
  const chineseMeaning = fieldValue(chunks, ['Chinese meaning', '中文释义', '中文意思']);
  const explanation = fieldValue(chunks, ['Chinese explanation', '中文说明']);
  const expression = fieldValue(chunks, ['Expression', '表达']);
  const prompt = fieldValue(chunks, ['Prompt', 'Free Talk prompt']);
  const points = [
    chineseMeaning ? `核心词：${lessonName(chunks)}，意思是${chineseMeaning}` : undefined,
    explanation ? `内容：${explanation}` : undefined,
    expression ? `重点表达：${expression}` : undefined,
    prompt ? `口语练习：${prompt}` : undefined,
  ].filter((point): point is string => Boolean(point));
  if (points.length === 0) return { text: '', needsHumanHandoff: true };
  return { text: `${lessonReference(chunks)}主要包括：\n${points.slice(0, 3).join('\n')}` };
}

function studySupportAnswer(chunks: KnowledgeChunk[]): LocalAnswer {
  const supportChunks = chunks
    .filter((chunk) => chunk.metadata.type === 'student_support')
    .sort((left, right) => {
      if (left.metadata.audience !== right.metadata.audience) {
        return left.metadata.audience === 'student' ? -1 : 1;
      }
      return right.metadata.priority - left.metadata.priority;
    });
  if (supportChunks.length === 0) return { text: '', needsHumanHandoff: true };

  const recommended = fieldValue(supportChunks, ['推荐回复', '回应建议']);
  const steps = fieldValue(supportChunks, ['建议步骤', '可执行步骤']);
  const boundary = fieldValue(supportChunks, ['边界提醒']);
  if (!recommended && !steps) return { text: '', needsHumanHandoff: true };

  return {
    text: `${recommended ?? '可以先把问题缩小，从一个容易完成的动作开始。'}${steps ? `\n你可以这样做：${steps}` : ''}${boundary ? `\n提醒：${boundary}` : ''}`,
  };
}

export function buildLocalGroundedAnswer(input: LlmInput): LocalAnswer {
  const smallTalk = detectSmallTalk(input.studentQuestion);
  if (smallTalk) return { text: smallTalkAnswer(smallTalk, input) };

  const chunks = input.knowledgeChunks;
  const intent = detectIntent(input.studentQuestion);
  if (chunks.length === 0 || !input.hasHighRelevance) {
    return { text: '', needsHumanHandoff: true };
  }

  switch (intent) {
    case 'definition':
      return definitionAnswer(input);
    case 'pronunciation':
      return pronunciationAnswer(chunks);
    case 'stress':
      return stressAnswer(chunks);
    case 'word-family':
      return wordFamilyAnswer(chunks);
    case 'example':
      return exampleAnswer(chunks);
    case 'expression':
      return expressionAnswer(chunks);
    case 'reason':
      return reasonAnswer(chunks);
    case 'free-talk':
      return freeTalkAnswer(chunks);
    case 'homework':
      return homeworkAnswer(chunks);
    case 'grammar':
      return grammarAnswer(chunks);
    case 'translation':
      return translationAnswer(input);
    case 'course-text':
      return courseTextAnswer(chunks);
    case 'summary':
      return summaryAnswer(chunks);
    case 'review':
      return {
        text: '',
        needsHumanHandoff: true,
        handoffReason: 'formal_teaching_judgement',
      };
    case 'study-support':
      return studySupportAnswer(chunks);
    case 'unknown':
      return { text: '', needsHumanHandoff: true };
  }
}

export class LocalLlmProvider implements LlmProvider {
  public callCount = 0;
  public readonly inputs: LlmInput[] = [];

  public async generateReply(input: LlmInput): Promise<LlmOutput> {
    this.callCount += 1;
    this.inputs.push(input);
    const answer = buildLocalGroundedAnswer(input);
    return {
      text: answer.text,
      provider: 'local',
      model: 'grounded-local-assistant-v1',
      needsHumanHandoff: answer.needsHumanHandoff,
      handoffReason: answer.handoffReason,
    };
  }
}
