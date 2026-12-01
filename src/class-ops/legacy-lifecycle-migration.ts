import { DatabaseSync } from 'node:sqlite';
import type { ClassOpsConfig } from './config.js';
import { shanghaiDay } from './config.js';
import { naturalDayDueAt } from './store.js';

export type LegacyMigrationAction = 'backfill' | 'archive';
export interface LegacyMigrationItem {
  taskId: string;
  groupId: string;
  title: string;
  anchorDay: string;
  anchorSource: 'notice' | 'assessment';
  dueAt: number;
  action: LegacyMigrationAction;
  reason: string;
}
export interface LegacyMigrationUnknown {
  taskId: string;
  groupId: string;
  title: string;
  reason: string;
}
export interface LegacyMigrationPlan {
  format: 'echo-legacy-lifecycle-plan-v1';
  generatedAt: string;
  database: string;
  items: LegacyMigrationItem[];
  unknown: LegacyMigrationUnknown[];
  counts: {
    tasks: number;
    backfill: number;
    archive: number;
    unknown: number;
    alreadyHasLifecycle: number;
  };
}
export interface LegacyMigrationResult {
  format: 'echo-legacy-lifecycle-apply-v1';
  database: string;
  backfilled: number;
  archived: number;
  skipped: number;
  alreadyApplied: boolean;
}

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table),
  );
}

function nextShanghaiMorning(at: number): number {
  const day = new Date(at);
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const current = formatter.format(day);
  let candidate = Date.parse(current + 'T08:00:00+08:00');
  if (candidate <= at) candidate += 86_400_000;
  return candidate;
}

function staffIds(config: ClassOpsConfig): Set<string> {
  const ids = new Set<string>([config.ownerQq]);
  for (const group of config.groups) for (const staff of group.staff) ids.add(String(staff.qqId));
  return ids;
}

function assessmentAnchor(
  db: DatabaseSync,
  taskId: string,
): { day: string; source: 'assessment' } | undefined {
  if (!tableExists(db, 'ops_meta')) return undefined;
  const row = db
    .prepare('SELECT value FROM ops_meta WHERE key=?')
    .get('assessment-task:' + taskId) as { value?: string } | undefined;
  if (!row?.value) return undefined;
  try {
    const context = JSON.parse(String(row.value)) as {
      start?: unknown;
      end?: unknown;
      lastSlot?: unknown;
      lastValidSlot?: unknown;
      anchorDay?: unknown;
    };
    const candidate =
      typeof context.lastSlot === 'string'
        ? context.lastSlot
        : typeof context.lastValidSlot === 'string'
          ? context.lastValidSlot
          : typeof context.anchorDay === 'string'
            ? context.anchorDay
            : undefined;
    if (!candidate || !/^\d{4}-\d{2}-\d{2}$/u.test(candidate)) return undefined;
    const start = typeof context.start === 'string' ? context.start : undefined;
    const end = typeof context.end === 'string' ? context.end : undefined;
    if (start && candidate < start) return undefined;
    if (end && candidate > end) return undefined;
    return { day: candidate, source: 'assessment' };
  } catch {
    return undefined;
  }
}
function hasAssessmentContext(db: DatabaseSync, taskId: string): boolean {
  if (!tableExists(db, 'ops_meta')) return false;
  return Boolean(db.prepare('SELECT 1 FROM ops_meta WHERE key=?').get('assessment-task:' + taskId));
}
function explicitMigrationDeadline(text: string | undefined, anchorMs: number): number | undefined {
  if (!text || !/截止|截至/u.test(text)) return undefined;
  const match = text.match(
    /(?:截止|截至)[^\d]{0,12}(\d{4})[年/-](\d{1,2})[月/-](\d{1,2})日?(?:\s*(\d{1,2})[:：点时](\d{1,2})?)?/u,
  );
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hasTime = Boolean(match[4]);
  const hour = hasTime ? Number(match[4]) : 0;
  const minute = hasTime && match[5] ? Number(match[5]) : 0;
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    !Number.isInteger(hour) ||
    hour < 0 ||
    hour > 23 ||
    !Number.isInteger(minute) ||
    minute < 0 ||
    minute > 59
  )
    return undefined;
  let due = Date.parse(
    `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+08:00`,
  );
  if (!hasTime) due += 86_400_000; // A date without a time covers the whole day.
  if (!Number.isFinite(due) || due <= anchorMs || due - anchorMs > 365 * 86_400_000)
    return undefined;
  return due;
}

