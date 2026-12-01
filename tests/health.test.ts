import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';

describe('GET /health', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  it('reports the selected speech provider without exposing credentials', async () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      ASR_PROVIDER: 'mimo',
      MIMO_ASR_MODEL: 'mimo-v2.6-pro',
      MIMO_API_KEY: 'test-asr-key-not-for-health',
      TTS_ENABLED: 'true',
      TTS_PROVIDER: 'doubao',
      DOUBAO_TTS_API_KEY: 'test-key-not-for-health',
    });
    app = await buildApp({ config });
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.json().providers.asrModel).toBe('mimo-v2.6-pro');
    expect(response.json().providers.tts).toBe('doubao:seed-tts-2.0');
    expect(response.body).not.toContain('test-asr-key-not-for-health');
    expect(response.body).not.toContain('test-key-not-for-health');
  });

  it('returns the running status without requiring external credentials', async () => {
    const config = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent' });
    app = await buildApp({ config });

    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'ok',
      service: 'milestone-english-bot',
      providers: { asr: 'mock', llm: 'local' },
    });
  });
});
