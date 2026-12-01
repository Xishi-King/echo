import type { StudentMemoryStore } from '../memory/student-memory.js';
import { buildChatKey } from '../services/types.js';

export class SpeechPreferences {
  private readonly pending = new Map<string, Promise<void>>();
  public constructor(private readonly memory: StudentMemoryStore) {}

  public async mode(userId: string, groupId?: string): Promise<'on' | 'off' | undefined> {
    const chatKey = buildChatKey(userId, groupId);
    await this.pending.get(chatKey);
    const entry = this.memory.getLatestByKind
      ? await this.memory.getLatestByKind(chatKey, 'voice_setting')
      : (await this.memory.getRecent(chatKey, 500)).find((note) => note.kind === 'voice_setting');
    if (!entry) return undefined;
    return entry.content === 'on' ? 'on' : 'off';
  }

  public async isEnabled(userId: string, groupId?: string): Promise<boolean> {
    return (await this.mode(userId, groupId)) === 'on';
  }

  public async set(userId: string, groupId: string | undefined, enabled: boolean): Promise<void> {
    const chatKey = buildChatKey(userId, groupId);
    const previous = this.pending.get(chatKey) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        await this.memory.deleteByKind(chatKey, 'voice_setting');
        await this.memory.remember({
          chatKey,
          userId,
          groupId,
          kind: 'voice_setting',
          content: enabled ? 'on' : 'off',
          sourceType: 'voice_preference',
        });
      });
    this.pending.set(chatKey, next);
    try {
      await next;
    } finally {
      if (this.pending.get(chatKey) === next) this.pending.delete(chatKey);
    }
  }
}
