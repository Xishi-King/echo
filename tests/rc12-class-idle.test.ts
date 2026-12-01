import { describe, expect, it, vi } from 'vitest';
import { ClassIdleTracker, trackClassTicker, waitClassIdle } from '../src/runtime/bot-runtime.js';

/** 可控 promise：由用例决定什么时候落定，用来模拟“这条消息还在处理”。 */
function deferred(): { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void } {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe('rc.12 结课导出前的按班在途等待', () => {
  it('只等本班的在途，别的班还在跑也照常放行', async () => {
    const tracker = new ClassIdleTracker();
    const own = deferred();
    const other = deferred();
    tracker.track('100', own.promise);
    tracker.track('200', other.promise);
    expect(tracker.size('100')).toBe(1);
    expect(tracker.size('200')).toBe(1);

    const waited = tracker.wait('100');
    // 本班还没落定，等待不能先返回。
    let settled = false;
    void waited.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    own.resolve();
    await expect(waited).resolves.toBeUndefined();
    // 别的班仍在处理，但不该拖住这个班，也不该被一起清掉。
    expect(tracker.size('200')).toBe(1);
    other.resolve();
  });

  it('本班几条一起等，全部落定才放行', async () => {
    const tracker = new ClassIdleTracker();
    const first = deferred();
    const second = deferred();
    tracker.track('100', first.promise);
    tracker.track('100', second.promise);

    const waited = tracker.wait('100');
    first.resolve();
    await Promise.resolve();
    expect(tracker.size('100')).toBe(1);
    second.resolve();
    await expect(waited).resolves.toBeUndefined();
    expect(tracker.size('100')).toBe(0);
  });

  it('处理失败的消息也算落定，不会把结课永久卡住', async () => {
    const tracker = new ClassIdleTracker();
    const failed = deferred();
    tracker.track('100', failed.promise);
    const waited = tracker.wait('100');
    failed.reject(Error('boom'));
    await expect(waited).resolves.toBeUndefined();
  });

  it('一直不落定时超时抛错，话说清楚是“本班还有几条在处理”', async () => {
    vi.useFakeTimers();
    try {
      const tracker = new ClassIdleTracker();
      const stuck = deferred();
      tracker.track('100', stuck.promise);
      const waited = tracker.wait('100', 1000);
      const assertion = expect(waited).rejects.toThrow(
        '本班还有 1 条消息在处理，等待超时，请稍后再准备结课',
      );
      await vi.advanceTimersByTimeAsync(1200);
      await assertion;
      stuck.resolve();
    } finally {
      vi.useRealTimers();
    }
  });

  it('没有在途时立即放行，不会白等', async () => {
    const tracker = new ClassIdleTracker();
    const started = Date.now();
    await tracker.wait('100', 30_000);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('私聊与无群号的消息不登记到这个班头上', async () => {
    const tracker = new ClassIdleTracker();
    const privateWork = deferred();
    tracker.track(undefined, privateWork.promise);
    expect(tracker.size('100')).toBe(0);
    await expect(tracker.wait('100', 1000)).resolves.toBeUndefined();
    privateWork.resolve();
  });

  it('按班自动任务（教学检查/日报）也在同一份登记表里，不会被结课腰斩', async () => {
    const tracker = new ClassIdleTracker();
    const cycle = deferred();
    // 定时任务长得像这样：tick() 才是真正干活的那一次。
    const fakeAutomation = { tick: (): Promise<void> => cycle.promise };
    trackClassTicker(tracker, '100', fakeAutomation);

    const running = fakeAutomation.tick();
    expect(tracker.size('100')).toBe(1);

    const waited = tracker.wait('100', 30_000);
    let settled = false;
    void waited.then(() => {
      settled = true;
    });
    await Promise.resolve();
    // 自动任务还在跑，结课就不能往下清数据。
    expect(settled).toBe(false);

    cycle.resolve();
    await running;
    await expect(waited).resolves.toBeUndefined();
    expect(tracker.size('100')).toBe(0);
  });

  it('消息和自动任务都在同一个班时，两样都等完才放行', async () => {
    const tracker = new ClassIdleTracker();
    const message = deferred();
    const cycle = deferred();
    const fakeAutomation = { tick: (): Promise<void> => cycle.promise };
    trackClassTicker(tracker, '100', fakeAutomation);

    tracker.track('100', message.promise);
    void fakeAutomation.tick();
    expect(tracker.size('100')).toBe(2);

    const waited = tracker.wait('100', 30_000);
    message.resolve();
    await Promise.resolve();
    expect(tracker.size('100')).toBe(1);
    cycle.resolve();
    await expect(waited).resolves.toBeUndefined();
  });

  it('自动任务按班隔离，别的班在跑不拖住本班结课', async () => {
    const tracker = new ClassIdleTracker();
    const otherCycle = deferred();
    const otherAutomation = { tick: (): Promise<void> => otherCycle.promise };
    trackClassTicker(tracker, '200', otherAutomation);
    void otherAutomation.tick();

    await expect(tracker.wait('100', 1000)).resolves.toBeUndefined();
    expect(tracker.size('200')).toBe(1);
    otherCycle.resolve();
  });

  it('进程启动那一轮检查走 trace 钩子，同样会被等到', async () => {
    const tracker = new ClassIdleTracker();
    const firstCheck = deferred();
    // TeachingAutomation 构造里就是这样：先建 Promise，再交给 trace。
    const trace = (work: Promise<void>): void => tracker.track('100', work);
    trace(firstCheck.promise);
    expect(tracker.size('100')).toBe(1);

    const waited = tracker.wait('100', 30_000);
    let settled = false;
    void waited.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    firstCheck.resolve();
    await expect(waited).resolves.toBeUndefined();
    expect(tracker.size('100')).toBe(0);
  });

  it('日精进提醒在自己的定时器上，结课也要等它', async () => {
    const tracker = new ClassIdleTracker();
    const reminder = deferred();
    const waited = waitClassIdle(tracker, '100', async () => reminder.promise);

    let settled = false;
    void waited.then(() => {
      settled = true;
    });
    await Promise.resolve();
    // 消息都空了，但提醒还在写，不能放行。
    expect(tracker.size('100')).toBe(0);
    expect(settled).toBe(false);

    reminder.resolve();
    await expect(waited).resolves.toBeUndefined();
  });

  it('内部工作等完之后又来了新消息，会再等一轮', async () => {
    const tracker = new ClassIdleTracker();
    const late = deferred();
    const waited = waitClassIdle(tracker, '100', async () => {
      // 模拟“等内部工作期间，群里又来了一条正在处理的消息”。
      tracker.track('100', late.promise);
    });

    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    let settled = false;
    void waited.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    late.resolve();
    await expect(waited).resolves.toBeUndefined();
  });
});
