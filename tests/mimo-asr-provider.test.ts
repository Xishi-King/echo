import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { MimoAsrProvider } from '../src/asr/mimo-asr-provider.js';
import { AppError } from '../src/utils/errors.js';

const temporaryDirectories: string[] = [];

async function createAudioFile(bytes: number): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mimo-asr-test-'));
  temporaryDirectories.push(directory);
  const filePath = path.join(directory, 'sample.wav');
  await writeFile(filePath, Buffer.alloc(bytes, 1));
  return filePath;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('MiMo-V2.6-Pro transcription', () => {
  it('sends original audio with a transcription instruction and extracts only the transcript', async () => {
    const audioFilePath = await createAudioFile(64);
    const provider = createProvider(
      async (_url, init) => {
        expect(JSON.parse(init?.body as string)).toMatchObject({
          model: 'mimo-v2.6-pro',
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'input_audio',
                  input_audio: { data: expect.stringMatching(/^data:audio\/wav;base64,/u) },
                },
                { type: 'text', text: expect.stringContaining('original languages') },
              ],
            },
          ],
          response_format: { type: 'json_object' },
        });
        expect(JSON.parse(init?.body as string)).not.toHaveProperty('asr_options');
        return Response.json({
          id: 'pro-1',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: '{"transcript":"Month，请问我读得对不对？"}',
                reasoning_content: 'Not part of the transcript',
              },
            },
          ],
        });
      },
      { model: 'mimo-v2.6-pro' },
    );
    await expect(provider.transcribe({ audioFilePath })).resolves.toEqual({
      text: 'Month，请问我读得对不对？',
      provider: 'mimo',
      requestId: 'pro-1',
    });
  });

  it.each(['http', 'truncated', 'not-json'])(
    'falls back to dedicated ASR after a Pro %s error',
    async (failure) => {
      const audioFilePath = await createAudioFile(64);
      const models: string[] = [];
      const fallbackReasons: string[] = [];
      const provider = createProvider(
        async (_url, init) => {
          const { model } = JSON.parse(init?.body as string) as { model: string };
          models.push(model);
          if (model !== 'mimo-v2.6-pro') {
            return Response.json({ choices: [{ message: { content: 'Month.' } }] });
          }
          if (failure === 'http') return new Response('', { status: 400 });
          if (failure === 'truncated') {
            return Response.json({
              choices: [{ finish_reason: 'length', message: { content: '{"transcript":"Mon' } }],
            });
          }
          return Response.json({ choices: [{ message: { content: 'Here is my analysis.' } }] });
        },
        { model: 'mimo-v2.6-pro', onFallback: (reason) => fallbackReasons.push(reason) },
      );
      await expect(provider.transcribe({ audioFilePath })).resolves.toMatchObject({
        text: 'Month.',
      });
      expect(models).toEqual(['mimo-v2.6-pro', 'mimo-v2.5-asr']);
      expect(fallbackReasons).toHaveLength(1);
    },
  );

  it('does not guess at speech when Pro returns an intentionally empty transcript', async () => {
    const audioFilePath = await createAudioFile(64);
    let calls = 0;
    const provider = createProvider(
      async () => {
        calls++;
        return Response.json({ choices: [{ message: { content: '{"transcript":""}' } }] });
      },
      { model: 'mimo-v2.6-pro' },
    );
    await expect(provider.transcribe({ audioFilePath })).rejects.toMatchObject({
      code: 'AUDIO_VALIDATION_ERROR',
    });
    expect(calls).toBe(1);
  });
});

function createProvider(
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
  overrides: Partial<ConstructorParameters<typeof MimoAsrProvider>[0]> = {},
) {
  return new MimoAsrProvider({
    apiKey: 'test-mimo-key',
    baseUrl: 'https://api.xiaomimimo.com/v1',
    language: 'auto',
    timeoutMs: 5000,
    retries: 1,
    maxBytes: 2_000_000,
    fetchImpl,
    ...overrides,
  });
}

describe('MiMo-V2.5-ASR provider', () => {
  it('posts wav audio as a Base64 data URI and returns the transcript', async () => {
    const audioFilePath = await createAudioFile(64);
    let capturedUrl = '';
    let capturedBody: Record<string, unknown> = {};

    const fetchImpl = async (url: string, init?: RequestInit) => {
      capturedUrl = url;
      capturedBody = JSON.parse(init?.body as string) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: 'req-mimo-1',
          choices: [
            {
              message: {
                content: [{ type: 'text', text: 'What does procrastination mean?' }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const provider = createProvider(fetchImpl);
    const output = await provider.transcribe({ audioFilePath });

    expect(capturedUrl).toBe('https://api.xiaomimimo.com/v1/chat/completions');
    expect(capturedBody.model).toBe('mimo-v2.5-asr');
    const messages = capturedBody.messages as Array<Record<string, unknown>> | undefined;
    expect(messages?.[0]?.role).toBe('user');
    const content = (
      messages?.[0]?.content as Array<{ input_audio: { data: string } }> | undefined
    )?.[0];
    expect(content?.input_audio.data).toMatch(/^data:audio\/wav;base64,/u);
    expect((capturedBody.asr_options as { language: string } | undefined)?.language).toBe('auto');
    expect(output.text).toBe('What does procrastination mean?');
    expect(output.provider).toBe('mimo');
    expect(output.requestId).toBe('req-mimo-1');
  });

  it('accepts a plain-string transcript and forwards the chosen language', async () => {
    const audioFilePath = await createAudioFile(64);
    let capturedBody: Record<string, unknown> = {};

    const fetchImpl = async (_url: string, init?: RequestInit) => {
      capturedBody = JSON.parse(init?.body as string) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Hello teacher.' } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const provider = createProvider(fetchImpl, { language: 'en' });
    const output = await provider.transcribe({ audioFilePath });

    expect((capturedBody.asr_options as { language: string } | undefined)?.language).toBe('en');
    expect(output.text).toBe('Hello teacher.');
  });

  it('retries transient HTTP errors and throws ASR_ERROR', async () => {
    const audioFilePath = await createAudioFile(64);
    let calls = 0;

    const fetchImpl = async () => {
      calls += 1;
      return new Response('{"error":"upstream failure"}', { status: 500 });
    };

    const provider = createProvider(fetchImpl);
    await expect(provider.transcribe({ audioFilePath })).rejects.toMatchObject({
      code: 'ASR_ERROR',
    });
    expect(calls).toBe(2);
  });

  it('does not retry a malformed successful response', async () => {
    const audioFilePath = await createAudioFile(64);
    let calls = 0;

    const fetchImpl = async () => {
      calls += 1;
      return new Response(JSON.stringify({ choices: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const provider = createProvider(fetchImpl);
    await expect(provider.transcribe({ audioFilePath })).rejects.toMatchObject({
      code: 'ASR_ERROR',
    });
    expect(calls).toBe(1);
  });

  it('rejects oversized audio before calling the API', async () => {
    const audioFilePath = await createAudioFile(20);
    let calls = 0;

    const fetchImpl = async () => {
      calls += 1;
      return new Response(JSON.stringify({ choices: [] }), { status: 200 });
    };

    const provider = createProvider(fetchImpl, { maxBytes: 10 });
    await expect(provider.transcribe({ audioFilePath })).rejects.toBeInstanceOf(AppError);
    await expect(provider.transcribe({ audioFilePath })).rejects.toMatchObject({
      code: 'AUDIO_VALIDATION_ERROR',
    });
    expect(calls).toBe(0);
  });
});
