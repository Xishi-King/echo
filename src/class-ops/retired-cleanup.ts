import { DatabaseSync } from 'node:sqlite';

/**
 * Read-only dry-run planner for retired chain/reply statistics.
 *
 * It never returns message text, names, QQ IDs or credentials. It also never
 * deletes anything: production cleanup is Codex's separately approved step.
 */
export interface RetiredCleanupPlan {
  format: 'echo-retired-cleanup-plan-v1';
  generatedAt: string;
  database: string;
  retiredTasks: {
    id: string;
    kind: 'chain' | 'reply';
    groupId: string;
  }[];
  counts: {
    tasks: number;
    sources: number;
    sharedSourcesProtected: number;
    events: number;
    decisions: number;
    chains: number;
    submissions: number;
    repairs: number;
    merges: number;
    expiries: number;
    lifecycles: number;
    reviewCases: number;
    metaKeys: number;
  };
  deletions: {
    tasks: string[];
    sources: Array<{ groupId: string; messageId: string; taskId: string }>;
    events: number[];
    decisions: number[];
    chains: string[];
    submissions: Array<{ taskId: string; qqId: string }>;
    repairs: number[];
    merges: string[];
    expiries: string[];
    lifecycles: string[];
    reviewCases: string[];
    metaKeys: string[];
  };
  protected: {
    sharedSources: Array<{ groupId: string; messageId: string; retiredTaskId: string }>;
    sharedEvents: number[];
    dailyTasks: number;
    reasons: string[];
  };
}

export interface RetiredCleanupApplyResult {
  format: 'echo-retired-cleanup-apply-v1';
  database: string;
  tasks: number;
  sources: number;
  events: number;
  reviewCases: number;
  alreadyApplied: boolean;
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
}

