import path from 'node:path';
import { readSettings, setSetting } from './settings-file.js';
import { studentNameKey, studentNames } from './student-name.js';
import { practiceRankings, type PracticeReport } from './teaching-policy.js';

export function visibilityFileFor(databasePath: string): string {
  return path.join(path.dirname(databasePath), 'class-visibility.json');
}
export function getHiddenNames(file: string, groupId: string): string[] {
  return studentNames(readSettings(file)[groupId] ?? []);
}
export function readVisibility(file: string): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(readSettings(file)).map(([id, names]) => [id, studentNames(names)]),
  );
}
export function setHiddenNames(file: string, groupId: string, names: unknown): string[] {
  const parsed = studentNames(names);
  setSetting(file, groupId, parsed);
  return parsed;
}
export function filterRoster<T extends { name: string }>(
  roster: readonly T[],
  hidden: readonly string[],
): T[] {
  const names = new Set(hidden.map(studentNameKey));
  return roster.filter((row) => !names.has(studentNameKey(row.name)));
}
export function applyHidden(report: PracticeReport, hidden: readonly string[]): PracticeReport {
  const names = new Set(hidden.map(studentNameKey));
  return selectPracticeRows(report, (row) => !names.has(studentNameKey(row.name)));
}
export function selectPracticeRows(
  report: PracticeReport,
  include: (row: PracticeReport['rows'][number]) => boolean,
): PracticeReport {
  const rows = report.rows.filter(include);
  if (rows.length === report.rows.length) return report;
  return {
    ...report,
    rows,
    counts: {
      pass: rows.filter((row) => row.status === 'pass').length,
      fail: rows.filter((row) => row.status === 'fail').length,
      nodata: rows.filter((row) => row.status === 'nodata').length,
    },
    rankings: practiceRankings(rows, report.final),
  };
}
