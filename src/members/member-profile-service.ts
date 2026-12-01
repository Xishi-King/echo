import type { PrismaClient } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';

import type { OneBotGroupMemberInfo, OneBotHttpApi } from '../onebot/types.js';

export interface MemberNameEntry {
  qqId: string;
  names: string[];
}

export interface MemberProfileStore {
  upsertGroupMembers(groupId: string, members: OneBotGroupMemberInfo[]): Promise<void>;
  getGroupMember(
    groupId: string,
    qqId: string,
  ): Promise<{ nickname?: string; card?: string } | undefined>;
  getGroupMembers(
    groupId: string,
  ): Promise<Array<{ qqId: string; nickname?: string; card?: string }>>;
  upsertUserProfile(qqId: string, nickname?: string): Promise<void>;
  getUserProfile(qqId: string): Promise<{ nickname?: string } | undefined>;
}

export class PrismaMemberProfileStore implements MemberProfileStore {
  public constructor(private readonly prisma: PrismaClient) {}

  public async upsertGroupMembers(
    groupId: string,
    members: OneBotGroupMemberInfo[],
  ): Promise<void> {
    for (const member of members) {
      await this.prisma.groupMemberProfile.upsert({
        where: { groupId_qqId: { groupId, qqId: member.userId } },
        create: {
          groupId,
          qqId: member.userId,
          nickname: member.nickname,
          card: member.card,
        },
        update: { nickname: member.nickname, card: member.card },
      });
    }
  }

  public async getGroupMember(
    groupId: string,
    qqId: string,
  ): Promise<{ nickname?: string; card?: string } | undefined> {
    const row = await this.prisma.groupMemberProfile.findUnique({
      where: { groupId_qqId: { groupId, qqId } },
      select: { nickname: true, card: true },
    });
    return row ? { nickname: row.nickname ?? undefined, card: row.card ?? undefined } : undefined;
  }

  public async getGroupMembers(
    groupId: string,
  ): Promise<Array<{ qqId: string; nickname?: string; card?: string }>> {
    const rows = await this.prisma.groupMemberProfile.findMany({
      where: { groupId },
      select: { qqId: true, nickname: true, card: true },
    });
    return rows.map((row) => ({
      qqId: row.qqId,
      nickname: row.nickname ?? undefined,
      card: row.card ?? undefined,
    }));
  }

  public async upsertUserProfile(qqId: string, nickname?: string): Promise<void> {
    await this.prisma.userProfile.upsert({
      where: { qqId },
      create: { qqId, nickname },
      update: { nickname },
    });
  }

  public async getUserProfile(qqId: string): Promise<{ nickname?: string } | undefined> {
    const row = await this.prisma.userProfile.findUnique({
      where: { qqId },
      select: { nickname: true },
    });
    return row ? { nickname: row.nickname ?? undefined } : undefined;
  }
}

export class InMemoryMemberProfileStore implements MemberProfileStore {
  public readonly groupMembers = new Map<
    string,
    Array<{ qqId: string; nickname?: string; card?: string }>
  >();
  public readonly userProfiles = new Map<string, { nickname?: string }>();

  public async upsertGroupMembers(
    groupId: string,
    members: OneBotGroupMemberInfo[],
  ): Promise<void> {
    const current = this.groupMembers.get(groupId) ?? [];
    for (const member of members) {
      const index = current.findIndex((item) => item.qqId === member.userId);
      const entry = { qqId: member.userId, nickname: member.nickname, card: member.card };
      if (index >= 0) {
        current[index] = entry;
      } else {
        current.push(entry);
      }
    }
    this.groupMembers.set(groupId, current);
  }

  public async getGroupMember(
    groupId: string,
    qqId: string,
  ): Promise<{ nickname?: string; card?: string } | undefined> {
    const member = (this.groupMembers.get(groupId) ?? []).find((item) => item.qqId === qqId);
    return member ? { nickname: member.nickname, card: member.card } : undefined;
  }

  public async getGroupMembers(
    groupId: string,
  ): Promise<Array<{ qqId: string; nickname?: string; card?: string }>> {
    return [...(this.groupMembers.get(groupId) ?? [])];
  }

  public async upsertUserProfile(qqId: string, nickname?: string): Promise<void> {
    this.userProfiles.set(qqId, { nickname });
  }

  public async getUserProfile(qqId: string): Promise<{ nickname?: string } | undefined> {
    return this.userProfiles.get(qqId);
  }
}

export interface MemberProfileServiceOptions {
  api: OneBotHttpApi;
  store: MemberProfileStore;
  ttlMinutes: number;
  botAliases: string[];
  logger: FastifyBaseLogger;
}

