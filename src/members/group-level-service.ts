import type { FastifyBaseLogger } from 'fastify';

import type { OneBotHttpApi } from '../onebot/types.js';

export type GroupLevel = 'M1' | 'M2' | 'M3' | 'M4' | 'M5';

export const LEVEL_ORDER: GroupLevel[] = ['M1', 'M2', 'M3', 'M4', 'M5'];

export const LEVEL_ALLOWED: Record<GroupLevel, GroupLevel[]> = {
  M1: ['M1'],
  M2: ['M1', 'M2'],
  M3: ['M1', 'M2', 'M3'],
  M4: ['M1', 'M2', 'M3', 'M4'],
  M5: ['M1', 'M2', 'M3', 'M4', 'M5'],
};

export function detectGroupLevel(groupName: string): GroupLevel | undefined {
  const match = groupName.match(/\bM([1-5])\b/i);
  if (!match) return undefined;
  const value = Number(match[1]);
  return LEVEL_ORDER[value - 1];
}

export class GroupLevelService {
  private readonly cache = new Map<string, { level?: GroupLevel; fetchedAt: number }>();

  public constructor(
    private readonly api: OneBotHttpApi,
    private readonly ttlMs: number,
    private readonly logger: FastifyBaseLogger,
  ) {}

  public async getLevel(groupId: string): Promise<GroupLevel | undefined> {
    const now = Date.now();
    const cached = this.cache.get(groupId);
    if (cached && now - cached.fetchedAt < this.ttlMs) return cached.level;

    let level: GroupLevel | undefined;
    try {
      const info = await this.api.getGroupInfo(groupId);
      level = info.name ? detectGroupLevel(info.name) : undefined;
    } catch (error) {
      this.logger.warn({ err: error, groupId }, '获取群信息失败，本群暂不设级别限制');
    }
    this.cache.set(groupId, { level, fetchedAt: now });
    return level;
  }

  public allowedLevels(groupLevel?: GroupLevel): Set<string> {
    return new Set(groupLevel ? LEVEL_ALLOWED[groupLevel] : LEVEL_ORDER);
  }
}
