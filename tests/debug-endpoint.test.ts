import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../src/app.js';
import { MockAudioPreprocessor } from '../src/audio/audio-preprocessor.js';
import { MockAsrProvider } from '../src/asr/mock-asr-provider.js';
import type { BotRuntime } from '../src/runtime/bot-runtime.js';
import { createTextTestHarness } from './helpers/test-harness.js';

describe('POST /debug/message', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  it('simulates private text and voice without real QQ or external APIs', async () => {
    const asr = new MockAsrProvider('What does procrastination mean?');
    const audio = new MockAudioPreprocessor();
    const harness = createTextTestHarness({ asrProvider: asr, audioPreprocessor: audio });
    const runtime = {
      oneBotRouter: harness.router,
      debugRouter: harness.router,
      debugSender: harness.sender,
      database: {},
      knowledgeFileCount: 1,
      knowledgeChunkCount: 1,
      close: async () => undefined,
    } as unknown as BotRuntime;
    app = await buildApp({ config: harness.config, logger: harness.logger, runtime });

    const textResponse = await app.inject({
      method: 'POST',
      url: '/debug/message',
      payload: {
        messageType: 'text',
        chatType: 'private',
        userId: 'debug-user',
        text: 'procrastination 是什么意思？',
      },
    });
    const voiceResponse = await app.inject({
      method: 'POST',
      url: '/debug/message',
      payload: {
        messageType: 'voice',
        chatType: 'private',
        userId: 'debug-user',
        mockTranscript: 'What does procrastination mean?',
      },
    });

    expect(textResponse.statusCode).toBe(200);
    expect(textResponse.json()).toMatchObject({
      status: 'handled_text',
      reply: 'Mock course reply',
    });
    expect(voiceResponse.statusCode).toBe(200);
    expect(voiceResponse.json()).toMatchObject({
      status: 'handled_voice',
      reply: 'Mock course reply',
    });
    expect(asr.callCount).toBe(1);
  });

  it('does not expose the debug route when DEBUG_ENABLED=false', async () => {
    const harness = createTextTestHarness();
    const config = { ...harness.config, DEBUG_ENABLED: false };
    app = await buildApp({ config, logger: harness.logger });

    const response = await app.inject({
      method: 'POST',
      url: '/debug/message',
      payload: {},
    });

    expect(response.statusCode).toBe(404);
  });
});
