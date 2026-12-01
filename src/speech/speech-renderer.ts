import { randomUUID } from 'node:crypto';
import { mkdir, writeFile, unlink } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { SpeechError, wavDurationSeconds, type TtsProvider } from './mimo-tts-provider.js';
import { textForSpeech, type SpeechRequest } from './speech-policy.js';

export interface RenderedSpeech {
  filePath: string;
  dispose(): Promise<void>;
}
export interface SpeechRenderer {
  render(request: SpeechRequest, reply: string): Promise<RenderedSpeech>;
}

export class ChloeSpeechRenderer implements SpeechRenderer {
  private active = 0;
  private readonly termCache = new Map<string, Buffer>();
  public constructor(
    private readonly options: {
      provider: TtsProvider;
      temporaryDirectory: string;
      maxCharacters: number;
      maxDurationSeconds: number;
      maxConcurrent: number;
    },
  ) {}

  public async render(request: SpeechRequest, reply: string): Promise<RenderedSpeech> {
    const text = textForSpeech(request.kind === 'term' ? (request.text ?? '') : reply);
    if (
      !text ||
      text.length > this.options.maxCharacters ||
      /\b(?:sk-[\w-]{12,}|Bearer\s+\S+)|(?:API[_ ]?KEY|APP[_ ]?SECRET|ACCESS[_ ]?TOKEN)\s*[:=]/iu.test(
        text,
      )
    ) {
      throw new SpeechError('too_long');
    }
    if (this.active >= this.options.maxConcurrent) throw new SpeechError('busy');
    this.active++;
    let filePath: string | undefined;
    try {
      // Case matters for spoken English: US (initialism) must not reuse "us".
      const key = request.kind === 'term' ? text : undefined;
      const wav =
        (key ? this.termCache.get(key) : undefined) ??
        (await this.options.provider.synthesize(text));
      const duration = wavDurationSeconds(wav);
      if (!Number.isFinite(duration) || duration <= 0 || duration > this.options.maxDurationSeconds)
        throw new SpeechError('invalid_audio');
      if (key && wav.length <= 256_000) {
        if (this.termCache.size >= 32) this.termCache.delete(this.termCache.keys().next().value!);
        this.termCache.set(key, wav);
      }
      const directory = resolve(this.options.temporaryDirectory);
      await mkdir(directory, { recursive: true });
      filePath = join(directory, randomUUID() + '.wav');
      await writeFile(filePath, wav, { flag: 'wx' });
      const ownedPath = filePath;
      let disposed = false;
      return {
        filePath,
        dispose: async () => {
          if (!disposed) {
            disposed = true;
            await unlink(ownedPath).catch(() => undefined);
          }
        },
      };
    } catch (error) {
      if (filePath) await unlink(filePath).catch(() => undefined);
      throw error;
    } finally {
      this.active--;
    }
  }
}