/** Synthetic/approved cleanup executor. Never use without an external backup. */
export function applyRetiredCleanup(
  databasePath: string,
  plan: RetiredCleanupPlan,
): RetiredCleanupApplyResult {
  if (plan.format !== 'echo-retired-cleanup-plan-v1' || plan.database !== databasePath)
    throw Error('CLEANUP_PLAN_MISMATCH');
  const db = new DatabaseSync(databasePath);
  try {
    const retired = new Set(plan.deletions.tasks);
    if (!retired.size)
      return {
        format: 'echo-retired-cleanup-apply-v1',
        database: databasePath,
        tasks: 0,
        sources: 0,
        events: 0,
        reviewCases: 0,
        alreadyApplied: true,
      };
    const current = db
      .prepare("SELECT id,kind FROM ops_tasks WHERE kind IN ('chain','reply')")
      .all() as Array<{ id: string; kind: string }>;
    const allTasks = new Map(
      (
        db.prepare('SELECT id,kind FROM ops_tasks').all() as Array<{ id: string; kind: string }>
      ).map((row) => [row.id, row.kind]),
    );
    for (const taskId of plan.deletions.tasks) {
      const kind = allTasks.get(taskId);
      if (kind !== undefined && kind !== 'chain' && kind !== 'reply')
        throw Error('CLEANUP_TASK_NOT_RETIRED');
    }
    const protectedKeys = new Set(
      plan.protected.sharedSources.map((source) => `${source.groupId}|${source.messageId}`),
    );
    for (const source of plan.deletions.sources) {
      const kind = allTasks.get(source.taskId);
      if (kind !== undefined && kind !== 'chain' && kind !== 'reply')
        throw Error('CLEANUP_SOURCE_NOT_RETIRED');
      const sharedNow = db
        .prepare(
          `SELECT 1 FROM ops_sources s LEFT JOIN ops_tasks t ON t.id=s.task_id
           WHERE s.group_id=? AND s.message_id=? AND s.task_id<>?
           AND (t.kind IS NULL OR t.kind NOT IN ('chain','reply')) LIMIT 1`,
        )
        .get(source.groupId, source.messageId, source.taskId);
      if (sharedNow && !protectedKeys.has(`${source.groupId}|${source.messageId}`))
        throw Error('CLEANUP_PLAN_STALE_SHARED');
    }
    const currentIds = new Set(current.map((row) => row.id));
    const overlap = [...retired].filter((id) => currentIds.has(id));
    if (!overlap.length)
      return {
        format: 'echo-retired-cleanup-apply-v1',
        database: databasePath,
        tasks: 0,
        sources: 0,
        events: 0,
        reviewCases: 0,
        alreadyApplied: true,
      };
    const sourceKeys = new Set(current.map((row) => `${row.id}`));
    for (const source of plan.deletions.sources) {
      if (!sourceKeys.has(source.taskId)) throw Error('CLEANUP_PLAN_STALE');
    }
    db.exec('BEGIN IMMEDIATE');
    let reviewCases = 0;
    try {
      // Every opaque deletion id is revalidated inside the transaction against
      // the current database, so a stale/tampered plan cannot delete a normal
      // event or a daily-shared decision.
      for (const eventSeq of plan.deletions.events) {
        const event = db
          .prepare('SELECT group_id AS groupId,message_id AS messageId FROM ops_events WHERE seq=?')
          .get(eventSeq) as { groupId: string; messageId: string } | undefined;
        if (!event) continue;
        const related = db
          .prepare('SELECT task_id AS taskId FROM ops_sources WHERE group_id=? AND message_id=?')
          .all(event.groupId, event.messageId) as Array<{ taskId: string }>;
        if (!related.length || related.some((row) => !retired.has(String(row.taskId))))
          throw Error('CLEANUP_EVENT_NOT_RETIRED');
      }
      for (const eventSeq of plan.deletions.decisions) {
        const rows = db
          .prepare('SELECT task_id AS taskId FROM ops_collection_decisions WHERE event_seq=?')
          .all(eventSeq) as Array<{ taskId?: string | null }>;
        if (!rows.length) continue;
        if (!rows.some((row) => row.taskId && retired.has(String(row.taskId))))
          throw Error('CLEANUP_DECISION_NOT_RETIRED');
      }
      for (const caseId of plan.deletions.reviewCases) {
        if (tableExists(db, 'ops_review_alert_links'))
          db.prepare('DELETE FROM ops_review_alert_links WHERE review_case_id=?').run(caseId);
        if (tableExists(db, 'ops_review_cases'))
          reviewCases += Number(
            db.prepare('DELETE FROM ops_review_cases WHERE id=?').run(caseId).changes,
          );
      }
      for (const source of plan.deletions.sources)
        db.prepare('DELETE FROM ops_sources WHERE group_id=? AND message_id=? AND task_id=?').run(
          source.groupId,
          source.messageId,
          source.taskId,
        );
      for (const eventSeq of plan.deletions.decisions)
        db.prepare(
          `DELETE FROM ops_collection_decisions WHERE event_seq=? AND task_id IN (${[...retired].map(() => '?').join(',')})`,
        ).run(eventSeq, ...retired);
      for (const eventSeq of plan.deletions.events) {
        db.prepare('DELETE FROM ops_events WHERE seq=?').run(eventSeq);
      }
      for (const taskId of plan.deletions.chains)
        db.prepare('DELETE FROM ops_chains WHERE task_id=?').run(taskId);
      for (const row of plan.deletions.submissions)
        db.prepare('DELETE FROM ops_submissions WHERE task_id=? AND qq_id=?').run(
          row.taskId,
          row.qqId,
        );
      for (const repairId of plan.deletions.repairs)
        db.prepare('DELETE FROM ops_assignment_repairs WHERE id=?').run(repairId);
      for (const oldId of plan.deletions.merges)
        db.prepare('DELETE FROM ops_task_merges WHERE old_id=?').run(oldId);
      for (const taskId of plan.deletions.expiries)
        db.prepare('DELETE FROM ops_task_expiry WHERE task_id=?').run(taskId);
      for (const taskId of plan.deletions.lifecycles)
        db.prepare('DELETE FROM ops_task_lifecycle WHERE task_id=?').run(taskId);
      for (const key of plan.deletions.metaKeys)
        db.prepare('DELETE FROM ops_meta WHERE key=?').run(key);
      let tasks = 0;
      for (const taskId of plan.deletions.tasks)
        tasks += Number(db.prepare('DELETE FROM ops_tasks WHERE id=?').run(taskId).changes);
      db.exec('COMMIT');
      return {
        format: 'echo-retired-cleanup-apply-v1',
        database: databasePath,
        tasks,
        sources: plan.deletions.sources.length,
        events: plan.deletions.events.length,
        reviewCases,
        alreadyApplied: false,
      };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}

function ids(db: DatabaseSync, sql: string): string[] {
  return db
    .prepare(sql)
    .all()
    .map((row) => String((row as Record<string, unknown>).id));
}

export function planRetiredCleanup(databasePath: string): RetiredCleanupPlan {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const retired = db
      .prepare(
        "SELECT id,group_id AS groupId,kind FROM ops_tasks WHERE kind IN ('chain','reply') ORDER BY id",
      )
      .all() as Array<{ id: string; groupId: string; kind: 'chain' | 'reply' }>;
    const retiredIds = new Set(retired.map((row) => row.id));
    const sources = db
      .prepare(
        'SELECT group_id AS groupId,message_id AS messageId,task_id AS taskId FROM ops_sources',
      )
      .all() as Array<{ groupId: string; messageId: string; taskId: string }>;
    const allTaskKinds = new Map(
      (
        db.prepare('SELECT id,kind FROM ops_tasks').all() as Array<{ id: string; kind: string }>
      ).map((row) => [row.id, row.kind]),
    );
    const retiredSources = sources.filter((source) => retiredIds.has(source.taskId));
    const retiredKeys = new Set(
      retiredSources.map((source) => `${source.groupId}|${source.messageId}`),
    );
    const protectedShared = retiredSources.filter((source) =>
      sources.some(
        (other) =>
          other.groupId === source.groupId &&
          other.messageId === source.messageId &&
          other.taskId !== source.taskId &&
          allTaskKinds.get(other.taskId) !== 'chain' &&
          allTaskKinds.get(other.taskId) !== 'reply',
      ),
    );
    const protectedKeys = new Set(
      protectedShared.map((source) => `${source.groupId}|${source.messageId}`),
    );
    const deletedSources = retiredSources;
    const eventRows = tableExists(db, 'ops_events')
      ? (db
          .prepare('SELECT seq,group_id AS groupId,message_id AS messageId FROM ops_events')
          .all() as Array<{ seq: number; groupId: string; messageId: string }>)
      : [];
    const eventsByKey = new Map<string, number[]>();
    for (const event of eventRows) {
      const key = `${event.groupId}|${event.messageId}`;
      const list = eventsByKey.get(key) ?? [];
      list.push(Number(event.seq));
      eventsByKey.set(key, list);
    }
    const sharedEvents = [
      ...new Set(
        protectedShared.flatMap(
          (source) => eventsByKey.get(`${source.groupId}|${source.messageId}`) ?? [],
        ),
      ),
    ];
    const events = [
      ...new Set(
        [...retiredKeys]
          .filter((key) => !protectedKeys.has(key))
          .flatMap((key) => eventsByKey.get(key) ?? []),
      ),
    ];
    const decisions = tableExists(db, 'ops_collection_decisions')
      ? (
          db
            .prepare(
              "SELECT event_seq AS id FROM ops_collection_decisions WHERE task_id IS NOT NULL AND task_id IN (SELECT id FROM ops_tasks WHERE kind IN ('chain','reply')) ORDER BY event_seq",
            )
            .all() as Array<{ id: number }>
        ).map((row) => Number(row.id))
      : [];
    const chains = tableExists(db, 'ops_chains')
      ? ids(
          db,
          "SELECT task_id AS id FROM ops_chains WHERE task_id IN (SELECT id FROM ops_tasks WHERE kind='chain')",
        )
      : [];
    const submissions = tableExists(db, 'ops_submissions')
      ? (db
          .prepare(
            "SELECT task_id AS taskId,qq_id AS qqId FROM ops_submissions WHERE task_id IN (SELECT id FROM ops_tasks WHERE kind='reply') ORDER BY task_id,qq_id",
          )
          .all() as Array<{ taskId: string; qqId: string }>)
      : [];
    const repairs = tableExists(db, 'ops_assignment_repairs')
      ? (
          db
            .prepare(
              "SELECT id FROM ops_assignment_repairs WHERE task_id IN (SELECT id FROM ops_tasks WHERE kind IN ('chain','reply')) ORDER BY id",
            )
            .all() as Array<{ id: number }>
        ).map((row) => Number(row.id))
      : [];
    const merges = tableExists(db, 'ops_task_merges')
      ? ids(
          db,
          "SELECT old_id AS id FROM ops_task_merges WHERE old_id IN (SELECT id FROM ops_tasks WHERE kind IN ('chain','reply')) AND canonical_id IN (SELECT id FROM ops_tasks WHERE kind IN ('chain','reply'))",
        )
      : [];
    const expiries = tableExists(db, 'ops_task_expiry')
      ? ids(
          db,
          "SELECT task_id AS id FROM ops_task_expiry WHERE task_id IN (SELECT id FROM ops_tasks WHERE kind IN ('chain','reply'))",
        )
      : [];
    const lifecycles = tableExists(db, 'ops_task_lifecycle')
      ? ids(
          db,
          "SELECT task_id AS id FROM ops_task_lifecycle WHERE task_id IN (SELECT id FROM ops_tasks WHERE kind IN ('chain','reply'))",
        )
      : [];
    const reviewCases = tableExists(db, 'ops_review_cases')
      ? (
          db
            .prepare('SELECT id,group_id AS groupId,message_id AS messageId FROM ops_review_cases')
            .all() as Array<{ id: string; groupId: string; messageId: string }>
        )
          .filter((row) => {
            const key = `${row.groupId}|${row.messageId}`;
            return retiredKeys.has(key) && !protectedKeys.has(key);
          })
          .map((row) => row.id)
      : [];
    const metaKeys = [...retiredIds].flatMap((id) => [
      'reflection-context:' + id,
      'assessment-task:' + id,
    ]);
    const existingMetaKeys = tableExists(db, 'ops_meta')
      ? new Set(
          (db.prepare('SELECT key FROM ops_meta').all() as Array<{ key: string }>).map((row) =>
            String(row.key),
          ),
        )
      : new Set<string>();
    const filteredMetaKeys = metaKeys.filter((key) => existingMetaKeys.has(key));
    return {
      format: 'echo-retired-cleanup-plan-v1',
      generatedAt: new Date().toISOString(),
      database: databasePath,
      retiredTasks: retired,
      counts: {
        tasks: retired.length,
        sources: deletedSources.length,
        sharedSourcesProtected: protectedShared.length,
        events: events.length,
        decisions: decisions.length,
        chains: chains.length,
        submissions: submissions.length,
        repairs: repairs.length,
        merges: merges.length,
        expiries: expiries.length,
        lifecycles: lifecycles.length,
        reviewCases: reviewCases.length,
        metaKeys: filteredMetaKeys.length,
      },
      deletions: {
        tasks: retired.map((row) => row.id),
        sources: deletedSources,
        events,
        decisions,
        chains,
        submissions,
        repairs,
        merges,
        expiries,
        lifecycles,
        reviewCases,
        metaKeys: filteredMetaKeys,
      },
      protected: {
        sharedSources: protectedShared.map((source) => ({
          groupId: source.groupId,
          messageId: source.messageId,
          retiredTaskId: source.taskId,
        })),
        sharedEvents,
        dailyTasks: [...allTaskKinds.values()].filter((kind) => kind === 'daily').length,
        reasons: [
          '不删除与 daily/其他任务共用原文的 source',
          '不删除仍有非退场 source 的 event',
          '不删除学生账号、daily 提交、发送台账或通用消息日志',
          '本计划只读生成，不执行删除',
        ],
      },
    };
  } finally {
    db.close();
  }
}
