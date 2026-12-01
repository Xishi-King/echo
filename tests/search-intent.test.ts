import { describe, expect, it } from 'vitest';
import { isLearningLifeUpdate, needsWebLookup } from '../src/search/search-intent.js';
import { isCourseSpecificQuestion } from '../src/services/process-user-text.js';

describe('conversation intent stays separate from teaching and search', () => {
  it.each(['yes', 'ok', 'Are you a boy or a girl?', 'I feel happy today', '你喜欢Echo这个名字吗'])(
    'does not search just because a casual message contains English: %s',
    (text) => {
      expect(needsWebLookup(text)).toBe(false);
    },
  );
  it.each([
    'serendipity是什么意思',
    'get up怎么读',
    '今天西安天气怎么样',
    '新加坡现任总统是谁',
    'What does procrastination mean?',
    'Tell me the latest news',
  ])('still searches language questions and changing facts: %s', (text) => {
    expect(needsWebLookup(text)).toBe(true);
  });
  it.each(['我今天终于把课文背完了，好开心', '我背完作业了', '课文读完了好累'])(
    'treats a learning-life update as conversation: %s',
    (text) => {
      expect(isLearningLifeUpdate(text)).toBe(true);
      expect(isCourseSpecificQuestion(text)).toBe(false);
    },
  );
  it.each(['课文第一句是什么', '我背完课文了，第三句什么意思？', '帮我翻译这篇课文'])(
    'keeps explicit course questions grounded: %s',
    (text) => {
      expect(isLearningLifeUpdate(text)).toBe(false);
      expect(isCourseSpecificQuestion(text)).toBe(true);
    },
  );
});
