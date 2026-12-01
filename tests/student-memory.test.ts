import { describe, expect, it } from 'vitest';

import { extractMemoryNotes, InMemoryStudentMemory } from '../src/memory/student-memory.js';
import { createTextTestHarness } from './helpers/test-harness.js';

describe('student memory', () => {
  it('extracts pronunciation and preference notes with simple rules', () => {
    const pronunciation = extractMemoryNotes('procrastination怎么读？', 'private_text');
    expect(pronunciation).toContainEqual({
      kind: 'pronunciation',
      content: '关注发音/音标问题：procrastination怎么读？',
    });

    const preference = extractMemoryNotes('叫我班主任就行', 'private_text');
    expect(preference).toContainEqual({ kind: 'preference', content: '学生提到：叫我班主任就行' });

    const casual = extractMemoryNotes('今天好累啊', 'private_text');
    expect(casual).toHaveLength(0);

    const casualVoice = extractMemoryNotes('Hello, how are you?', 'private_voice');
    expect(casualVoice).toContainEqual({
      kind: 'note',
      content: '语音练习话题：Hello, how are you?',
    });
  });

  it('deduplicates identical memory notes within the dedupe window', async () => {
    const store = new InMemoryStudentMemory();
    await store.remember({
      chatKey: 'private:user-1',
      userId: 'user-1',
      kind: 'pronunciation',
      content: '关注发音：procrastination怎么读',
    });
    await store.remember({
      chatKey: 'private:user-1',
      userId: 'user-1',
      kind: 'pronunciation',
      content: '关注发音：procrastination怎么读',
    });

    expect((await store.getRecent('private:user-1', 10)).length).toBe(1);
  });

  it('remembers a pronunciation question and feeds it back on the next reply', async () => {
    const store = new InMemoryStudentMemory();
    const harness = createTextTestHarness({ memoryStore: store });

    const first = await harness.processor.process({
      text: 'procrastination怎么读？',
      userId: 'student-memory-1',
      sourceType: 'private_text',
      messageId: 'memory-ask-1',
    });
    expect(first.status).toBe('replied');

    const notes = await store.getRecent('private:student-memory-1', 10);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.kind).toBe('pronunciation');

    await harness.processor.process({
      text: 'What does procrastination mean?',
      userId: 'student-memory-1',
      sourceType: 'private_text',
      messageId: 'memory-ask-2',
    });

    expect(harness.llm.inputs[1]?.memoryNotes).toContainEqual(
      expect.stringContaining('关注发音/音标问题'),
    );
  });
});
