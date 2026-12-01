export interface TtsProvider {
  synthesize(text: string): Promise<Buffer>;
}

export class SpeechError extends Error {
  public constructor(public readonly reason: 'busy' | 'too_long' | 'generation' | 'invalid_audio') {
    super('Speech unavailable: ' + reason);
  }
}

export interface MimoTtsOptions {
  baseUrl: string;
  apiKey: string;
  voice: 'Chloe';
  timeoutMs: number;
  maxBytes: number;
  fetchImpl?: typeof fetch;
}

/** One synthesis request, no automatic retries (avoids duplicate billing). */
export class MimoTtsProvider implements TtsProvider {
  public constructor(private readonly options: MimoTtsOptions) {}
  public async synthesize(text: string): Promise<Buffer> {
    try {
      const response = await (this.options.fetchImpl ?? fetch)(
        this.options.baseUrl.replace(/\/+$/u, '') + '/chat/completions',
        {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + this.options.apiKey,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: 'mimo-v2.5-tts',
            stream: false,
            messages: [
              {
                role: 'user',
                content:
                  'Speak naturally, warmly and clearly, like a relaxed friend, not a customer-service agent. Say only the supplied text in its original language, without translation, explanation or extra words.',
              },
              { role: 'assistant', content: text },
            ],
            audio: { format: 'wav', voice: this.options.voice },
          }),
          signal: AbortSignal.timeout(this.options.timeoutMs),
        },
      );
      if (!response.ok || !response.body) throw new SpeechError('generation');
      const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
      const parts: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > Math.ceil(this.options.maxBytes * 1.4) + 65536) {
            await reader.cancel();
            throw new SpeechError('invalid_audio');
          }
          parts.push(part.value);
        }
      } finally {
        reader.releaseLock();
      }
      const body = JSON.parse(Buffer.concat(parts).toString('utf8')) as {
        choices?: Array<{ message?: { audio?: { data?: unknown } } }>;
      };
      const data = body.choices?.[0]?.message?.audio?.data;
      if (typeof data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/u.test(data))
        throw new SpeechError('invalid_audio');
      const wav = Buffer.from(data, 'base64');
      if (
        wav.length > this.options.maxBytes ||
        wav.length < 44 ||
        wav.toString('ascii', 0, 4) !== 'RIFF' ||
        wav.toString('ascii', 8, 12) !== 'WAVE'
      ) {
        throw new SpeechError('invalid_audio');
      }
      return wav;
    } catch (error) {
      // Never propagate provider bodies, credentials or audio base64 into logs.
      throw error instanceof SpeechError ? error : new SpeechError('generation');
    }
  }
}

export function wavDurationSeconds(wav: Buffer): number {
  let byteRate = 0;
  let dataBytes = 0;
  for (let offset = 12; offset + 8 <= wav.length;) {
    const id = wav.toString('ascii', offset, offset + 4);
    const length = wav.readUInt32LE(offset + 4);
    if (id === 'fmt ' && length >= 16 && offset + 24 <= wav.length)
      byteRate = wav.readUInt32LE(offset + 16);
    if (id === 'data') {
      dataBytes = Math.min(length, wav.length - offset - 8);
      break;
    }
    offset += 8 + length + (length % 2);
  }
  if (!byteRate || !dataBytes) throw new SpeechError('invalid_audio');
  return dataBytes / byteRate;
}
