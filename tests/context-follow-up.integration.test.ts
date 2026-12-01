import { describe, expect, it } from 'vitest';

import { LocalLlmProvider } from '../src/llm/local-llm-provider.js';
import { HUMAN_HANDOFF_REPLY } from '../src/safety/human-handoff.js';
import {
  createTextTestHarness,
  richVocabularyChunk,
  StaticKnowledgeSearcher,
} from './helpers/test-harness.js';

describe('contextual follow-up with structured vocabulary knowledge', () => {
  it('answers a sentence-example follow-up from the previous private question', async () => {
    const llm = new LocalLlmProvider();
    const harness = createTextTestHarness({
      knowledgeSearcher: new StaticKnowledgeSearcher({
        chunks: [richVocabularyChunk],
        hasHighRelevance: true,
        query: '',
      }),
      llmProvider: llm,
    });

    const first = await harness.processor.process({
      text: 'procrastination是什么意思？',
      userId: 'real-m1-follow-up',
      sourceType: 'private_text',
      messageId: 'real-m1-follow-up-1',
    });
    const second = await harness.processor.process({
      text: '那可以怎么造句？',
      userId: 'real-m1-follow-up',
      sourceType: 'private_text',
      messageId: 'real-m1-follow-up-2',
    });

    expect(first.status).toBe('replied');
    expect(first.reply).toContain('中文意思');
    expect(second.status).toBe('replied');
    expect(second.reply).not.toBe(HUMAN_HANDOFF_REPLY);
    expect(second.reply).toContain('I kept procrastinating on my English homework');
    expect(second.reply).toContain('拖延做某事');
    expect(llm.inputs[1]?.conversationHistory).toHaveLength(1);
  });
});
