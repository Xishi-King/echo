import MiniSearch, { type SearchResult } from 'minisearch';

import type { KnowledgeChunk, KnowledgeLessonSummary, KnowledgeSearchResult } from './types.js';

interface SearchDocument {
  id: string;
  content: string;
  tags: string;
  lesson: string;
  level: string;
  section: string;
  type: string;
}

interface ScoredKnowledgeCandidate {
  chunk: KnowledgeChunk;
  rawSearchScore: number;
  searchRank: number;
  lessonMatch: number;
  textChunkMatch: number;
}

const englishStopWords = new Set([
  'a',
  'an',
  'and',
  'are',
  'can',
  'could',
  'do',
  'does',
  'for',
  'give',
  'how',
  'i',
  'is',
  'it',
  'my',
  'me',
  'mean',
  'of',
  'please',
  'some',
  'tell',
  'the',
  'this',
  'to',
  'what',
  'why',
  'with',
  'would',
  'your',
  'you',
]);
const chineseQuestionCharacters = new Set([
  '是',
  '什',
  '么',
  '意',
  '思',
  '的',
  '吗',
  '呢',
  '请',
  '问',
  '怎',
  '么',
  '如',
  '何',
  '帮',
  '我',
  '讲',
  '一',
  '下',
  '给',
  '告',
  '诉',
  '可',
  '以',
  '关',
  '于',
  '在',
  '哪',
  '个',
  '用',
]);

const genericLearningTerms = new Set([
  'answer',
  'assignment',
  'chinese',
  'class',
  'course',
  'definition',
  'difference',
  'english',
  'example',
  'explain',
  'expression',
  'free',
  'grammar',
  'homework',
  'help',
  'improve',
  'lesson',
  'meaning',
  'phrase',
  'pronounce',
  'pronunciation',
  'sentence',
  'speak',
  'speaking',
  'stress',
  'talk',
  'translate',
  'translation',
  'unit',
  'use',
  'vocabulary',
  'word',
  '中文',
  '作业',
  '处理',
  '例句',
  '发音',
  '句子',
  '意思',
  '表达',
  '翻译',
  '英语',
  '英文',
  '词汇',
  '课程',
  '课文',
  '原文',
  '单元',
  '第',
  '课',
  '语法',
  '重音',
  '音标',
]);

