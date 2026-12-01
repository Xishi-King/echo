import { rm } from 'node:fs/promises';
import path from 'node:path';

import type { FastifyBaseLogger } from 'fastify';

export class AudioCleanup {
  private readonly resolvedRoot: string;

  public constructor(
    temporaryDirectory: string,
    private readonly logger: FastifyBaseLogger,
  ) {
    this.resolvedRoot = path.resolve(temporaryDirectory);
  }

  public async remove(files: string[]): Promise<void> {
    for (const file of new Set(files)) {
      const resolved = path.resolve(file);
      const relative = path.relative(this.resolvedRoot, resolved);
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        this.logger.warn({ file: resolved }, '拒绝清理临时目录以外的音频文件');
        continue;
      }
      try {
        await rm(resolved, { force: true });
      } catch (error) {
        this.logger.warn({ err: error, file: resolved }, '临时音频清理失败');
      }
    }
  }
}
