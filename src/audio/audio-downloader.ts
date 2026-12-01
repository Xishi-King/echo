import { randomUUID } from 'node:crypto';
import { access, copyFile, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { AppError } from '../utils/errors.js';

export interface AudioDownloaderOptions {
  temporaryDirectory: string;
  maxBytes: number;
  timeoutMs: number;
}

function safeExtension(source: string): string {
  try {
    const inlineFormat = source.match(
      /^data:audio\/(wav|mp3|mpeg|amr|ogg|flac|m4a|wma|spx);base64,/iu,
    )?.[1];
    if (inlineFormat) return `.${inlineFormat === 'mpeg' ? 'mp3' : inlineFormat.toLowerCase()}`;
    const pathname = /^https?:/iu.test(source) ? new URL(source).pathname : source;
    const extension = path.extname(pathname).toLowerCase();
    return /^\.[a-z0-9]{1,6}$/u.test(extension) ? extension : '.audio';
  } catch {
    return '.audio';
  }
}

export class AudioDownloader {
  public constructor(private readonly options: AudioDownloaderOptions) {}

  private async validateSize(filePath: string): Promise<void> {
    const details = await stat(filePath);
    if (!details.isFile() || details.size <= 0) {
      throw new AppError('AUDIO_VALIDATION_ERROR', '语音文件为空或不是普通文件');
    }
    if (details.size > this.options.maxBytes) {
      throw new AppError(
        'AUDIO_VALIDATION_ERROR',
        `语音文件过大（${details.size} bytes，限制 ${this.options.maxBytes} bytes）`,
      );
    }
  }

  public async download(source: string): Promise<string> {
    await mkdir(path.resolve(this.options.temporaryDirectory), { recursive: true });
    const target = path.join(
      path.resolve(this.options.temporaryDirectory),
      `${randomUUID()}${safeExtension(source)}`,
    );

    try {
      if (/^(?:data:|base64:\/\/)/iu.test(source)) {
        const match = source.match(
          /^(?:data:audio\/[a-z0-9.+-]+;base64,|base64:\/\/)([A-Za-z0-9+/]*={0,2})$/iu,
        );
        if (!match || !match[1] || match[1].length % 4 !== 0) {
          throw new AppError('AUDIO_VALIDATION_ERROR', '内联语音 Base64 格式无效');
        }
        if (match[1].length > Math.ceil(this.options.maxBytes / 3) * 4) {
          throw new AppError('AUDIO_VALIDATION_ERROR', '内联语音超过大小限制');
        }
        const bytes = Buffer.from(match[1], 'base64');
        if (bytes.length > this.options.maxBytes) {
          throw new AppError('AUDIO_VALIDATION_ERROR', '内联语音超过大小限制');
        }
        await writeFile(target, bytes, { flag: 'wx' });
      } else if (/^https?:\/\//iu.test(source)) {
        const url = new URL(source);
        if (!['http:', 'https:'].includes(url.protocol)) {
          throw new AppError('AUDIO_DOWNLOAD_ERROR', '语音下载地址协议不受支持');
        }
        const response = await fetch(url, { signal: AbortSignal.timeout(this.options.timeoutMs) });
        if (!response.ok) {
          throw new AppError('AUDIO_DOWNLOAD_ERROR', `语音下载返回 HTTP ${response.status}`, {
            retryable: response.status === 429 || response.status >= 500,
          });
        }
        const declaredLength = Number(response.headers.get('content-length') ?? 0);
        if (declaredLength > this.options.maxBytes) {
          throw new AppError('AUDIO_VALIDATION_ERROR', '语音下载内容超过大小限制');
        }
        const chunks: Uint8Array[] = [];
        let length = 0;
        if (!response.body) throw new AppError('AUDIO_DOWNLOAD_ERROR', '语音下载内容为空');
        const reader = response.body.getReader();
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done) break;
            length += next.value.byteLength;
            if (length > this.options.maxBytes)
              throw new AppError('AUDIO_VALIDATION_ERROR', '语音下载内容超过大小限制');
            chunks.push(next.value);
          }
        } finally {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }
        await writeFile(target, Buffer.concat(chunks), { flag: 'wx' });
      } else {
        const localSource = source.startsWith('file:')
          ? fileURLToPath(source)
          : path.resolve(source);
        await access(localSource);
        await this.validateSize(localSource);
        await copyFile(localSource, target);
      }

      await this.validateSize(target);
      return target;
    } catch (error) {
      await rm(target, { force: true }).catch(() => undefined);
      if (error instanceof AppError) throw error;
      throw new AppError('AUDIO_DOWNLOAD_ERROR', '无法取得 QQ 语音文件', {
        retryable: true,
        cause: error,
      });
    }
  }
}