export function planLegacyLifecycleMigration(
  databasePath: string,
  config: ClassOpsConfig,
  now = Date.now(),
): LegacyMigrationPlan {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    if (!tableExists(db, 'ops_tasks')) {
      return {
        format: 'echo-legacy-lifecycle-plan-v1',
        generatedAt: new Date(now).toISOString(),
        database: databasePath,
        items: [],
        unknown: [],
        counts: { tasks: 0, backfill: 0, archive: 0, unknown: 0, alreadyHasLifecycle: 0 },
      };
    }
    const tasks = db
      .prepare(
        "SELECT id,group_id AS groupId,title,status,day FROM ops_tasks WHERE kind='daily' ORDER BY id",
      )
      .all() as Array<{
      id: string;
      groupId: string;
      title: string;
      status: 'active' | 'closed';
      day: string;
    }>;
    const lifecycleIds = new Set(
      tableExists(db, 'ops_task_lifecycle')
        ? (
            db.prepare('SELECT task_id AS id FROM ops_task_lifecycle').all() as Array<{
              id: string;
            }>
          ).map((row) => String(row.id))
        : [],
    );
    const staff = staffIds(config);
    const items: LegacyMigrationItem[] = [];
    const unknown: LegacyMigrationUnknown[] = [];
    let alreadyHasLifecycle = 0;
    const hasSources = tableExists(db, 'ops_sources');
    const firstNotice = hasSources
      ? db.prepare(
          `SELECT e.sent_at AS firstAt,e.text AS text
         FROM ops_sources s JOIN ops_events e ON e.group_id=s.group_id AND e.message_id=s.message_id
        WHERE s.task_id=? AND e.user_id IN (${[...staff].map(() => '?').join(',') || 'NULL'})
        ORDER BY e.sent_at LIMIT 1`,
        )
      : undefined;
    const sourceEvents = hasSources
      ? db.prepare('SELECT COUNT(*) AS n FROM ops_sources WHERE task_id=?')
      : undefined;
    for (const task of tasks) {
      if (lifecycleIds.has(task.id)) {
        alreadyHasLifecycle++;
        continue;
      }
      const assessment = assessmentAnchor(db, task.id);
      const recordedAssessment = hasAssessmentContext(db, task.id);
      let anchorDay: string | undefined;
      let anchorSource: 'notice' | 'assessment' | undefined;
      let noticeText: string | undefined;
      let firstNoticeAt: number | undefined;
      if (assessment) {
        anchorDay = assessment.day;
        anchorSource = 'assessment';
      } else if (recordedAssessment) {
        unknown.push({
          taskId: task.id,
          groupId: task.groupId,
          title: task.title,
          reason: '旧考核只有考核周 end，没有真实 last-slot；不按教师模板日回退',
        });
        continue;
      } else {
        const hasSource = sourceEvents
          ? Number((sourceEvents.get(task.id) as { n?: number } | undefined)?.n ?? 0)
          : 0;
        if (hasSource) {
          const row = firstNotice?.get(task.id, ...staff) as
            { firstAt?: string | null; text?: string | null } | undefined;
          const parsedAt = row?.firstAt ? Date.parse(String(row.firstAt)) : Number.NaN;
          if (Number.isFinite(parsedAt)) {
            firstNoticeAt = parsedAt;
            anchorDay = shanghaiDay(new Date(parsedAt));
            anchorSource = 'notice';
            noticeText = row?.text ? String(row.text) : undefined;
          }
        }
      }
      if (!anchorDay || !anchorSource) {
        unknown.push({
          taskId: task.id,
          groupId: task.groupId,
          title: task.title,
          reason: '没有可核验的首次教师模板或已有考核排期；不按升级日猜测',
        });
        continue;
      }
      const explicitDue = explicitMigrationDeadline(
        noticeText,
        firstNoticeAt ?? Date.parse(anchorDay + 'T00:00:00+08:00'),
      );
      if (noticeText && /截止|截至/u.test(noticeText) && explicitDue === undefined) {
        unknown.push({
          taskId: task.id,
          groupId: task.groupId,
          title: task.title,
          reason: '原通知有明确截止但无法可靠解析；不按三天默认期限关闭',
        });
        continue;
      }
      const dueAt = explicitDue ?? naturalDayDueAt(anchorDay);
      if (dueAt === undefined) {
        unknown.push({
          taskId: task.id,
          groupId: task.groupId,
          title: task.title,
          reason: '没有可核验期限；不按升级日猜测',
        });
        continue;
      }
      const archive = task.status === 'closed' || dueAt <= now;
      items.push({
        taskId: task.id,
        groupId: task.groupId,
        title: task.title,
        anchorDay,
        anchorSource,
        dueAt,
        action: archive ? 'archive' : 'backfill',
        reason:
          task.status === 'closed'
            ? '旧任务已关闭，补生命周期并静默，不重开、不补发旧汇总'
            : archive
              ? '可核验来源已过 D3 期限，静默归档，不追旧消息'
              : '有可核验首次模板/排期，仍活跃，仅补生命周期，不重置为升级日',
      });
    }
    return {
      format: 'echo-legacy-lifecycle-plan-v1',
      generatedAt: new Date(now).toISOString(),
      database: databasePath,
      items,
      unknown,
      counts: {
        tasks: tasks.length,
        backfill: items.filter((item) => item.action === 'backfill').length,
        archive: items.filter((item) => item.action === 'archive').length,
        unknown: unknown.length,
        alreadyHasLifecycle,
      },
    };
  } finally {
    db.close();
  }
}

