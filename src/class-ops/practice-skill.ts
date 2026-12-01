import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { PracticeReport } from './teaching-policy.js';

// The model proposes a bounded plan, not arbitrary browser or QQ actions.
export const practicePlanSchema = z.object({
  source: z.object({
    tool: z.enum(['read_snapshot', 'refresh_snapshot', 'recall_snapshot']),
    groupId: z.string().trim().min(1).max(80).optional(),
    day: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/u)
      .optional(),
    referenceId: z.string().trim().min(1).max(48).optional(),
  }),
  output: z.object({
    tool: z.enum(['summarize', 'render_image', 'preview_group_report', 'preview_group_reminder']),
    status: z.enum(['all', 'fail', 'pass', 'nodata']).optional(),
    studentNames: z.array(z.string().trim().min(1).max(80)).min(1).max(40).optional(),
    messageText: z.string().trim().min(1).max(500).optional(),
  }),
});
export type PracticePlan = z.infer<typeof practicePlanSchema>;

export interface PracticeEvidence {
  id: string;
  groupId: string;
  at: number;
  refreshed: boolean;
  report: PracticeReport;
}

const lifetime = 24 * 60 * 60_000;
const limit = 16;
export function decodePracticeEvidence(
  raw: string | undefined,
  now = Date.now(),
): PracticeEvidence[] {
  try {
    const list = raw ? (JSON.parse(raw) as PracticeEvidence[]) : [];
    if (!Array.isArray(list)) return [];
    return list
      .filter(
        (entry) =>
          entry &&
          typeof entry.id === 'string' &&
          typeof entry.groupId === 'string' &&
          Number.isFinite(entry.at) &&
          entry.at <= now &&
          now - entry.at <= lifetime &&
          typeof entry.report?.day === 'string' &&
          typeof entry.report?.asOf === 'string' &&
          Array.isArray(entry.report.rows),
      )
      .slice(0, limit);
  } catch {
    return [];
  }
}

export function rememberPracticeEvidence(
  prior: PracticeEvidence[],
  groupId: string,
  report: PracticeReport,
  refreshed: boolean,
  at = Date.now(),
): PracticeEvidence[] {
  const id = createHash('sha256')
    .update(JSON.stringify([groupId, report.day, report.asOf, report.rows]))
    .digest('hex')
    .slice(0, 16);
  return [
    { id, groupId, report, refreshed, at },
    ...prior.filter((entry) => entry.id !== id || entry.at > at),
  ].sort((left, right) => right.at - left.at)
    .filter((entry, index, sorted) => sorted.findIndex(item => item.id === entry.id) === index)
    .slice(0, limit);
}

export function selectPracticeEvidence(
  entries: PracticeEvidence[],
  source: PracticePlan['source'],
  groupId?: string,
): { entry?: PracticeEvidence; ambiguousGroups?: string[] } {
  const eligible = entries.filter(
    (entry) =>
      (!groupId || entry.groupId === groupId) && (!source.day || entry.report.day === source.day),
  );
  if (source.referenceId)
    return { entry: eligible.find((entry) => entry.id === source.referenceId) };
  const scopes = new Set(
    eligible.map((entry) => JSON.stringify([entry.groupId, entry.report.day])),
  );
  if (scopes.size > 1)
    return { ambiguousGroups: [...new Set(eligible.map((entry) => entry.groupId))] };
  return { entry: eligible[0] };
}
