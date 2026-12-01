import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { KnowledgeIndex } from '../src/knowledge/knowledge-index.js';
import { KnowledgeLoader } from '../src/knowledge/knowledge-loader.js';
import { LessonAliasIndex } from '../src/knowledge/lesson-aliases.js';
import { LocalKnowledgeSearch } from '../src/knowledge/knowledge-search.js';

/**
 * 公开候选配套的合成知识库回归。
 *
 * 目的：在**不含任何私有课程语料**的前提下，覆盖 knowledge 管线的公开核心行为：
 * Markdown/frontmatter 加载与分块、active 与旧版本过滤、主题/别名扩展、
 * 指定段落检索、无关查询不误命中、支持类内容检索、课程目录去重、跨级别同主题隔离。
 *
 * 与 `tests/knowledge.test.ts`（内部内容回归，绑定真实课程语料）是两套东西：
 * 本文件不复制、不依赖真实课名、课文原句或语料规模。
 */

const fixtureRoot = path.resolve('tests/fixtures/knowledge-synthetic');

async function loadFixture() {
  return new KnowledgeLoader(fixtureRoot).load();
}

describe('synthetic knowledge pipeline (public subset)', () => {
  it('loads Markdown front matter and splits body into chunks', async () => {
    const loaded = await loadFixture();

    expect(loaded.files.length).toBeGreaterThanOrEqual(5);
    expect(loaded.files.some((file) => file.endsWith('M1/opening-small-talk.md'))).toBe(true);

    const opening = loaded.chunks.find(
      (chunk) =>
        chunk.metadata.level === 'M1' &&
        chunk.metadata.lesson === 'Opening Small Talk' &&
        chunk.metadata.section.startsWith('opening-lines'),
    );
    expect(opening).toBeDefined();
    expect(opening?.metadata.active).toBe(true);
    expect(opening?.metadata.sourceKind).toBe('course_text');
    expect(loaded.chunks.every((chunk) => chunk.id.length > 0)).toBe(true);
  });

  it('skips inactive files and keeps only the newest version of a duplicated entry', async () => {
    const loaded = await loadFixture();

    expect(loaded.skippedFiles.some((file) => file.endsWith('retired-inactive.md'))).toBe(true);
    expect(loaded.skippedFiles.some((file) => file.endsWith('hobbies-v1.md'))).toBe(true);

    const contents = loaded.chunks.map((chunk) => chunk.content).join('\n');
    expect(contents).not.toContain('superseded version');
    expect(contents).not.toContain('inactive material');
    expect(contents).toContain('vintage cameras');
  });

  it('expands a topic alias to the canonical level and lesson', async () => {
    const loaded = await loadFixture();
    const aliases = new LessonAliasIndex(loaded.chunks);

    const expanded = aliases.expandQuery('闲聊开场第一句怎么读');

    expect(expanded).toContain('M1 Opening Small Talk');
  });

  it('retrieves the requested semantic paragraph and the closing line', async () => {
    const loaded = await loadFixture();
    const index = new KnowledgeIndex(0.18);
    index.replaceAll(loaded.chunks);
    const search = new LocalKnowledgeSearch(index, 4);

    const opening = await search.search('Opening Small Talk 开场 busy room');
    expect(opening.hasHighRelevance).toBe(true);
    expect(opening.chunks.some((chunk) => chunk.content.includes('busy'))).toBe(true);

    const closing = await search.search('take care of yourself closing line');
    expect(closing.hasHighRelevance).toBe(true);
    expect(closing.chunks.some((chunk) => chunk.content.includes('See you next time'))).toBe(true);
  });

  it('returns nothing for unrelated or topicless queries', async () => {
    const loaded = await loadFixture();
    const index = new KnowledgeIndex(0.18);
    index.replaceAll(loaded.chunks);

    for (const query of ['photosynthesis chlorophyll mitochondria', '量子力学课文是什么？']) {
      const result = index.search(query, 4);
      expect(result.hasHighRelevance).toBe(false);
      expect(result.chunks).toHaveLength(0);
    }
  });

  it('retrieves the support playbook through the support query expansion', async () => {
    const loaded = await loadFixture();
    const index = new KnowledgeIndex(0.18);
    index.replaceAll(loaded.chunks);

    const result = index.search('How can I improve my English?', 4);

    expect(result.hasHighRelevance).toBe(true);
    expect(result.chunks[0]?.metadata.section.startsWith('general-english-improvement')).toBe(
      true,
    );
  });

  it('builds a de-duplicated lesson catalog across sections', async () => {
    const loaded = await loadFixture();
    const index = new KnowledgeIndex(0.18);
    index.replaceAll(loaded.chunks);

    const opening = index
      .listLessons()
      .filter((lesson) => lesson.level === 'M1' && lesson.lesson === 'Opening Small Talk');

    expect(opening).toHaveLength(1);
    expect(opening[0]?.sections.length).toBeGreaterThanOrEqual(2);
  });

  it('keeps the same topic separate across levels', async () => {
    const loaded = await loadFixture();
    const index = new KnowledgeIndex(0.18);
    index.replaceAll(loaded.chunks);

    const m1 = index.search('vintage cameras develop film', 4);
    expect(m1.hasHighRelevance).toBe(true);
    expect(m1.chunks[0]?.metadata).toMatchObject({ level: 'M1', lesson: 'Hobbies' });

    const m2 = index.search('rooftop vegetable garden seeds', 4);
    expect(m2.hasHighRelevance).toBe(true);
    expect(m2.chunks[0]?.metadata).toMatchObject({ level: 'M2', lesson: 'Hobbies' });
  });
});
