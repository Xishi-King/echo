import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AudioDownloader } from '../src/audio/audio-downloader.js';
import { OneBotAudioPreprocessor } from '../src/audio/audio-preprocessor.js';
import type { FfmpegConverter } from '../src/audio/ffmpeg-converter.js';
import type { OneBotHttpApi } from '../src/onebot/types.js';
import type { FastifyBaseLogger } from 'fastify';

const temporaryDirectories: string[] = [];
async function createDownloader(maxBytes = 1024) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'echo-inline-audio-'));
  temporaryDirectories.push(dir);
  return {
    dir,
    downloader: new AudioDownloader({ temporaryDirectory: dir, maxBytes, timeoutMs: 1000 }),
  };
}
afterEach(async () => {
  for (const dir of temporaryDirectories.splice(0)) await rm(dir, { recursive: true, force: true });
});
describe('OneBot inline audio compatibility', () => {
  it('writes the decoded WAV bytes with a WAV extension', async () => {
    const { downloader } = await createDownloader();
    const file = await downloader.download('data:audio/wav;base64,UklGRg==');
    expect(file.endsWith('.wav')).toBe(true);
    expect(await readFile(file)).toEqual(Buffer.from('RIFF'));
  });
  it('accepts the OneBot base64 scheme', async () => {
    const { downloader } = await createDownloader();
    expect(await readFile(await downloader.download('base64://UklGRg=='))).toEqual(
      Buffer.from('RIFF'),
    );
  });
  it('rejects invalid and oversized data without leaving audio files', async () => {
    const { dir, downloader } = await createDownloader(3);
    await expect(downloader.download('data:audio/wav;base64,UklGRg==')).rejects.toThrow(
      '超过大小限制',
    );
    await expect(downloader.download('data:audio/wav;base64,@@@@')).rejects.toThrow('格式无效');
    expect(await readdir(dir)).toEqual([]);
  });
  it('uses converted inline audio, not the original QQ SILK URL', async () => {
    const { dir, downloader } = await createDownloader();
    const convert = vi.fn(async (file: string) => file);
    const converter = {
      convertToTencentWav: convert,
      probeDuration: async () => 1,
    } as unknown as FfmpegConverter;
    const api = {
      getRecord: async () => ({
        file: 'https://qq.example/original.silk',
        base64: 'UklGRg==',
        outFormat: 'wav',
      }),
    } as unknown as OneBotHttpApi;
    const logger = {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    } as unknown as FastifyBaseLogger;
    const processor = new OneBotAudioPreprocessor(api, downloader, converter, dir, logger);
    const prepared = await processor.prepare('voice');
    expect(await readFile(prepared.audioFilePath)).toEqual(Buffer.from('RIFF'));
    expect(convert).toHaveBeenCalledOnce();
    await prepared.cleanup();
    expect(await readdir(dir)).toEqual([]);
  });
});
