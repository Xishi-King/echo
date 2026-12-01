import type { ConversationTurn } from './conversation-service.js';

// This is a deliberately cautious local estimate, not DeepSeek's billing tokenizer.
// Use common word-runs for ASCII; reserve extra for uncommon Unicode and model framing.
export function estimateTextTokens(text: string): number {
  let estimate = 0;
  for (const match of text.matchAll(/[A-Za-z]+|[0-9]+|[\t\n\r ]+|[\u3400-\u9fff]+|[\x00-\x7f]|[^]/gu)) {
    const run = match[0];
    const code = run.codePointAt(0)!;
    if (/^[A-Za-z]/u.test(run)) estimate += Math.ceil(run.length / 2.5);
    else if (/^[0-9]/u.test(run)) estimate += Math.ceil(run.length / 2);
    else if (/^[\t\n\r ]/u.test(run)) estimate += Math.ceil(run.length / 2);
    else if (code < 128 || (code >= 0x3400 && code <= 0x9fff)) estimate += run.length;
    else estimate += code > 0xffff ? 4 : 3;
  }
  return estimate;
}

export function estimateTurnTokens(turn: ConversationTurn): number {
  return 24 + estimateTextTokens(escapeHistoryText(turn.userText)) +
    estimateTextTokens(escapeHistoryText(turn.assistantText));
}

export function escapeHistoryText(text: string): string {
  return text.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
}

export function latestTurnsWithinBudget(turns: ConversationTurn[], maxTokens: number): ConversationTurn[] {
  let first = turns.length;
  while (first > 0) {
    maxTokens -= estimateTurnTokens(turns[first - 1]!);
    if (maxTokens < 0) break;
    first--;
  }
  return first === 0 ? turns : turns.slice(first);
}

/** Keep older conversations useful without resending account secrets in the extended history. */
export function safeLongContextTurn(turn: ConversationTurn): boolean {
  const secret = /(?:api[ _-]?key|access[ _-]?token|app[ _-]?secret|bearer|登录密码|访问令牌|验证码|密码|密钥)\s*[:：=]\s*\S|\bsk-[a-z\d_-]{12,}\b/iu;
  return !secret.test(turn.userText) && !secret.test(turn.assistantText);
}
