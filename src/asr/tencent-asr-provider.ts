import { readFile } from 'node:fs/promises';

import { asr } from 'tencentcloud-sdk-nodejs-asr';

import { AppError } from '../utils/errors.js';
import { withRetry } from '../utils/retry.js';
import type { AsrInput, AsrOutput, AsrProvider } from './asr-provider.js';

export interface TencentAsrProviderOptions {
  secretId: string;
  secretKey: string;
  region?: string;
  engineModelType: string;
  timeoutMs: number;
  retries: number;
  maxBytes: number;
}

export class TencentAsrProvider implements AsrProvider {
  private readonly client: InstanceType<typeof asr.v20190614.Client>;

  public constructor(private readonly options: TencentAsrProviderOptions) {
    const AsrClient = asr.v20190614.Client;
    this.client = new AsrClient({
      credential: {
        secretId: options.secretId,
        secretKey: options.secretKey,
      },
      region: options.region ?? '',
      profile: {
        signMethod: 'TC3-HMAC-SHA256',
        httpProfile: {
          reqMethod: 'POST',
          reqTimeout: Math.max(1, Math.ceil(options.timeoutMs / 1000)),
          endpoint: 'asr.tencentcloudapi.com',
        },
      },
    });
  }

  public async transcribe(input: AsrInput): Promise<AsrOutput> {
    const audio = await readFile(input.audioFilePath);
    if (audio.length <= 0 || audio.length > this.options.maxBytes) {
      throw new AppError(
        'AUDIO_VALIDATION_ERROR',
        `腾讯云 ASR 输入大小无效（${audio.length} bytes）`,
      );
    }

    return withRetry(
      async () => {
        try {
          const response = await this.client.SentenceRecognition({
            EngSerViceType: this.options.engineModelType,
            SourceType: 1,
            VoiceFormat: 'wav',
            Data: audio.toString('base64'),
            DataLen: audio.length,
            WordInfo: 1,
            FilterDirty: 0,
            FilterModal: 0,
            FilterPunc: 0,
            ConvertNumMode: 1,
          });
          const text = response.Result?.trim();
          if (!text) throw new AppError('ASR_ERROR', '腾讯云没有返回有效转写文本');
          return {
            text,
            provider: 'tencent',
            requestId: response.RequestId,
            audioDurationMs: response.AudioDuration,
            wordTimings: response.WordList?.map((word) => ({
              word: word.Word,
              startTimeMs: word.StartTime,
              endTimeMs: word.EndTime,
            })),
          };
        } catch (error) {
          if (error instanceof AppError) throw error;
          throw new AppError('ASR_ERROR', '腾讯云语音识别请求失败', {
            retryable: true,
            cause: error,
          });
        }
      },
      {
        retries: this.options.retries,
        timeoutMs: this.options.timeoutMs,
        operationName: '腾讯云一句话识别',
        shouldRetry: (error) => error instanceof AppError && error.retryable,
      },
    );
  }
}
