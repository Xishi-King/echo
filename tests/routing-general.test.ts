import { describe, expect, it } from 'vitest';

import { createTextTestHarness, StaticKnowledgeSearcher } from './helpers/test-harness.js';

describe('general English questions bypass the strict course route', () => {
  it('answers a general phonetics question with the LLM instead of handing off', async () => {
    const harness = createTextTestHarness({
      knowledgeSearcher: new StaticKnowledgeSearcher({
        chunks: [],
        hasHighRelevance: false,
        query: '',
      }),
      env: { ALLOW_GENERAL_CHAT: 'true' },
    });

    const result = await harness.processor.process({
      text: '大美式发音为什么是51个音标？',
      userId: 'general-1',
      sourceType: 'private_text',
      messageId: 'general-1',
    });

    expect(result.status).toBe('replied');
    expect(harness.llm.callCount).toBe(1);
    expect(harness.llm.inputs[0]?.courseReferenced).toBe(false);
  });

  it('answers pronunciation follow-ups with a disclaimer instead of refusing', async () => {
    const harness = createTextTestHarness({
      knowledgeSearcher: new StaticKnowledgeSearcher({
        chunks: [],
        hasHighRelevance: false,
        query: '',
      }),
      env: { ALLOW_GENERAL_CHAT: 'true' },
    });

    const result = await harness.processor.process({
      text: '文本：第1课第1句怎么读？',
      userId: 'general-2',
      sourceType: 'private_text',
      messageId: 'general-2',
    });

    expect(result.status).toBe('replied');
    expect(harness.llm.callCount).toBe(1);
    expect(harness.llm.inputs[0]?.searchFallback).toBe(true);
  });

  it('answers pronunciation questions from general knowledge instead of refusing', async () => {
    const harness = createTextTestHarness({
      knowledgeSearcher: new StaticKnowledgeSearcher({
        chunks: [],
        hasHighRelevance: false,
        query: '',
      }),
      env: { ALLOW_GENERAL_CHAT: 'true', WEB_SEARCH_ENABLED: 'false' },
    });

    const result = await harness.processor.process({
      text: '这句话的音标是啥啊？',
      userId: 'general-3',
      sourceType: 'private_text',
      messageId: 'general-3',
    });

    expect(result.status).toBe('replied');
    expect(harness.llm.callCount).toBe(1);
    expect(harness.llm.inputs[0]?.searchFallback).toBe(true);
  });
});
