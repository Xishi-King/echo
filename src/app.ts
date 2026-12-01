import { ECHO_VERSION } from './version.js';
import { randomUUID } from 'node:crypto';

import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { z } from 'zod';

import { registerAdminRoutes } from './admin/admin-routes.js';
import { GroupNameResolver } from './admin/group-name-resolver.js';
import { StudentStatsService } from './admin/student-stats-service.js';
import { registerZoomChatRoutes } from './admin/zoom-chat-routes.js';
import { ZoomChatService } from './admin/zoom-chat-service.js';
import type { AppConfig } from './config/env.js';
import { createLogger } from './logging/logger.js';
import type { OneBotMessageEvent, OneBotMessageSegment } from './onebot/types.js';
import { registerOneBotWebSocket } from './onebot/websocket-server.js';
import type { OneBotConnectionState } from './onebot/websocket-server.js';
import type { BotRuntime } from './runtime/bot-runtime.js';

export interface BuildAppOptions {
  config: AppConfig;
  logger?: FastifyBaseLogger;
  runtime?: BotRuntime;
}

const debugMessageSchema = z
  .object({
    messageType: z.enum(['text', 'voice']),
    chatType: z.enum(['private', 'group']),
    userId: z.string().min(1).max(64),
    groupId: z.string().min(1).max(64).optional(),
    text: z.string().max(20_000).optional(),
    mockTranscript: z.string().max(20_000).optional(),
    mentionBot: z.boolean().default(true),
    replyToBot: z.boolean().default(false),
  })
  .superRefine((input, context) => {
    if (input.messageType === 'text' && !input.text?.trim()) {
      context.addIssue({ code: 'custom', path: ['text'], message: '文字调试消息需要 text' });
    }
  });

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const logger = options.logger ?? createLogger(options.config);
  const app = Fastify({ loggerInstance: logger });
  let oneBotConnection: OneBotConnectionState | undefined;

  app.get('/ready', async (_request, reply) => {
    if (!options.runtime)
      return reply.code(503).send({ ready: false, reason: 'runtime-not-initialized' });
    if (options.runtime.official) {
      const status = options.runtime.official.status();
      return reply
        .code(status.state === 'connected' ? 200 : 503)
        .send({ ready: status.state === 'connected', qq: status });
    }
    const gatewayConnected = (oneBotConnection?.connections ?? 0) > 0;
    try {
      const status = await options.runtime.api.getStatus();
      const ready = status.online && status.good && gatewayConnected;
      return reply.code(ready ? 200 : 503).send({
        ready,
        transport: 'onebot',
        ...status,
        gatewayConnected,
        reason: !status.online
          ? 'qq-login-required'
          : !gatewayConnected
            ? 'reverse-websocket-disconnected'
            : !status.good
              ? 'napcat-degraded'
              : undefined,
      });
    } catch {
      return reply.code(503).send({
        ready: false,
        transport: 'onebot',
        gatewayConnected,
        reason: 'napcat-unreachable',
      });
    }
  });

  app.get('/health', async () => ({
    status: 'ok',
    service: 'milestone-english-bot',
    version: ECHO_VERSION,
    qq: options.runtime?.official?.status() ?? {
      transport: options.config.QQ_TRANSPORT,
      state: 'not-monitored',
    },
    timestamp: new Date().toISOString(),
    providers: {
      asr: options.config.ASR_PROVIDER,
      ...(options.config.ASR_PROVIDER === 'mimo'
        ? { asrModel: options.config.MIMO_ASR_MODEL }
        : {}),
      llm: options.config.LLM_PROVIDER,
      ...(options.config.LLM_PROVIDER === 'openai-compatible'
        ? {
            llmModel: options.config.LLM_MODEL,
            llmThinking:
              new URL(options.config.LLM_BASE_URL).hostname === 'api.deepseek.com'
                ? 'enabled'
                : undefined,
            llmContextWindowTokens: options.config.LLM_CONTEXT_WINDOW_TOKENS || undefined,
          }
        : {}),
      vision: options.config.VISION_ENABLED ? options.config.VISION_PROVIDER : 'off',
      tts: !options.config.TTS_ENABLED
        ? 'off'
        : options.config.TTS_PROVIDER === 'doubao'
          ? 'doubao:seed-tts-2.0'
          : 'mimo:Chloe',
      replyDelivery: options.config.TTS_ENABLED ? 'automatic' : 'text',
      chatFlow: options.config.CHAT_BURST_QUIET_MS > 0 ? 'quiet-window' : 'immediate',
      groupFollowUp: options.config.GROUP_FOLLOW_UP_MS > 0 ? 'semantic-per-student' : 'off',
      groupSurf: options.runtime?.groupSurfEnabled ? 'autonomous' : 'off',
      groupParticipation:
        options.config.GROUP_SMART_PARTICIPATION_ENABLED &&
        options.config.QQ_TRANSPORT === 'onebot' &&
        options.config.LLM_PROVIDER === 'openai-compatible'
          ? 'selective'
          : 'off',
      pronunciation: options.config.PRONUNCIATION_PROVIDER,
      webSearch: options.config.WEB_SEARCH_ENABLED ? 'enabled' : 'off',
      classOperations: options.runtime?.classOps ? 'authorized-groups-only' : 'off',
      teachingAutomation: options.runtime?.teachingAutomation
        ? 'authorized-group-scheduled'
        : 'off',
    },
    database: options.runtime ? 'connected' : 'not-initialized',
    knowledge: options.runtime
      ? {
          files: options.runtime.knowledgeFileCount,
          chunks: options.runtime.knowledgeChunkCount,
          librarySources: options.runtime.librarySourceCount,
        }
      : undefined,
  }));

  app.get('/favicon.ico', async (_request, reply) => {
    return reply.status(204).send();
  });

  if (options.runtime) {
    if (options.config.QQ_TRANSPORT === 'onebot') {
      oneBotConnection = await registerOneBotWebSocket(
        app,
        options.config,
        options.runtime.oneBotRouter,
      );
    }

    if (options.config.DEBUG_ENABLED) {
      const groupNames = new GroupNameResolver(options.runtime.api);
      const stats = new StudentStatsService(options.runtime.database.client, groupNames);
      await registerAdminRoutes(app, stats);
      registerZoomChatRoutes(app, new ZoomChatService(options.config.ZOOM_CHAT_DIR));
      // Operational learning records use the password-protected teacher service only.
      app.get('/admin/ops', async (_q, reply) =>
        reply.redirect(`http://127.0.0.1:${options.config.ADMIN_PORT}/admin/ops`),
      );

      app.post('/debug/message', async (request, reply) => {
        const parsed = debugMessageSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.status(400).send({
            error: 'INVALID_DEBUG_MESSAGE',
            details: parsed.error.issues.map((issue) => ({
              path: issue.path.join('.'),
              message: issue.message,
            })),
          });
        }

        const input = parsed.data;
        const botId = options.config.BOT_QQ ?? '99999999';
        const messageId = `debug-${randomUUID()}`;
        const segments: OneBotMessageSegment[] = [];
        if (input.chatType === 'group' && input.replyToBot) {
          segments.push({ type: 'reply', data: { id: 'debug-bot-reply', user_id: botId } });
        }
        if (input.chatType === 'group' && input.mentionBot) {
          segments.push({ type: 'at', data: { qq: botId } });
        }
        if (input.messageType === 'text') {
          segments.push({ type: 'text', data: { text: input.text } });
        } else {
          segments.push({
            type: 'record',
            data: {
              file: 'mock://debug-voice',
              mock_text: input.mockTranscript ?? input.text ?? options.config.MOCK_ASR_TEXT,
            },
          });
        }

        const event: OneBotMessageEvent = {
          time: Math.floor(Date.now() / 1000),
          self_id: botId,
          post_type: 'message',
          message_type: input.chatType,
          message_id: messageId,
          user_id: input.userId,
          group_id: input.chatType === 'group' ? (input.groupId ?? 'debug-group') : undefined,
          message: segments,
        };
        const beforeCount = options.runtime!.debugSender.sent.length;
        const status = await options.runtime!.debugRouter.handleEvent(event);
        const captured = options.runtime!.debugSender.sent.slice(beforeCount).at(-1);
        return reply.send({
          status,
          messageId,
          reply: captured?.text,
          outboundMessageId: captured?.messageId,
        });
      });
    }

    app.addHook('onClose', async () => {
      await options.runtime!.close();
    });
  }

  return app;
}
