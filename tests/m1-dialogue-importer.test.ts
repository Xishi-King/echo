import { describe, expect, it } from 'vitest';
import {
  parseM1Dialogues,
  missingRegularM1Dialogues,
  renderM1Dialogue,
} from '../src/knowledge/m1-dialogue-importer.js';

const example = (number = 1, count = 16) =>
  `## L${number} 咖啡店里搭话\n\n**Small Talk at a Café** · Alex ↔ Lucy\n\n${Array.from({ length: count }, (_, i) => `${i + 1}. **Alex** Hello, Echo!\n   你好，Echo！`).join('\n')}`;

describe('new M1 dialogue manuscript', () => {
  it('preserves all numbered lines, speakers, English and translations', () => {
    const [dialogue] = parseM1Dialogues(example());
    expect(dialogue?.lines).toHaveLength(16);
    expect(dialogue?.lines[0]).toEqual({
      number: 1,
      speaker: 'Alex',
      english: 'Hello, Echo!',
      chinese: '你好，Echo！',
    });
    expect(renderM1Dialogue(dialogue!, example())).toContain('lesson: "咖啡店里搭话"');
    expect(renderM1Dialogue(dialogue!, example())).toContain('## 第十六句');
  });
  it('does not invent a lesson only mentioned in the table of contents', () => {
    const parsed = parseM1Dialogues(`| L15 | 用手机查词 |\n\n${example()}`);
    expect(parsed).toHaveLength(1);
    expect(missingRegularM1Dialogues(parsed)).toContain(15);
  });
  it('rejects missing or duplicate sentences', () => {
    expect(() => parseM1Dialogues(example(1, 15))).toThrow('预期不符');
    expect(() => parseM1Dialogues(example().replace('2. **Alex**', '1. **Alex**'))).toThrow('编号');
  });
});