export function tokenizeKnowledgeText(text: string): string[] {
  const segments =
    text
      .normalize('NFKC')
      .toLowerCase()
      .match(
        /[\p{Script=Han}]+|[\p{Script=Latin}\p{Number}]+(?:['’-][\p{Script=Latin}\p{Number}]+)*/gu,
      ) ?? [];

  return segments.flatMap((segment) => {
    if (!/^\p{Script=Han}+$/u.test(segment)) return [segment];
    const characters = [...segment];
    const bigrams = characters
      .slice(0, -1)
      .map((character, index) => character + characters[index + 1]);
    return [...characters, ...bigrams];
  });
}

function searchTokens(query: string): string[] {
  return [...new Set(tokenizeKnowledgeText(query))].filter((token) => {
    if (/^\p{Script=Han}+$/u.test(token)) {
      return ![...token].some((character) => chineseQuestionCharacters.has(character));
    }
    return !englishStopWords.has(token);
  });
}

function distinctiveTokens(tokens: string[]): string[] {
  const filtered = tokens.filter((token) => {
    if (genericLearningTerms.has(token)) return false;
    if (/^[\p{Script=Latin}\p{Number}]$/u.test(token)) return false;
    if (/^\p{Script=Han}$/u.test(token)) return false;
    return true;
  });
  const hasChineseBigram = filtered.some(
    (token) => /^\p{Script=Han}+$/u.test(token) && [...token].length >= 2,
  );
  return hasChineseBigram ? filtered.filter((token) => !/^\p{Script=Han}$/u.test(token)) : filtered;
}

function intentExpansion(query: string): string[] {
  const normalized = query.toLowerCase();
  const expanded: string[] = [];
  const asksAboutExpression = /\bput(?:ting)?\b.{0,20}\boff\b|表达|短语|phrase|expression/iu.test(
    normalized,
  );
  if (/怎么读|发音|音标|pronounc/iu.test(normalized)) {
    expanded.push('pronunciation', '发音', '音标');
  }
  if (/重音|stress/iu.test(normalized)) expanded.push('stress', '重音');
  if (/区别|不同|词性|动词形式|名词形式|difference|word\s*family|verb|noun/iu.test(normalized)) {
    expanded.push('part', 'speech', 'noun', 'verb', 'related', '词性');
  }
  if (
    /造句|例句|举例|怎么用|如何使用|有哪些用法|example|sentence|how (?:do|can) i use/iu.test(
      normalized,
    )
  ) {
    expanded.push('example', '例句');
  }
  if (/free\s*talk|口语(?:题|练习)|话题|prompt/iu.test(normalized)) {
    expanded.push('free', 'talk', 'prompt', '口语');
  }
  if (/为什么|原因|why|reason/iu.test(normalized)) {
    expanded.push('reason', 'explanation', '原因', '说明');
  }
  if (/作业|homework|assignment/iu.test(normalized)) {
    expanded.push('homework', 'assignment', '作业');
  }
  if (
    /语法|句型|结构|时态|语态|grammar|tense|passive|conditional|pattern|rule/iu.test(normalized)
  ) {
    expanded.push('grammar', 'rule', 'pattern', 'structure', '语法', '规则', '句型');
  }
  if (/翻译|译成|中文怎么说|英文怎么说|translate|translation/iu.test(normalized)) {
    expanded.push('translation', 'translate', '中文翻译', '翻译');
  }
  if (/课文|原文|第.{0,5}段|paragraph|course\s*text|passage/iu.test(normalized)) {
    expanded.push('course', 'text', 'paragraph', 'passage', '课文', '原文');
  }
  if (
    !asksAboutExpression &&
    /是什么意思|是什么|指什么|啥意思|意思|释义|定义|用英语怎么说|英文怎么说|what is|explain|mean|meaning|definition/iu.test(
      normalized,
    )
  ) {
    expanded.push('meaning', 'definition', '释义');
  }
  if (asksAboutExpression) {
    expanded.push('expression', 'phrase', '表达');
  }
  return expanded;
}

interface UnitReferenceExpansion {
  aliases: string[];
  lessonNames: Set<string>;
}

function unitReferenceExpansion(query: string): UnitReferenceExpansion {
  const unitNumbers = new Set<number>();
  const lessonNames = new Set<string>();
  for (const match of query.matchAll(/\bunit\s*0*(\d{1,2})\b/giu)) {
    const value = Number(match[1]);
    if (value >= 1 && value <= 99) {
      unitNumbers.add(value);
      lessonNames.add(`第${value}课`);
    }
  }
  return {
    aliases: [
      ...[...unitNumbers].flatMap((value) => [`unit${value}`, `unit ${value}`]),
      ...lessonNames,
    ],
    lessonNames,
  };
}

function supportReferenceExpansion(query: string): string[] {
  if (
    /英语怎么学|怎么学英语|如何学英语|如何提高英语|怎么提高英语|提高英语|提升英语|提高口语|提升口语|how can i improve my english|how (?:should|can) i (?:study|practice) english/iu.test(
      query,
    )
  ) {
    return ['studyplan', 'englishimprovement'];
  }
  return [];
}

function chunkSequence(section: string): number {
  const match = section.match(/-chunk-(\d+)$/u);
  return match?.[1] ? Number(match[1]) : 1;
}

function requestedSentence(query: string): number | undefined {
  if (/首句|开头一句/u.test(query)) return 1;
  if (/最后一句/u.test(query)) return -1;
  const text = query.match(/第\s*([0-9零一二三四五六七八九十两]+)\s*句/u)?.[1];
  if (!text) return undefined;
  if (/^\d+$/u.test(text)) return Number(text);
  const digits: Record<string, number> = {
    零: 0,
    一: 1,
    二: 2,
    两: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
  };
  if (text.includes('十')) {
    const [tens, ones] = text.split('十');
    return (tens ? (digits[tens] ?? 0) : 1) * 10 + (ones ? (digits[ones] ?? 0) : 0);
  }
  return digits[text];
}

export class KnowledgeIndex {
  private readonly miniSearch: MiniSearch<SearchDocument>;
  private readonly chunks = new Map<string, KnowledgeChunk>();

  public constructor(private readonly minimumScore: number) {
    this.miniSearch = new MiniSearch<SearchDocument>({
      fields: ['content', 'tags', 'lesson', 'level', 'section', 'type'],
      storeFields: ['id'],
      tokenize: tokenizeKnowledgeText,
      processTerm: (term) => term.toLowerCase(),
      searchOptions: {
        boost: { tags: 3, lesson: 2.5, section: 1.5, type: 1.5, content: 1 },
        combineWith: 'OR',
        prefix: (term) => term.length >= 3,
        fuzzy: (term) => (/^[a-z0-9]/iu.test(term) && term.length >= 6 ? 0.15 : false),
      },
    });
  }

  public replaceAll(chunks: KnowledgeChunk[]): void {
    this.miniSearch.removeAll();
    this.chunks.clear();
    const documents = chunks.map((chunk) => {
      this.chunks.set(chunk.id, chunk);
      return {
        id: chunk.id,
        content: chunk.content,
        tags: chunk.metadata.tags.join(' '),
        lesson: chunk.metadata.lesson,
        level: chunk.metadata.level,
        section: chunk.metadata.section,
        type: chunk.metadata.type,
      };
    });
    if (documents.length > 0) this.miniSearch.addAll(documents);
  }

  private scoreResult(
    result: SearchResult,
    queryTokens: string[],
    knowledgePriority: number,
  ): number {
    const matchedQueryTerms = new Set(result.queryTerms.map((term) => term.toLowerCase()));
    const matched = queryTokens.filter((token) => matchedQueryTerms.has(token)).length;
    if (matched === 0) return 0;
    const coverage = queryTokens.length === 0 ? 0 : matched / queryTokens.length;
    const rawContribution = Math.min(0.25, result.score / 24);
    const lexicalScore = Math.min(1, coverage * 0.75 + rawContribution);
    const priorityMultiplier = 0.55 + Math.min(1, Math.max(0.1, knowledgePriority)) * 0.45;
    return Math.min(1, lexicalScore * priorityMultiplier);
  }

  public search(query: string, topK: number): KnowledgeSearchResult {
    // 新版逐句对话有明确编号：先精确选篇和选句，避免短标题（如“我的一天”）被通用词检索淹没。
    const numberedDialogue = this.findNumberedDialogue(query, topK);
    if (numberedDialogue) return numberedDialogue;
    const unitRef = unitReferenceExpansion(query);
    const unitAliases = unitRef.aliases;
    const supportAliases = supportReferenceExpansion(query);
    const evidenceQuery = query.replace(/课程正文|课文|原文|course\s*text|passage/giu, ' ');
    const tokens = searchTokens([evidenceQuery, ...unitAliases, ...supportAliases].join(' '));
    const evidenceTokens = distinctiveTokens(tokens);
    if (evidenceTokens.length === 0) return { chunks: [], hasHighRelevance: false, query };
    const preferOpeningCourseChunk =
      unitAliases.length > 0 &&
      /课文|原文|课程正文|course\s*text|passage/iu.test(query) &&
      evidenceTokens.every((token) => /^unit\d+$/iu.test(token) || /^m\d+$/iu.test(token));
    const preferLessonText =
      unitRef.lessonNames.size > 0 &&
      /第一句|第一句话|首句|开头(?:一句|的话)?|第一段|课文第一句|文本第一句/iu.test(query);

    const expandedQuery = [...tokens, ...intentExpansion(query)].join(' ');
    const candidateCount = Math.max(topK * 5, topK);
    const results = this.miniSearch.search(expandedQuery).slice(0, candidateCount);
    const chunks = results
      .map((result, searchRank): ScoredKnowledgeCandidate | undefined => {
        const chunk = this.chunks.get(String(result.id));
        if (!chunk) return undefined;
        if (chunk.metadata.section.startsWith('dialogue_sentence-chunk-')) {
          const anchored = chunk.metadata.aliases?.some((alias) =>
            query.toLowerCase().includes(alias.toLowerCase()),
          );
          const matchedTerms = new Set(result.queryTerms.map((term) => term.toLowerCase()));
          const coverage =
            evidenceTokens.filter((token) => matchedTerms.has(token)).length /
            Math.max(1, evidenceTokens.length);
          // 单独的“明天”“yes”等常用词不足以证明学生在问课程。
          if (!anchored && (evidenceTokens.length < 2 || coverage < 0.75)) return undefined;
        }
        return {
          chunk: {
            ...chunk,
            score: this.scoreResult(result, evidenceTokens, chunk.metadata.priority),
          },
          rawSearchScore: result.score,
          searchRank,
          lessonMatch: unitRef.lessonNames.has(chunk.metadata.lesson) ? 0 : 1,
          textChunkMatch: preferLessonText && /(?:M1)?文本内容/iu.test(chunk.content) ? 0 : 1,
        };
      })
      .filter((candidate): candidate is ScoredKnowledgeCandidate => candidate !== undefined)
      .sort((left, right) => {
        if (left.lessonMatch !== right.lessonMatch) return left.lessonMatch - right.lessonMatch;
        if (preferLessonText && left.textChunkMatch !== right.textChunkMatch) {
          return left.textChunkMatch - right.textChunkMatch;
        }
        const scoreDifference = right.chunk.score - left.chunk.score;
        if (Math.abs(scoreDifference) > 0.0001) return scoreDifference;
        const priorityDifference = right.chunk.metadata.priority - left.chunk.metadata.priority;
        if (Math.abs(priorityDifference) > 0.0001) return priorityDifference;
        if (
          preferOpeningCourseChunk &&
          left.chunk.metadata.sourcePath === right.chunk.metadata.sourcePath
        ) {
          const openingSequenceDifference =
            chunkSequence(left.chunk.metadata.section) -
            chunkSequence(right.chunk.metadata.section);
          if (openingSequenceDifference !== 0) return openingSequenceDifference;
        }
        const rawScoreDifference = right.rawSearchScore - left.rawSearchScore;
        if (Math.abs(rawScoreDifference) > 0.0001) return rawScoreDifference;
        const pathOrder = left.chunk.metadata.sourcePath.localeCompare(
          right.chunk.metadata.sourcePath,
          'en',
          { numeric: true },
        );
        if (pathOrder !== 0) return pathOrder;
        const sequenceDifference =
          chunkSequence(left.chunk.metadata.section) - chunkSequence(right.chunk.metadata.section);
        return sequenceDifference || left.searchRank - right.searchRank;
      })
      .slice(0, topK)
      .map((candidate) => candidate.chunk);

    const hasHighRelevance = (chunks[0]?.score ?? 0) >= this.minimumScore;
    return { chunks: hasHighRelevance ? chunks : [], hasHighRelevance, query };
  }

  public get size(): number {
    return this.chunks.size;
  }

  private findNumberedDialogue(query: string, topK: number): KnowledgeSearchResult | undefined {
    const sentence = requestedSentence(query);
    const wholeDialogue = /课文|原文|全文|整篇/u.test(query);
    if (sentence === undefined && !wholeDialogue) return undefined;
    const explicitLevel = query.match(/\bM[1-5]\b/iu)?.[0]?.toUpperCase();
    const normalized = query.toLowerCase();
    const matches = [...this.chunks.values()].filter(
      (chunk) =>
        chunk.metadata.section.startsWith('dialogue_sentence-chunk-') &&
        (!explicitLevel || chunk.metadata.level === explicitLevel) &&
        chunk.metadata.aliases?.some((alias) => {
          if (/\p{Script=Han}/u.test(alias)) return normalized.includes(alias.toLowerCase());
          const escaped = alias.toLowerCase().replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
          return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'iu').test(normalized);
        }),
    );
    const lessons = new Set(
      matches.map((chunk) => `${chunk.metadata.level}\u0000${chunk.metadata.lesson}`),
    );
    if (lessons.size !== 1) return undefined;
    if (sentence === undefined) {
      const ordered = matches.sort(
        (left, right) =>
          chunkSequence(left.metadata.section) - chunkSequence(right.metadata.section),
      );
      const first = ordered[0]!;
      return {
        query,
        hasHighRelevance: true,
        chunks: [
          {
            ...first,
            id: `${first.id}-whole-dialogue`,
            score: 1,
            content: ordered.map((chunk) => chunk.content).join('\n\n'),
            metadata: { ...first.metadata, section: 'dialogue_full' },
          },
        ],
      };
    }
    const target =
      sentence === -1
        ? Math.max(...matches.map((chunk) => chunkSequence(chunk.metadata.section)))
        : sentence;
    const chunks = matches
      .filter((chunk) => chunkSequence(chunk.metadata.section) === target)
      .slice(0, topK)
      .map((chunk) => ({ ...chunk, score: 1 }));
    return { chunks, hasHighRelevance: chunks.length > 0, query };
  }

  public snapshot(): KnowledgeChunk[] {
    return [...this.chunks.values()].map((chunk) => ({ ...chunk }));
  }

  public listLessons(): KnowledgeLessonSummary[] {
    const lessons = new Map<
      string,
      {
        level: string;
        lesson: string;
        types: Set<string>;
        sections: Set<string>;
        tags: Set<string>;
      }
    >();

    for (const chunk of this.chunks.values()) {
      const key = `${chunk.metadata.level}\u0000${chunk.metadata.lesson}`;
      const existing = lessons.get(key) ?? {
        level: chunk.metadata.level,
        lesson: chunk.metadata.lesson,
        types: new Set<string>(),
        sections: new Set<string>(),
        tags: new Set<string>(),
      };
      existing.types.add(chunk.metadata.type);
      existing.sections.add(chunk.metadata.section);
      chunk.metadata.tags.forEach((tag) => existing.tags.add(tag));
      lessons.set(key, existing);
    }

    const lessonUnitNumber = (lesson: string): number => {
      const match = lesson.match(/^Unit\s*(\d+)/iu);
      return match?.[1] ? Number(match[1]) : Number.POSITIVE_INFINITY;
    };

    return [...lessons.values()]
      .map((lesson) => ({
        level: lesson.level,
        lesson: lesson.lesson,
        types: [...lesson.types].sort((left, right) =>
          left.localeCompare(right, 'en', { numeric: true }),
        ),
        sections: [...lesson.sections].sort((left, right) =>
          left.localeCompare(right, 'en', { numeric: true }),
        ),
        tags: [...lesson.tags].sort((left, right) =>
          left.localeCompare(right, 'en', { numeric: true }),
        ),
      }))
      .sort((left, right) => {
        const levelOrder = left.level.localeCompare(right.level, 'en', { numeric: true });
        if (levelOrder !== 0) return levelOrder;
        const unitOrder = lessonUnitNumber(left.lesson) - lessonUnitNumber(right.lesson);
        if (Number.isFinite(unitOrder) && unitOrder !== 0) return unitOrder;
        return left.lesson.localeCompare(right.lesson, 'en', { numeric: true });
      });
  }
}
