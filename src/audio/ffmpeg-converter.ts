import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import { AppError } from '../utils/errors.js';

interface ProcessResult {
  stdout: string;
  stderr: string;
}

function runProcess(executable: string, args: string[], timeoutMs: number): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { windowsHide: true, shell: false });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      child.kill();
      settled = true;
      reject(
        new AppError('FFMPEG_ERROR', `音频工具执行超时（${timeoutMs}ms）`, { retryable: true }),
      );
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr += String(chunk);
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new AppError('FFMPEG_ERROR', `无法启动音频工具：${executable}`, { cause: error }));
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new AppError('FFMPEG_ERROR', `音频工具返回退出码 ${code}：${stderr.trim()}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

export interface FfmpegConverterOptions {
  ffmpegPath: string;
  ffprobePath: string;
  temporaryDirectory: string;
  timeoutMs: number;
  maxDurationSeconds: number;
  maxOutputBytes: number;
}

export class FfmpegConverter {
  public constructor(private readonly options: FfmpegConverterOptions) {}

  public async convertToTencentWav(inputPath: string): Promise<string> {
    const outputPath = path.join(
      path.resolve(this.options.temporaryDirectory),
      `${randomUUID()}-16k-mono.wav`,
    );
    try {
      await runProcess(
        this.options.ffmpegPath,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-i',
          inputPath,
          '-vn',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-sample_fmt',
          's16',
          outputPath,
        ],
        this.options.timeoutMs,
      );
      const details = await stat(outputPath);
      if (details.size <= 0 || details.size > this.options.maxOutputBytes) {
        throw new AppError(
          'AUDIO_VALIDATION_ERROR',
          `转换后的语音大小无效（${details.size} bytes）`,
        );
      }
      return outputPath;
    } catch (error) {
      await rm(outputPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  public async probeDuration(filePath: string): Promise<number> {
    const result = await runProcess(
      this.options.ffprobePath,
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        filePath,
      ],
      this.options.timeoutMs,
    );
    const duration = Number.parseFloat(result.stdout.trim());
    if (!Number.isFinite(duration) || duration <= 0) {
      throw new AppError('AUDIO_VALIDATION_ERROR', '无法读取语音时长');
    }
    if (duration > this.options.maxDurationSeconds) {
      throw new AppError(
        'AUDIO_VALIDATION_ERROR',
        `语音时长 ${duration.toFixed(1)} 秒，超过 ${this.options.maxDurationSeconds} 秒限制`,
      );
    }
    return duration;
  }

  /** Bounded PCM chunks for every ASR provider. Never silently truncate long homework. */
  public async splitForRecognition(
    filePath: string,
    duration: number,
    maxBytes: number,
  ): Promise<string[]> {
    const seconds = Math.min(45, Math.floor((maxBytes - 4096) / 32000));
    if (seconds < 1) throw new AppError('AUDIO_VALIDATION_ERROR', '语音分段大小配置过小');
    if (duration <= seconds && (await stat(filePath)).size <= maxBytes) return [filePath];
    const root = path.resolve(this.options.temporaryDirectory);
    const prefix = `${randomUUID()}-asr-`;
    const list = async () =>
      (await readdir(root))
        .filter((name) => name.startsWith(prefix) && name.endsWith('.wav'))
        .sort()
        .map((name) => path.join(root, name));
    try {
      await runProcess(
        this.options.ffmpegPath,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-i',
          filePath,
          '-map',
          '0:a:0',
          '-c:a',
          'copy',
          '-f',
          'segment',
          '-segment_time',
          String(seconds),
          '-reset_timestamps',
          '1',
          path.join(root, `${prefix}%04d.wav`),
        ],
        this.options.timeoutMs,
      );
      const files = await list();
      if (!files.length || files.length > Math.ceil(duration / seconds) + 1)
        throw new AppError('AUDIO_VALIDATION_ERROR', '语音分段数量无效');
      for (const file of files) {
        const details = await stat(file);
        if (details.size <= 44 || details.size > maxBytes)
          throw new AppError('AUDIO_VALIDATION_ERROR', '语音分段大小无效');
      }
      return files;
    } catch (error) {
      for (const file of await list()) await rm(file, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}
