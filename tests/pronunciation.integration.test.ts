import { describe, expect, it } from 'vitest';

import { MockPronunciation } from '../src/search/pronunciation.js';
import { createTextTestHarness, StaticKnowledgeSearcher } from './helpers/test-harness.js';

describe('pronunciation in the unified text pipeline', () => {
  it('answers a pronunciation question with dictionary phonetics when knowledge misses', async () => {
    const harness = createTextTestHarness({
      knowledgeSearcher: new StaticKnowledgeSearcher({
        chunks: [],
        hasHighRelevance: false,
        query: '',
      }),
      pronunciationProvider: new MockPronunciation({
        word: 'procrastination',
        phonetic: '/proʊˌkræstɪˈneɪʃən/',
      }),
    });

    const result = await harness.processor.process({
      text: 'procrastination怎么读？',
      userId: 'pron-user-1',
      sourceType: 'private_text',
      messageId: 'pron-msg-1',
    });

    expect(result.status).toBe('replied');
    expect(harness.llm.inputs[0]?.pronunciationInfo?.phonetic).toBe('/proʊˌkræstɪˈneɪʃən/');
    expect(harness.llm.inputs[0]?.pronunciationInfo?.word).toBe('procrastination');
  });

  it('answers from general knowledge when no pronunciation provider is configured', async () => {
    const harness = createTextTestHarness({
      knowledgeSearcher: new StaticKnowledgeSearcher({
        chunks: [],
        hasHighRelevance: false,
        query: '',
      }),
      pronunciationProvider: null,
      env: { WEB_SEARCH_ENABLED: 'false' },
    });

    const result = await harness.processor.process({
      text: 'procrastination怎么读？',
      userId: 'pron-user-2',
      sourceType: 'private_text',
      messageId: 'pron-msg-2',
    });

    expect(result.status).toBe('replied');
    expect(harness.llm.callCount).toBe(1);
    expect(harness.llm.inputs[0]?.searchFallback).toBe(true);
  });
});
