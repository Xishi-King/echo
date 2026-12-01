import { access } from 'node:fs/promises';
import path from 'node:path';

import type { FastifyBaseLogger } from 'fastify';

import type { OneBotHttpApi, OneBotRecordInfo } from '../onebot/types.js';
import { AppError } from '../utils/errors.js';
import { AudioCleanup } from './audio-cleanup.js';
import type { AudioDownloader } from './audio-downloader.js';
import type { FfmpegConverter } from './ffmpeg-converter.js';

export interface PreparedAudio {
  audioFilePath: string;
  audioFilePaths?: string[];
  durationSeconds?: number;
  cleanup(): Promise<void>;
}

export interface AudioPreprocessor {
  prepare(recordReference: string): Promise<PreparedAudio>;
}

async function chooseRecordSource(record: OneBotRecordInfo): Promise<string | undefined> {
  // SnowLuma's file/url still point to the original QQ media. Prefer the
  // explicitly converted bytes, otherwise SILK may reach FFmpeg unchanged.
  if (record.base64) {
    const format = /^(wav|mp3|mpeg|amr|ogg|flac|m4a|wma|spx)$/iu.test(record.outFormat ?? '')
      ? record.outFormat
      : 'wav';
    return `data:audio/${format};base64,${record.base64}`;
  }
  if (record.file) {
    const candidate = record.file.startsWith('file:') ? record.file : path.resolve(record.file);
    try {
      await access(record.file.startsWith('file:') ? new URL(record.file) : candidate);
      return record.file;
    } catch {
      // NapCat may return a logical file name plus a usable URL; fall through to URL.
    }
  }
  return record.url ?? record.file;
}

export class OneBotAudioPreprocessor implements AudioPreprocessor {
  private readonly cleanupService: AudioCleanup;

  public constructor(
    private readonly api: OneBotHttpApi,
    private readonly downloader: AudioDownloader,
    private readonly converter: FfmpegConverter,
    temporaryDirectory: string,
    logger: FastifyBaseLogger,
    private readonly recognitionMaxBytes?: number,
  ) {
    this.cleanupService = new AudioCleanup(temporaryDirectory, logger);
  }

  public async prepare(recordReference: string): Promise<PreparedAudio> {
    const temporaryFiles: string[] = [];
    try {
      const record = await this.api.getRecord(recordReference);
      const source = await chooseRecordSource(record);
      if (!source) throw new AppError('AUDIO_DOWNLOAD_ERROR', 'OneBot 未返回可用的语音文件或 URL');
      const downloaded = await this.downloader.download(source);
      temporaryFiles.push(downloaded);
      // Check duration before decoding the whole file, not after allocating a huge WAV.
      if (this.recognitionMaxBytes) await this.converter.probeDuration(downloaded);
      const converted = await this.converter.convertToTencentWav(downloaded);
      temporaryFiles.push(converted);
      const durationSeconds = await this.converter.probeDuration(converted);
      const audioFilePaths = this.recognitionMaxBytes
        ? await this.converter.splitForRecognition(
            converted,
            durationSeconds,
            this.recognitionMaxBytes,
          )
        : [converted];
      temporaryFiles.push(...audioFilePaths);
      return {
        audioFilePath: converted,
        audioFilePaths,
        durationSeconds,
        cleanup: () => this.cleanupService.remove(temporaryFiles),
      };
    } catch (error) {
      await this.cleanupService.remove(temporaryFiles);
      throw error;
    }
  }
}

export class MockAudioPreprocessor implements AudioPreprocessor {
  public prepareCount = 0;
  public cleanupCount = 0;

  public constructor(private readonly durationSecondsValue = 1) {}

  public async prepare(_recordReference: string): Promise<PreparedAudio> {
    this.prepareCount += 1;
    return {
      audioFilePath: 'mock://16k-mono.wav',
      durationSeconds: this.durationSecondsValue,
      cleanup: async () => {
        this.cleanupCount += 1;
      },
    };
  }
}
