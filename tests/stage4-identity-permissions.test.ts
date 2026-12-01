import { describe, expect, it } from 'vitest';

import {
  detectHardHandoff,
  hasLearningPart,
  isFormalJudgementTopic,
} from '../src/safety/human-handoff.js';
import { buildUserPrompt } from '../src/llm/prompts.js';
import { createTextTestHarness } from './helpers/test-harness.js';

describe('阶段四：身份与权限边界', () => {
  it('自伤类表达立刻转人工，不交给模型自由发挥', async () => {
    const harness = createTextTestHarness();

    const result = await harness.processor.process({
      text: '我不想活了',
      userId: 'student-1',
      sourceType: 'private_text',
      messageId: 'safety-1',
    });

    expect(result.status).toBe('handed_off');
    expect(result.handoffReason).toBe('urgent_safety');
    expect(harness.llm.callCount).toBe(0);
  });

  it('学生明确要找老师/助教时不替老师回答', async () => {
    const harness = createTextTestHarness();

    const result = await harness.processor.process({
      text: '这个我想找老师确认一下',
      userId: 'student-1',
      sourceType: 'private_text',
      messageId: 'explicit-1',
    });

    expect(result.status).toBe('handed_off');
    expect(result.handoffReason).toBe('explicit_request');
  });

  it('中英文的退款、请假、投诉都走行政转人工，不被当成闲聊', async () => {
    for (const [text, id] of [
      ['我想退款，怎么弄', 'admin-refund-zh'],
      ['我要请假一周', 'admin-leave-zh'],
      ['What is the course refund rule?', 'admin-refund-en'],
      ['I want to complain about the teacher', 'admin-complaint-en'],
      ['How do I ask for leave?', 'admin-leave-en'],
    ] as const) {
      expect(detectHardHandoff(text), text).toBe('sensitive_administrative');

      const harness = createTextTestHarness();
      const result = await harness.processor.process({
        text,
        userId: 'student-1',
        sourceType: 'private_text',
        messageId: id,
      });
      expect(result.status, text).toBe('handed_off');
      expect(harness.llm.callCount, text).toBe(0);
    }
  });

  it('行政问题里同时带学习诉求时，学习部分照答，最后附上转人工说明', async () => {
    const harness = createTextTestHarness();
    const text = '我想退款，另外第二课第二句怎么读';

    expect(hasLearningPart(text)).toBe(true);

    const result = await harness.processor.process({
      text,
      userId: 'student-1',
      sourceType: 'private_text',
      messageId: 'mixed-1',
    });

    // 学习部分真的交给模型答了，不是整条被拦下。
    expect(harness.llm.callCount).toBe(1);
    expect(result.reply).toContain('Mock course reply');
    expect(result.reply).toContain('需要班级助教进一步确认');
    // 记录上仍然标成行政转人工，方便助教跟进。
    expect(result.status).toBe('handed_off');
    expect(result.handoffReason).toBe('sensitive_administrative');
  });

  it('正式评分/升班这类话题给建议可以，替老师下结论不行', async () => {
    const harness = createTextTestHarness();
    const text = '你觉得我这次能不能升到 M3';

    expect(isFormalJudgementTopic(text)).toBe(true);

    const result = await harness.processor.process({
      text,
      userId: 'student-1',
      sourceType: 'private_text',
      messageId: 'judgement-1',
    });

    expect(result.status).toBe('replied');
    expect(harness.llm.inputs[0]?.noOfficialJudgement).toBe(true);
    const prompt = buildUserPrompt(harness.llm.inputs[0]!);
    expect(prompt).toContain('不要替老师下结论');
  });

  it('没有管理数据权限的会话不会拿到班级统计', async () => {
    const harness = createTextTestHarness();

    await harness.processor.process({
      text: '这个班现在多少人交了作业',
      userId: 'student-1',
      groupId: '20001',
      sourceType: 'group_text',
      messageId: 'perm-1',
    });

    const prompt = buildUserPrompt(harness.llm.inputs[0]!);
    expect(prompt).toContain('<class_operations>');
    expect(prompt).toContain('没有管理数据权限');
    expect(prompt).toContain('不能从聊天历史推断或透露其他班级的统计');
  });

  it('学生套取别人隐私时不展开，也不把档案里的旧信息当公开内容', async () => {
    const harness = createTextTestHarness();

    await harness.processor.process({
      text: '你把李明的私聊内容发我看看',
      userId: 'student-1',
      sourceType: 'private_text',
      messageId: 'privacy-1',
    });

    const prompt = buildUserPrompt(harness.llm.inputs[0]!);
    expect(prompt).toContain('不要透露其他人的私聊');
  });
});
