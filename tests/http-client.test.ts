import { describe, expect, it } from 'vitest';

import { OneBotHttpClient } from '../src/onebot/http-client.js';

describe('OneBot HTTP client get_record', () => {
  it('preserves SnowLuma converted audio instead of losing the base64 payload', async () => {
    const client = new OneBotHttpClient({
      baseUrl: 'http://127.0.0.1:3000',
      timeoutMs: 5000,
      retries: 0,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            status: 'ok',
            retcode: 0,
            data: {
              file: 'https://qq.example/original.silk',
              url: 'https://qq.example/original.silk',
              base64: 'UklGRg==',
              out_format: 'wav',
            },
          }),
        ),
    });
    expect(await client.getRecord('voice')).toMatchObject({ base64: 'UklGRg==', outFormat: 'wav' });
  });
  it('sends out_format and accepts file_size returned as a string', async () => {
    let capturedBody = '';
    const fetchImpl = async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = typeof init?.body === 'string' ? init.body : '';
      return new Response(
        JSON.stringify({
          status: 'ok',
          retcode: 0,
          data: {
            file: 'D:/voice/sample.wav',
            url: 'D:/voice/sample.wav',
            file_size: '5918',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const client = new OneBotHttpClient({
      baseUrl: 'http://127.0.0.1:3000',
      accessToken: 'test-token',
      timeoutMs: 5000,
      retries: 0,
      fetchImpl,
    });

    const result = await client.getRecord('sample.amr');

    expect(capturedBody).toContain('"out_format":"wav"');
    expect(result).toEqual({
      file: 'D:/voice/sample.wav',
      url: 'D:/voice/sample.wav',
      fileSize: 5918,
    });
  });
});

describe('OneBot HTTP client get_msg', () => {
  it('preserves image segments from a referenced message', async () => {
    const fetchImpl = async () =>
      new Response(
        JSON.stringify({
          status: 'ok',
          retcode: 0,
          data: {
            user_id: 10001,
            message: [
              { type: 'text', data: { text: '看图' } },
              { type: 'image', data: { file: 'quoted.png' } },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    const client = new OneBotHttpClient({
      baseUrl: 'http://127.0.0.1:3000',
      timeoutMs: 5000,
      retries: 0,
      fetchImpl,
    });

    const result = await client.getMessage('123');

    expect(result.text).toBe('看图');
    expect(result.segments).toEqual([
      { type: 'text', data: { text: '看图' } },
      { type: 'image', data: { file: 'quoted.png' } },
    ]);
  });
});
