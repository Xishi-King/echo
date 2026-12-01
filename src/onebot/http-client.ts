import { z } from 'zod';

import { AppError } from '../utils/errors.js';
import { isDefinitelyUndelivered, isMaybeDelivered } from '../utils/failure.js';
import { withRetry } from '../utils/retry.js';
import { isReadOnlyOneBotAction } from '../runtime/release-policy.js';
import type {
  OneBotGroupMemberInfo,
  OneBotGroupInfo,
  OneBotHttpApi,
  OneBotMessageSegment,
  OneBotRecordInfo,
  OneBotReferencedMessage,
  OneBotSentMessage,
  OneBotStrangerInfo,
} from './types.js';
import { toOneBotRequestId } from './types.js';

const responseSchema = z.object({
  status: z.string().optional(),
  retcode: z.number().optional(),
  message: z.string().optional(),
  wording: z.string().optional(),
  data: z.unknown().optional(),
});

export class OneBotDeliveryRejected extends AppError {
  public constructor() {
    super('ONEBOT_ERROR', 'QQ 网关明确拒绝发送权限');
  }
}

/** Locally rejected before fetch: no receipt, no retry, and no uncertain delivery. */
export class OneBotReadOnlyRejected extends AppError {
  public constructor(action: string) {
    super('ONEBOT_ERROR', `OneBot 只读模式不允许 ${action}，未发送请求`);
    this.name = 'OneBotReadOnlyRejected';
  }
}

/**
 * 发送请求已经发出，但没等到回应（超时、连接被重置、网关 5xx）。
 * 这时网关很可能已经发出去了，重试会造成重复消息，所以只上报不重发。
 */
export class OneBotDeliveryUncertain extends AppError {
  public constructor(action: string, detail: string) {
    super('NETWORK_ERROR', `OneBot ${action} 发送结果未知：${detail}`, {
      retryable: false,
      deliveryUncertain: true,
    });
  }
}

function parseRetryAfter(headers: Headers): number | undefined {
  const raw = headers.get('retry-after');
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(raw);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - Date.now());
}

export interface OneBotHttpClientOptions {
  baseUrl: string;
  accessToken?: string;
  timeoutMs: number;
  retries: number;
  readOnly?: boolean;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
}

export class OneBotHttpClient implements OneBotHttpApi {
  private readonly fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;

  public constructor(private readonly options: OneBotHttpClientOptions) {
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  }

