import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

import { QQBot, type QQBotInboundMessage, type ReplyTarget } from '@tencent-connect/qqbot-nodejs';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';

import type { AppConfig } from '../config/env.js';
import { OneBotHttpClient } from '../onebot/http-client.js';
import type {
  OneBotMessageEvent,
  OneBotMessageSegment,
  OneBotReferencedMessage,
} from '../onebot/types.js';

const memberSchema = z.object({ name: z.string().min(1), localId: z.string().min(1).optional() });
export const officialProfilesSchema = z.object({
  groups: z
    .record(
      z.string(),
      z.object({
        name: z.string().regex(/\bM[1-5]\b/i, '群名必须包含 M1 至 M5，才能实施级别限制'),
        localId: z.string().min(1).optional(),
        members: z.record(z.string(), memberSchema).default({}),
      }),
    )
    .default({}),
  privateUsers: z.record(z.string(), memberSchema).default({}),
});
type Profiles = z.infer<typeof officialProfilesSchema>;
type CachedMessage = {
  target: ReplyTarget;
  time: number;
  event: OneBotMessageEvent;
};
const CACHE_TTL_MS = 10 * 60_000;

function localId(kind: string, remoteId: string): string {
  return `qo:${kind}:${createHash('sha256').update(remoteId).digest('hex').slice(0, 40)}`;
}

export class OfficialQqClient extends OneBotHttpClient {
  private readonly messages = new Map<string, CachedMessage>();
  private readonly media = new Map<string, { url: string; time: number }>();
  private readonly references = new Map<string, string>();
  private readonly members = new Map<string, Map<string, { userId: string; nickname?: string }>>();
  private readonly stopController = new AbortController();
  private task?: Promise<void>;
  private connection = 'not-started';
  private lastErrorCode?: string;

  public constructor(
    private readonly config: AppConfig,
    private readonly logger: FastifyBaseLogger,
    private readonly profiles: Profiles,
    private readonly bot: QQBot,
  ) {
    super({
      baseUrl: config.ONEBOT_HTTP_BASE_URL,
      timeoutMs: config.ONEBOT_HTTP_TIMEOUT_MS,
      retries: 0,
    });
    const knownGroups = new Set<string>();
    for (const [remote, group] of Object.entries(profiles.groups)) {
      const id = group.localId ?? localId('group', remote);
      if (knownGroups.has(id)) throw new Error('不同官方群不能绑定到同一个旧群档案');
      knownGroups.add(id);
    }
  }

  public static async create(
    config: AppConfig,
    logger: FastifyBaseLogger,
  ): Promise<OfficialQqClient> {
    let profiles: Profiles;
    try {
      profiles = officialProfilesSchema.parse(
        JSON.parse(await readFile(config.QQ_OFFICIAL_PROFILES, 'utf8')),
      );
    } catch {
      throw new Error(
        '官方 QQ 档案映射文件缺失或无效，请检查 QQ_OFFICIAL_PROFILES；没有正确班级映射不会启动',
      );
    }
    return new OfficialQqClient(
      config,
      logger,
      profiles,
      new QQBot({
        appId: config.QQ_OFFICIAL_APP_ID!,
        appSecret: config.QQ_OFFICIAL_APP_SECRET!,
        // SDK 默认处理凭证刷新、心跳和无限退避重连；不输出原始 SDK 错误中的请求凭据。
      }),
    );
  }

  public status(): { transport: string; state: string; errorCode?: string } {
    return { transport: 'official', state: this.connection, errorCode: this.lastErrorCode };
  }

  public start(handler: (event: OneBotMessageEvent) => Promise<unknown>): void {
    if (this.task) return;
    this.bot.on('ready', () => {
      this.connection = 'connected';
      this.lastErrorCode = undefined;
    });
    this.bot.on('resumed', () => {
      this.connection = 'connected';
      this.lastErrorCode = undefined;
    });
    this.bot.on('disconnected', ({ willReconnect }) => {
      this.connection = willReconnect ? 'reconnecting' : 'blocked';
    });
    this.bot.on('error', () => {
      this.connection = 'reconnecting';
    });
    this.bot.on('message', async (_context, msg) => {
      const event = this.translate(msg);
      if (!event) return;
      try {
        await handler(event);
      } catch {
        this.logger.error('官方 QQ 消息处理失败，请检查服务日志；不记录原始消息及密钥');
      }
    });
    this.task = this.run();
  }

  private async run(): Promise<void> {
    while (!this.stopController.signal.aborted) {
      this.connection = 'connecting';
      try {
        await this.bot.start(this.stopController.signal);
        break;
      } catch (error) {
        const code =
          error && typeof error === 'object' && 'code' in error
            ? String(error.code)
            : 'START_FAILED';
        this.lastErrorCode = code;
        if (code === 'GATEWAY_FATAL_CLOSE') {
          this.connection = 'blocked';
          this.logger.error(
            { code },
            '官方平台要求人工处理，停止自动重连，请检查发布状态和账号权限',
          );
          return;
        }
        this.connection = 'reconnecting';
        this.logger.warn({ code }, '官方 QQ 连接未就绪，60 秒后重试');
        await delay(60_000, undefined, { signal: this.stopController.signal }).catch(
          () => undefined,
        );
      }
    }
    this.connection = 'stopped';
  }

