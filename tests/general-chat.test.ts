import { describe, expect, it } from 'vitest';

import type { LlmInput } from '../src/llm/llm-provider.js';
import {
  createTextTestHarness,
  StaticKnowledgeSearcher,
  type TestLlmProvider,
} from './helpers/test-harness.js';

function createGeneralChatLlm(): TestLlmProvider {
  return {
    callCount: 0,
    inputs: [],
    async generateReply(input: LlmInput) {
      this.callCount += 1;
      this.inputs.push(input);
      return { text: `常识回答：${input.studentQuestion}`, provider: 'test-llm' };
    },
  };
}

describe('general chat line (ALLOW_GENERAL_CHAT)', () => {
  it('answers casual questions with the LLM when no knowledge matches', async () => {
    const llm = createGeneralChatLlm();
    const harness = createTextTestHarness({
      knowledgeSearcher: new StaticKnowledgeSearcher({
        chunks: [],
        hasHighRelevance: false,
        query: '我早餐吃什么好呢？',
      }),
      llmProvider: llm,
      env: { ALLOW_GENERAL_CHAT: 'true' },
    });

    const result = await harness.processor.process({
      text: '我早餐吃什么好呢？',
      userId: 'student-casual',
      sourceType: 'private_text',
      messageId: 'casual-breakfast',
    });

    expect(result.status).toBe('replied');
    expect(result.reply).toContain('常识回答');
    expect(llm.callCount).toBe(1);
    expect(llm.inputs[0]).toMatchObject({
      hasHighRelevance: false,
      generalChatAllowed: true,
      knowledgeChunks: [],
    });
  });

  it('still hands off course-specific questions even when general chat is enabled', async () => {
    const llm = createGeneralChatLlm();
    const harness = createTextTestHarness({
      knowledgeSearcher: new StaticKnowledgeSearcher({
        chunks: [],
        hasHighRelevance: false,
        query: 'M1 Procrastination 的作业要求是什么？',
      }),
      llmProvider: llm,
      env: { ALLOW_GENERAL_CHAT: 'true' },
    });

    const result = await harness.processor.process({
      text: 'M1 Procrastination 的作业要求是什么？',
      userId: 'student-course',
      sourceType: 'private_text',
      messageId: 'course-homework',
    });

    expect(result.status).toBe('handed_off');
    expect(llm.callCount).toBe(0);
  });

  it('keeps the original handoff behavior when general chat is disabled', async () => {
    const llm = createGeneralChatLlm();
    const harness = createTextTestHarness({
      knowledgeSearcher: new StaticKnowledgeSearcher({
        chunks: [],
        hasHighRelevance: false,
        query: '我早餐吃什么好呢？',
      }),
      llmProvider: llm,
    });

    const result = await harness.processor.process({
      text: '我早餐吃什么好呢？',
      userId: 'student-strict',
      sourceType: 'private_text',
      messageId: 'strict-breakfast',
    });

    expect(result.status).toBe('handed_off');
    expect(llm.callCount).toBe(0);
  });
});
