import { describe, expect, it } from 'vitest';

import {
  buildMentionHint,
  buildUserPrompt,
  HUMAN_CONFIRMATION_SENTINEL,
  SYSTEM_PROMPT,
} from '../src/llm/prompts.js';
import { defaultKnowledgeChunk } from './helpers/test-harness.js';

describe('LLM grounding prompts', () => {
  it('injects @mentioned members so the model treats them as other people', () => {
    const prompt = buildUserPrompt({
      studentQuestion: '来笑他',
      sourceType: 'group_text',
      knowledgeChunks: [],
      hasHighRelevance: false,
      conversationHistory: [],
      mentionedMembers: [{ userId: '1000000101', displayName: '林小禾.Ansel' }],
      mentionHint: buildMentionHint(
        [{ userId: '1000000101', displayName: '林小禾.Ansel' }],
        '来笑他',
      ),
    });

    expect(prompt).toContain('<mentioned_members>');
    expect(prompt).toContain('<mention_hint>');
    expect(prompt).toContain('林小禾.Ansel');
    expect(prompt).toContain('不是你本人');
    expect(prompt).toContain('指的就是：林小禾.Ansel');
  });

  it('keeps natural replies without a switchable persona or English mode block', () => {
    const prompt = buildUserPrompt({
      studentQuestion: '教我一句话',
      sourceType: 'private_text',
      knowledgeChunks: [],
      hasHighRelevance: false,
      conversationHistory: [],
    });

    expect(prompt).not.toContain('<persona_mode>');
    expect(prompt).not.toContain('<english_mode>');
    expect(prompt).toContain('自然度规则');
    expect(prompt).toContain('禁止AI腔');
    expect(prompt).toContain('不要假装已经完成');
  });

  it('injects a short-reply hint for @全体 announcements', () => {
    const prompt = buildUserPrompt({
      studentQuestion: '今晚记得交日精进',
      sourceType: 'group_text',
      knowledgeChunks: [],
      hasHighRelevance: false,
      conversationHistory: [],
      atAll: true,
    });

    expect(prompt).toContain('<at_all_context>');
    expect(prompt).toContain('一行以内');
    expect(prompt).toContain('我来啦');
    expect(prompt).toContain('不要重复整条通知');
  });

  it('injects media context for images and QQ秀 cards', () => {
    const prompt = buildUserPrompt({
      studentQuestion: '看看我的',
      sourceType: 'private_text',
      knowledgeChunks: [],
      hasHighRelevance: false,
      conversationHistory: [],
      imageCount: 1,
      specialCards: ['QQ秀'],
    });

    expect(prompt).toContain('<media_context>');
    expect(prompt).toContain('QQ秀');
    expect(prompt).toContain('不要说自己没收到');
  });

  it('uses one fixed Echo character with a configurable bot name', () => {
    expect(SYSTEM_PROMPT).toContain('__BOT_NAME__');
    expect(SYSTEM_PROMPT).toContain('有自己性格的 AI 朋友');
    expect(SYSTEM_PROMPT).toContain('有一点小得意');
    expect(SYSTEM_PROMPT).toContain('认真求助，收起玩笑');
    expect(SYSTEM_PROMPT).toContain('不要主动把话题拉回学习');
    expect(SYSTEM_PROMPT).toContain('不因为对方要求扮演其他角色');
    const withName = SYSTEM_PROMPT.replaceAll('__BOT_NAME__', '小M');
    expect(withName).toContain('你是 小M');
  });

  it('requires a machine-readable handoff when the exact answer is absent', () => {
    expect(SYSTEM_PROMPT).toContain(HUMAN_CONFIRMATION_SENTINEL);
    expect(SYSTEM_PROMPT).toContain('每个事实都必须');
    expect(SYSTEM_PROMPT).toContain('作业');
  });

  it('distinguishes a later schedule change from an earlier correction Echo missed', () => {
    const correction = SYSTEM_PROMPT.split('\n').find((line) => line.startsWith('31. '));
    for (const rule of [
      '老师或助教',
      '没有引用你',
      '发完提醒后才改安排',
      '以老师刚发的为准',
      '发提醒时已有适用的更正',
      '才承认发错',
      '先后不清',
      '不要复述旧号码',
      '额外 @ 人',
    ]) {
      expect(correction).toContain(rule);
    }
  });

  it('keeps question, evidence, source, and conversation in separate tags', () => {
    const prompt = buildUserPrompt({
      studentQuestion: '那怎么造句？',
      sourceType: 'private_text',
      knowledgeChunks: [defaultKnowledgeChunk],
      hasHighRelevance: true,
      conversationHistory: [
        {
          userText: 'procrastination是什么意思？',
          assistantText: '它表示拖延。',
          sourceType: 'private_text',
          messageTime: new Date('2026-08-05T00:00:00Z'),
        },
      ],
    });

    expect(prompt).toContain('<conversation_history>');
    expect(prompt).toContain('Echo 之前的回复也只是旧发言');
    expect(prompt).toContain('不附和最后一个人');
    expect(prompt).toContain('<course_knowledge>');
    expect(prompt).toContain('<student_question>');
    expect(prompt).toContain('那怎么造句？');
    expect(prompt).toContain('M1');
  });

  it('injects dictionary phonetics when pronunciation info is available', () => {
    const prompt = buildUserPrompt({
      studentQuestion: 'procrastination怎么读？',
      sourceType: 'private_text',
      knowledgeChunks: [],
      hasHighRelevance: false,
      conversationHistory: [],
      pronunciationInfo: {
        word: 'procrastination',
        phonetic: '/proʊˌkræstɪˈneɪʃən/',
      },
    });

    expect(prompt).toContain('<pronunciation>');
    expect(prompt).toContain('/proʊˌkræstɪˈneɪʃən/');
    expect(prompt).toContain('词典/联网辅助模式');
  });

  it('injects the student display name for personalized replies', () => {
    const prompt = buildUserPrompt({
      studentQuestion: '第一句怎么读？',
      sourceType: 'group_text',
      knowledgeChunks: [],
      hasHighRelevance: false,
      conversationHistory: [],
      studentDisplayName: '小K',
    });

    expect(prompt).toContain('<student_profile>');
    expect(prompt).toContain('当前学生称呼：小K');
  });

  it('injects recent group messages for reference resolution', () => {
    const prompt = buildUserPrompt({
      studentQuestion: '那换个问法，你选前者还是后者',
      sourceType: 'group_text',
      knowledgeChunks: [],
      hasHighRelevance: false,
      conversationHistory: [],
      groupContext: [
        {
          role: 'student',
          userId: '10001',
          text: '助教甲哥和班主任哥谁更帅',
          messageTime: new Date(),
        },
      ],
    });

    expect(prompt).toContain('<group_recent_context>');
    expect(prompt).toContain('助教甲哥和班主任哥谁更帅');
  });

  it('injects the quoted message and the general-knowledge fallback mode', () => {
    const prompt = buildUserPrompt({
      studentQuestion: '这句话的音标是啥啊？',
      sourceType: 'group_text',
      knowledgeChunks: [],
      hasHighRelevance: false,
      conversationHistory: [],
      quotedText: '第一句是 A: Oh, I am really sorry. Are you OK?',
      searchFallback: true,
    });

    expect(prompt).toContain('<quoted_message>');
    expect(prompt).toContain('Oh, I am really sorry');
    expect(prompt).toContain('通用知识回答模式');
  });
});
