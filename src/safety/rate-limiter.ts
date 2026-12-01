export interface RateLimitResult {
  allowed: boolean;
  scope?: 'user' | 'group';
}

interface WindowEntry {
  timestamps: number[];
}

export class RateLimiter {
  private readonly entries = new Map<string, WindowEntry>();
  private lastSweep = 0;

  public constructor(
    private readonly userLimit: number,
    private readonly groupLimit: number,
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** 当前占用多少个计数桶，用于运行监测。 */
  public get trackedKeys(): number {
    return this.entries.size;
  }

  private live(key: string, cutoff: number): number[] {
    const entry = this.entries.get(key);
    if (!entry) return [];
    return entry.timestamps.filter((timestamp) => timestamp > cutoff);
  }

  /**
   * 清掉整个窗口内都没有动作的桶。
   *
   * 原来这些 Map 条目只增不删：一个学生只说过一次话，他的桶也会留到进程重启，
   * 跑一个月就是几万条常驻内存。这里做的是惰性清理——桶少的时候不扫，
   * 扫的频率也不超过每个窗口一次，避免把限流本身变成性能问题。
   */
  private sweep(now: number): void {
    if (this.entries.size < 512) return;
    if (now - this.lastSweep < this.windowMs) return;
    this.lastSweep = now;
    const cutoff = now - this.windowMs;
    for (const [key, entry] of this.entries) {
      if (!entry.timestamps.some((timestamp) => timestamp > cutoff)) this.entries.delete(key);
    }
  }

  public check(userId: string, groupId?: string): RateLimitResult {
    const now = this.now();
    const cutoff = now - this.windowMs;
    const userKey = `user:${userId}`;
    const userTimestamps = this.live(userKey, cutoff);
    if (userTimestamps.length >= this.userLimit) {
      this.entries.set(userKey, { timestamps: userTimestamps });
      return { allowed: false, scope: 'user' };
    }

    const groupKey = groupId ? `group:${groupId}` : undefined;
    const groupTimestamps = groupKey ? this.live(groupKey, cutoff) : undefined;
    if (groupTimestamps && groupTimestamps.length >= this.groupLimit) {
      this.entries.set(groupKey!, { timestamps: groupTimestamps });
      this.entries.set(userKey, { timestamps: userTimestamps });
      return { allowed: false, scope: 'group' };
    }

    userTimestamps.push(now);
    this.entries.set(userKey, { timestamps: userTimestamps });
    if (groupKey && groupTimestamps) {
      groupTimestamps.push(now);
      this.entries.set(groupKey, { timestamps: groupTimestamps });
    }
    this.sweep(now);
    return { allowed: true };
  }
}
