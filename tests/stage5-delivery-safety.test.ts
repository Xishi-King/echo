import { describe, expect, it } from 'vitest';

import { OneBotDeliveryUncertain, OneBotHttpClient } from '../src/onebot/http-client.js';
import { AppError } from '../src/utils/errors.js';
import { classifyFailure, isMaybeDelivered } from '../src/utils/failure.js';

const aborted = (): Error =>
  Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
const refused = (): Error =>
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3000'), { code: 'ECONNREFUSED' });

const text = [{ type: 'text' as const, data: { text: '在的' } }];

function makeClient(
  fetchImpl: (url: string | URL | Request, init?: RequestInit) => Promise<Response>,
  retries = 2,
): OneBotHttpClient {
  return new OneBotHttpClient({
    baseUrl: 'http://127.0.0.1:3000',
    timeoutMs: 200,
    retries,
    fetchImpl,
  });
}

const okBody = (messageId: number): Response =>
  new Response(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: messageId } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

describe('发送失败时不重复发消息', () => {
  it('超时只尝试一次：网关可能已经把消息发出去了', async () => {
    let calls = 0;
    const client = makeClient(async () => {
      calls += 1;
      throw aborted();
    });

    const error = await client.sendPrivateMessage('10001', text).catch((reason: unknown) => reason);

    expect(calls).toBe(1);
    expect(error).toBeInstanceOf(OneBotDeliveryUncertain);
    expect(isMaybeDelivered(error)).toBe(true);
  });

  it('连接根本没建立时才允许重试，且最后一次错误仍标记为可重试', async () => {
    let calls = 0;
    const client = makeClient(async () => {
      calls += 1;
      throw refused();
    });

    const error = await client.sendPrivateMessage('10001', text).catch((reason: unknown) => reason);

    expect(calls).toBe(3);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).retryable).toBe(true);
    // 确定没送到，所以不是"结果未知"。
    expect(isMaybeDelivered(error)).toBe(false);
  });

  it('限流是网关明确没收下，允许重试', async () => {
    let calls = 0;
    const client = makeClient(async () => {
      calls += 1;
      return new Response('{}', { status: 429, headers: { 'retry-after': '0' } });
    });

    const error = await client.sendPrivateMessage('10001', text).catch((reason: unknown) => reason);

    expect(calls).toBe(3);
    expect((error as AppError).code).toBe('RATE_LIMITED');
  });

  it('网关 5xx 不重试：无法判断这条到底发没发出去', async () => {
    let calls = 0;
    const client = makeClient(async () => {
      calls += 1;
      return new Response('bad gateway', { status: 502 });
    });

    const error = await client.sendPrivateMessage('10001', text).catch((reason: unknown) => reason);

    expect(calls).toBe(1);
    expect(error).toBeInstanceOf(OneBotDeliveryUncertain);
  });

  it('返回内容坏了也不能重发', async () => {
    let calls = 0;
    const client = makeClient(async () => {
      calls += 1;
      return new Response('<html>not json</html>', { status: 200 });
    });

    const error = await client.sendPrivateMessage('10001', text).catch((reason: unknown) => reason);

    expect(calls).toBe(1);
    expect(error).toBeInstanceOf(OneBotDeliveryUncertain);
  });

  it('成功时正常返回 messageId', async () => {
    const client = makeClient(async () => okBody(4242));
    await expect(client.sendPrivateMessage('10001', text)).resolves.toEqual({ messageId: '4242' });
  });

  it('只发一次的指令不重试', async () => {
    let calls = 0;
    const client = makeClient(async () => {
      calls += 1;
      throw refused();
    });

    await client
      .sendPrivateMessage('10001', text, undefined, { once: true })
      .catch(() => undefined);

    expect(calls).toBe(1);
  });

  it('群语音消息不重试：重发会出现两条语音', async () => {
    let calls = 0;
    const client = makeClient(async () => {
      calls += 1;
      throw refused();
    });

    await client
      .sendGroupMessage('20001', [{ type: 'record', data: { file: 'file:///a.wav' } }])
      .catch(() => undefined);

    expect(calls).toBe(1);
  });
});

describe('知道"没发出去"和"不知道发没发出去"的区别', () => {
  it('网关明确拒绝（4xx）说明这条没送到，不能当成结果未知', async () => {
    let calls = 0;
    const client = makeClient(async () => {
      calls += 1;
      return new Response('unauthorized', { status: 401 });
    });

    const error = await client.sendPrivateMessage('10001', text).catch((reason: unknown) => reason);

    expect(calls).toBe(1);
    expect(error).toBeInstanceOf(AppError);
    expect(error).not.toBeInstanceOf(OneBotDeliveryUncertain);
    // 确定没送到：可以补一条降级提示，不会重复。
    expect(isMaybeDelivered(error)).toBe(false);
    // 但 token 失效这种事必须有人管，不能记成网络抖动。
    expect(classifyFailure(error).needsHuman).toBe(true);
  });

  it('结果未知要归到「需人工核实」，不能当成自己能好的网络问题', () => {
    const info = classifyFailure(
      new OneBotDeliveryUncertain('send_private_msg', '请求已发出但未收到回应'),
    );

    expect(info).toMatchObject({
      kind: 'delivery_uncertain',
      retryable: false,
      needsHuman: true,
    });
  });
});
