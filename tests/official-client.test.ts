import type { QQBot, QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';

import { loadConfig } from '../src/config/env.js';
import { OfficialQqClient, officialProfilesSchema } from '../src/qq-official/official-client.js';

const config = () =>
  loadConfig({
    QQ_TRANSPORT: 'official',
    QQ_OFFICIAL_APP_ID: 'test-app',
    QQ_OFFICIAL_APP_SECRET: 'test-secret',
    LOG_LEVEL: 'silent',
  });
function message(overrides: Partial<QQBotInboundMessage> = {}): QQBotInboundMessage {
  return {
    rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    kind: 'group',
    senderId: 'student-a',
    content: 'hello',
    messageId: 'message-a',
    timestamp: new Date().toISOString(),
    groupOpenid: 'group-a',
    raw: {
      id: 'message-a',
      content: 'hello',
      timestamp: new Date().toISOString(),
      author: { member_openid: 'student-a' },
      group_openid: 'group-a',
    },
    replyTarget: { scope: 'group', targetId: 'group-a', msgId: 'message-a' },
    ...overrides,
  };
}
function create() {
  const sendText = vi.fn().mockResolvedValue({ id: 'outgoing-a' });
  const profiles = officialProfilesSchema.parse({
    groups: { 'group-a': { name: 'M1 测试班' }, 'group-b': { name: 'M4 测试班' } },
  });
  const client = new OfficialQqClient(config(), pino({ level: 'silent' }), profiles, {
    sendText,
  } as unknown as QQBot);
  return { client, sendText };
}

describe('official QQ adapter (offline, no paid API calls)', () => {
  it('keeps the existing transport as the default and rejects incomplete credentials', () => {
    expect(loadConfig({}).QQ_TRANSPORT).toBe('onebot');
    expect(() => loadConfig({ QQ_TRANSPORT: 'official' })).toThrow();
    expect(() =>
      loadConfig({
        QQ_TRANSPORT: 'official',
        QQ_OFFICIAL_APP_ID: 'a',
        QQ_OFFICIAL_APP_SECRET: 'b',
        BOT_QQ: '123',
      }),
    ).toThrow();
    expect(config().BOT_QQ).toBe('official-bot:test-app');
  });
  it('requires class-level mapping, never infers a level from an unrelated group', () => {
    const { client } = create();
    expect(client.translate(message({ groupOpenid: 'unconfigured' }))).toBeUndefined();
    expect(() => officialProfilesSchema.parse({ groups: { a: { name: '未标级别' } } })).toThrow();
  });
  it('namespaces students and messages by scope and does not fabricate @ mentions', () => {
    const { client } = create();
    const a = client.translate(message())!;
    const b = client.translate(
      message({
        groupOpenid: 'group-b',
        rawEventType: 'GROUP_MESSAGE_CREATE',
        replyTarget: { scope: 'group', targetId: 'group-b', msgId: 'message-a' },
      }),
    )!;
    expect(a.user_id).not.toBe(b.user_id);
    expect(a.message_id).not.toBe(b.message_id);
    expect((b.message as { type: string }[]).some((segment) => segment.type === 'at')).toBe(false);
    expect(client.translate(message())).toBeUndefined();
  });
  it('sends each group answer with the exact original message and refuses cross-group replies', async () => {
    const { client, sendText } = create();
    const event = client.translate(message())!;
    const segments = [
      { type: 'reply', data: { id: event.message_id } },
      { type: 'text', data: { text: 'answer' } },
    ];
    await client.sendGroupMessage(String(event.group_id), segments);
    expect(sendText).toHaveBeenCalledWith(
      { scope: 'group', targetId: 'group-a', msgId: 'message-a' },
      'answer',
    );
    await expect(client.sendGroupMessage('another-group', segments)).rejects.toThrow('同一会话');
  });
  it('does not attach a late private reply to a newer question', async () => {
    const { client, sendText } = create();
    const first = client.translate(
      message({
        kind: 'c2c',
        groupOpenid: undefined,
        replyTarget: { scope: 'c2c', targetId: 'student-a', msgId: 'first' },
        messageId: 'first',
      }),
    )!;
    client.translate(
      message({
        kind: 'c2c',
        groupOpenid: undefined,
        replyTarget: { scope: 'c2c', targetId: 'student-a', msgId: 'second' },
        messageId: 'second',
      }),
    );
    await client.sendPrivateMessage(
      String(first.user_id),
      [{ type: 'text', data: { text: 'first-answer' } }],
      String(first.message_id),
    );
    expect(sendText).toHaveBeenCalledWith(
      { scope: 'c2c', targetId: 'student-a', msgId: 'first' },
      'first-answer',
    );
    await expect(
      client.sendPrivateMessage('other-student', [], String(first.message_id)),
    ).rejects.toThrow();
  });
  it('uses only actual audio attachments, rejects unknown references', async () => {
    const { client } = create();
    const event = client.translate(
      message({
        attachments: [
          {
            content_type: 'audio/silk',
            url: 'https://example.test/audio.silk',
            voice_wav_url: 'https://example.test/audio.wav',
          },
        ],
      }),
    )!;
    const segment = (event.message as { type: string; data: Record<string, string> }[]).find(
      (entry) => entry.type === 'record',
    )!;
    expect(await client.getRecord(segment.data.file!)).toEqual({
      url: 'https://example.test/audio.wav',
    });
    await expect(client.getRecord('file:///etc/passwd')).rejects.toThrow();
  });
  it('uses verified profile mappings to retain old IDs; never matches by similar names', async () => {
    const profiles = officialProfilesSchema.parse({
      groups: {
        'group-a': {
          name: 'M1 班',
          localId: 'old-group',
          members: { 'student-a': { name: '班主任', localId: 'old-user' } },
        },
      },
    });
    const client = new OfficialQqClient(config(), pino({ level: 'silent' }), profiles, {} as QQBot);
    const event = client.translate(message())!;
    expect(event.group_id).toBe('old-group');
    expect(event.user_id).toBe('old-user');
    expect(await client.getGroupInfo('old-group')).toEqual({ groupId: 'old-group', name: 'M1 班' });
  });
  it('keeps quote caches in their own conversation', async () => {
    const { client } = create();
    const a = client.translate(message({ msgIdx: '1' }))!;
    const b = client.translate(
      message({
        messageId: 'b',
        groupOpenid: 'group-b',
        refMsgIdx: '1',
        replyTarget: { scope: 'group', targetId: 'group-b', msgId: 'b' },
      }),
    )!;
    expect((b.message as { type: string }[]).some((segment) => segment.type === 'reply')).toBe(
      false,
    );
    expect((await client.getMessage(String(a.message_id))).text).toBe('hello');
  });
});
