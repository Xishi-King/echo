import { randomUUID } from 'node:crypto';
import { SpeechError, type TtsProvider } from './mimo-tts-provider.js';

const sampleRate = 24_000;
const voices = {
  zh: 'zh_female_qinqienv_uranus_bigtts',
  en: 'ICL_uranus_en_female_charlie_tob',
} as const;

function wrapPcm(parts: Buffer[], size: number): Buffer {
  if (!size || size % 2 !== 0) throw new SpeechError('invalid_audio');
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + size, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // Mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(size, 40);
  return Buffer.concat([header, ...parts], size + header.length);
}

export class DoubaoTtsProvider implements TtsProvider {
  public constructor(
    private readonly options: {
      apiKey: string;
      timeoutMs: number;
      maxBytes: number;
      fetchImpl?: typeof fetch;
    },
  ) {}

  public async synthesize(text: string): Promise<Buffer> {
    const language = !/\p{Script=Han}/u.test(text) && /[a-z]/iu.test(text) ? 'en' : 'zh';
    try {
      // Do not retry billed requests or forward credentials to redirects.
      const response = await (this.options.fetchImpl ?? fetch)(
        'https://openspeech.bytedance.com/api/v3/tts/unidirectional',
        {
          method: 'POST',
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            'X-Api-Key': this.options.apiKey,
            'X-Api-Resource-Id': 'seed-tts-2.0',
            'X-Api-Request-Id': randomUUID(),
          },
          body: JSON.stringify({
            req_params: {
              text,
              speaker: voices[language],
              audio_params: { format: 'pcm', sample_rate: sampleRate },
              additions: JSON.stringify({ explicit_language: language === 'en' ? 'en' : 'zh-cn' }),
            },
          }),
          signal: AbortSignal.timeout(this.options.timeoutMs),
        },
      );
      if (!response.ok || !response.body) throw new SpeechError('generation');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parts: Buffer[] = [];
      let buffer = '';
      let wireSize = 0;
      let size = 0;
      let finished = false;

      const accept = (line: string): void => {
        if (!line.trim()) return;
        const { code, data } = JSON.parse(line.trim().replace(/^data:\s*/u, '')) as {
          code?: unknown;
          data?: unknown;
        };
        if (code === 20000000) {
          finished = true;
          return;
        }
        if (code !== 0 || finished) throw new SpeechError('generation');
        if (data == null || data === '') return;
        if (typeof data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/u.test(data))
          throw new SpeechError('invalid_audio');
        const pcm = Buffer.from(data, 'base64');
        size += pcm.length;
        if (size + 44 > this.options.maxBytes) throw new SpeechError('invalid_audio');
        parts.push(pcm);
      };
      try {
        while (true) {
          const result = await reader.read();
          if (result.done) break;
          wireSize += result.value.byteLength;
          if (wireSize > Math.ceil(this.options.maxBytes * 1.4) + 65_536)
            throw new SpeechError('invalid_audio');
          buffer += decoder.decode(result.value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop()!;
          for (const line of lines) accept(line);
        }
        accept(buffer + decoder.decode());
      } catch (error) {
        void reader.cancel().catch(() => undefined);
        throw error;
      } finally {
        reader.releaseLock();
      }
      if (!finished) throw new SpeechError('generation');
      return wrapPcm(parts, size);
    } catch (error) {
      // Provider responses and headers may include sensitive data.
      throw error instanceof SpeechError ? error : new SpeechError('generation');
    }
  }
}
