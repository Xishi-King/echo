import type { PrismaClient } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';

import type { ConversationTurn } from '../conversation/conversation-service.js';
import type { MentionedMember } from '../services/types.js';

export interface SocialIncomingContext {
  userId: string;
  groupId?: string;
  chatKey: string;
  sourceType: string;
  text: string;
  messageTime: Date;
  mentionedMembers?: MentionedMember[];
}

export interface SocialContextService {
  initialize(): Promise<void>;
  recordIncoming(input: SocialIncomingContext): Promise<void>;
  buildHints(input: SocialIncomingContext, history: ConversationTurn[]): Promise<string[]>;
}

interface AliasIndex {
  byName: Map<string, Set<string>>;
  byUser: Map<string, Set<string>>;
}

interface MentionPayload {
  from?: string;
  text?: string;
  chatKey?: string;
  sourceType?: string;
}

const CACHE_TTL_MS = 60_000;
const SCAN_WINDOW_MS = 24 * 60 * 60 * 1000;
const FRIEND_WINDOW_MS = 48 * 60 * 60 * 1000;
const MAX_SNIPPET = 80;

const QQ_SELF_INTRO_PATTERN = /我是来自群聊[“"「『]([^”"」』]*)[”"」』]?的(.+)$/u;
const SELF_INTRO_PREFIX_PATTERN = /(?:我是|我叫|我的名字(?:是|叫)?|可以叫我|叫我)(.+)$/u;
const CHINESE_RUN_PATTERN = /[\u4e00-\u9fff]{2,4}/gu;
const LATIN_RUN_PATTERN = /[A-Za-z][A-Za-z0-9.'-]{1,}/gu;
const NAME_SEPARATOR_PATTERN = /[·・.．,，、_\-—～~、\s]+/u;
const CHINESE_NAME_PATTERN = /^[\u4e00-\u9fff]{2,4}$/u;
const LATIN_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9.'-]{1,}$/u;
const ROLE_OR_FILLER_PATTERN =
  /(?:机器人|助教|老师|同学|班级|群主|超级|泥萌|快乐|无敌|宝宝|姐姐|哥哥|的)/u;
const COMMON_ENGLISH_WORDS = new Set([
  'the',
  'and',
  'for',
  'are',
  'you',
  'your',
  'not',
  'but',
  'can',
  'all',
  'our',
  'with',
  'from',
  'have',
  'has',
  'was',
  'were',
  'will',
  'would',
  'could',
  'should',
  'what',
  'when',
  'where',
  'who',
  'why',
  'how',
  'one',
  'two',
  'new',
  'echo',
  'bot',
  'robot',
]);
const REFERENCE_PATTERN =
  /(?:他|她|他们|她们|对方|那位|这位|那个人|加你|刚才|提到我|记得我|之前说|你们)|(?:him|her|he|she|that person|mentioned me|remember me)/iu;

function looksLikeNameToken(token: string): boolean {
  const normalized = token.trim();
  if (!normalized) return false;
  if (CHINESE_NAME_PATTERN.test(normalized)) {
    return !ROLE_OR_FILLER_PATTERN.test(normalized);
  }
  if (!LATIN_NAME_PATTERN.test(normalized)) return false;
  const letters = normalized.replace(/[^a-z]/giu, '');
  if (letters.length < 3) return false;
  return !COMMON_ENGLISH_WORDS.has(normalized.toLowerCase());
}

function extractNameTokens(value: string): string[] {
  const found = new Set<string>();
  const addIfName = (token: string): void => {
    if (looksLikeNameToken(token)) found.add(token);
  };
  for (const piece of value.split(NAME_SEPARATOR_PATTERN)) {
    const cleaned = piece.replace(/[^\p{L}\p{N}.'-]/gu, '');
    if (!cleaned) continue;
    addIfName(cleaned);
    for (const match of cleaned.matchAll(LATIN_RUN_PATTERN)) addIfName(match[0]);
    for (const match of cleaned.matchAll(CHINESE_RUN_PATTERN)) addIfName(match[0]);
  }
  for (const match of value.matchAll(LATIN_RUN_PATTERN)) addIfName(match[0]);
  return [...found];
}

function parseSelfIntroducedNames(text: string): string[] {
  let candidate: string | undefined;
  const qqIntro = text.match(QQ_SELF_INTRO_PATTERN);
  if (qqIntro) {
    candidate = qqIntro[2];
  } else {
    const prefixIntro = text.match(SELF_INTRO_PREFIX_PATTERN);
    candidate = prefixIntro?.[1];
  }
  if (!candidate) return [];
  const tail = candidate
    .replace(/^[\s:：,，、]+/u, '')
    .replace(/[。！？!?,.，、\s]+$/u, '')
    .trim();
  if (!tail) return [];
  const names = new Set<string>();
  for (const match of tail.matchAll(LATIN_RUN_PATTERN)) {
    if (looksLikeNameToken(match[0])) names.add(match[0]);
  }
  for (const match of tail.matchAll(CHINESE_RUN_PATTERN)) {
    if (looksLikeNameToken(match[0])) names.add(match[0]);
  }
  return [...names];
}

function relativeTimeText(date: Date, now = Date.now()): string {
  const elapsed = Math.max(0, now - date.getTime());
  if (elapsed < 60_000) return '刚刚';
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return `${days} 天前`;
}

function parseMentionPayload(content: string): MentionPayload | undefined {
  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const record = parsed as Record<string, unknown>;
    const result: MentionPayload = {};
    if (typeof record.from === 'string') result.from = record.from;
    if (typeof record.text === 'string') result.text = record.text;
    if (typeof record.chatKey === 'string') result.chatKey = record.chatKey;
    if (typeof record.sourceType === 'string') result.sourceType = record.sourceType;
    return result;
  } catch {
    return undefined;
  }
}

function matchesNameInText(key: string, lowerText: string): boolean {
  if (/[\u4e00-\u9fff]/u.test(key)) return lowerText.includes(key);
  if (key.length < 3) return false;
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'iu').test(lowerText);
}

function findPersonIdsInText(
  text: string,
  index: AliasIndex,
  excludeUserId: string,
  botQqId: string,
): Set<string> {
  const lowerText = text.toLowerCase();
  const result = new Set<string>();
  for (const [key, candidates] of index.byName) {
    if (!matchesNameInText(key, lowerText)) continue;
    const remaining = [...candidates].filter(
      (candidate) => candidate !== excludeUserId && candidate !== botQqId,
    );
    if (remaining.length !== 1) continue;
    const [personId] = remaining;
    if (personId) result.add(personId);
  }
  return result;
}

export class PrismaSocialContextService implements SocialContextService {
  private aliasIndex?: AliasIndex;
  private aliasLoadedAt = 0;

  public constructor(
    private readonly prisma: PrismaClient,
    private readonly logger: FastifyBaseLogger,
    private readonly botQqId: string,
  ) {}

  public async initialize(): Promise<void> {
    try {
      await this.backfillRecentHistory();
      this.logger.info({}, '人物关系索引已初始化（已回扫最近对话）');
    } catch (error) {
      this.logger.warn({ err: error }, '人物关系历史回扫失败（不影响正常回复）');
    }
  }

  public async recordIncoming(input: SocialIncomingContext): Promise<void> {
    try {
      const learnedAliases = await this.learnSelfIntroducedAliases(input);
      if (learnedAliases.length > 0) {
        await this.backfillMentionsForAliases(input, learnedAliases);
      }
      await this.ensureFriendEvent(input);
      await this.recordTextMentions(input);
    } catch (error) {
      this.logger.warn({ err: error }, '记录人物关系失败（不影响回复）');
    }
  }

  public async buildHints(
    input: SocialIncomingContext,
    history: ConversationTurn[],
  ): Promise<string[]> {
    try {
      const index = await this.getAliasIndex();
      const hints: string[] = [];
      const contextPersonIds = new Set<string>();
      for (const personId of findPersonIdsInText(input.text, index, input.userId, this.botQqId)) {
        contextPersonIds.add(personId);
      }
      if (REFERENCE_PATTERN.test(input.text) || history.length < 2) {
        for (const turn of history.slice(-3)) {
          for (const personId of findPersonIdsInText(
            turn.userText,
            index,
            input.userId,
            this.botQqId,
          )) {
            contextPersonIds.add(personId);
          }
        }
      }
      for (const personId of contextPersonIds) {
        const facts = await this.collectRelationFacts(input, personId);
        if (facts.length === 0) continue;
        const label = this.describePerson(index, personId);
        hints.push(`本条消息/上下文提到的人：${label}（QQ ${personId}）。${facts.join('；')}。`);
      }
      const incomingMentions = await this.collectIncomingMentions(input, index, history);
      for (const hint of incomingMentions) hints.push(hint);
      return hints;
    } catch (error) {
      this.logger.warn({ err: error }, '构建人物关系提示失败（不影响回复）');
      return [];
    }
  }

  private async getAliasIndex(): Promise<AliasIndex> {
    const now = Date.now();
    if (this.aliasIndex && now - this.aliasLoadedAt < CACHE_TTL_MS) return this.aliasIndex;
    const byName = new Map<string, Set<string>>();
    const byUser = new Map<string, Set<string>>();
    const add = (qqId: string, rawName: string): void => {
      for (const token of extractNameTokens(rawName)) {
        const key = token.toLowerCase();
        if (!key) continue;
        let ids = byName.get(key);
        if (!ids) {
          ids = new Set();
          byName.set(key, ids);
        }
        ids.add(qqId);
        let names = byUser.get(qqId);
        if (!names) {
          names = new Set();
          byUser.set(qqId, names);
        }
        names.add(token);
      }
    };
    const aliasRows = await this.prisma.studentMemory.findMany({
      where: { kind: 'alias' },
      select: { userId: true, content: true },
    });
    for (const row of aliasRows) add(row.userId, row.content);
    const groupMembers = await this.prisma.groupMemberProfile.findMany();
    for (const member of groupMembers) {
      if (member.card) add(member.qqId, member.card);
      if (member.nickname) add(member.qqId, member.nickname);
    }
    const userProfiles = await this.prisma.userProfile.findMany();
    for (const profile of userProfiles) {
      if (profile.nickname) add(profile.qqId, profile.nickname);
    }
    this.aliasIndex = { byName, byUser };
    this.aliasLoadedAt = now;
    return this.aliasIndex;
  }

  private async learnSelfIntroducedAliases(input: SocialIncomingContext): Promise<string[]> {
    const learned: string[] = [];
    for (const name of parseSelfIntroducedNames(input.text)) {
      const existing = await this.prisma.studentMemory.findFirst({
        where: { userId: input.userId, kind: 'alias', content: name },
        select: { id: true },
      });
      if (existing) continue;
      await this.prisma.studentMemory.create({
        data: {
          chatKey: `identity:${input.userId}`,
          userId: input.userId,
          kind: 'alias',
          content: name,
          sourceType: input.sourceType,
        },
      });
      learned.push(name);
    }
    if (learned.length > 0) this.aliasLoadedAt = 0;
    return learned;
  }

  private async ensureFriendEvent(input: SocialIncomingContext): Promise<void> {
    if (input.groupId) return;
    const existing = await this.prisma.studentMemory.findFirst({
      where: { userId: input.userId, kind: 'friend_add' },
      select: { id: true },
    });
    if (existing) return;
    await this.prisma.studentMemory.create({
      data: {
        chatKey: `friend:${input.userId}`,
        userId: input.userId,
        kind: 'friend_add',
        content: input.text.trim().slice(0, MAX_SNIPPET) || '（空消息）',
        sourceType: input.sourceType,
      },
    });
  }

  private async recordTextMentions(input: SocialIncomingContext): Promise<void> {
    const index = await this.getAliasIndex();
    const targets = new Set<string>();
    for (const personId of findPersonIdsInText(input.text, index, input.userId, this.botQqId)) {
      targets.add(personId);
    }
    for (const member of input.mentionedMembers ?? []) {
      const memberId = member.userId;
      if (memberId && memberId !== input.userId && memberId !== this.botQqId) {
        targets.add(memberId);
      }
    }
    for (const target of targets) {
      const snippet =
        input.text.trim().slice(0, MAX_SNIPPET) ||
        `@${input.mentionedMembers?.find((member) => member.userId === target)?.displayName ?? target}`;
      const content = JSON.stringify({
        from: input.userId,
        text: snippet,
        chatKey: input.chatKey,
        sourceType: input.sourceType,
      });
      const duplicate = await this.prisma.studentMemory.findFirst({
        where: {
          userId: target,
          kind: 'mention',
          content,
          createdAt: { gte: new Date(Date.now() - SCAN_WINDOW_MS) },
        },
        select: { id: true },
      });
      if (duplicate) continue;
      await this.prisma.studentMemory.create({
        data: {
          chatKey: `mention:${target}`,
          userId: target,
          groupId: input.groupId,
          kind: 'mention',
          content,
          sourceType: input.sourceType,
        },
      });
    }
  }

  private async backfillMentionsForAliases(
    input: SocialIncomingContext,
    aliases: string[],
  ): Promise<void> {
    const since = new Date(Date.now() - SCAN_WINDOW_MS);
    for (const alias of aliases) {
      const turns = await this.prisma.conversationTurn.findMany({
        where: { messageTime: { gte: since }, userText: { contains: alias } },
        select: { userId: true, userText: true, chatKey: true, sourceType: true },
        orderBy: { messageTime: 'desc' },
        take: 30,
      });
      const groupEntries = await this.prisma.groupMemoryEntry.findMany({
        where: { createdAt: { gte: since }, text: { contains: alias } },
        select: { userId: true, text: true, groupId: true },
        orderBy: { createdAt: 'desc' },
        take: 30,
      });
      for (const turn of turns) {
        if (turn.userId === input.userId || turn.userId === this.botQqId) continue;
        await this.createMentionIfMissing({
          targetUserId: input.userId,
          fromUserId: turn.userId,
          snippet: turn.userText.slice(0, MAX_SNIPPET),
          chatKey: turn.chatKey,
          sourceType: turn.sourceType,
        });
      }
      for (const entry of groupEntries) {
        if (!entry.userId || entry.userId === input.userId || entry.userId === this.botQqId) {
          continue;
        }
        await this.createMentionIfMissing({
          targetUserId: input.userId,
          fromUserId: entry.userId,
          snippet: entry.text.slice(0, MAX_SNIPPET),
          chatKey: `group:${entry.groupId}`,
          sourceType: 'group_text',
        });
      }
    }
  }

  private async backfillRecentHistory(): Promise<void> {
    const index = await this.getAliasIndex();
    const since = new Date(Date.now() - SCAN_WINDOW_MS);
    const turns = await this.prisma.conversationTurn.findMany({
      where: { messageTime: { gte: since } },
      select: { userId: true, userText: true, chatKey: true, sourceType: true },
      orderBy: { messageTime: 'asc' },
      take: 500,
    });
    for (const turn of turns) {
      if (turn.userId === this.botQqId) continue;
      const targets = findPersonIdsInText(turn.userText, index, turn.userId, this.botQqId);
      for (const target of targets) {
        await this.createMentionIfMissing({
          targetUserId: target,
          fromUserId: turn.userId,
          snippet: turn.userText.slice(0, MAX_SNIPPET),
          chatKey: turn.chatKey,
          sourceType: turn.sourceType,
        });
      }
    }
    const groupEntries = await this.prisma.groupMemoryEntry.findMany({
      where: { createdAt: { gte: since } },
      select: { userId: true, text: true, groupId: true },
      orderBy: { createdAt: 'asc' },
      take: 500,
    });
    for (const entry of groupEntries) {
      if (!entry.userId || entry.userId === this.botQqId) continue;
      const targets = findPersonIdsInText(entry.text, index, entry.userId, this.botQqId);
      for (const target of targets) {
        await this.createMentionIfMissing({
          targetUserId: target,
          fromUserId: entry.userId,
          snippet: entry.text.slice(0, MAX_SNIPPET),
          chatKey: `group:${entry.groupId}`,
          sourceType: 'group_text',
        });
      }
    }
  }

  private async createMentionIfMissing(options: {
    targetUserId: string;
    fromUserId: string;
    snippet: string;
    chatKey: string;
    sourceType: string;
  }): Promise<void> {
    const content = JSON.stringify({
      from: options.fromUserId,
      text: options.snippet,
      chatKey: options.chatKey,
      sourceType: options.sourceType,
    });
    const duplicate = await this.prisma.studentMemory.findFirst({
      where: {
        userId: options.targetUserId,
        kind: 'mention',
        content,
        createdAt: { gte: new Date(Date.now() - SCAN_WINDOW_MS) },
      },
      select: { id: true },
    });
    if (duplicate) return;
    await this.prisma.studentMemory.create({
      data: {
        chatKey: `mention:${options.targetUserId}`,
        userId: options.targetUserId,
        kind: 'mention',
        content,
        sourceType: options.sourceType,
      },
    });
  }

  private async collectRelationFacts(
    input: SocialIncomingContext,
    targetUserId: string,
  ): Promise<string[]> {
    const facts: string[] = [];
    const friendRow = await this.prisma.studentMemory.findFirst({
      where: { userId: targetUserId, kind: 'friend_add' },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true, content: true },
    });
    if (friendRow && Date.now() - friendRow.createdAt.getTime() < FRIEND_WINDOW_MS) {
      const timeText = relativeTimeText(friendRow.createdAt);
      const snippet = friendRow.content.trim();
      facts.push(
        `${timeText}刚第一次私聊你/加你好友${snippet ? `，第一条消息是「${snippet.slice(0, 30)}」` : ''}`,
      );
    }
    const mentions = await this.prisma.studentMemory.findMany({
      where: {
        userId: targetUserId,
        kind: 'mention',
        createdAt: { gte: new Date(Date.now() - SCAN_WINDOW_MS) },
      },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    for (const row of mentions) {
      const payload = parseMentionPayload(row.content);
      if (!payload?.from || !payload.text || payload.from !== input.userId) continue;
      const channel = payload.sourceType?.startsWith('group') ? '群里' : '私聊里';
      facts.push(
        `${relativeTimeText(row.createdAt)}你在${channel}提到过他/她：「${payload.text.slice(0, 40)}」`,
      );
      break;
    }
    return facts.slice(0, 2);
  }

  private async collectIncomingMentions(
    input: SocialIncomingContext,
    index: AliasIndex,
    history: ConversationTurn[],
  ): Promise<string[]> {
    const recentFriend = await this.prisma.studentMemory.findFirst({
      where: {
        userId: input.userId,
        kind: 'friend_add',
        createdAt: { gte: new Date(Date.now() - 30 * 60 * 1000) },
      },
      select: { id: true },
    });
    const textAsksAboutMention = /(?:提到我|提起我|记得我吗|说过我|提过我|听说)/u.test(input.text);
    if (!textAsksAboutMention && !recentFriend && history.length >= 2) return [];
    const rows = await this.prisma.studentMemory.findMany({
      where: {
        userId: input.userId,
        kind: 'mention',
        createdAt: { gte: new Date(Date.now() - SCAN_WINDOW_MS) },
      },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    const latestByFrom = new Map<string, (typeof rows)[number]>();
    for (const row of rows) {
      const payload = parseMentionPayload(row.content);
      if (!payload?.from || !payload.text || payload.from === input.userId) continue;
      if (payload.chatKey === input.chatKey) continue;
      const existing = latestByFrom.get(payload.from);
      if (!existing || row.createdAt > existing.createdAt) latestByFrom.set(payload.from, row);
    }
    const hints: string[] = [];
    for (const [fromUserId, row] of latestByFrom) {
      const payload = parseMentionPayload(row.content);
      if (!payload?.text) continue;
      const fromName = this.describePerson(index, fromUserId);
      const channel = payload.sourceType?.startsWith('group') ? '群里' : '私聊里';
      hints.push(
        `跨会话人物提醒：${fromName}（QQ ${fromUserId}）${relativeTimeText(row.createdAt)}在${channel}提到你：「${payload.text.slice(0, 50)}」。` +
          `对方或你提起这件事时，可以自然接话（比如承认“知道，${fromName}刚才提过你”）；` +
          `但不要把这个人的原话转述给第三人，涉及情绪、隐私的话题等本人先提起。`,
      );
    }
    return hints.slice(0, 3);
  }

  private describePerson(index: AliasIndex, qqId: string): string {
    const names = [...(index.byUser.get(qqId) ?? [])];
    const seen = new Set<string>();
    const unique: string[] = [];
    for (const name of names) {
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(name);
    }
    const chinese = unique.filter((name) => /[\u4e00-\u9fff]/u.test(name));
    const latin = unique.filter((name) => !/[\u4e00-\u9fff]/u.test(name));
    const display = [...chinese, ...latin].slice(0, 2);
    return display.length > 0 ? display.join(' / ') : `QQ ${qqId}`;
  }
}
