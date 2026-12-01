import type { PrismaClient } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';

export interface GroupContextEntry {
  role: 'student' | 'bot';
  userId?: string;
  displayName?: string;
  text: string;
  messageTime: Date;
  proactive?: boolean;
}

export interface GroupContextService {
  pushStudentText(
    groupId: string,
    entry: Omit<GroupContextEntry, 'role' | 'messageTime'>,
  ): Promise<void>;
  pushBotReply(groupId: string, text: string, options?: { proactive?: boolean }): Promise<void>;
  getRecent(groupId: string, limit: number): Promise<GroupContextEntry[]>;
  getParticipationStats?(
    groupId: string,
    since: Date,
  ): Promise<{ lastBotAt?: Date; proactiveTimes: Date[] }>;
  clearGroup?(groupId: string): void;
}

/**
 * 群内短期上下文：只保存最近几十条群消息，用于理解“前者/后者/刚才/他/她”
 * 这类指代。它不参与学生个人记忆，也不进数据库，重启后清空。
 */
export class InMemoryGroupContextService implements GroupContextService {
  private readonly buffers = new Map<string, GroupContextEntry[]>();

  public constructor(private readonly maxEntries = 30) {}

  public async pushStudentText(
    groupId: string,
    entry: Omit<GroupContextEntry, 'role' | 'messageTime'>,
  ): Promise<void> {
    this.push(groupId, { ...entry, role: 'student', messageTime: new Date() });
  }

  public async pushBotReply(
    groupId: string,
    text: string,
    options?: { proactive?: boolean },
  ): Promise<void> {
    this.push(groupId, {
      role: 'bot',
      text,
      messageTime: new Date(),
      proactive: options?.proactive,
    });
  }

  public async getParticipationStats(
    groupId: string,
    since: Date,
  ): Promise<{ lastBotAt?: Date; proactiveTimes: Date[] }> {
    const bots = (this.buffers.get(groupId) ?? []).filter((entry) => entry.role === 'bot');
    return {
      lastBotAt: bots.at(-1)?.messageTime,
      proactiveTimes: bots
        .filter((entry) => entry.proactive && entry.messageTime >= since)
        .map((entry) => entry.messageTime),
    };
  }

  public async getRecent(groupId: string, limit: number): Promise<GroupContextEntry[]> {
    return (this.buffers.get(groupId) ?? []).slice(-limit);
  }

  private push(groupId: string, entry: GroupContextEntry): void {
    if (!entry.text?.trim()) return;
    const list = this.buffers.get(groupId) ?? [];
    list.push(entry);
    if (list.length > this.maxEntries) {
      list.splice(0, list.length - this.maxEntries);
    }
    this.buffers.set(groupId, list);
  }
}

export class PersistentGroupContextService implements GroupContextService {
  private readonly buffers = new Map<string, GroupContextEntry[]>();

  public constructor(
    private readonly prisma: PrismaClient,
    private readonly logger: FastifyBaseLogger,
    private readonly maxEntries = 30,
  ) {}

  public async initialize(): Promise<void> {
    const groups = await this.prisma.groupMemoryEntry.groupBy({
      by: ['groupId'],
      _count: { _all: true },
    });
    for (const group of groups) {
      const rows = await this.prisma.groupMemoryEntry.findMany({
        where: { groupId: group.groupId },
        orderBy: { createdAt: 'desc' },
        take: this.maxEntries,
      });
      this.buffers.set(
        group.groupId,
        rows.reverse().map((row) => ({
          role:
            row.role === 'bot' || row.role === 'proactive_bot'
              ? ('bot' as const)
              : ('student' as const),
          proactive: row.role === 'proactive_bot',
          userId: row.userId ?? undefined,
          displayName: row.displayName ?? undefined,
          text: row.text,
          messageTime: row.createdAt,
        })),
      );
    }
  }

  public async pushStudentText(
    groupId: string,
    entry: Omit<GroupContextEntry, 'role' | 'messageTime'>,
  ): Promise<void> {
    this.push(groupId, { ...entry, role: 'student', messageTime: new Date() });
    await this.persist(groupId, entry.userId, entry.displayName, 'student', entry.text);
  }

  public async pushBotReply(
    groupId: string,
    text: string,
    options?: { proactive?: boolean },
  ): Promise<void> {
    this.push(groupId, {
      role: 'bot',
      text,
      messageTime: new Date(),
      proactive: options?.proactive,
    });
    await this.persist(
      groupId,
      undefined,
      undefined,
      options?.proactive ? 'proactive_bot' : 'bot',
      text,
    );
  }

  public async getParticipationStats(
    groupId: string,
    since: Date,
  ): Promise<{ lastBotAt?: Date; proactiveTimes: Date[] }> {
    const [lastBot, proactive] = await Promise.all([
      this.prisma.groupMemoryEntry.findFirst({
        where: { groupId, role: { in: ['bot', 'proactive_bot'] } },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      }),
      this.prisma.groupMemoryEntry.findMany({
        where: { groupId, role: 'proactive_bot', createdAt: { gte: since } },
        select: { createdAt: true },
      }),
    ]);
    return { lastBotAt: lastBot?.createdAt, proactiveTimes: proactive.map((row) => row.createdAt) };
  }

  public async getRecent(groupId: string, limit: number): Promise<GroupContextEntry[]> {
    return (this.buffers.get(groupId) ?? []).slice(-limit);
  }

  public clearGroup(groupId: string): void {
    this.buffers.delete(groupId);
  }

  private push(groupId: string, entry: GroupContextEntry): void {
    if (!entry.text?.trim()) return;
    const list = this.buffers.get(groupId) ?? [];
    list.push(entry);
    if (list.length > this.maxEntries) {
      list.splice(0, list.length - this.maxEntries);
    }
    this.buffers.set(groupId, list);
  }

  private async persist(
    groupId: string,
    userId: string | undefined,
    displayName: string | undefined,
    role: 'student' | 'bot' | 'proactive_bot',
    text: string,
  ): Promise<void> {
    if (!text?.trim()) return;
    try {
      await this.prisma.groupMemoryEntry.create({
        data: { groupId, userId, displayName, role, text },
      });
    } catch (error) {
      this.logger.warn({ err: error, groupId }, '群记忆写入失败，不影响本次回复');
    }
  }
}
