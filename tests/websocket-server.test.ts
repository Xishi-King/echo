import type { AddressInfo } from 'node:net';

import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import type { BotRuntime } from '../src/runtime/bot-runtime.js';
import { createTextTestHarness } from './helpers/test-harness.js';

function waitForOpen(socket: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
}

function waitForCondition(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const timer = setInterval(() => {
      if (condition()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() >= deadline) {
        clearInterval(timer);
        reject(new Error('condition timeout'));
      }
    }, 10);
  });
}

describe('OneBot reverse WebSocket', () => {
  let app: FastifyInstance | undefined;
  let socket: WebSocket | undefined;

  afterEach(async () => {
    socket?.terminate();
    await app?.close();
  });

  it('requires both QQ login and a live reverse connection for readiness', async () => {
    const harness = createTextTestHarness();
    let online = true;
    const runtime = {
      oneBotRouter: harness.router,
      api: { getStatus: async () => ({ online, good: true }) },
      close: async () => undefined,
    } as unknown as BotRuntime;
    app = await buildApp({
      config: { ...harness.config, DEBUG_ENABLED: false },
      logger: harness.logger,
      runtime,
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const disconnected = await app.inject({ method: 'GET', url: '/ready' });
    expect(disconnected.statusCode).toBe(503);
    expect(disconnected.json()).toMatchObject({ reason: 'reverse-websocket-disconnected' });
    const port = (app.server.address() as AddressInfo).port;
    socket = new WebSocket(`ws://127.0.0.1:${port}${harness.config.ONEBOT_WS_PATH}`);
    await waitForOpen(socket);
    const connected = await app.inject({ method: 'GET', url: '/ready' });
    expect(connected.statusCode).toBe(200);
    expect(connected.json()).toMatchObject({ ready: true, online: true, gatewayConnected: true });
    online = false;
    const offline = await app.inject({ method: 'GET', url: '/ready' });
    expect(offline.statusCode).toBe(503);
    expect(offline.json()).toMatchObject({ reason: 'qq-login-required', gatewayConnected: true });
  });

  it('accepts an authenticated connection and routes a OneBot message event', async () => {
    const harness = createTextTestHarness();
    const config = { ...harness.config, ONEBOT_ACCESS_TOKEN: 'test-access-token' };
    const runtime = {
      oneBotRouter: harness.router,
      debugRouter: harness.router,
      debugSender: harness.sender,
      database: {},
      knowledgeFileCount: 1,
      knowledgeChunkCount: 1,
      close: async () => undefined,
    } as unknown as BotRuntime;
    app = await buildApp({ config, logger: harness.logger, runtime });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const port = (app.server.address() as AddressInfo).port;
    socket = new WebSocket(`ws://127.0.0.1:${port}${config.ONEBOT_WS_PATH}`, {
      headers: { authorization: 'Bearer test-access-token' },
    });
    await waitForOpen(socket);

    socket.send(
      JSON.stringify({
        time: 1_754_000_000,
        self_id: 999,
        post_type: 'message',
        message_type: 'private',
        message_id: 'ws-private-1',
        user_id: 10001,
        message: [{ type: 'text', data: { text: 'What does procrastination mean?' } }],
      }),
    );
    await waitForCondition(() => harness.sender.sent.length === 1);

    expect(harness.sender.sent[0]).toMatchObject({
      userId: '10001',
      text: 'Mock course reply',
    });
  });

  it('closes an unauthenticated connection with policy code 1008', async () => {
    const harness = createTextTestHarness();
    const config = { ...harness.config, ONEBOT_ACCESS_TOKEN: 'test-access-token' };
    const runtime = {
      oneBotRouter: harness.router,
      debugRouter: harness.router,
      debugSender: harness.sender,
      database: {},
      knowledgeFileCount: 1,
      knowledgeChunkCount: 1,
      close: async () => undefined,
    } as unknown as BotRuntime;
    app = await buildApp({ config, logger: harness.logger, runtime });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const port = (app.server.address() as AddressInfo).port;
    socket = new WebSocket(`ws://127.0.0.1:${port}${config.ONEBOT_WS_PATH}`);

    const code = await new Promise<number>((resolve, reject) => {
      socket!.once('close', (closeCode) => resolve(closeCode));
      socket!.once('error', reject);
    });

    expect(code).toBe(1008);
    expect(harness.sender.sent).toHaveLength(0);
  });
});
