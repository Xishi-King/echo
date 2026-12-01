import { describe, expect, it, vi } from 'vitest';
import type { GroupContextEntry } from '../src/conversation/group-context-service.js';
import type { LlmProvider } from '../src/llm/llm-provider.js';
import { EchoGroupSurf, summarizeGroupSignals } from '../src/runtime/echo-group-surf.js';

const now = Date.parse('2026-11-07T01:30:00+08:00');
const entry = (text: string): GroupContextEntry => ({
  role: 'student',
  text,
  displayName: '隐私名字',
  userId: '123456789',
  messageTime: new Date(now),
});
function fixture() {
  let current = now;
  const generateReply = vi.fn<LlmProvider['generateReply']>();
  const getRecent = vi.fn(async (id: string) =>
    id === '11' ? [entry('小白说今天立冬了，天气冷')] : [entry('小红说想看美剧，大家早点休息吧')],
  );
  const search = vi.fn(async (_query: string) => [
    {
      title: 'Snow',
      url: 'https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fsnow%3Futm_source%3Dtest',
      snippet: 'Freshly fallen snow can absorb sound.',
    },
  ]);
  const send = vi.fn(async (_id: string, _message: string) => 'signed-receipt');
  const online = vi.fn(async () => true);
  const noteSent = vi.fn(async (_id: string, _message: string) => {});
  const log = vi.fn();
  const surf = new EchoGroupSurf({
    dbPath: ':memory:',
    groups: [
      { id: '11', code: 'class-A' },
      { id: '22', code: 'class-B' },
    ],
    provider: { generateReply },
    getRecent,
    online,
    search: { search },
    send,
    noteSent,
    log,
    now: () => current,
  });
  const response = (action: unknown, nextCheckMinutes = 60) => ({
    provider: 'test',
    text: JSON.stringify({ action, nextCheckMinutes }),
  });
  return {
    surf,
    generateReply,
    getRecent,
    search,
    send,
    online,
    noteSent,
    log,
    response,
    set(t: number) {
      current = t;
    },
  };
}

describe('Echo autonomous group sharing', () => {
  it('summarizes per-group anonymous signals without identities or original text', () => {
    const value = summarizeGroupSignals(
      [entry('小白说今天立冬了'), entry('小白说好吵，早点休息')],
      now,
    );
    expect(value.quietRequested).toBe(true);
    expect(value.publicTopics.some((t) => t.topic.includes('节气'))).toBe(true);
    expect(JSON.stringify(value)).not.toMatch(/小白|隐私名字|123456789|今天立冬了/u);
  });

  it('can search and share in one group while independently choosing silence in another', async () => {
    const f = fixture();
    try {
      f.generateReply
        .mockResolvedValueOnce(f.response({ kind: 'search', query: 'why snow muffles sound' }))
        .mockResolvedValueOnce(
          f.response({
            kind: 'share',
            sourceIndex: 0,
            text: '刚看到新雪会吸音，难怪雪后街上特别安静。',
          }),
        )
        .mockResolvedValueOnce(f.response({ kind: 'rest' }, 40));
      await f.surf.tick();
      expect(f.send).toHaveBeenCalledExactlyOnceWith(
        '11',
        '刚看到新雪会吸音，难怪雪后街上特别安静。\n来源：https://example.org/snow',
      );
      expect(f.search).toHaveBeenCalledExactlyOnceWith('why snow muffles sound');
      const first = f.generateReply.mock.calls[0]![0].userPromptOverride!;
      const other = f.generateReply.mock.calls[2]![0].userPromptOverride!;
      expect(first).toContain('节气、天气和自然');
      expect(other).not.toContain('节气、天气和自然');
      expect(other).toContain('影视和音乐');
      expect([first, other].join('')).not.toMatch(/小白|小红|隐私名字|123456789/u);
      await f.surf.tick();
      expect(f.generateReply).toHaveBeenCalledTimes(3);
    } finally {
      await f.surf.close();
    }
  });

  it('does not resend an ambiguous attempt, does not export personal queries, and stops sharing after leaving', async () => {
    const f = fixture();
    try {
      f.send.mockRejectedValue(Error('send result unknown'));
      f.generateReply
        .mockResolvedValueOnce(f.response({ kind: 'chat', text: '听起来像是毛衣天气。' }, 1))
        .mockResolvedValueOnce(f.response({ kind: 'search', query: 'find QQ 12345678' }, 1));
      await f.surf.tick();
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(f.search).not.toHaveBeenCalled();
      f.surf.forgetGroup('22');
      f.set(now + 60_000);
      f.generateReply.mockResolvedValue(f.response({ kind: 'chat', text: '听起来像是毛衣天气。' }));
      await f.surf.tick();
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(f.getRecent.mock.calls.map((call) => call[0])).toEqual(['11', '22', '11']);
    } finally {
      await f.surf.close();
    }
  });
});