  public async stop(): Promise<void> {
    this.stopController.abort();
    this.bot.stop();
    await this.task;
  }

  private prune(): void {
    const oldest = Date.now() - CACHE_TTL_MS;
    for (const [id, entry] of this.messages) if (entry.time < oldest) this.messages.delete(id);
    for (const [id, entry] of this.media) if (entry.time < oldest) this.media.delete(id);
    while (this.messages.size > 5000) this.messages.delete(this.messages.keys().next().value!);
    while (this.media.size > 5000) this.media.delete(this.media.keys().next().value!);
    for (const [key, id] of this.references)
      if (!this.messages.has(id)) this.references.delete(key);
  }

  private cacheAttachments(
    attachments: QQBotInboundMessage['attachments'],
  ): OneBotMessageSegment[] {
    return (attachments ?? []).flatMap((attachment) => {
      const type = attachment.content_type.startsWith('audio/')
        ? 'record'
        : attachment.content_type.startsWith('image/')
          ? 'image'
          : undefined;
      if (!type) return [];
      let url: URL;
      try {
        url = new URL(attachment.voice_wav_url || attachment.url);
      } catch {
        return [];
      }
      if (url.protocol !== 'https:') return [];
      const id = localId('media', url.href);
      this.media.set(id, { url: url.href, time: Date.now() });
      return [{ type, data: { file: id, url: url.href } }];
    });
  }

  public translate(msg: QQBotInboundMessage): OneBotMessageEvent | undefined {
    this.prune();
    if ((msg.kind !== 'group' && msg.kind !== 'c2c') || msg.senderIsBot) return undefined;
    const remoteGroup = msg.kind === 'group' ? msg.groupOpenid : undefined;
    const group = remoteGroup ? this.profiles.groups[remoteGroup] : undefined;
    if (msg.kind === 'group' && (!remoteGroup || !group)) {
      this.logger.warn(
        { groupOpenid: remoteGroup },
        '官方群尚未绑定班级，暂不处理消息；请在映射文件登记群名并重启',
      );
      return undefined;
    }
    const scope = `${msg.kind}:${remoteGroup ?? msg.senderId}`;
    const groupId = remoteGroup ? (group!.localId ?? localId('group', remoteGroup)) : undefined;
    const member = group ? group.members[msg.senderId] : this.profiles.privateUsers[msg.senderId];
    const userId = member?.localId ?? localId('user', `${scope}:${msg.senderId}`);
    const id = localId('msg', `${scope}:${msg.messageId}`);
    if (this.messages.has(id)) return undefined;
    const segments: OneBotMessageSegment[] = [];
    if (
      msg.rawEventType === 'GROUP_AT_MESSAGE_CREATE' ||
      msg.mentions?.some((item) => item.is_you)
    ) {
      segments.push({ type: 'at', data: { qq: this.config.BOT_QQ! } });
    }
    for (const mention of msg.mentions ?? []) {
      if (mention.is_you) continue;
      if (mention.scope === 'all') {
        segments.push({ type: 'at', data: { qq: 'all' } });
        continue;
      }
      const remote = mention.member_openid ?? mention.user_openid ?? mention.id;
      if (remote)
        segments.push({
          type: 'at',
          data: { qq: group?.members[remote]?.localId ?? localId('user', `${scope}:${remote}`) },
        });
    }
    if (msg.refMsgIdx) {
      const cached = this.references.get(`${scope}:${msg.refMsgIdx}`);
      if (cached) segments.push({ type: 'reply', data: { id: cached } });
      else {
        const quoted = msg.msgElements?.find((element) => element.msg_idx === msg.refMsgIdx);
        if (quoted) {
          const quoteId = localId('quote', `${scope}:${msg.refMsgIdx}`);
          this.messages.set(quoteId, {
            target: msg.replyTarget,
            time: Date.now(),
            event: {
              time: Math.floor(Date.now() / 1000),
              self_id: this.config.BOT_QQ!,
              post_type: 'message',
              message_type: groupId ? 'group' : 'private',
              group_id: groupId,
              user_id: 'unknown-quoted-author',
              message_id: quoteId,
              message: [
                { type: 'text', data: { text: quoted.content ?? '' } },
                ...this.cacheAttachments(quoted.attachments),
              ],
            },
          });
          segments.push({ type: 'reply', data: { id: quoteId } });
        }
      }
    }
    segments.push({ type: 'text', data: { text: msg.content.replace(/<@!?[^>]+>/gu, '').trim() } });
    segments.push(...this.cacheAttachments(msg.attachments));
    const timestamp = Date.parse(msg.timestamp);
    const event: OneBotMessageEvent = {
      time: Number.isFinite(timestamp)
        ? Math.floor(timestamp / 1000)
        : Math.floor(Date.now() / 1000),
      self_id: this.config.BOT_QQ!,
      post_type: 'message',
      message_type: groupId ? 'group' : 'private',
      message_id: id,
      user_id: userId,
      group_id: groupId,
      message: segments,
      sender: { user_id: userId, nickname: member?.name ?? msg.senderName },
    };
    this.messages.set(id, { target: { ...msg.replyTarget }, time: Date.now(), event });
    if (msg.msgIdx) this.references.set(`${scope}:${msg.msgIdx}`, id);
    const memberMap =
      this.members.get(groupId ?? 'private') ??
      new Map<string, { userId: string; nickname?: string }>();
    if (!memberMap.has(userId) && !member) {
      this.logger.info(
        {
          scene: msg.kind,
          groupOpenid: remoteGroup,
          userOpenid: msg.senderId,
          localUserId: userId,
        },
        '首次见到官方用户；旧档案需人工核验后绑定，不能仅凭姓名自动合并',
      );
    }
    memberMap.set(userId, { userId, nickname: event.sender?.nickname });
    this.members.set(groupId ?? 'private', memberMap);
    return event;
  }

