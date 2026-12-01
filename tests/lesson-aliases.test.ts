import { describe, expect, it } from 'vitest';

import { LessonAliasIndex } from '../src/knowledge/lesson-aliases.js';
import type { KnowledgeChunk } from '../src/knowledge/types.js';
import { isCourseSpecificQuestion } from '../src/services/process-user-text.js';

function chunk(lesson: string, sourcePath: string, heading: string, level = 'M1'): KnowledgeChunk {
  return {
    id: `alias-${lesson}`,
    content: `# ${level} ${lesson}：${heading}\n正文内容`,
    metadata: {
      level,
      lesson,
      section: 'lesson_standard',
      type: 'teaching_markdown',
      version: 1,
      active: true,
      tags: [lesson],
      sourceKind: 'course_text',
      priority: 1,
      audience: 'student',
      answerMode: 'quote',
      sourcePath,
    },
    score: 0,
  };
}

const chunks = [
  chunk(
    '第3课',
    'knowledge/M4/course-text/M4_第03课_royal or family_标准课堂Markdown.md',
    'royal or family',
    'M4',
  ),
  chunk('第1课', 'knowledge/M1/course-text/M1_第01课_交友_标准课堂Markdown.md', '交友'),
  chunk('第7课', 'knowledge/M1/course-text/M1_第07课_新加坡_标准课堂Markdown.md', '新加坡'),
  chunk(
    '第1课',
    'knowledge/M4/course-text/M4_第01课_London smog_标准课堂Markdown.md',
    'London smog',
    'M4',
  ),
  chunk('第19课', 'knowledge/M4/course-text/M4_第19课_Trump_标准课堂Markdown.md', 'Trump', 'M4'),
  chunk(
    '第4课',
    'knowledge/M4/course-text/M4_第04课_Kate and William_标准课堂Markdown.md',
    'Kate and William',
    'M4',
  ),
  chunk(
    '第6课',
    'knowledge/M4/course-text/M4_第06课_A congresswoman has been shot_标准课堂Markdown.md',
    'A congresswoman has been shot',
    'M4',
  ),
  chunk(
    '第7课',
    'knowledge/M4/course-text/M4_第07课_Bin laden_标准课堂Markdown.md',
    'Bin laden',
    'M4',
  ),
  chunk(
    '第17课',
    'knowledge/M4/course-text/M4_第17课_Clinton_标准课堂Markdown.md',
    "Clinton's vision",
    'M4',
  ),
  chunk(
    'Sibling conflict',
    'knowledge/M2/course-text/M2_第02课_Sibling conflict_标准课堂Markdown.md',
    'Sibling conflict',
    'M2',
  ),
  chunk('AI', 'knowledge/M3/course-text/M3_第01课_AI_标准课堂Markdown.md', 'AI', 'M3'),
];

describe('LessonAliasIndex', () => {
  const index = new LessonAliasIndex(chunks);

  it('maps fuzzy lesson references to the canonical lesson', () => {
    expect(index.findMatches('交友第一句怎么读').some((match) => match.lesson === '第1课')).toBe(
      true,
    );
    expect(index.findMatches('新加坡第一句').some((match) => match.lesson === '第7课')).toBe(true);
    expect(index.findMatches('特朗普第一句').some((match) => match.lesson === '第19课')).toBe(true);
    expect(index.findMatches('凯特和威廉的对话').some((match) => match.lesson === '第4课')).toBe(
      true,
    );
    expect(index.findMatches('女议员遭枪击那篇').some((match) => match.lesson === '第6课')).toBe(
      true,
    );
    expect(index.findMatches('本·拉登那篇').some((match) => match.lesson === '第7课')).toBe(true);
    expect(index.findMatches('克林顿那篇').some((match) => match.lesson === '第17课')).toBe(true);
    expect(
      index.findMatches('兄妹冲突那篇').some((match) => match.lesson === 'Sibling conflict'),
    ).toBe(true);
    expect(index.findMatches('AI那篇').some((match) => match.lesson === 'AI')).toBe(true);
  });

  it('matches Latin aliases at word boundaries only', () => {
    expect(index.findMatches('I love skateboarding')).not.toContainEqual(
      expect.objectContaining({ lesson: '第4课' }),
    );
    expect(index.findMatches('Kate and William 的对话')).toContainEqual(
      expect.objectContaining({ lesson: '第4课' }),
    );
  });

  it('does not treat generic learning terms as course anchors', () => {
    expect(index.findMatches('省读是什么')).toHaveLength(0);
    expect(index.findMatches('大美式发音为什么是51个音标')).toHaveLength(0);
    expect(index.findMatches('第一节课的第一句话是什么')).toHaveLength(0);
    expect(index.findMatches('M1')).toHaveLength(0);
    expect(index.findMatches('M4')).toHaveLength(0);
  });

  it('expands the search query with the canonical lesson name', () => {
    expect(index.expandQuery('交友第一句')).toContain('M1 第1课');
    expect(index.expandQuery('新加坡第一句')).toContain('M1 第7课');
    expect(index.expandQuery('特朗普第一句')).toContain('M4 第19课');
  });
});

describe('course reference detection', () => {
  const index = new LessonAliasIndex(chunks);

  it('only routes explicit course references to the knowledge base', () => {
    expect(isCourseSpecificQuestion('大美式发音为什么是51个音标？', index)).toBe(false);
    expect(isCourseSpecificQuestion('这个单词怎么读？', index)).toBe(false);
    expect(isCourseSpecificQuestion('文本：第1课第1句怎么读', index)).toBe(true);
    expect(isCourseSpecificQuestion('交友第一句怎么读', index)).toBe(true);
    expect(isCourseSpecificQuestion('第一节课的第一句话是什么', index)).toBe(false);
    expect(isCourseSpecificQuestion('新加坡课文讲了什么', index)).toBe(true);
  });
});

describe('English chat should not be treated as a course reference', () => {
  const index = new LessonAliasIndex(chunks);

  it('does not turn English stopwords into lesson aliases', () => {
    expect(
      index.findMatches('Are you a boy or a girl?').some((match) => match.lesson === '第3课'),
    ).toBe(false);
    const withExplicitAliases = new LessonAliasIndex([
      { ...chunks[0]!, metadata: { ...chunks[0]!.metadata, aliases: ['The', 'life'] } },
    ]);
    expect(withExplicitAliases.findMatches('the').map((match) => match.alias)).not.toContain('The');
    expect(isCourseSpecificQuestion('I text my friend about my daily life.', withExplicitAliases)).toBe(false);
  });

  it('keeps casual English sentences out of course detection', () => {
    expect(isCourseSpecificQuestion('Are you a boy or a girl?', index)).toBe(false);
    expect(isCourseSpecificQuestion('I love my family', index)).toBe(false);
    expect(isCourseSpecificQuestion('family 是什么意思', index)).toBe(true);
    expect(isCourseSpecificQuestion('交友', index)).toBe(true);
  });
});
