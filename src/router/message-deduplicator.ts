export interface MessageDeduplicator {
  hasSeenOrMark(messageId: string): Promise<boolean>;
}

export class InMemoryMessageDeduplicator implements MessageDeduplicator {
  private readonly seen = new Map<string, number>();

  public constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  public async hasSeenOrMark(messageId: string): Promise<boolean> {
    const now = this.now();
    const previous = this.seen.get(messageId);
    if (previous !== undefined && previous > now) return true;
    this.seen.set(messageId, now + this.ttlMs);

    if (this.seen.size > 5000) {
      for (const [id, expiresAt] of this.seen) {
        if (expiresAt <= now) this.seen.delete(id);
      }
    }
    return false;
  }
}
