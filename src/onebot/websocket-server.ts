import { timingSafeEqual } from 'node:crypto';

import websocket from '@fastify/websocket';
import type { FastifyInstance } from 'fastify';
import type { RawData } from 'ws';

import type { AppConfig } from '../config/env.js';
import type { MessageRouter } from '../router/message-router.js';

function tokensEqual(received: string | undefined, expected: string): boolean {
  if (!received) return false;
  const left = Buffer.from(received);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function requestToken(requestUrl: string, authorization: string | undefined): string | undefined {
  const bearer = authorization?.match(/^Bearer\s+(.+)$/iu)?.[1];
  if (bearer) return bearer;
  return new URL(requestUrl, 'http://127.0.0.1').searchParams.get('access_token') ?? undefined;
}

function decodeWebSocketData(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return data.toString('utf8');
}

export interface OneBotConnectionState {
  connections: number;
  lastEventAt: number | null;
}

export async function registerOneBotWebSocket(
  app: FastifyInstance,
  config: AppConfig,
  router: MessageRouter,
): Promise<OneBotConnectionState> {
  const state: OneBotConnectionState = { connections: 0, lastEventAt: null };
  await app.register(websocket, { options: { maxPayload: 1_000_000 } });
  app.get(config.ONEBOT_WS_PATH, { websocket: true }, (socket, request) => {
    if (
      config.ONEBOT_ACCESS_TOKEN &&
      !tokensEqual(
        requestToken(request.url, request.headers.authorization),
        config.ONEBOT_ACCESS_TOKEN,
      )
    ) {
      app.log.warn({ remoteAddress: request.ip }, 'OneBot 反向 WebSocket 鉴权失败');
      socket.close(1008, 'Unauthorized');
      return;
    }

    state.connections += 1;
    app.log.info({ remoteAddress: request.ip }, 'OneBot 网关反向 WebSocket 已连接');
    socket.on('message', (data) => {
      state.lastEventAt = Date.now();
      void router.handlePayload(decodeWebSocketData(data)).catch((error: unknown) => {
        app.log.error({ err: error }, '处理 OneBot WebSocket 事件失败');
      });
    });
    socket.on('error', (error) => {
      app.log.warn({ err: error }, 'OneBot WebSocket 连接错误');
    });
    socket.on('close', (code) => {
      state.connections = Math.max(0, state.connections - 1);
      app.log.info({ code }, 'OneBot 反向 WebSocket 已断开');
    });
  });
  return state;
}
