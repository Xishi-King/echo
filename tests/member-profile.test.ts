import type { FastifyBaseLogger } from 'fastify';
import { describe, expect, it } from 'vitest';

import {
  decideGroupVoiceReply,
  InMemoryMemberProfileStore,
  MemberProfileService,
  textMentionsName,
} from '../src/members/member-profile-service.js';
import type { OneBotHttpApi } from '../src/onebot/types.js';

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
  trace: () => undefined,
  fatal: () => undefined,
  child: () => silentLogger,
} as unknown as FastifyBaseLogger;

function fakeApi(
  members: Record<string, Array<{ userId: string; nickname?: string; card?: string }>>,
) {
  return {
    getGroupMemberList: async (groupId: string) => members[groupId] ?? [],
    getStrangerInfo: async (userId: string) => ({ userId, nickname: '陌生人' }),
  } as unknown as OneBotHttpApi;
}

describe('name mention matching', () => {
  it('matches Chinese names and English names at word boundaries', () => {
    expect(textMentionsName('思雅姐你快来', '思雅')).toBe(true);
    expect(textMentionsName('思雅姐你快来', '机器人')).toBe(false);
    expect(textMentionsName('Ella is here', 'Ella')).toBe(true);
    expect(textMentionsName('look at this umbrella', 'Ella')).toBe(false);
    expect(textMentionsName('hi', 'hi')).toBe(false);
  });
});

describe('decideGroupVoiceReply', () => {
  const memberNames = [
    { qqId: '20001', names: ['思雅', '思雅姐'] },
    { qqId: '20002', names: ['Ella'] },
  ];
  const botNames = ['老师', '助教', '机器人', '小助手', 'Milestone'];

  it('ignores voice clearly addressed to another member', () => {
    expect(decideGroupVoiceReply('思雅姐你快来', memberNames, '999', botNames)).toBe(
      'ignore_other_person',
    );
    expect(decideGroupVoiceReply('Ella please help me', memberNames, '999', botNames)).toBe(
      'ignore_other_person',
    );
  });

  it('replies when the bot is addressed', () => {
    expect(decideGroupVoiceReply('小助手，第一句怎么读', memberNames, '999', botNames)).toBe(
      'reply',
    );
    expect(decideGroupVoiceReply('老师，这句怎么连读', memberNames, '999', botNames)).toBe('reply');
  });

  it('replies when nobody is mentioned', () => {
    expect(decideGroupVoiceReply('第一句怎么读', memberNames, '999', botNames)).toBe('reply');
    expect(
      decideGroupVoiceReply('What does procrastination mean?', memberNames, '999', botNames),
    ).toBe('reply');
  });
});

describe('MemberProfileService', () => {
  it('prefers group card over nickname and refreshes when the card changes', async () => {
    let members = [{ userId: '10001', nickname: '小明', card: '小K' }];
    const api = {
      getGroupMemberList: async () => members,
      getStrangerInfo: async (userId: string) => ({ userId, nickname: '小明' }),
    } as unknown as OneBotHttpApi;
    const store = new InMemoryMemberProfileStore();
    const service = new MemberProfileService({
      api,
      store,
      ttlMinutes: 0,
      botAliases: ['机器人'],
      logger: silentLogger,
    });

    expect(await service.resolveDisplayName('10001', '20001')).toBe('小K');
    members = [{ userId: '10001', nickname: '小明', card: '小K2' }];
    expect(await service.resolveDisplayName('10001', '20001')).toBe('小K2');
  });

  it('falls back to QQ nickname for private chats', async () => {
    const store = new InMemoryMemberProfileStore();
    const service = new MemberProfileService({
      api: {
        getStrangerInfo: async (userId: string) => ({ userId, nickname: '小K' }),
      } as unknown as OneBotHttpApi,
      store,
      ttlMinutes: 0,
      botAliases: ['机器人'],
      logger: silentLogger,
    });

    expect(await service.resolveDisplayName('10001')).toBe('小K');
  });

  it('collects member names and bot names from aliases and group card', async () => {
    const api = fakeApi({
      '20001': [
        { userId: '999', nickname: '机器人本机', card: 'Milestone' },
        { userId: '10001', nickname: '小明', card: '思雅姐' },
      ],
    });
    const service = new MemberProfileService({
      api,
      store: new InMemoryMemberProfileStore(),
      ttlMinutes: 0,
      botAliases: ['老师', '小助手'],
      logger: silentLogger,
    });

    const names = await service.getGroupMemberNames('20001');
    expect(names).toContainEqual({ qqId: '10001', names: ['思雅姐', '小明'] });
    const botNames = await service.getBotNames('20001', '999');
    expect(botNames).toEqual(expect.arrayContaining(['老师', '小助手', '机器人', 'Milestone']));
  });
});
