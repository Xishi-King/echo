import { describe, expect, it } from 'vitest';

import { LessonAliasIndex } from '../src/knowledge/lesson-aliases.js';
import { detectGroupLevel, LEVEL_ALLOWED } from '../src/members/group-level-service.js';
import type { KnowledgeChunk } from '../src/knowledge/types.js';
import { createTextTestHarness } from './helpers/test-harness.js';

const m4TrumpChunk: KnowledgeChunk = {
  id: 'm4-trump',
  content: '# M4 第19课：Trump\n特朗普相关课文内容',
  metadata: {
    level: 'M4',
    lesson: '第19课',
    section: 'lesson_standard',
    type: 'teaching_markdown',
    version: 1,
    active: true,
    tags: ['M4', '第19课', 'Trump'],
    sourceKind: 'course_text',
    priority: 1,
    audience: 'student',
    answerMode: 'quote',
    sourcePath: 'knowledge/M4/course-text/M4_第19课_Trump_标准课堂Markdown.md',
  },
  score: 0,
};

describe('group level detection', () => {
  it('detects the level from group names', () => {
    expect(detectGroupLevel('M1-9004 Sia春季线上❤️')).toBe('M1');
    expect(detectGroupLevel('暑期 M1-2640 Sia 线上班❤️')).toBe('M1');
    expect(detectGroupLevel('M4 冲刺班')).toBe('M4');
    expect(detectGroupLevel('机器人测试')).toBeUndefined();
  });

  it('allows lower levels in higher-level groups', () => {
    expect(LEVEL_ALLOWED.M1).toEqual(['M1']);
    expect(LEVEL_ALLOWED.M2).toEqual(['M1', 'M2']);
    expect(LEVEL_ALLOWED.M4).toEqual(['M1', 'M2', 'M3', 'M4']);
  });
});

describe('group level restriction in the pipeline', () => {
  it('lets spoken practice reach feedback even when it mentions another level or matches a course alias', async () => {
    const harness = createTextTestHarness({
      env: { ALLOW_GENERAL_CHAT: 'true' },
      groupNames: { '20001': 'M1 春季班' },
      lessonAliases: new LessonAliasIndex([
        {
          ...m4TrumpChunk,
          metadata: { ...m4TrumpChunk.metadata, aliases: ['life', 'The'] },
        },
      ]),
    });
    const result = await harness.processor.process({
      text: 'Hi everyone. I am going to talk about my daily life. I text my close friend on weekends. We watched a show about M4. Thank you for listening.',
      userId: 'u1',
      groupId: '20001',
      sourceType: 'group_voice',
      messageId: 'm1-free-speaking',
      voicePractice: { feedbackRequested: false, audioDurationMs: 52000, wordCount: 29 },
    });
    expect(result.status).toBe('replied');
    expect(result.reply).not.toContain('M1 班级');
    expect(harness.llm.inputs[0]?.courseReferenced).toBe(false);
    expect(harness.llm.inputs[0]?.voicePractice?.audioDurationMs).toBe(52000);
  });

  it('still blocks a clearly spoken request for out-of-level course material', async () => {
    const harness = createTextTestHarness({
      groupNames: { '20001': 'M1 春季班' },
      lessonAliases: new LessonAliasIndex([m4TrumpChunk]),
    });
    const result = await harness.processor.process({
      text: 'Echo，能告诉我特朗普课文第一句是啥吗？',
      userId: 'u1',
      groupId: '20001',
      sourceType: 'group_voice',
      messageId: 'm1-spoken-course-request',
    });
    expect(result.reply).not.toContain('M1 班级');
    expect(harness.llm.inputs[0]?.outOfLevel).toEqual({ requested: 'M4', ceiling: 'M1' });
    expect(harness.llm.callCount).toBe(1);
  });

  it('blocks higher-level content in an M1 group', async () => {
    const harness = createTextTestHarness({
      groupNames: { '20001': 'M1-9004 Sia春季线上❤️' },
    });

    const result = await harness.processor.process({
      text: 'M4的特朗普第一句是啥',
      userId: 'u1',
      groupId: '20001',
      sourceType: 'group_text',
      messageId: 'm1-block',
    });

    expect(result.status).toBe('replied');
    expect(result.reply).not.toContain('M1 班级');
    expect(harness.llm.inputs[0]?.outOfLevel).toEqual({ requested: 'M4', ceiling: 'M1' });
    expect(harness.llm.callCount).toBe(1);
  });

  it('blocks alias-only higher-level content in an M1 group', async () => {
    const harness = createTextTestHarness({
      groupNames: { '20001': 'M1 春季班' },
      lessonAliases: new LessonAliasIndex([m4TrumpChunk]),
    });

    const result = await harness.processor.process({
      text: '特朗普第一句是啥',
      userId: 'u1',
      groupId: '20001',
      sourceType: 'group_text',
      messageId: 'm1-alias-block',
    });

    expect(result.reply).not.toContain('M1 班级');
    expect(harness.llm.inputs[0]?.outOfLevel).toEqual({ requested: 'M4', ceiling: 'M1' });
    expect(harness.llm.callCount).toBe(1);
  });

  it('allows M4 content in an M4 group', async () => {
    const harness = createTextTestHarness({
      groupNames: { '20001': 'M4 冲刺班' },
      lessonAliases: new LessonAliasIndex([m4TrumpChunk]),
    });

    const result = await harness.processor.process({
      text: '特朗普第一句是啥',
      userId: 'u1',
      groupId: '20001',
      sourceType: 'group_text',
      messageId: 'm4-ok',
    });

    expect(result.status).toBe('replied');
    expect(harness.llm.callCount).toBe(1);
    expect(harness.llm.inputs[0]?.courseReferenced).toBe(true);
  });

  it('does not restrict private chats or unnamed test groups', async () => {
    const harness = createTextTestHarness({ groupNames: { '20001': '机器人测试' } });

    await harness.processor.process({
      text: 'M4 第19课第一句是啥',
      userId: 'u1',
      groupId: '20001',
      sourceType: 'group_text',
      messageId: 'test-group-ok',
    });

    expect(harness.llm.callCount).toBe(1);
  });
});