export function applyLegacyLifecycleMigration(
  databasePath: string,
  plan: LegacyMigrationPlan,
  now = Date.now(),
): LegacyMigrationResult {
  if (plan.format !== 'echo-legacy-lifecycle-plan-v1' || plan.database !== databasePath)
    throw Error('LEGACY_MIGRATION_PLAN_INVALID');
  const db = new DatabaseSync(databasePath);
  try {
    if (!tableExists(db, 'ops_task_lifecycle'))
      throw Error('LEGACY_MIGRATION_LIFECYCLE_TABLE_MISSING');
    // Older metadata initializers may have created the nine-column side table
    // before deadline_unknown existed. Add only the optional metadata column;
    // never rebuild or relax an existing lifecycle row.
    const lifecycleColumns = new Set(
      (
        db.prepare('PRAGMA table_info(ops_task_lifecycle)').all() as Array<{
          name?: string;
        }>
      ).map((row) => String(row.name)),
    );
    if (!lifecycleColumns.has('deadline_unknown'))
      db.exec(
        'ALTER TABLE ops_task_lifecycle ADD COLUMN deadline_unknown INTEGER NOT NULL DEFAULT 0',
      );
    const finalLifecycleColumns = new Set(
      (
        db.prepare('PRAGMA table_info(ops_task_lifecycle)').all() as Array<{
          name?: string;
        }>
      ).map((row) => String(row.name)),
    );
    const insertLifecycleSql = finalLifecycleColumns.has('deadline_unknown')
      ? `INSERT INTO ops_task_lifecycle(task_id,group_id,anchor_day,due_at,closed_at,summary_due_at,summary_sent_at,summary_state,source,deadline_unknown)
         VALUES (?,?,?,?,?,?,?,?,?,0)`
      : `INSERT INTO ops_task_lifecycle(task_id,group_id,anchor_day,due_at,closed_at,summary_due_at,summary_sent_at,summary_state,source)
         VALUES (?,?,?,?,?,?,?,?,?)`;
    db.exec('BEGIN IMMEDIATE');
    let backfilled = 0;
    let archived = 0;
    let skipped = 0;
    try {
      for (const item of plan.items) {
        const exists = db
          .prepare('SELECT 1 FROM ops_task_lifecycle WHERE task_id=?')
          .get(item.taskId);
        if (exists) {
          skipped++;
          continue;
        }
        const task = db.prepare('SELECT status FROM ops_tasks WHERE id=?').get(item.taskId) as
          { status?: string } | undefined;
        if (!task) {
          skipped++;
          continue;
        }
        const close = item.action === 'archive';
        if (close) db.prepare("UPDATE ops_tasks SET status='closed' WHERE id=?").run(item.taskId);
        db.prepare(insertLifecycleSql).run(
          item.taskId,
          item.groupId,
          item.anchorDay,
          item.dueAt,
          close ? now : null,
          close ? now : nextShanghaiMorning(item.dueAt),
          close ? now : null,
          close ? 'suppressed' : null,
          'legacy-migration',
        );
        if (close) archived++;
        else backfilled++;
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return {
      format: 'echo-legacy-lifecycle-apply-v1',
      database: databasePath,
      backfilled,
      archived,
      skipped,
      alreadyApplied: backfilled === 0 && archived === 0,
    };
  } finally {
    db.close();
  }
}
