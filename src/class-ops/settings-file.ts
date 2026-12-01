import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

interface CachedSettings {
  stamp: string;
  value: Record<string, unknown>;
  warned?: boolean;
}
const cache = new Map<string, CachedSettings>();

export function readSettings(file: string, strict = false): Record<string, unknown> {
  const previous = cache.get(file);
  try {
    const stat = statSync(file);
    const stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
    if (previous?.stamp === stamp) return previous.value;
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('无效配置对象');
    const value = parsed as Record<string, unknown>;
    cache.set(file, { stamp, value });
    return value;
  } catch (error) {
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
    if (missing && !previous) return {};
    if (!strict && previous) {
      if (!previous.warned) {
        process.emitWarning('班级配置读取失败，继续使用上次有效配置', {
          code: 'CLASS_SETTINGS_READ',
        });
        previous.warned = true;
      }
      return previous.value;
    }
    throw Error('班级配置读取失败，未使用空名单替代', { cause: error });
  }
}

export function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    renameSync(temporary, file);
    cache.delete(file);
  } finally {
    try {
      unlinkSync(temporary);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
        process.emitWarning('配置临时文件未能移除，请检查文件权限', {
          code: 'CLASS_SETTINGS_CLEANUP',
        });
    }
  }
}

export function setSetting(file: string, groupId: string, value: unknown): void {
  const settings = { ...readSettings(file, true), [groupId]: value };
  writeJsonAtomic(file, settings);
}