  private async call(
    action: string,
    params: Record<string, unknown>,
    retries = this.options.retries,
    options: { delivery?: boolean } = {},
  ): Promise<unknown> {
    if (this.options.readOnly && !isReadOnlyOneBotAction(action)) {
      throw new OneBotReadOnlyRejected(action);
    }
    const delivery = options.delivery ?? false;
    const endpoint = `${this.options.baseUrl.replace(/\/$/u, '')}/${action}`;
    return withRetry(
      async () => {
        let response: Response;
        try {
          response = await this.fetchImpl(endpoint, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(this.options.accessToken
                ? { authorization: `Bearer ${this.options.accessToken}` }
                : {}),
            },
            body: JSON.stringify(params),
            signal: AbortSignal.timeout(this.options.timeoutMs),
          });
        } catch (error) {
          if (delivery) {
            // 只有"连接根本没建立"才能确定网关没收到，才允许重试。
            if (isDefinitelyUndelivered(error))
              throw new AppError('NETWORK_ERROR', `OneBot ${action} 连接失败`, {
                retryable: true,
                cause: error,
              });
            if (isMaybeDelivered(error))
              throw new OneBotDeliveryUncertain(action, '请求已发出但未收到回应');
            throw new AppError('NETWORK_ERROR', `OneBot ${action} 网络请求失败`, {
              retryable: false,
              cause: error,
            });
          }
          throw new AppError('ONEBOT_ERROR', `OneBot ${action} 网络请求失败`, {
            retryable: true,
            cause: error,
          });
        }

        if (!response.ok) {
          const retryAfterMs = parseRetryAfter(response.headers);
          if (delivery) {
            // 429 是明确的"这条没收下"，可以重试；5xx 无法判断，按结果未知处理。
            if (response.status === 429)
              throw new AppError('RATE_LIMITED', `OneBot ${action} 被限流`, {
                retryable: true,
                retryAfterMs,
              });
            // 4xx（参数错、token 失效、没权限）是网关在发出去之前就把请求拒了，
            // 这条一定没送到。它不是"结果未知"——不要让学生白等一条本来就没发出的消息。
            if (response.status >= 400 && response.status < 500)
              throw new AppError(
                'ONEBOT_ERROR',
                `OneBot ${action} 被网关拒绝：HTTP ${response.status}`,
                {
                  retryable: false,
                },
              );
            throw new OneBotDeliveryUncertain(action, `HTTP ${response.status}`);
          }
          throw new AppError('ONEBOT_ERROR', `OneBot ${action} 返回 HTTP ${response.status}`, {
            retryable: response.status === 429 || response.status >= 500,
            retryAfterMs,
          });
        }

        let payload: unknown;
        try {
          payload = await response.json();
        } catch (error) {
          if (delivery) throw new OneBotDeliveryUncertain(action, '返回体不是合法 JSON');
          throw new AppError('ONEBOT_ERROR', `OneBot ${action} 返回格式无效`, { cause: error });
        }
        const parsed = responseSchema.safeParse(payload);
        if (!parsed.success) {
          if (delivery) throw new OneBotDeliveryUncertain(action, '返回结构不符合约定');
          throw new AppError('ONEBOT_ERROR', `OneBot ${action} 返回格式无效`);
        }
        if (parsed.data.status === 'failed' || (parsed.data.retcode ?? 0) !== 0) {
          const detail = parsed.data.wording ?? parsed.data.message ?? '';
          if (
            /^send_(?:private|group)_msg$/u.test(action) &&
            /无权|权限不足|不允许(?:发送|私聊|群聊)|not permitted|permission denied/iu.test(detail)
          )
            throw new OneBotDeliveryRejected();
          throw new AppError(
            'ONEBOT_ERROR',
            `OneBot ${action} 调用失败：${parsed.data.wording ?? parsed.data.message ?? parsed.data.retcode ?? 'unknown'}`,
            { retryable: false },
          );
        }
        return parsed.data.data;
      },
      {
        retries,
        timeoutMs: this.options.timeoutMs + 1000,
        operationName: `OneBot ${action}`,
        shouldRetry: (error) => error instanceof AppError && error.retryable,
      },
    );
  }

  public async getGroupMessageHistory(
    groupId: string,
    messageId = 0,
    count = 100,
  ): Promise<unknown[]> {
    if (!Number.isSafeInteger(messageId) || !Number.isInteger(count) || count < 1 || count > 100)
      throw Error('Invalid history cursor/count');
    const data = await this.call(
      'get_group_msg_history',
      { group_id: toOneBotRequestId(groupId), message_id: messageId, count, reverse_order: true },
      0,
    );
    const parsed = z.object({ messages: z.array(z.unknown()).max(200) }).safeParse(data);
    if (!parsed.success) throw Error('群历史返回格式不符合约定');
    return parsed.data.messages;
  }
  public async sendPrivateMessage(
    userId: string,
    message: OneBotMessageSegment[],
    _replyToMessageId?: string,
    options?: { once: boolean },
  ): Promise<OneBotSentMessage> {
    const data = await this.call(
      'send_private_msg',
      {
        user_id: toOneBotRequestId(userId),
        message,
      },
      options?.once || message.some((part) => part.type === 'record') ? 0 : this.options.retries,
      { delivery: true },
    );
    const parsed = z
      .object({ message_id: z.union([z.string(), z.number()]).optional() })
      .safeParse(data);
    return {
      messageId:
        parsed.success && parsed.data.message_id !== undefined
          ? String(parsed.data.message_id)
          : undefined,
    };
  }

  public async sendGroupMessage(
    groupId: string,
    message: OneBotMessageSegment[],
  ): Promise<OneBotSentMessage> {
    const data = await this.call(
      'send_group_msg',
      {
        group_id: toOneBotRequestId(groupId),
        message,
      },
      message.some((part) => part.type === 'record') ? 0 : this.options.retries,
      { delivery: true },
    );
    const parsed = z
      .object({ message_id: z.union([z.string(), z.number()]).optional() })
      .safeParse(data);
    return {
      messageId:
        parsed.success && parsed.data.message_id !== undefined
          ? String(parsed.data.message_id)
          : undefined,
    };
  }

  public async getRecord(file: string): Promise<OneBotRecordInfo> {
    const data = await this.call('get_record', { file, out_format: 'wav' });
    const parsed = z
      .object({
        file: z.string().optional(),
        url: z.string().optional(),
        file_size: z.union([z.number(), z.string()]).optional(),
        base64: z.string().optional(),
        out_format: z.string().optional(),
      })
      .safeParse(data);
    if (!parsed.success) throw new AppError('ONEBOT_ERROR', 'OneBot get_record 返回格式无效');
    return {
      file: parsed.data.file,
      url: parsed.data.url,
      fileSize: parsed.data.file_size === undefined ? undefined : Number(parsed.data.file_size),
      ...(parsed.data.base64
        ? { base64: parsed.data.base64, outFormat: parsed.data.out_format ?? 'wav' }
        : {}),
    };
  }

  public async getImage(file: string): Promise<OneBotRecordInfo> {
    const data = await this.call('get_image', { file });
    const parsed = z
      .object({
        file: z.string().optional(),
        url: z.string().optional(),
        file_size: z.union([z.number(), z.string()]).optional(),
      })
      .safeParse(data);
    if (!parsed.success) throw new AppError('ONEBOT_ERROR', 'OneBot get_image 返回格式无效');
    return {
      file: parsed.data.file,
      url: parsed.data.url,
      fileSize: parsed.data.file_size === undefined ? undefined : Number(parsed.data.file_size),
    };
  }

  public async getMessage(messageId: string): Promise<OneBotReferencedMessage> {
    const data = await this.call('get_msg', { message_id: toOneBotRequestId(messageId) });
    const parsed = z
      .object({
        user_id: z.union([z.string(), z.number()]).optional(),
        sender: z.object({ user_id: z.union([z.string(), z.number()]).optional() }).optional(),
        message: z.union([z.string(), z.array(z.unknown())]).optional(),
      })
      .safeParse(data);
    if (!parsed.success) return {};
    const segments = Array.isArray(parsed.data.message)
      ? parsed.data.message.flatMap((segment): OneBotMessageSegment[] => {
          if (typeof segment !== 'object' || segment === null) return [];
          const candidate = segment as { type?: unknown; data?: unknown };
          if (
            typeof candidate.type !== 'string' ||
            typeof candidate.data !== 'object' ||
            candidate.data === null
          ) {
            return [];
          }
          return [{ type: candidate.type, data: candidate.data as Record<string, unknown> }];
        })
      : undefined;
    const text =
      typeof parsed.data.message === 'string'
        ? parsed.data.message
        : (segments ?? [])
            .map((segment) => {
              if (segment.type === 'text' && typeof segment.data.text === 'string') {
                return segment.data.text;
              }
              return '';
            })
            .join(' ')
            .trim() || undefined;
    return {
      userId: parsed.data.user_id === undefined ? undefined : String(parsed.data.user_id),
      senderUserId:
        parsed.data.sender?.user_id === undefined ? undefined : String(parsed.data.sender.user_id),
      text,
      segments,
    };
  }

  public async leaveGroup(groupId: string): Promise<void> {
    await this.call(
      'set_group_leave',
      { group_id: toOneBotRequestId(groupId), is_dismiss: false },
      this.options.retries,
      { delivery: true },
    );
  }
  public async getGroupMemberList(groupId: string): Promise<OneBotGroupMemberInfo[]> {
    const data = await this.call('get_group_member_list', {
      group_id: toOneBotRequestId(groupId),
    });
    const parsed = z
      .array(
        z.object({
          user_id: z.union([z.string(), z.number()]),
          nickname: z.string().optional(),
          card: z.string().optional(),
        }),
      )
      .safeParse(data);
    if (!parsed.success) {
      throw new AppError('ONEBOT_ERROR', 'OneBot get_group_member_list 返回格式无效');
    }
    return parsed.data.map((member) => ({
      userId: String(member.user_id),
      nickname: member.nickname?.trim() || undefined,
      card: member.card?.trim() || undefined,
    }));
  }

  public async getStrangerInfo(userId: string): Promise<OneBotStrangerInfo> {
    const data = await this.call('get_stranger_info', {
      user_id: toOneBotRequestId(userId),
    });
    const parsed = z
      .object({
        user_id: z.union([z.string(), z.number()]),
        nickname: z.string().optional(),
      })
      .safeParse(data);
    if (!parsed.success) {
      throw new AppError('ONEBOT_ERROR', 'OneBot get_stranger_info 返回格式无效');
    }
    return {
      userId: String(parsed.data.user_id),
      nickname: parsed.data.nickname?.trim() || undefined,
    };
  }

  public async getGroupInfo(groupId: string): Promise<OneBotGroupInfo> {
    const data = await this.call('get_group_info', {
      group_id: toOneBotRequestId(groupId),
    });
    const parsed = z
      .object({
        group_id: z.union([z.string(), z.number()]).optional(),
        group_name: z.string().optional(),
      })
      .safeParse(data);
    if (!parsed.success) {
      throw new AppError('ONEBOT_ERROR', 'OneBot get_group_info 返回格式无效');
    }
    return {
      groupId: parsed.data.group_id === undefined ? groupId : String(parsed.data.group_id),
      name: parsed.data.group_name?.trim() || undefined,
    };
  }

  public async getStatus(): Promise<{ online: boolean; good: boolean }> {
    const probe = new OneBotHttpClient({ ...this.options, timeoutMs: 3000, retries: 0 });
    const data = await probe.call('get_status', {});
    const parsed = z.object({ online: z.boolean(), good: z.boolean().optional() }).safeParse(data);
    if (!parsed.success) throw new AppError('ONEBOT_ERROR', 'OneBot 网关在线状态返回格式无效');
    return { online: parsed.data.online, good: parsed.data.good ?? parsed.data.online };
  }
  public async listJoinedGroupIds(): Promise<string[]> {
    const data = await this.call('get_group_list', { no_cache: true }, 0);
    const groups = z.array(z.object({ group_id: z.union([z.number(), z.string()]) })).parse(data);
    if (!groups.length) throw new AppError('ONEBOT_ERROR', '未获得可核对的机器人群列表');
    return groups.map((g) => String(g.group_id));
  }
  public async listFriendIds(): Promise<string[]> {
    const data = await this.call('get_friend_list', {}, 0);
    return z
      .array(z.object({ user_id: z.union([z.number(), z.string()]) }))
      .parse(data)
      .map((row) => String(row.user_id));
  }
  public async uploadPrivateFile(userId: string, file: string, name: string): Promise<string> {
    const data = await this.call(
      'upload_private_file',
      {
        user_id: toOneBotRequestId(userId),
        file,
        name,
        upload_file: true,
      },
      0,
    );
    return z.object({ file_id: z.string().trim().min(1) }).parse(data).file_id;
  }
}
