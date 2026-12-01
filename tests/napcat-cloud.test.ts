import { describe, expect, it } from 'vitest';

import { buildNapcatCloudConfiguration } from '../src/deployment/napcat-cloud.js';
import { OneBotHttpClient } from '../src/onebot/http-client.js';

describe('NapCat cloud configuration', () => {
  it('replaces local paths, preserves model settings, and generates matching OneBot tokens', () => {
    const result = buildNapcatCloudConfiguration({
      BOT_QQ: '123456789',
      LLM_API_KEY: 'test-$-#-key',
      FFMPEG_PATH: 'D:/old/ffmpeg.exe',
      QQ_OFFICIAL_APP_SECRET: 'must-not-copy',
      ADMIN_PASSWORD: 'existing-password',
    });
    expect(result.env.QQ_TRANSPORT).toBe('onebot');
    expect(result.env.FFMPEG_PATH).toBe('/usr/bin/ffmpeg');
    expect(result.env.ONEBOT_HTTP_BASE_URL).toBe('http://napcat:3000');
    expect(result.env.LLM_API_KEY).toBe('test-$-#-key');
    expect(result.env.ADMIN_PASSWORD).toBe('existing-password');
    expect(result.env.QQ_OFFICIAL_APP_SECRET).toBeUndefined();
    expect(result.onebot.network.httpServers[0]!.token).toBe(result.env.ONEBOT_ACCESS_TOKEN);
    expect(result.onebot.network.websocketClients[0]!.token).toBe(result.env.ONEBOT_ACCESS_TOKEN);
    expect(result.env.NAPCAT_WEBUI_TOKEN).not.toBe(result.env.ONEBOT_ACCESS_TOKEN);
    expect(result.onebot.network.websocketClients[0]!.url).toBe('ws://echo:6100/onebot/v11/ws');
  });
  it('rejects missing or non-QQ bot identities and rotates generated tokens between separate preparations', () => {
    expect(() => buildNapcatCloudConfiguration({})).toThrow();
    expect(() => buildNapcatCloudConfiguration({ BOT_QQ: 'official-bot:test' })).toThrow();
    const a = buildNapcatCloudConfiguration({ BOT_QQ: '123456789' });
    const b = buildNapcatCloudConfiguration({ BOT_QQ: '123456789' });
    expect(a.env.ONEBOT_ACCESS_TOKEN).not.toBe(b.env.ONEBOT_ACCESS_TOKEN);
    expect(a.env.ADMIN_PUBLIC_NO_LOGIN).toBe('false');
    expect(a.env.DEBUG_ENABLED).toBe('false');
  });
});

describe('NapCat online detection', () => {
  it('does not treat an HTTP-200 offline response as QQ online', async () => {
    const client = new OneBotHttpClient({
      baseUrl: 'http://napcat:3000',
      timeoutMs: 10000,
      retries: 2,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ status: 'ok', retcode: 0, data: { online: false, good: true } }),
        ),
    });
    expect(await client.getStatus()).toEqual({ online: false, good: true });
  });
  it('requires actual boolean online state rather than guessing from a successful HTTP request', async () => {
    const client = new OneBotHttpClient({
      baseUrl: 'http://napcat:3000',
      timeoutMs: 10000,
      retries: 2,
      fetchImpl: async () => new Response(JSON.stringify({ status: 'ok', retcode: 0, data: {} })),
    });
    await expect(client.getStatus()).rejects.toThrow('在线状态');
  });
});
