import path from 'node:path';
import { readSettings, setSetting } from './settings-file.js';

export interface PracticeThresholds {
  minutes: number;
  recordings: number;
  validRate: number;
}
export const DEFAULT_THRESHOLDS: PracticeThresholds = {
  minutes: 70,
  recordings: 260,
  validRate: 75,
};

export function parseThresholds(value: unknown): PracticeThresholds {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('班级达标线不合法');
  const raw = value as Record<string, unknown>;
  const number = (item: unknown) =>
    typeof item === 'number' || (typeof item === 'string' && item.trim()) ? Number(item) : NaN;
  const minutes = number(raw.minutes),
    recordings = number(raw.recordings),
    validRate = number(raw.validRate);
  if (
    !Number.isFinite(minutes) ||
    minutes <= 0 ||
    minutes > 1440 ||
    !Number.isInteger(recordings) ||
    recordings < 0 ||
    recordings > 20000 ||
    !Number.isFinite(validRate) ||
    validRate < 0 ||
    validRate > 100
  )
    throw Error('班级达标线需为分钟0至1440、录音0至20000整数、有效率0至100');
  return { minutes, recordings, validRate };
}

export function thresholdsFileFor(databasePath: string): string {
  return path.join(path.dirname(databasePath), 'class-thresholds.json');
}
export function getThresholds(file: string, groupId: string): PracticeThresholds {
  return getThresholdOverride(file, groupId) ?? { ...DEFAULT_THRESHOLDS };
}
export function getThresholdOverride(
  file: string,
  groupId: string,
): PracticeThresholds | undefined {
  const value = readSettings(file)[groupId];
  return value === undefined ? undefined : parseThresholds(value);
}
export function setThresholds(file: string, groupId: string, value: unknown): PracticeThresholds {
  const parsed = parseThresholds(value);
  setSetting(file, groupId, parsed);
  return parsed;
}
