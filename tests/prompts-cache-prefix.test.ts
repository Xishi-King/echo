import { describe, expect, it } from 'vitest';

import { buildUserPrompt, splitOperationsContext } from '../src/llm/prompts.js';
import type { LlmInput } from '../src/llm/llm-provider.js';

/** 合成班级：不涉及真实学生，只用来观察管理输入的结构与长度。 */
const operations = (asOf: string, completedNames = ['甲', '乙']) =>
  JSON.stringify({
    asOf,
    verifiedOwner: true,
    authorizedClasses: ['M1-9001'],
    capabilities: {
      queryRealStatistics: true,
      appPracticePolicy: '有权限的班可查询APP快照、刷新网站、查学生、生成图片。',
    },
    tasks: [
      {
        classCode: 'M1-9001',
        title: '日精进：朗读课文',
        active: 3,
        completed: completedNames.length,
        completedNames,
        missingNames: ['丙'],
      },
    ],
    queue: { pending: 1 },
    interpretation: '这些是已授权班级的实时核对结果。',
  });

const input = (operationsContext: string): LlmInput => ({
  studentQuestion: '三班昨天的日精进谁没交',
  sourceType: 'private_text',
  knowledgeChunks: [],
  hasHighRelevance: false,
  conversationHistory: [],
  operationsContext,
});

const head = (prompt: string) =>
  prompt.slice(0, prompt.indexOf('</class_operations>') + '</class_operations>'.length);

describe('管理输入的前缀稳定性', () => {
  it('只有时间戳和名单变化时，稳定前缀逐字相同', () => {
    const a = buildUserPrompt(input(operations('2026-11-29T00:00:00.000Z')));
    const b = buildUserPrompt(input(operations('2026-11-29T00:07:31.000Z', ['甲', '乙', '丁'])));
    expect(head(a)).toBe(head(b));
    // 会变的内容不再出现在稳定段
    expect(head(a)).not.toContain('asOf');
    expect(head(a)).not.toContain('completedNames');
    expect(head(a)).toContain('authorizedClasses');
  });

  it('易变内容后置到当前问句之前，字段一个不少', () => {
    const prompt = buildUserPrompt(input(operations('2026-11-29T00:00:00.000Z')));
    const live = prompt.indexOf('<class_operations_live>');
    expect(live).toBeGreaterThan(prompt.indexOf('</class_operations>'));
    expect(live).toBeLessThan(prompt.indexOf('<student_question>'));
    // 时间戳、任务与名单仍然在，只是位置后移
    expect(prompt).toContain('2026-11-29T00:00:00.000Z');
    expect(prompt).toContain('completedNames');
    expect(prompt).toContain('missingNames');
    expect(prompt).toContain('pending');
  });

  it('同一业务连续多轮，稳定前缀三轮不变，易变段各自独立', () => {
    const rounds = [
      { asOf: '2026-11-29T15:40:00.000Z', names: ['甲'] },
      { asOf: '2026-11-29T15:43:00.000Z', names: ['甲', '乙'] },
      { asOf: '2026-11-29T15:47:00.000Z', names: ['甲', '乙', '丁'] },
    ].map((round) => buildUserPrompt(input(operations(round.asOf, round.names))));
    expect(head(rounds[1]!)).toBe(head(rounds[0]!));
    expect(head(rounds[2]!)).toBe(head(rounds[0]!));
    // 每轮的实时状态仍然跟着走，没有被稳定段吞掉。
    expect(rounds[2]).toContain('丁');
    expect(rounds[0]).not.toContain('丁');
  });

  it('不认识的字段按易变内容处理，不被当成稳定前缀', () => {
    const raw = JSON.stringify({ authorizedClasses: ['M1-9001'], futureField: 'x' });
    const parsed = splitOperationsContext(raw);
    expect(parsed?.stable).toBe('{"authorizedClasses":["M1-9001"]}');
    expect(parsed?.volatile).toBe('{"futureField":"x"}');
    expect(buildUserPrompt(input(raw))).not.toMatch(/<class_operations>\n[^<]*futureField/u);
  });

  it('非 JSON 的管理上下文原样保留，不被拆散', () => {
    const prompt = buildUserPrompt(input('此班已启用APP数据定时群报'));
    expect(prompt).toContain('<class_operations>\n此班已启用APP数据定时群报');
    expect(prompt).not.toContain('<class_operations_live>');
  });

  it('没有管理上下文时仍写明本会话无权限', () => {
    const prompt = buildUserPrompt({
      studentQuestion: '在吗',
      sourceType: 'group_text',
      knowledgeChunks: [],
      hasHighRelevance: false,
      conversationHistory: [],
    });
    expect(prompt).toContain('无（本会话没有管理数据权限）');
    expect(prompt).not.toContain('<class_operations_live>');
  });
});