  private async send(
    targetId: string,
    segments: OneBotMessageSegment[],
    replyId: string | undefined,
    group: boolean,
  ) {
    this.prune();
    const original = replyId ? this.messages.get(replyId) : undefined;
    if (
      !original ||
      (group
        ? original.event.group_id !== targetId
        : original.event.group_id !== undefined || original.event.user_id !== targetId)
    ) {
      throw new Error('官方回复缺少同一会话的原始消息，拒绝跨会话或无来源发送');
    }
    if (Date.now() - original.time >= 4 * 60_000)
      throw new Error('官方被动回复窗口即将过期，请学生重新提问');
    const unsupported = segments.some(
      (segment) => !['text', 'reply', 'face'].includes(segment.type),
    );
    if (unsupported) throw new Error('官方接入暂未实现此类出站消息');
    const text = segments
      .map((segment) =>
        segment.type === 'text' && typeof segment.data.text === 'string' ? segment.data.text : '',
      )
      .join('');
    if (!text.trim()) throw new Error('不发送空文本');
    const result = await this.bot.sendText(original.target, text);
    const id = localId('msg', `${original.target.scope}:${original.target.targetId}:${result.id}`);
    this.messages.set(id, {
      target: original.target,
      time: Date.now(),
      event: {
        ...original.event,
        user_id: this.config.BOT_QQ!,
        message_id: id,
        message: [{ type: 'text', data: { text } }],
        sender: { user_id: this.config.BOT_QQ!, nickname: this.config.BOT_NAME },
      },
    });
    if (result.ext_info?.ref_idx) {
      const scope = `${group ? 'group' : 'c2c'}:${original.target.targetId}`;
      this.references.set(`${scope}:${result.ext_info.ref_idx}`, id);
    }
    return { messageId: id };
  }

  public override sendPrivateMessage(
    userId: string,
    segments: OneBotMessageSegment[],
    replyId?: string,
  ) {
    return this.send(userId, segments, replyId, false);
  }
  public override sendGroupMessage(groupId: string, segments: OneBotMessageSegment[]) {
    const reply = segments.find((segment) => segment.type === 'reply');
    return this.send(groupId, segments, reply ? String(reply.data.id) : undefined, true);
  }
  public override async getRecord(file: string) {
    this.prune();
    const entry = this.media.get(file);
    if (!entry) throw new Error('官方媒体引用不存在或已过期，请重新发送');
    return { url: entry.url };
  }
  public override getImage(file: string) {
    return this.getRecord(file);
  }
  public override async getMessage(id: string): Promise<OneBotReferencedMessage> {
    this.prune();
    const entry = this.messages.get(id);
    if (!entry) return {};
    const segments = entry.event.message as OneBotMessageSegment[];
    return {
      userId: String(entry.event.user_id),
      senderUserId: String(entry.event.user_id),
      segments,
      text: segments
        .filter((segment) => segment.type === 'text')
        .map((segment) => (typeof segment.data.text === 'string' ? segment.data.text : ''))
        .join(' '),
    };
  }
  public override async getGroupInfo(id: string) {
    const found = Object.entries(this.profiles.groups).find(
      ([remote, group]) => (group.localId ?? localId('group', remote)) === id,
    );
    if (!found) throw new Error('官方群未配置班级映射');
    return { groupId: id, name: found[1].name };
  }
  public override async getGroupMemberList(id: string) {
    // 仅返回明确配置或实际见过的成员，不伪称取得官方完整群名单。
    return [...(this.members.get(id)?.values() ?? [])];
  }
  public override async getStrangerInfo(id: string) {
    for (const map of this.members.values()) {
      const member = map.get(id);
      if (member) return member;
    }
    return { userId: id };
  }
}
