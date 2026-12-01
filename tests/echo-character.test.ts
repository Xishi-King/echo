import { describe, expect, it } from 'vitest';
import { GROUP_PARTICIPATION_PROMPT } from '../src/conversation/group-participation-service.js';
import { ECHO_CHARACTER, ECHO_INDEPENDENT_JUDGMENT } from '../src/llm/echo-character.js';
import { SYSTEM_PROMPT } from '../src/llm/prompts.js';
import { InMemoryStudentMemory } from '../src/memory/student-memory.js';
import type { OneBotMessageEvent } from '../src/onebot/types.js';
import { LocalLlmProvider } from '../src/llm/local-llm-provider.js';
import { createTextTestHarness } from './helpers/test-harness.js';

function privateText(id: string, text: string): OneBotMessageEvent {
  return {
    time: Math.floor(Date.now() / 1000),
    self_id: 999,
    post_type: 'message',
    message_type: 'private',
    sub_type: 'friend',
    user_id: 10001,
    message_id: id,
    message: [{ type: 'text', data: { text } }],
  };
}

describe('Echo has one character', () => {
  it('shares the same character in ordinary chat and optional group participation', () => {
    expect(SYSTEM_PROMPT).toContain(ECHO_CHARACTER);
    expect(GROUP_PARTICIPATION_PROMPT).toContain(ECHO_CHARACTER.replaceAll('__BOT_NAME__', 'Echo'));
  });

  it('applies independent judgment in direct replies and voluntary group chat', () => {
    for (const prompt of [SYSTEM_PROMPT, GROUP_PARTICIPATION_PROMPT]) {
      expect(prompt).toContain(ECHO_INDEPENDENT_JUDGMENT);
      expect(prompt).toContain('不因谁最后开口');
      expect(prompt).toContain('证据变了可以改口');
      expect(prompt).toContain('别通过贬低自己或另一个人来捧人');
      expect(prompt).toContain('不站队');
    }
    expect(GROUP_PARTICIPATION_PROMPT).toContain('希望少聊或催大家休息时，默认不插话');
  });

  it('introduces itself naturally even when general chat is enabled', async () => {
    const h = createTextTestHarness({
      env: { ALLOW_GENERAL_CHAT: 'true' },
      llmProvider: new LocalLlmProvider(),
    });
    await h.router.handleEvent(privateText('identity', '你是谁'));
    expect(h.sender.sent[0]?.text).toBe('我叫Echo。平时爱接梗，正事也不掉链子。');
    expect(h.llm.callCount).toBe(1);
  });

  it('does not switch or inject old settings, and preserves unrelated memories', async () => {
    const memory = new InMemoryStudentMemory();
    const h = createTextTestHarness({
      env: { ALLOW_GENERAL_CHAT: 'true', STUDENT_MEMORY_ENABLED: 'true' },
      memoryStore: memory,
    });
    const scope = { chatKey: 'private:10001', userId: '10001', sourceType: 'private_text' };
    await memory.remember({ ...scope, kind: 'persona', content: '秦彻' });
    await memory.remember({ ...scope, kind: 'persona_setting', content: 'english:off' });
    await memory.remember({ ...scope, kind: 'note', content: '喜欢听音乐' });
    await h.router.handleEvent(privateText('retired-command', '切换秦彻式'));
    expect(h.llm.callCount).toBe(1);
    const input = h.llm.inputs[0];
    expect(input).not.toHaveProperty('persona');
    expect(input).not.toHaveProperty('englishMode');
    expect(input?.memoryNotes).toContainEqual(expect.stringContaining('喜欢听音乐'));
    expect(input?.memoryNotes?.join(' ')).not.toMatch(/秦彻|english:off/u);
    expect(h.sender.sent[0]?.text).not.toContain('已切换');
    expect(await memory.getRecent(scope.chatKey, 10)).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'persona', content: '秦彻' })]),
    );
  });
});
