import type { KnowledgeChunk } from './types.js';

export interface LessonAliasMatch {
  level: string;
  lesson: string;
  alias: string;
}

const GENERIC_ALIAS_WORDS = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'of',
  'to',
  'in',
  'on',
  'for',
  'with',
  'at',
  'by',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'am',
  'i',
  'you',
  'your',
  'yours',
  'we',
  'our',
  'ours',
  'they',
  'their',
  'theirs',
  'he',
  'his',
  'she',
  'her',
  'hers',
  'it',
  'its',
  'me',
  'my',
  'mine',
  'us',
  'them',
  'this',
  'that',
  'these',
  'those',
  'not',
  'but',
  'as',
  'up',
  'down',
  'from',
  'do',
  'does',
  'did',
  'doing',
  'done',
  'have',
  'has',
  'had',
  'having',
  'will',
  'would',
  'can',
  'could',
  'should',
  'may',
  'might',
  'must',
  'shall',
  'about',
  'into',
  'over',
  'under',
  'again',
  'then',
  'than',
  'so',
  'no',
  'yes',
  'if',
  'who',
  'whom',
  'whose',
  'which',
  'what',
  'when',
  'where',
  'why',
  'how',
  'all',
  'any',
  'both',
  'each',
  'few',
  'more',
  'most',
  'other',
  'some',
  'such',
  'only',
  'own',
  'same',
  'too',
  'very',
  'just',
  'also',
  'get',
  'got',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'm1',
  'm2',
  'm3',
  'm4',
  'm5',
  '标准课堂',
  '标准课堂Markdown',
  '课堂讲法',
  '文本课',
  '文本',
  '课件',
  'Markdown',
  'md',
  '课',
  '课程',
  '助教',
  '老师',
  '班',
  '08班',
  '28班',
]);

const MANUAL_TOPIC_ALIASES: Record<string, Array<{ level: string; lesson: string }>> = {
  毕业舞会视频: [{ level: 'M2', lesson: 'The one with the prom Video' }],
  兄妹冲突: [{ level: 'M2', lesson: 'Sibling conflict' }],
  装饰: [{ level: 'M2', lesson: 'Decorating' }],
  室友问答比赛: [{ level: 'M2', lesson: 'Roommate Quiz Competition' }],
  代沟: [{ level: 'M2', lesson: '代沟（Generation Gap）' }],
  丢失的兔子: [{ level: 'M2', lesson: '丢失的兔子' }],
  庭院拍卖: [{ level: 'M2', lesson: 'A yard sale' }],
  复合: [{ level: 'M2', lesson: 'Getting back together' }],
  新娘送礼会: [{ level: 'M2', lesson: 'wedding shower' }],
  简历: [{ level: 'M2', lesson: 'Resume' }],
  女性在家庭中的地位: [{ level: 'M2', lesson: 'Women‘s social status within the family' }],
  福利: [{ level: 'M2', lesson: 'Benefit' }],
  宿舍规则: [{ level: 'M2', lesson: 'Dormitory Rules' }],
  上班第一天: [{ level: 'M2', lesson: 'First day at work' }],
  特朗普: [{ level: 'M4', lesson: '第19课' }],
  伦敦烟雾: [{ level: 'M4', lesson: '第1课' }],
  伦敦雾: [{ level: 'M4', lesson: '第1课' }],
  加冕: [{ level: 'M4', lesson: '第2课' }],
  王室与家庭: [{ level: 'M4', lesson: '第3课' }],
  皇室还是家庭: [{ level: 'M4', lesson: '第3课' }],
  皇家还是家庭: [{ level: 'M4', lesson: '第3课' }],
  凯特和威廉: [{ level: 'M4', lesson: '第4课' }],
  威廉和凯特: [{ level: 'M4', lesson: '第4课' }],
  女议员: [{ level: 'M4', lesson: '第6课' }],
  女议员遭枪击: [{ level: 'M4', lesson: '第6课' }],
  本拉登: [{ level: 'M4', lesson: '第7课' }],
  '本·拉登': [{ level: 'M4', lesson: '第7课' }],
  停电: [{ level: 'M4', lesson: '第8课' }],
  电梯: [{ level: 'M4', lesson: '第10课' }],
  电梯手术: [{ level: 'M4', lesson: '第10课' }],
  生死抉择: [{ level: 'M4', lesson: '第11课' }],
  黑色代码: [{ level: 'M4', lesson: '第12课' }],
  复仇: [{ level: 'M4', lesson: '第14课' }],
  投资策略: [{ level: 'M4', lesson: '第15课' }],
  自信: [{ level: 'M4', lesson: '第16课' }],
  信心: [{ level: 'M4', lesson: '第16课' }],
  克林顿: [{ level: 'M4', lesson: '第17课' }],
  医生的压力: [{ level: 'M4', lesson: '第9课' }],
};

