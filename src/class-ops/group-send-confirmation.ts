import { OneBotDeliveryRejected } from '../onebot/http-client.js';
import { setTimeout as sleep } from 'node:timers/promises';
import type { OneBotMessageSegment, OneBotSentMessage } from '../onebot/types.js';

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function messageId(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const id = String(value);
  return /^-?[1-9]\d*$/u.test(id) && Number.isSafeInteger(Number(id)) ? id : undefined;
}

function fingerprint(message: unknown): string | undefined {
  if (!Array.isArray(message)) return undefined;
  const text: string[] = [];
  const recipients: string[] = [];
  let quoted: string | undefined;
  for (const part of message) {
    const segment = object(part);
    const data = object(segment?.data);
    if (segment?.type === 'text' && typeof data?.text === 'string') {
      text.push(data.text);
    } else if (segment?.type === 'at' && /^\d+$/u.test(String(data?.qq))) {
      recipients.push(String(data!.qq));
    } else if (segment?.type === 'reply' && !quoted) {
      quoted = messageId(data?.id);
      if (!quoted) return undefined;
    } else {
      return undefined;
    }
  }
  const body = text.join('').replace(/\r\n/gu, '\n').trim();
  return body && recipients.length
    ? JSON.stringify([body, recipients.sort(), quoted ?? null])
    : undefined;
}

interface GroupNoticeOptions {
  groupId: string;
  botId?: string;
  segments: OneBotMessageSegment[];
  send(): Promise<OneBotSentMessage>;
  history(): Promise<unknown[]>;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

/** Perform one write only; reconcile an ambiguous result via a bounded read. */
export async function sendGroupNoticeWithConfirmation(
  options: GroupNoticeOptions,
): Promise<string> {
  const now = options.now ?? Date.now;
  const wait = options.wait ?? sleep;
  const startedAt = now();
  try {
    const id = messageId((await options.send()).messageId);
    if (id) return id;
  } catch (error) {
    if (error instanceof OneBotDeliveryRejected) throw error;
    // The gateway can report failure after QQ already accepted the message.
  }

  const expected = fingerprint(options.segments);
  if (expected && options.botId) {
    for (const delay of [2200, 2400]) {
      await wait(delay);
      if (now() - startedAt > 25_000) break;
      let entries: unknown[];
      try {
        entries = await options.history();
      } catch {
        continue;
      }
      const latest = now();
      if (latest - startedAt > 30_000) break;
      const matches = new Set<string>();
      for (const item of entries) {
        const event = object(item);
        const id = messageId(event?.message_id);
        if (!event || !id || String(event.group_id) !== options.groupId) continue;
        if (event.message_type !== undefined && event.message_type !== 'group') continue;
        const author = event.user_id ?? object(event.sender)?.user_id;
        const sender = object(event.sender)?.user_id;
        if (
          String(author) !== options.botId ||
          (sender !== undefined && String(sender) !== options.botId)
        )
          continue;
        const second = Number(event.time);
        // QQ has second-level timestamps. Do not attribute a same-second older
        // identical message to this attempt; leave it unconfirmed instead.
        if (
          !Number.isInteger(second) ||
          second <= Math.floor(startedAt / 1000) ||
          second > Math.floor(latest / 1000)
        )
          continue;
        if (fingerprint(event.message) === expected) matches.add(id);
      }
      if (matches.size > 1) break;
      if (matches.size === 1) return matches.values().next().value!;
    }
  }
  throw Error('群发送未确认');
}
