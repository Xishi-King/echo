import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import matter from 'gray-matter';
import { afterEach, describe, expect, it } from 'vitest';

import {
  courseTextFileName,
  parseM1CourseText,
  renderM1CourseTextMarkdown,
} from '../src/knowledge/course-text-importer.js';
import { KnowledgeIndex } from '../src/knowledge/knowledge-index.js';
import {
  applyM1ResourceImport,
  planM1ResourceImport,
} from '../src/knowledge/m1-resource-importer.js';
import {
  KnowledgeLoader,
  knowledgeMetadataSchema,
  splitKnowledgeBody,
} from '../src/knowledge/knowledge-loader.js';
import type { KnowledgeChunk } from '../src/knowledge/types.js';

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), 'milestone-m1-import-'));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

describe('M1 course-text and curated-resource import', () => {
  it('splits a plain course text into numbered units without changing the body', () => {
    const source = [
      'Unit1 Break The Ice',
      '(A1) A: Hello.',
      '(A2) B: Hi.',
      '',
      'Unit10Career Development',
      '(A1) What kind of job are you looking for?',
    ].join('\n');

    const units = parseM1CourseText(source);

    expect(units).toEqual([
      {
        number: 1,
        title: 'Break The Ice',
        body: '(A1) A: Hello.\n(A2) B: Hi.',
      },
      {
        number: 10,
        title: 'Career Development',
        body: '(A1) What kind of job are you looking for?',
      },
    ]);
  });

  it('renders valid high-trust course-text metadata and a stable file name', () => {
    const unit = {
      number: 1,
      title: 'Break The Ice',
      body: '(A1) A: Oh, I’m really sorry. Are you OK?',
    };

    const rendered = renderM1CourseTextMarkdown(unit);
    const parsed = matter(rendered);
    const metadata = knowledgeMetadataSchema.parse(parsed.data);

    expect(courseTextFileName(unit)).toBe('unit-01-break-the-ice.md');
    expect(metadata).toMatchObject({
      level: 'M1',
      lesson: 'Unit 1 - Break The Ice',
      type: 'text',
      sourceKind: 'course_text',
      priority: 0.9,
    });
    expect(parsed.content).toContain(unit.body);
  });

  it('repeats the semantic heading when a long course section is split', () => {
    const longBody = Array.from({ length: 40 }, (_, index) => `(A${index + 1}) sentence`).join(
      '\n',
    );
    const chunks = splitKnowledgeBody(`# Unit 1\n\n## Course text / 课程原文\n\n${longBody}`, 180);

    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.every((chunk) => chunk.startsWith('## Course text / 课程原文'))).toBe(true);
  });

  it('isolates class transcripts and imports only valid manually curated Markdown', async () => {
    const root = await temporaryDirectory();
    const source = path.join(root, 'source');
    const output = path.join(root, 'output');
    await mkdir(path.join(source, '2608班'), { recursive: true });
    await mkdir(path.join(source, '人工整理'), { recursive: true });
    await writeFile(path.join(source, '2608班', 'student.md'), '# raw transcript\n', 'utf8');
    await writeFile(path.join(source, 'raw.md'), '# raw lesson\n', 'utf8');
    const curated = [
      '---',
      'level: M1',
      'lesson: "Lesson One Vocabulary"',
      'section: vocabulary',
      'type: vocabulary',
      'version: 1',
      'active: true',
      'tags:',
      '  - M1',
      '  - hello',
      '---',
      '',
      '# Lesson One Vocabulary',
      '',
      'Chinese meaning: 你好。',
      '',
    ].join('\n');
    await writeFile(path.join(source, '人工整理', 'lesson-one.md'), curated, 'utf8');

    const plan = await planM1ResourceImport(source, output);
    await applyM1ResourceImport(plan);

    expect(plan.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: 'skipped-class-transcript' }),
        expect.objectContaining({ relativePath: 'raw.md', status: 'skipped-no-front-matter' }),
        expect.objectContaining({
          relativePath: '人工整理/lesson-one.md',
          status: 'ready',
        }),
      ]),
    );
    await expect(readFile(path.join(output, '人工整理', 'lesson-one.md'), 'utf8')).resolves.toBe(
      curated,
    );
  });

  it('refuses an active template that still contains placeholder instructions', async () => {
    const root = await temporaryDirectory();
    const source = path.join(root, 'source');
    await mkdir(source, { recursive: true });
    await writeFile(
      path.join(source, 'unfinished.md'),
      [
        '---',
        'level: M1',
        'lesson: Unfinished',
        'section: vocabulary',
        'type: vocabulary',
        'active: true',
        'tags: [M1]',
        '---',
        '',
        'Chinese meaning: 请填写。',
      ].join('\n'),
      'utf8',
    );

    const plan = await planM1ResourceImport(source, path.join(root, 'output'));

    expect(plan.items[0]).toMatchObject({ status: 'invalid' });
    await expect(applyM1ResourceImport(plan)).rejects.toThrow('未写入任何资料');
  });

  it('retrieves Unit 1 course text and ranks curated material above a transcript tie', () => {
    const common = {
      level: 'M1',
      lesson: 'Unit 1 - Break The Ice',
      section: 'course-text',
      type: 'text',
      version: 1,
      active: true,
      tags: ['M1', 'Unit1', 'Unit 1', 'Break The Ice'],
      audience: 'student' as const,
      answerMode: 'quote' as const,
    };
    const chunks: KnowledgeChunk[] = [
      {
        id: 'transcript',
        content: '## Course text / 课程原文\n\n(A1) A: Hello.',
        metadata: {
          ...common,
          sourceKind: 'class_transcript',
          priority: 0.3,
          sourcePath: 'transcript.md',
        },
        score: 0,
      },
      {
        id: 'official',
        content: '## Course text / 课程原文\n\n(A1) A: Hello.',
        metadata: {
          ...common,
          sourceKind: 'course_text',
          priority: 0.9,
          sourcePath: 'official.md',
        },
        score: 0,
      },
    ];
    const index = new KnowledgeIndex(0.18);
    index.replaceAll(chunks);

    const result = index.search('Unit 1 课文原文', 4);

    expect(result.hasHighRelevance).toBe(true);
    expect(result.chunks[0]?.id).toBe('official');
  });

  it('uses the highest version for the same lesson section and keeps the old file as skipped', async () => {
    const root = await temporaryDirectory();
    const base = [
      'level: M1',
      'lesson: Versioned Lesson',
      'section: vocabulary-hello',
      'type: vocabulary',
      'active: true',
      'tags: [M1, hello]',
    ];
    await writeFile(
      path.join(root, 'lesson-v1.md'),
      ['---', ...base, 'version: 1', '---', '', 'Chinese meaning: 旧版本。', ''].join('\n'),
      'utf8',
    );
    await writeFile(
      path.join(root, 'lesson-v2.md'),
      ['---', ...base, 'version: 2', '---', '', 'Chinese meaning: 新版本。', ''].join('\n'),
      'utf8',
    );

    const loaded = await new KnowledgeLoader(root).load();

    expect(loaded.files.some((file) => file.endsWith('lesson-v2.md'))).toBe(true);
    expect(loaded.skippedFiles.some((file) => file.endsWith('lesson-v1.md'))).toBe(true);
    expect(loaded.chunks).toHaveLength(1);
    expect(loaded.chunks[0]?.content).toContain('新版本');
  });

  it('rejects ambiguous duplicate files with the same version and metadata key', async () => {
    const root = await temporaryDirectory();
    const document = (meaning: string) =>
      [
        '---',
        'level: M1',
        'lesson: Duplicate Lesson',
        'section: vocabulary-hello',
        'type: vocabulary',
        'version: 1',
        'active: true',
        'tags: [M1, hello]',
        '---',
        '',
        `Chinese meaning: ${meaning}`,
        '',
      ].join('\n');
    await writeFile(path.join(root, 'first.md'), document('你好。'), 'utf8');
    await writeFile(path.join(root, 'second.md'), document('您好。'), 'utf8');

    await expect(new KnowledgeLoader(root).load()).rejects.toThrow('相同版本的重复知识条目');
  });
});
