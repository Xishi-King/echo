import type { FastifyBaseLogger } from 'fastify';
import type { LlmUsageObserver } from '../llm/usage.js';

/** Counts only. No prompt, user/student identifiers, credentials or reasoning text. */
export function llmUsageLogger(logger: FastifyBaseLogger): LlmUsageObserver {
  return (event) => logger.info({ event: 'llm_usage', ...event }, '模型调用用量');
}