export class MemberProfileService {
  private readonly lastGroupRefresh = new Map<string, number>();
  private readonly lastUserRefresh = new Map<string, number>();

  public constructor(private readonly options: MemberProfileServiceOptions) {}

  private async refreshGroupIfStale(groupId: string): Promise<void> {
    const now = Date.now();
    const last = this.lastGroupRefresh.get(groupId) ?? 0;
    if (now - last < this.options.ttlMinutes * 60_000) return;
    this.lastGroupRefresh.set(groupId, now);
    try {
      const members = await this.options.api.getGroupMemberList(groupId);
      await this.options.store.upsertGroupMembers(groupId, members);
    } catch (error) {
      this.options.logger.warn({ err: error, groupId }, '获取群成员列表失败，继续使用缓存');
    }
  }

  private async refreshUserIfStale(qqId: string): Promise<void> {
    const now = Date.now();
    const last = this.lastUserRefresh.get(qqId) ?? 0;
    if (now - last < this.options.ttlMinutes * 60_000) return;
    this.lastUserRefresh.set(qqId, now);
    try {
      const info = await this.options.api.getStrangerInfo(qqId);
      await this.options.store.upsertUserProfile(qqId, info.nickname);
    } catch (error) {
      this.options.logger.warn({ err: error, qqId }, '获取QQ昵称失败，继续使用缓存');
    }
  }

  /**
   * 学生当前称呼：群里优先群名片，其次 QQ 昵称；私聊用 QQ 昵称。
   * 拿不到时回退到事件自带的 sender 信息，最后才是 QQ 号。
   */
  public async resolveDisplayName(
    qqId: string,
    groupId?: string,
    fallback?: { nickname?: string; card?: string },
  ): Promise<string> {
    if (groupId) {
      await this.refreshGroupIfStale(groupId);
      const member = await this.options.store.getGroupMember(groupId, qqId);
      const card = member?.card?.trim() || fallback?.card?.trim();
      const nickname = member?.nickname?.trim() || fallback?.nickname?.trim();
      return card || nickname || qqId;
    }
    await this.refreshUserIfStale(qqId);
    const profile = await this.options.store.getUserProfile(qqId);
    return profile?.nickname?.trim() || fallback?.nickname?.trim() || qqId;
  }

  public async getGroupMemberNames(groupId: string): Promise<MemberNameEntry[]> {
    await this.refreshGroupIfStale(groupId);
    const members = await this.options.store.getGroupMembers(groupId);
    return members.map((member) => ({
      qqId: member.qqId,
      names: [
        ...new Set(
          [member.card?.trim(), member.nickname?.trim()].filter((name): name is string =>
            Boolean(name),
          ),
        ),
      ],
    }));
  }

  public async getBotNames(groupId: string, botId: string): Promise<string[]> {
    const names = new Set(this.options.botAliases.map((name) => name.trim()).filter(Boolean));
    names.add('机器人');
    const members = await this.getGroupMemberNames(groupId);
    const bot = members.find((member) => member.qqId === botId);
    for (const name of bot?.names ?? []) names.add(name);
    return [...names];
  }
}

export type GroupVoiceDecision = 'reply' | 'ignore_other_person';

export function textMentionsName(text: string, name: string): boolean {
  const normalized = name.trim();
  if (!normalized || normalized.length < 2) return false;
  const lowerText = text.toLowerCase();
  if (/[\u4e00-\u9fff]/u.test(normalized)) {
    return lowerText.includes(normalized.toLowerCase());
  }
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  if (normalized.length < 3) return false;
  return new RegExp(`(^|[^a-z0-9])${escaped.toLowerCase()}([^a-z0-9]|$)`, 'iu').test(lowerText);
}

/**
 * 群语音转写后判断“这句话是在叫谁”：
 * - 提到机器人名字/称呼 → 回复；
 * - 提到其他群成员的名字、没提机器人 → 忽略（比如“思雅姐你快来”）；
 * - 谁都没提 → 默认回复（保留群里直接发语音提问的能力）。
 */
export function decideGroupVoiceReply(
  transcript: string,
  memberNames: MemberNameEntry[],
  botId: string,
  botNames: string[],
): GroupVoiceDecision {
  const text = transcript.trim();
  if (!text) return 'reply';
  if (botNames.some((name) => textMentionsName(text, name))) return 'reply';
  const mentionsOtherPerson = memberNames.some(
    (member) => member.qqId !== botId && member.names.some((name) => textMentionsName(text, name)),
  );
  return mentionsOtherPerson ? 'ignore_other_person' : 'reply';
}