/**
 * 课程别名索引：把“交友”“新加坡”“特朗普”“London smog”等主题称呼
 * 统一映射到知识库里的标准课名（如 M1 第1课）。
 * 上课顺序可能随班级节奏调整，不依赖“第几课”称呼；
 * 只从文件名主题、文档一级标题和人工补充表提取，避免把“省读/音标”等通用学习词变成课程锚点。
 */
export class LessonAliasIndex {
  private readonly aliases = new Map<string, LessonAliasMatch[]>();
  private readonly knownLessons = new Set<string>();

  public constructor(chunks: KnowledgeChunk[]) {
    const seenLessons = new Set<string>();
    for (const chunk of chunks) {
      const { level, lesson, sourcePath } = chunk.metadata;
      const key = `${level}\u0000${lesson}`;
      if (seenLessons.has(key)) continue;
      seenLessons.add(key);
      this.knownLessons.add(key);
      for (const alias of chunk.metadata.aliases ?? []) this.addAlias(level, lesson, alias);

      const fileName = (sourcePath.split('/').pop() ?? '').replace(/\.md$/iu, '');
      for (const part of fileName.split(/[_\-\s]+/u)) {
        if (/^[\u4e00-\u9fff]{2,6}$/u.test(part) && !GENERIC_ALIAS_WORDS.has(part)) {
          this.addAlias(level, lesson, part);
        }
        if (
          /^[\p{Script=Latin}][\p{Script=Latin}0-9'’\s-]{1,40}$/u.test(part) &&
          part.length >= 2 &&
          !GENERIC_ALIAS_WORDS.has(part.toLowerCase())
        ) {
          this.addAlias(level, lesson, part);
        }
      }

      const headingTopic = chunk.content.match(/^#\s+.{0,40}[:：]\s*([^\n#]{2,20})$/mu)?.[1];
      if (headingTopic) {
        const cleaned = headingTopic.trim().replace(/\s+/gu, ' ').trim();
        if (cleaned && !GENERIC_ALIAS_WORDS.has(cleaned)) {
          this.addAlias(level, lesson, cleaned);
        }
      }
    }

    for (const [alias, lessons] of Object.entries(MANUAL_TOPIC_ALIASES)) {
      for (const target of lessons) {
        if (this.knownLessons.has(`${target.level}\u0000${target.lesson}`)) {
          this.addAlias(target.level, target.lesson, alias);
        }
      }
    }
  }

  private addAlias(level: string, lesson: string, alias: string): void {
    const cleaned = alias.trim();
    if (cleaned.length < 2) return;
    const normalized = cleaned.toLowerCase();
    if (GENERIC_ALIAS_WORDS.has(normalized)) return;
    const existing = this.aliases.get(normalized) ?? [];
    if (!existing.some((match) => match.level === level && match.lesson === lesson)) {
      existing.push({ level, lesson, alias: cleaned });
      this.aliases.set(normalized, existing);
    }
  }

  public findMatches(text: string, preferredLevel?: string): LessonAliasMatch[] {
    const matches: LessonAliasMatch[] = [];
    for (const [alias, lessons] of this.aliases) {
      if (aliasMatchesText(text, alias)) matches.push(...lessons);
    }
    const sorted = matches.sort((left, right) => right.alias.length - left.alias.length);
    if (!preferredLevel) return sorted;
    const preferred = sorted.filter((match) => match.level === preferredLevel);
    return preferred.length > 0 ? preferred : sorted;
  }

  public expandQuery(text: string, preferredLevel?: string): string {
    const canonical = new Set<string>();
    for (const match of this.findMatches(text, preferredLevel)) {
      canonical.add(`${match.level} ${match.lesson}`);
    }
    return canonical.size > 0 ? `${text} ${[...canonical].join(' ')}` : text;
  }
}

function aliasMatchesText(text: string, alias: string): boolean {
  const lowerText = text.toLowerCase();
  const normalized = alias.toLowerCase();
  if (/[\u4e00-\u9fff]/u.test(alias)) return lowerText.includes(normalized);
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'iu').test(lowerText);
}
