import type { OneBotHttpApi } from '../onebot/types.js';

export class GroupNameResolver {
  private readonly cache = new Map<string, { name?: string; at: number }>();

  public constructor(
    private readonly api: OneBotHttpApi,
    private readonly ttlMs = 30 * 60 * 1000,
  ) {}

  public async name(groupId: string): Promise<string | undefined> {
    const cached = this.cache.get(groupId);
    if (cached && Date.now() - cached.at < this.ttlMs) return cached.name;
    try {
      const info = await this.api.getGroupInfo(groupId);
      const name = info.name?.trim() || undefined;
      this.cache.set(groupId, { name, at: Date.now() });
      return name;
    } catch {
      return cached?.name;
    }
  }
}
