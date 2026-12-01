import type { FastifyBaseLogger } from 'fastify';
import pino, { type LoggerOptions } from 'pino';

import type { AppConfig } from '../config/env.js';

const redactedPaths = [
  'req.headers.authorization',
  'req.headers.x-access-token',
  'headers.authorization',
  'headers.x-access-token',
  'ONEBOT_ACCESS_TOKEN',
  'LLM_API_KEY',
  'MIMO_API_KEY',
  'QQ_OFFICIAL_APP_SECRET',
  'TENCENT_SECRET_ID',
  'TENCENT_SECRET_KEY',
  '*.secretKey',
  '*.apiKey',
  '*.accessToken',
];

export function createLogger(config: AppConfig): FastifyBaseLogger {
  const options: LoggerOptions = {
    level: config.LOG_LEVEL,
    redact: {
      paths: redactedPaths,
      censor: '[REDACTED]',
    },
    base: {
      service: 'milestone-english-bot',
    },
  };

  if (config.NODE_ENV === 'development' && process.stdout.isTTY) {
    return pino(options, pino.transport({ target: 'pino-pretty', options: { colorize: false } }));
  }

  return pino(options);
}
