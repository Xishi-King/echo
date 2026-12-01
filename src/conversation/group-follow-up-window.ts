import type { OneBotMessageSegment } from '../onebot/types.js';

export interface GroupDialogue {
  studentText: string;
  botReply: string;
  lastInteractionAt: number;
  until: number;
  pending: boolean;
  revision: number;
}

/** Per-(group, student) routing state. Long-term memories stay in the existing database. */
export class GroupFollowUpWindow {
  private readonly groups = new Map<string, Map<string, GroupDialogue>>();
  private nextRevision = 0;

  public constructor(private readonly durationMs: number) {}

  public observe(groupId: string, _userId: string): void {
    const group = this.groups.get(groupId);
    if (group)
      for (const [userId, dialogue] of group) {
        if (dialogue.until < Date.now()) group.delete(userId);
      }
  }

  public current(groupId: string, userId: string): GroupDialogue | undefined {
    const dialogue = this.groups.get(groupId)?.get(userId);
    if (!dialogue || dialogue.until < Date.now()) return undefined;
    return { ...dialogue };
  }

  public canContinue(groupId: string, userId: string, segments: OneBotMessageSegment[]): boolean {
    return (
      Boolean(this.current(groupId, userId)) &&
      segments.length > 0 &&
      segments.every((segment) => ['text', 'face', 'record', 'image'].includes(segment.type))
    );
  }

  private put(groupId: string, userId: string, dialogue: GroupDialogue): void {
    if (this.groups.size >= 100 && !this.groups.has(groupId)) {
      const oldest = this.groups.keys().next().value;
      if (oldest) this.groups.delete(oldest);
    }
    const group = this.groups.get(groupId) ?? new Map<string, GroupDialogue>();
    if (group.size >= 100 && !group.has(userId)) {
      const oldest = group.keys().next().value;
      if (oldest) group.delete(oldest);
    }
    group.delete(userId);
    group.set(userId, dialogue);
    this.groups.delete(groupId);
    this.groups.set(groupId, group);
  }

  public started(groupId: string, userId: string, studentText = ''): void {
    const current = this.current(groupId, userId);
    this.put(groupId, userId, {
      studentText: studentText.slice(0, 4000),
      botReply: current?.botReply ?? '',
      lastInteractionAt: Date.now(),
      until: Date.now() + Math.max(this.durationMs, 8000),
      pending: true,
      revision: ++this.nextRevision,
    });
  }

  public replied(
    groupId: string,
    userId: string,
    explicit: boolean,
    studentText = '',
    botReply = '',
    ending = false,
  ): void {
    if (ending) {
      this.clear(groupId, userId);
      return;
    }
    const current = this.current(groupId, userId);
    if (!explicit && !current) return;
    this.put(groupId, userId, {
      studentText: (studentText || current?.studentText || '').slice(0, 4000),
      botReply: (botReply || current?.botReply || '').slice(0, 2000),
      lastInteractionAt: Date.now(),
      until: Date.now() + this.durationMs,
      pending: false,
      revision: ++this.nextRevision,
    });
  }

  public clear(groupId: string, userId?: string): void {
    if (userId) this.groups.get(groupId)?.delete(userId);
    else this.groups.delete(groupId);
  }
}
