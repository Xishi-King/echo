import path from 'node:path';
import { readSettings, setSetting } from './settings-file.js';
import { studentNames } from './student-name.js';

export function rosterFileFor(databasePath: string): string {
  return path.join(path.dirname(databasePath), 'class-rosters.json');
}
export function getApprovedRoster(file: string, groupId: string): string[] | undefined {
  const value = readSettings(file)[groupId];
  return value === undefined ? undefined : studentNames(value);
}
export function setApprovedRoster(file: string, groupId: string, value: unknown): string[] {
  const names = studentNames(value);
  setSetting(file, groupId, names);
  return names;
}
