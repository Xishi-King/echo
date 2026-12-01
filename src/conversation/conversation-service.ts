import type { SourceType } from '../services/types.js';

export interface ConversationTurn {
  userText: string;
  assistantText: string;
  sourceType: SourceType;
  messageTime: Date;
}

export interface AddConversationTurnInput extends ConversationTurn {
  chatKey: string;
  userId: string;
  groupId?: string;
}

export interface ConversationService {
  getRecentTurns(chatKey: string, limit: number, since: Date): Promise<ConversationTurn[]>;
  getContextTurns?(chatKey: string, before: Date, maxTokens: number): Promise<ConversationTurn[]>;
  addTurn(input: AddConversationTurnInput): Promise<void>;
}

export class InMemoryConversationService implements ConversationService {
  private readonly turns = new Map<string, ConversationTurn[]>();

  public async getRecentTurns(
    chatKey: string,
    limit: number,
    since: Date,
  ): Promise<ConversationTurn[]> {
    return (this.turns.get(chatKey) ?? [])
      .filter((turn) => turn.messageTime >= since)
      .slice(-limit)
      .map((turn) => ({ ...turn }));
  }

  public async addTurn(input: AddConversationTurnInput): Promise<void> {
    const existing = this.turns.get(input.chatKey) ?? [];
    existing.push({
      userText: input.userText,
      assistantText: input.assistantText,
      sourceType: input.sourceType,
      messageTime: input.messageTime,
    });
    this.turns.set(input.chatKey, existing);
  }
}
