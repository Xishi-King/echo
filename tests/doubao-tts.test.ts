import { expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { DoubaoTtsProvider } from '../src/speech/doubao-tts-provider.js';
import { wavDurationSeconds } from '../src/speech/mimo-tts-provider.js';
import { automaticSpeechPlan } from '../src/speech/speech-policy.js';

function provider(...chunks: string[]) {
  const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
    return new Response(
      new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
          controller.close();
        },
      }),
    );
  });
  return {
    fetchImpl,
    client: new DoubaoTtsProvider({
      apiKey: 'fake-key',
      timeoutMs: 1000,
      maxBytes: 64,
      fetchImpl,
    }),
  };
}

it.each([
  ["and I'll", 'ICL_uranus_en_female_charlie_tob'],
  ['晚上好，今天忙不忙？', 'zh_female_qinqienv_uranus_bigtts'],
])('selects the matching speaker for %s and assembles split audio', async (text, speaker) => {
  const { client, fetchImpl } = provider(
    '{"code":0,"data":',
    '"AQI="}\n{"code":0,"data":"AwQ="}\n',
    '{"code":20000000,"data":null}',
  );
  const wav = await client.synthesize(text);
  const [url, request] = fetchImpl.mock.calls[0]!;
  expect(url).toBe('https://openspeech.bytedance.com/api/v3/tts/unidirectional');
  expect(request).toMatchObject({
    method: 'POST',
    redirect: 'error',
    headers: {
      'X-Api-Key': 'fake-key',
      'X-Api-Resource-Id': 'seed-tts-2.0',
    },
  });
  expect(JSON.parse(String(request?.body)).req_params).toMatchObject({ text, speaker });
  expect(wav.subarray(44)).toEqual(Buffer.from([1, 2, 3, 4]));
  expect(wavDurationSeconds(wav)).toBe(4 / 48_000);
});

it('rejects incomplete and failed audio without returning the provider error body', async () => {
  const fragment = '{"code":0,"data":"AQI="}\n';
  await expect(provider(fragment).client.synthesize('test')).rejects.toThrow('Speech unavailable');
  await expect(
    provider(fragment, '{"code":401,"message":"sensitive"}').client.synthesize('test'),
  ).rejects.toThrow(/^Speech unavailable: generation$/u);
});

it('keeps MiMo as the default and requires a key to enable Doubao', () => {
  expect(loadConfig({}).TTS_PROVIDER).toBe('mimo');
  const env = { TTS_ENABLED: 'true', TTS_PROVIDER: 'doubao' };
  expect(() => loadConfig(env)).toThrow(/DOUBAO_TTS_API_KEY/u);
  expect(loadConfig({ ...env, DOUBAO_TTS_API_KEY: 'fake-key' }).TTS_PROVIDER).toBe('doubao');
});

it('reads the English phrase alone when asked about linking', () => {
  expect(automaticSpeechPlan("and I'll 怎么连读？", undefined, [], 'private_text').request).toEqual({
    kind: 'term',
    text: "and I'll",
  });
});
