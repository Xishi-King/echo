import type { PrismaClient } from '@prisma/client';

export type StudentMemoryKind =
  | 'pronunciation'
  | 'preference'
  | 'note'
  // Old records are kept in the database, but never used to select or describe a character.
  | 'persona'
  | 'persona_setting'
  | 'assessment'
  | 'voice_setting'
  /** 当前练习目标（JSON），用于“继续/下一句”和跨轮衔接。 */
  | 'learning_state';

export interface StudentMemoryEntry {
  id: string;
  chatKey: string;
  userId: string;
  groupId?: string;
  kind: StudentMemoryKind;
  content: string;
  sourceType?: string;
  createdAt: Date;
}

export interface RememberMemoryInput {
  chatKey: string;
  userId: string;
  groupId?: string;
  kind: StudentMemoryKind;
  content: string;
  sourceType?: string;
}

export interface StudentMemoryStore {
  remember(input: RememberMemoryInput): Promise<void>;
  getRecent(chatKey: string, limit: number): Promise<StudentMemoryEntry[]>;
  getLatestByKind?(
    chatKey: string,
    kind: StudentMemoryKind,
  ): Promise<StudentMemoryEntry | undefined>;
  deleteByKind(chatKey: string, kind: StudentMemoryKind): Promise<void>;
}

const DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;

export class PrismaStudentMemory implements StudentMemoryStore {
  public constructor(private readonly prisma: PrismaClient) {}

  public async getLatestByKind(
    chatKey: string,
    kind: StudentMemoryKind,
  ): Promise<StudentMemoryEntry | undefined> {
    const row = await this.prisma.studentMemory.findFirst({
      where: { chatKey, kind },
      orderBy: { createdAt: 'desc' },
    });
    return row
      ? { ...row, kind, groupId: row.groupId ?? undefined, sourceType: row.sourceType ?? undefined }
      : undefined;
  }

  public async remember(input: RememberMemoryInput): Promise<void> {
    const existing = await this.prisma.studentMemory.findFirst({
      where: {
        chatKey: input.chatKey,
        kind: input.kind,
        content: input.content,
        createdAt: { gte: new Date(Date.now() - DEDUPE_WINDOW_MS) },
      },
      select: { id: true },
    });
    if (existing) return;
    await this.prisma.studentMemory.create({
      data: {
        chatKey: input.chatKey,
        userId: input.userId,
        groupId: input.groupId,
        kind: input.kind,
        content: input.content,
        sourceType: input.sourceType,
      },
    });
  }

  public async getRecent(chatKey: string, limit: number): Promise<StudentMemoryEntry[]> {
    const rows = await this.prisma.studentMemory.findMany({
      where: { chatKey },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    return rows.map((row) => ({
      id: row.id,
      chatKey: row.chatKey,
      userId: row.userId,
      groupId: row.groupId ?? undefined,
      kind: row.kind as StudentMemoryKind,
      content: row.content,
      sourceType: row.sourceType ?? undefined,
      createdAt: row.createdAt,
    }));
  }

  public async deleteByKind(chatKey: string, kind: StudentMemoryKind): Promise<void> {
    await this.prisma.studentMemory.deleteMany({ where: { chatKey, kind } });
  }
}

export class InMemoryStudentMemory implements StudentMemoryStore {
  public readonly entries: StudentMemoryEntry[] = [];

  public async getLatestByKind(
    chatKey: string,
    kind: StudentMemoryKind,
  ): Promise<StudentMemoryEntry | undefined> {
    return this.entries.filter((entry) => entry.chatKey === chatKey && entry.kind === kind).at(-1);
  }

  public async remember(input: RememberMemoryInput): Promise<void> {
    const duplicate = this.entries.some(
      (entry) =>
        entry.chatKey === input.chatKey &&
        entry.kind === input.kind &&
        entry.content === input.content &&
        Date.now() - entry.createdAt.getTime() < DEDUPE_WINDOW_MS,
    );
    if (duplicate) return;
    this.entries.push({
      id: `memory-${this.entries.length + 1}`,
      chatKey: input.chatKey,
      userId: input.userId,
      groupId: input.groupId,
      kind: input.kind,
      content: input.content,
      sourceType: input.sourceType,
      createdAt: new Date(),
    });
  }

  public async getRecent(chatKey: string, limit: number): Promise<StudentMemoryEntry[]> {
    return this.entries
      .filter((entry) => entry.chatKey === chatKey)
      .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())
      .slice(0, limit);
  }

  public async deleteByKind(chatKey: string, kind: StudentMemoryKind): Promise<void> {
    const remaining = this.entries.filter(
      (entry) => !(entry.chatKey === chatKey && entry.kind === kind),
    );
    this.entries.length = 0;
    this.entries.push(...remaining);
  }
}

export interface ExtractedMemoryNote {
  kind: StudentMemoryKind;
  content: string;
}

/**
 * 轻量规则式记忆提取：只记录能确定的事实（发音/音标关注点、明确偏好），
 * 不做语音评测断言，也不保存完整聊天记录（对话上下文另有机制）。
 */
export function extractMemoryNotes(text: string, sourceType: string): ExtractedMemoryNote[] {
  const notes: ExtractedMemoryNote[] = [];
  const cleaned = text.trim().slice(0, 120);
  if (!cleaned) return notes;

  const pronunciationPattern =
    /(?:怎么读|怎么发音|如何读|如何发音|发音|音标|重音|读不准|发不好|不会读|读成|口音|语调|连读|弱读|省读)/iu;
  if (pronunciationPattern.test(cleaned)) {
    notes.push({
      kind: 'pronunciation',
      content: `关注发音/音标问题：${cleaned}`,
    });
  }

  const preferencePattern =
    /(?:我喜欢|我不喜欢|我更希望|我希望|叫我|我的名字|平时喜欢|习惯|我想让|更愿意)/iu;
  if (preferencePattern.test(cleaned)) {
    notes.push({
      kind: 'preference',
      content: `学生提到：${cleaned}`,
    });
  }

  if (notes.length === 0 && sourceType.endsWith('_voice')) {
    notes.push({
      kind: 'note',
      content: `语音练习话题：${cleaned}`,
    });
  }
  return notes;
}
