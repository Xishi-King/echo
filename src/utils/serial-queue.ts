/**
 * 按 key 串行执行的任务队列。
 *
 * 用途：同一个学生连发两条语音时，第二条必须等第一条处理完再开始。
 * 否则两段音频会并行走转写和评测，谁先回来谁先答，学生看到的是乱序回复，
 * 评分还可能配错音频。
 *
 * 设计上有两个刻意的选择：
 * 1. 前一条失败不影响后一条 —— 队列只保证顺序，不传播失败。
 * 2. 等待有上限 —— 万一前一条卡在某个不返回的服务上，后一条最多等 maxWaitMs
 *    就自己开始，避免整个学生的消息永久堵死。
 */
export class SerialQueue {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly waiting = new Map<string, number>();

  public constructor(private readonly maxWaitMs = 60_000) {}

  public get pendingKeys(): number {
    return this.tails.size;
  }

  /** 当前有多少个 key 正在排队等待（用于运行监测）。 */
  public get waitingCount(): number {
    let total = 0;
    for (const count of this.waiting.values()) total += count;
    return total;
  }

  public async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key);
    if (previous) this.waiting.set(key, (this.waiting.get(key) ?? 0) + 1);

    const gate = previous
      ? Promise.race([
          previous.then(
            () => undefined,
            () => undefined,
          ),
          new Promise<void>((resolve) => setTimeout(resolve, this.maxWaitMs).unref?.()),
        ])
      : Promise.resolve();

    const work = gate.then(() => task());
    const tail: Promise<void> = work.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
      const count = (this.waiting.get(key) ?? 0) - 1;
      if (count > 0) this.waiting.set(key, count);
      else this.waiting.delete(key);
    });
    return work;
  }

  public clear(): void {
    this.tails.clear();
    this.waiting.clear();
  }
}
