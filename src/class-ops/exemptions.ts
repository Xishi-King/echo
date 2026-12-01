import path from 'node:path';
import { readSettings } from './settings-file.js';
import { studentNameKey, studentNames } from './student-name.js';

export function exemptNames(databasePath: string, groupId: string): string[] {
  const value = readSettings(path.join(path.dirname(databasePath), 'class-exemptions.json'))[
    groupId
  ];
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw Error('免催名单格式无效');
  return studentNames(
    (value as unknown[]).map((item) => {
      if (typeof item === 'string') return item;
      return item && typeof item === 'object' && 'name' in item ? item.name : undefined;
    }),
  );
}
export function isExempt(name: string, names: readonly string[]): boolean {
  const key = studentNameKey(name);
  return Boolean(key) && names.some((item) => studentNameKey(item) === key);
}
export function withoutExempt<T extends { name: string }>(
  rows: readonly T[],
  names: readonly string[],
): T[] {
  return rows.filter((row) => !isExempt(row.name, names));
}
