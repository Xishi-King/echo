import { afterEach, describe, expect, it, vi } from 'vitest';
import { QuietTurnBuffer, quietWindowFor } from '../src/conversation/quiet-turn-buffer.js';
import { GroupFollowUpWindow } from '../src/conversation/group-follow-up-window.js';

afterEach(() => vi.useRealTimers());

describe('quiet turn buffer', () => {
  it('combines a burst from one student and one chat into one turn', async () => {
    vi.useFakeTimers();
    const handle = vi.fn(async (items: string[]) => items.join('\n'));
    const buffer = new QuietTurnBuffer({ quietMs: 1000, maxWaitMs: 3000, handle });
    const first = buffer.enqueue('private:1', '我跟你说');
    await vi.advanceTimersByTimeAsync(600);
    const second = buffer.enqueue('private:1', '我今天终于背完了');
    await vi.advanceTimersByTimeAsync(999);
    expect(handle).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await first).toBe('我跟你说\n我今天终于背完了');
    expect(await second).toBe(await first);
    expect(handle).toHaveBeenCalledOnce();
    await buffer.close();
  });
  it('never combines different students or groups', async () => {
    vi.useFakeTimers();
    const handle = vi.fn(async (items: string[]) => items.join('|'));
    const buffer = new QuietTurnBuffer({ quietMs: 1000, maxWaitMs: 3000, handle });
    const all = [
      buffer.enqueue('group:1:user:1', 'a'),
      buffer.enqueue('group:1:user:2', 'b'),
      buffer.enqueue('private:1', 'c'),
    ];
    await vi.advanceTimersByTimeAsync(1000);
    expect(await Promise.all(all)).toEqual(['a', 'b', 'c']);
    await buffer.close();
  });
  it('serializes turns in the same conversation but not other conversations', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[] = [];
    const buffer = new QuietTurnBuffer({
      quietMs: 1,
      maxWaitMs: 10,
      handle: async (items: string[]) => {
        calls.push(items[0]!);
        if (items[0] === 'slow') await blocked;
        return items[0]!;
      },
    });
    const slow = buffer.enqueue('a', 'slow', false);
    const next = buffer.enqueue('a', 'next', false);
    const other = buffer.enqueue('b', 'other', false);
    await other;
    expect(calls).toEqual(['slow', 'other']);
    release();
    expect(await slow).toBe('slow');
    expect(await next).toBe('next');
    await buffer.close();
  });
  it('never merges an unbuffered command with surrounding chat and flushes before shutdown', async () => {
    const handle = vi.fn(async (items: string[]) => items.join('|'));
    const buffer = new QuietTurnBuffer({ quietMs: 1000, maxWaitMs: 3000, handle });
    const a = buffer.enqueue('a', '你好');
    const b = buffer.enqueue('a', '菜单', false);
    const c = buffer.enqueue('a', '然后呢');
    await buffer.close();
    expect(await Promise.all([a, b, c])).toEqual(['你好', '菜单', '然后呢']);
    expect(handle).toHaveBeenCalledTimes(3);
  });
  it('bounds the waiting time and recovers after a handler error', async () => {
    vi.useFakeTimers();
    const handle = vi.fn(async (items: string[]) => {
      if (items[0] === 'bad') throw new Error('expected');
      return items.length;
    });
    const buffer = new QuietTurnBuffer({ quietMs: 1000, maxWaitMs: 2000, handle });
    const pending = [buffer.enqueue('a', '1')];
    await vi.advanceTimersByTimeAsync(800);
    pending.push(buffer.enqueue('a', '2'));
    await vi.advanceTimersByTimeAsync(800);
    pending.push(buffer.enqueue('a', '3'));
    await vi.advanceTimersByTimeAsync(400);
    expect(await Promise.all(pending)).toEqual([3, 3, 3]);
    await expect(buffer.enqueue('a', 'bad', false)).rejects.toThrow('expected');
    await expect(buffer.enqueue('a', 'good', false)).resolves.toBe(1);
    await buffer.close();
  });
  it('waits a little longer for an unfinished opener only', () => {
    expect(quietWindowFor('我跟你说', 1500)).toBe(3500);
    expect(quietWindowFor('我今天终于背完啦', 1500)).toBe(1500);
  });
});

describe('per-student rolling group dialogue window', () => {
  const text = (value: string) => [{ type: 'text', data: { text: value } }];
  it('uses rolling activity instead of a two-reply counter or a sentence prefix', () => {
    const window = new GroupFollowUpWindow(120000);
    window.observe('g', 'u');
    window.started('g', 'u');
    expect(window.canContinue('g', 'u', text('我今天很开心'))).toBe(true);
    window.replied('g', 'u', true);
    expect(window.canContinue('g', 'u', text('那你喜欢吗'))).toBe(true);
    window.replied('g', 'u', false);
    window.replied('g', 'u', false);
    expect(window.canContinue('g', 'u', text('这个词啥意思'))).toBe(true);
    expect(window.canContinue('g', 'u', text('长问题'.repeat(100)))).toBe(true);
    expect(window.canContinue('g', 'u', [{ type: 'record', data: { file: 'voice.wav' } }])).toBe(
      true,
    );
  });
  it('does not hijack other people, quoted messages, or other groups', () => {
    const window = new GroupFollowUpWindow(120000);
    window.observe('g', 'u');
    window.replied('g', 'u', true);
    expect(window.canContinue('g', 'v', text('那你喜欢吗'))).toBe(false);
    expect(window.canContinue('other', 'u', text('那你喜欢吗'))).toBe(false);
    expect(
      window.canContinue('g', 'u', [...text('那你喜欢吗'), { type: 'at', data: { qq: 'v' } }]),
    ).toBe(false);
    expect(
      window.canContinue('g', 'u', [...text('那你喜欢吗'), { type: 'reply', data: { id: '123' } }]),
    ).toBe(false);
    // Eligibility is not a reply decision; the semantic judge handles the actual meaning.
    expect(window.canContinue('g', 'u', text('大家交作业啦'))).toBe(true);
    window.observe('g', 'v');
    expect(window.canContinue('g', 'u', text('那你喜欢吗'))).toBe(true);
  });
  it('renews on valid replies, expires after idle time, and closes one student only', () => {
    vi.useFakeTimers();
    const window = new GroupFollowUpWindow(1000);
    window.observe('g', 'u');
    window.replied('g', 'u', true);
    vi.advanceTimersByTime(900);
    window.replied('g', 'u', false, '这个词啥意思', '完全的意思');
    vi.advanceTimersByTime(900);
    expect(window.canContinue('g', 'u', text('换个例句'))).toBe(true);
    vi.advanceTimersByTime(101);
    expect(window.canContinue('g', 'u', text('继续'))).toBe(false);
    window.observe('g', 'v');
    window.replied('g', 'u', true);
    expect(window.canContinue('g', 'u', text('继续'))).toBe(true);
    window.replied('g', 'v', true, '你好', '在');
    window.replied('g', 'u', false, '先这样', '好', true);
    expect(window.canContinue('g', 'u', text('继续'))).toBe(false);
    expect(window.canContinue('g', 'v', text('这个词啥意思'))).toBe(true);
  });
});
