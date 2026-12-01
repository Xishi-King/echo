import { describe, expect, it } from 'vitest';

import { buildUserPrompt, SYSTEM_PROMPT } from '../src/llm/prompts.js';
import { defaultKnowledgeChunk } from './helpers/test-harness.js';

function prompt(overrides: Partial<Parameters<typeof buildUserPrompt>[0]> = {}): string {
  return buildUserPrompt({
    studentQuestion: '第一课的重点句型是什么',
    sourceType: 'private_text',
    knowledgeChunks: [],
    hasHighRelevance: false,
    conversationHistory: [],
    ...overrides,
  });
}

describe('阶段四：提示词结构', () => {
  it('系统提示覆盖阶段四的五条主线对应的规则', () => {
    expect(SYSTEM_PROMPT).toContain('不默认报功能清单');
    expect(SYSTEM_PROMPT).toContain('<self_facts> 是可以使用的事实');
    expect(SYSTEM_PROMPT).toContain('<learning_state> 里有当前练习目标时');
    expect(SYSTEM_PROMPT).toContain('[[LOOKUP:knowledge|关键词]]');
    expect(SYSTEM_PROMPT).toContain('没有音素、音高、共振峰或声学评分数据');
    expect(SYSTEM_PROMPT).toContain('引用原句里具体的一段');
    expect(SYSTEM_PROMPT).toContain('最多 3 处');
  });

  it('按需检索只在允许时提示，且明确只做一次', () => {
    const allowed = prompt({ retrievalAllowed: true });
    expect(allowed).toContain('按需检索：允许');
    expect(allowed).toContain('输出一次 [[LOOKUP:...]]');
    expect(SYSTEM_PROMPT).toContain('一次只发一个');

    const blocked = prompt({ retrievalAllowed: false });
    expect(blocked).toContain('按需检索：本轮不允许再发起检索');
  });

  it('学习状态、难度画像、persona 事实都进上下文，缺省时给明确占位', () => {
    const filled = prompt({
      botName: 'Echo',
      levelProfile: '班级上限 M1；建议难度 M1；按 M1 难度：短句、常用词。',
      learningState: '当前练习目标：M1《第1课》第2句（已进行 1 轮）。',
      turnHints: ['这是打招呼/开场。'],
    });
    expect(filled).toContain('<self_facts>');
    expect(filled).toContain('名字：Echo');
    expect(filled).toContain('<level_profile>');
    expect(filled).toContain('班级上限 M1');
    expect(filled).toContain('<learning_state>');
    expect(filled).toContain('第2句');
    expect(filled).toContain('<turn_hint>');
    expect(filled).toContain('这是打招呼/开场。');

    const empty = prompt();
    expect(empty).toContain('当前没有进行中的练习');
    expect(empty).toContain('<turn_hint>\n无\n</turn_hint>');
    expect(empty).toContain('未提供');
  });

  it('纠错合同按需挂载，严格版只在重试时出现', () => {
    const notRequested = prompt();
    expect(notRequested).not.toContain('<correction_rules>');

    const requested = prompt({ correctionRequested: true });
    expect(requested).toContain('<correction_rules>');
    expect(requested).toContain('最多讲 3 处');

    const strict = prompt({ correctionStrict: true });
    expect(strict).toContain('这一次必须给出可核对的具体反馈');
  });

  it('级别越界、正式判断、媒体失败都各有独立提示段', () => {
    const outOfLevel = prompt({ outOfLevel: { requested: 'M4', ceiling: 'M1' } });
    expect(outOfLevel).toContain('学生问的是 M4 的内容');
    expect(outOfLevel).toContain('本班只到 M1');

    const judgement = prompt({ noOfficialJudgement: true });
    expect(judgement).toContain('不要替老师下结论');

    const media = prompt({ imageCount: 1, mediaUnavailable: true });
    expect(media).toContain('这次图片没有成功读取');
  });

  it('闲聊模式只在允许且不涉及课程时打开', () => {
    const chat = prompt({ generalChatAllowed: true, courseReferenced: false });
    expect(chat).toContain('当前为通用/闲聊模式');

    const course = prompt({
      generalChatAllowed: true,
      courseReferenced: true,
      knowledgeChunks: [defaultKnowledgeChunk],
      hasHighRelevance: true,
    });
    expect(course).not.toContain('当前为通用/闲聊模式');
    expect(course).toContain('当前为学习模式');
  });

  it('按需检索结果单独成段，便于模型区分“初始资料”和“查到的东西”', () => {
    const withLookup = prompt({
      lookupNotes: ['[按需资料 1] level=M1; lesson=第1课\n关键句型是 Could you tell me…'],
    });
    expect(withLookup).toContain('<lookup_result>');
    expect(withLookup).toContain('Could you tell me');

    expect(prompt()).toContain('<lookup_result>\n无\n</lookup_result>');
  });
});
