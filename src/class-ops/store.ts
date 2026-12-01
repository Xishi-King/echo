import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import {
  getHiddenNames,
  visibilityFileFor,
  filterRoster,
  selectPracticeRows,
} from './visibility.js';
import { studentNameKey, studentNames } from './student-name.js';
import type { PracticeReport } from './teaching-policy.js';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  collectionSearchSchema,
  isTransientCollectionError,
  type CollectionSearch,
  type CollectionEvidenceRow,
} from './collection-evidence.js';
import type { ChainOperation, CollectionContext, CollectionMessage } from './collection-context.js';
import { parseChain } from './rules.js';
import { shanghaiDay, type ClassOpsConfig } from './config.js';
import type { RecentMeetingNotice } from './meeting-notice.js';
import {
  dailyTaskConflict,
  DailyReviewError,
  sameExplicitAssessmentTask,
  dailyHeading,
  reflectionScene,
  assessmentHeadingScene,
  onboardingHeading,
  onboardingNoticeHeading,
  type ReflectionScene,
} from './daily-task-policy.js';

export type OpsKind = 'daily' | 'reply' | 'chain';
export interface OpsTask {
  id: string;
  groupId: string;
  kind: OpsKind;
  title: string;
  day: string;
  instruction: string;
  slogan: string;
  sourceId: string;
  status: 'active' | 'closed';
  updatedAt: string;
}
export interface OpsEvent {
  seq: number;
  messageId: string;
  groupId: string;
  userId: string;
  text: string;
  atAll: boolean;
  replyId?: string;
  sentAt: string;
  attempts: number;
  error?: string;
}
export interface OpsStudent {
  groupId: string;
  qqId: string;
  name: string;
  displayName: string;
  active: number;
}
export interface OpsRow extends OpsStudent {
  completed: boolean;
  late?: boolean;
  collectionStatus?: 'received' | 'review' | 'unrecorded';
  collectionReason?: string;
  content: string;
  submittedAt?: string;
  /**
   * 该生在该任务上最早一次被归入提交的时间。
   * submittedAt 在重复提交时会被更新的时间覆盖，日报要判断“统计截止前是否已交”
   * 只能用这个，否则“截止后只改了正文”会被误当成补交。
   */
  firstSubmittedAt?: string;
  sourceId?: string;
}
export interface OpsSummary {
  task: OpsTask;
  rows: OpsRow[];
  active: number;
  completed: number;
  missing: string[];
  review: string[];
  dueAt?: number;
  closedAt?: number;
}
export type TaskLifecycleSource = 'notice' | 'notice-explicit' | 'assessment';
export interface TaskLifecycle {
  taskId: string;
  groupId: string;
  anchorDay: string;
  dueAt: number;
  closedAt?: number;
  summaryDueAt?: number;
  summarySentAt?: number;
  summaryState?: 'pending' | 'sending' | 'uncertain' | 'sent';
  deadlineUnknown?: boolean;
  source: TaskLifecycleSource;
}
export type ReviewCaseState = 'open' | 'notified' | 'resolved' | 'archived';
export interface ReviewCase {
  id: string;
  groupId: string;
  messageId: string;
  authorId: string;
  taskId?: string;
  candidateIds: string[];
  reason: string;
  state: ReviewCaseState;
  alertMessageId?: string;
  createdAt: string;
  updatedAt: string;
  notifiedAt?: string;
  resolvedAt?: string;
  morningAt?: string;
}
/** A task published on a Shanghai natural day runs for D0/D1/D2 and closes at D3 00:00. */
export function naturalDayDueAt(anchorDay: string): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(anchorDay)) return undefined;
  const start = Date.parse(anchorDay + 'T00:00:00+08:00');
  return Number.isFinite(start) ? start + 3 * 86_400_000 : undefined;
}
function nextShanghaiSummaryAt(dueAt: number): number {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(
    new Date(dueAt),
  );
  const morning = Date.parse(day + 'T08:00:00+08:00');
  return morning > dueAt ? morning : morning + 86_400_000;
}
export type AssessmentReflectionScene = Exclude<ReflectionScene, 'course'>;
export interface AssessmentTaskContext {
  examId: number;
  scene: AssessmentReflectionScene;
  start: string;
  end: string;
  receiveUntil: number;
}

export interface ScheduledNotice {
  id: string;
  groupId: string;
  actor: string;
  payload: string;
  dueAt: number;
}

export class ClassOpsStore {
  private readonly db: DatabaseSync;
  private closed = false;
  private readonly scheduledAssessments = new Set<string>();
  public constructor(
    public readonly file: string,
    public readonly config: ClassOpsConfig,
  ) {
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL;PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS ops_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ops_students(group_id TEXT NOT NULL,qq_id TEXT NOT NULL,name TEXT NOT NULL,display_name TEXT NOT NULL,active INTEGER NOT NULL,PRIMARY KEY(group_id,qq_id));
      CREATE TABLE IF NOT EXISTS ops_student_enrollment(group_id TEXT NOT NULL,student_key TEXT NOT NULL,name TEXT NOT NULL,active INTEGER NOT NULL CHECK(active IN (0,1)),actor TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(group_id,student_key));
      CREATE TABLE IF NOT EXISTS ops_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,group_id TEXT NOT NULL,message_id TEXT NOT NULL,user_id TEXT NOT NULL,text TEXT NOT NULL,at_all INTEGER NOT NULL,reply_id TEXT,sent_at TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,error TEXT,UNIQUE(group_id,message_id));
      CREATE TABLE IF NOT EXISTS ops_tasks(id TEXT PRIMARY KEY,group_id TEXT NOT NULL,kind TEXT NOT NULL,title TEXT NOT NULL,day TEXT NOT NULL,instruction TEXT NOT NULL,slogan TEXT NOT NULL,source_id TEXT NOT NULL,status TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ops_sources(group_id TEXT NOT NULL,message_id TEXT NOT NULL,task_id TEXT NOT NULL,PRIMARY KEY(group_id,message_id,task_id));
      CREATE TABLE IF NOT EXISTS ops_submissions(task_id TEXT NOT NULL,qq_id TEXT NOT NULL,text TEXT NOT NULL,event_seq INTEGER NOT NULL,source_id TEXT NOT NULL,submitted_at TEXT NOT NULL,PRIMARY KEY(task_id,qq_id));
      CREATE TABLE IF NOT EXISTS ops_submission_first(task_id TEXT NOT NULL,qq_id TEXT NOT NULL,first_submitted_at TEXT NOT NULL,PRIMARY KEY(task_id,qq_id));
      CREATE TABLE IF NOT EXISTS ops_chains(task_id TEXT PRIMARY KEY,qq_ids TEXT NOT NULL,text TEXT NOT NULL,event_seq INTEGER NOT NULL,source_id TEXT NOT NULL,submitted_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ops_alerts(key TEXT PRIMARY KEY,last_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ops_assignment_repairs(id INTEGER PRIMARY KEY AUTOINCREMENT,group_id TEXT NOT NULL,message_id TEXT NOT NULL,task_id TEXT NOT NULL,reason TEXT NOT NULL,previous_submission TEXT,corrected_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ops_collection_decisions(event_seq INTEGER PRIMARY KEY,group_id TEXT NOT NULL,task_id TEXT,kind TEXT NOT NULL,status TEXT NOT NULL,action TEXT NOT NULL,reason TEXT NOT NULL,evidence_json TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ops_collection_scope ON ops_collection_decisions(group_id,task_id,status);
      CREATE TABLE IF NOT EXISTS ops_owner_sends(id TEXT PRIMARY KEY,group_id TEXT NOT NULL,owner_id TEXT NOT NULL,recipients TEXT NOT NULL,message_text TEXT NOT NULL,state TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,outbound_id TEXT);
      CREATE TABLE IF NOT EXISTS ops_scheduled_notices(id TEXT PRIMARY KEY, due_at INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ops_notice_due ON ops_scheduled_notices(due_at);
      CREATE TABLE IF NOT EXISTS ops_task_merges(old_id TEXT PRIMARY KEY,canonical_id TEXT NOT NULL,group_id TEXT NOT NULL,reason TEXT NOT NULL,snapshot_json TEXT NOT NULL,merged_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ops_task_expiry(task_id TEXT PRIMARY KEY,expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ops_task_lifecycle(task_id TEXT PRIMARY KEY,group_id TEXT NOT NULL,anchor_day TEXT NOT NULL,due_at INTEGER NOT NULL,closed_at INTEGER,summary_due_at INTEGER,summary_sent_at INTEGER,summary_state TEXT,source TEXT NOT NULL,deadline_unknown INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS ops_task_lifecycle_due ON ops_task_lifecycle(closed_at,due_at);
      CREATE TABLE IF NOT EXISTS ops_review_cases(id TEXT PRIMARY KEY,group_id TEXT NOT NULL,message_id TEXT NOT NULL,author_id TEXT NOT NULL,task_id TEXT,candidate_ids TEXT NOT NULL,reason TEXT NOT NULL,state TEXT NOT NULL,alert_message_id TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,notified_at TEXT,resolved_at TEXT,morning_at TEXT);
      CREATE INDEX IF NOT EXISTS ops_review_cases_alert ON ops_review_cases(alert_message_id,state);
      CREATE INDEX IF NOT EXISTS ops_review_cases_scope ON ops_review_cases(group_id,state,created_at);
      CREATE TABLE IF NOT EXISTS ops_review_alert_links(review_case_id TEXT NOT NULL,alert_message_id TEXT NOT NULL,recipient TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(alert_message_id,review_case_id));
      CREATE INDEX IF NOT EXISTS ops_review_alert_links_case ON ops_review_alert_links(review_case_id);
      CREATE TABLE IF NOT EXISTS ops_review_batches(id TEXT PRIMARY KEY,group_id TEXT NOT NULL,due_at INTEGER NOT NULL,state TEXT NOT NULL,outbound_id TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ops_review_batches_due ON ops_review_batches(state,due_at);
      CREATE INDEX IF NOT EXISTS ops_review_batches_group ON ops_review_batches(group_id,state);
      CREATE INDEX IF NOT EXISTS ops_events_state ON ops_events(state,seq);
      CREATE INDEX IF NOT EXISTS ops_task_scope ON ops_tasks(group_id,day,kind);
    `);
    // Compatible with an interrupted rc.11 metadata initializer. Never add
    // columns to the old positional-write task/submission/receipt tables.
    const lifecycleColumns = this.db.prepare('PRAGMA table_info(ops_task_lifecycle)').all();
    if (!lifecycleColumns.some((column) => column.name === 'deadline_unknown'))
      this.db.exec(
        'ALTER TABLE ops_task_lifecycle ADD COLUMN deadline_unknown INTEGER NOT NULL DEFAULT 0',
      );
    this.db
      .prepare('INSERT OR IGNORE INTO ops_meta VALUES (?,?)')
      .run('enabled_at', new Date().toISOString());
    for (const g of config.groups) {
      if (this.isGraduated(g.id)) continue;
      if (g.statisticsOnly)
        this.db
          .prepare('INSERT OR IGNORE INTO ops_meta VALUES (?,?)')
          .run('enabled_at:' + g.id, new Date().toISOString());
      for (const s of g.roster)
        this.db
          .prepare(
            `INSERT INTO ops_students VALUES (?,?,?,?,?) ON CONFLICT(group_id,qq_id) DO UPDATE SET name=excluded.name,display_name=excluded.display_name`,
          )
          .run(g.id, s.qqId, s.name, s.displayName ?? s.name, s.active ? 1 : 0);
    }
    // Preserve existing local opt-outs once; a later website import is not a teacher's consent.
    if (!this.getOperationalState('enrollment:v1:migrated')) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db
          .prepare(
            "INSERT OR IGNORE INTO ops_student_enrollment SELECT group_id,qq_id,name,0,'legacy',? FROM ops_students WHERE active=0",
          )
          .run(new Date().toISOString());
        this.setOperationalState('enrollment:v1:migrated', 'yes');
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    }
  }
  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
  /** Seed only the newly confirmed class. Existing class enrollment is never re-imported here. */
  public initializeAddedClass(
    group: ClassOpsConfig['groups'][number],
    imported: OpsStudent[],
    actor: string,
  ): void {
    const previous = this.config.groups.find(
      (g) => g.id === group.id || g.classCode === group.classCode,
    );
    if (previous && (previous.id !== group.id || previous.classCode !== group.classCode))
      throw Error('班级编号或群号已被占用');
    if (this.getOperationalState('enrollment:created:' + group.id)) return;
    if (this.db.prepare('SELECT 1 FROM ops_students WHERE group_id=? LIMIT 1').get(group.id))
      throw Error('本班已有名单，不覆盖老师设置');
    if (!previous) this.config.groups.push(group);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const insert = this.db.prepare('INSERT INTO ops_students VALUES (?,?,?,?,?)');
      for (const row of imported) {
        insert.run(group.id, row.qqId, row.name, row.displayName, row.active ? 1 : 0);
        this.saveEnrollment(group.id, row.qqId, row.name, Boolean(row.active), actor);
        this.saveEnrollment(
          group.id,
          'name:' + studentNameKey(row.name),
          row.name,
          Boolean(row.active),
          actor,
        );
      }
      this.db
        .prepare('INSERT OR IGNORE INTO ops_meta VALUES (?,?)')
        .run('enabled_at:' + group.id, new Date().toISOString());
      this.setOperationalState('enrollment:created:' + group.id, actor);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      if (!previous) this.config.groups.splice(this.config.groups.indexOf(group), 1);
      throw error;
    }
  }
  public hasOwnerSend(id: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM ops_owner_sends WHERE id=?').get(id));
  }
  public hasClassHistory(groupId: string): boolean {
    return (
      this.isGraduated(groupId) ||
      Boolean(
        this.db
          .prepare(
            'SELECT 1 FROM ops_students WHERE group_id=? UNION ALL SELECT 1 FROM ops_tasks WHERE group_id=? UNION ALL SELECT 1 FROM ops_events WHERE group_id=? LIMIT 1',
          )
          .get(groupId, groupId, groupId),
      )
    );
  }
  public createOwnerSend(
    id: string,
    groupId: string,
    recipients: string[],
    text: string,
    actor = this.config.ownerQq,
  ): boolean {
    this.scope(groupId);
    const now = new Date().toISOString();
    return (
      this.db
        .prepare('INSERT OR IGNORE INTO ops_owner_sends VALUES (?,?,?,?,?,?,?,?,NULL)')
        .run(id, groupId, actor, JSON.stringify(recipients), text, 'draft', now, now).changes === 1
    );
  }
  public scheduleOwnerSend(id: string, dueAt: number, payload: string): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const updated =
        this.db
          .prepare(
            "UPDATE ops_owner_sends SET state='scheduled',updated_at=? WHERE id=? AND state='draft'",
          )
          .run(new Date().toISOString(), id).changes === 1;
      if (updated)
        this.db.prepare('INSERT INTO ops_scheduled_notices VALUES (?,?,?)').run(id, dueAt, payload);
      this.db.exec('COMMIT');
      return updated;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  public dueOwnerNotices(now: number, teamActor?: string): ScheduledNotice[] {
    const actorFilter = teamActor ? 's.owner_id = ?' : "s.owner_id NOT LIKE 'team:%'";
    const selection = this.db.prepare(
      `SELECT s.id, s.group_id AS groupId, s.owner_id AS actor, j.payload, j.due_at AS dueAt FROM ops_scheduled_notices j JOIN ops_owner_sends s ON s.id=j.id WHERE s.state='scheduled' AND j.due_at<=? AND ${actorFilter} ORDER BY j.due_at LIMIT 20`,
    );
    return selection.all(now, ...(teamActor ? [teamActor] : [])) as unknown as ScheduledNotice[];
  }
  public revokeTeamNotices(currentActor: string): void {
    this.db
      .prepare(
        "UPDATE ops_owner_sends SET state='cancelled', updated_at=? WHERE owner_id LIKE 'team:%' AND owner_id<>? AND state IN ('draft','scheduled')",
      )
      .run(new Date().toISOString(), currentActor);
  }
  public cancelTeamNotice(id: string, actor: string): boolean {
    return (
      this.db
        .prepare(
          "UPDATE ops_owner_sends SET state='cancelled', updated_at=? WHERE id=? AND owner_id=? AND state='scheduled'",
        )
        .run(new Date().toISOString(), id, actor).changes === 1
    );
  }
  public claimScheduledNotice(id: string): boolean {
    return (
      this.db
        .prepare(
          "UPDATE ops_owner_sends SET state='sending',updated_at=? WHERE id=? AND state='scheduled'",
        )
        .run(new Date().toISOString(), id).changes === 1
    );
  }
  public claimOwnerSend(id: string): boolean {
    return (
      this.db
        .prepare(
          "UPDATE ops_owner_sends SET state='sending',updated_at=? WHERE id=? AND state='draft'",
        )
        .run(new Date().toISOString(), id).changes === 1
    );
  }
  public finishOwnerSend(
    id: string,
    state: 'sent' | 'uncertain' | 'cancelled' | 'expired' | 'failed',
    outboundId?: string,
  ): void {
    this.db
      .prepare('UPDATE ops_owner_sends SET state=?,updated_at=?,outbound_id=? WHERE id=?')
      .run(state, new Date().toISOString(), outboundId ?? null, id);
  }
  public ownerSendState(id: string): { state: string; outboundId?: string } | undefined {
    const row = this.db
      .prepare('SELECT state,outbound_id AS outboundId FROM ops_owner_sends WHERE id=?')
      .get(id) as { state: string; outboundId?: string | null } | undefined;
    if (!row) return undefined;
    return {
      state: String(row.state),
      outboundId: row.outboundId ? String(row.outboundId) : undefined,
    };
  }
  public latestOwnerSend(): unknown {
    return this.db
      .prepare(
        'SELECT group_id AS groupId,state,updated_at AS updatedAt,outbound_id AS outboundId FROM ops_owner_sends ORDER BY updated_at DESC LIMIT 1',
      )
      .get();
  }
  public ownerSendReceipts(groupId: string): unknown[] {
    this.scope(groupId);
    return this.db
      .prepare(
        'SELECT id,state,created_at AS createdAt,updated_at AS updatedAt,outbound_id AS outboundId FROM ops_owner_sends WHERE group_id=? ORDER BY updated_at DESC LIMIT 30',
      )
      .all(groupId);
  }
  public automationPaused(groupId: string): boolean {
    if (this.isGraduated(groupId)) return true;
    const state = this.getOperationalState('pause-teaching:' + groupId);
    return state !== undefined && state !== 'off';
  }
  public setAutomationPaused(
    groupId: string,
    paused: boolean,
    at = new Date().toISOString(),
  ): void {
    this.scope(groupId);
    if (!paused && this.isClosureFrozen(groupId))
      throw Error('结课准备中，不能恢复本班自动发送；请先取消结课');
    this.setOperationalState('pause-teaching:' + groupId, paused ? at : 'off');
  }
  public surfOptedIn(groupId: string): boolean {
    return this.getOperationalState('surf-opt-in:' + groupId) === 'on';
  }
  public setSurfOptIn(groupId: string, enabled: boolean): void {
    this.scope(groupId);
    if (this.isClosureFrozen(groupId))
      throw Error('结课准备中，本班设置暂不能修改');
    this.setOperationalState('surf-opt-in:' + groupId, enabled ? 'on' : 'off');
  }
  public classDetachedAt(groupId: string): number {
    return Number(this.getOperationalState('class-detached:' + groupId) ?? 0);
  }
  public setClassDetached(groupId: string, at: number): void {
    this.scope(groupId);
    this.setOperationalState('class-detached:' + groupId, String(at));
  }
  public enabledAt(groupId?: string): string {
    const query = this.db.prepare('SELECT value FROM ops_meta WHERE key=?');
    return String(
      (groupId && query.get('enabled_at:' + groupId)?.value) || query.get('enabled_at')?.value,
    );
  }
  public allowed(groupId: string): boolean {
    return this.config.groups.some((g) => g.id === groupId);
  }
  public canSendGroup(groupId: string): boolean {
    return (
      !this.isGraduated(groupId) &&
      !this.isClosureFrozen(groupId) &&
      this.config.outboundGroupNotificationsEnabled &&
      this.config.groups.some((g) => g.id === groupId && !g.statisticsOnly)
    );
  }
  public getOperationalState(key: string): string | undefined {
    const value = this.db
      .prepare('SELECT value FROM ops_meta WHERE key=?')
      .get('operational:' + key)?.value;
    return value === undefined ? undefined : String(value);
  }
  public claimOperationLease(key: string, owner: string, until: number, now: number): boolean {
    return (
      this.db
        .prepare(
          `INSERT INTO ops_meta(key,value) VALUES (?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value
      WHERE json_valid(ops_meta.value) AND
      (json_extract(ops_meta.value,'$.until')<=? OR json_extract(ops_meta.value,'$.owner')=?)`,
        )
        .run(key, JSON.stringify({ owner, until }), now, owner).changes === 1
    );
  }
  public releaseOperationLease(key: string, owner: string): void {
    this.db
      .prepare(
        "DELETE FROM ops_meta WHERE key=? AND json_valid(value) AND json_extract(value,'$.owner')=?",
      )
      .run(key, owner);
  }
  public setOperationalState(key: string, value: string): void {
    this.db
      .prepare(
        'INSERT INTO ops_meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      )
      .run('operational:' + key, value);
  }
  public claimOperationalState(key: string, value: string): boolean {
    return (
      Number(
        this.db
          .prepare('INSERT OR IGNORE INTO ops_meta VALUES (?,?)')
          .run('operational:' + key, value).changes,
      ) === 1
    );
  }
  public hasEvent(groupId: string, messageId: string): boolean {
    this.scope(groupId);
    return Boolean(
      this.db
        .prepare('SELECT 1 FROM ops_events WHERE group_id=? AND message_id=?')
        .get(groupId, messageId),
    );
  }
  private scope(groupId: string): void {
    if (!this.allowed(groupId)) throw new Error('该班级尚未授权');
  }
  public recentMeetingNotices(groupId: string, sinceIso: string): RecentMeetingNotice[] {
    this.scope(groupId);
    const group = this.config.groups.find((g) => g.id === groupId);
    const staffIds = [
      ...new Set([this.config.ownerQq, ...(group?.staff.map((s) => s.qqId) ?? [])]),
    ];
    const placeholders = staffIds.map(() => '?').join(',');
    return this.db
      .prepare(
        `SELECT message_id AS messageId, user_id AS userId, text, sent_at AS sentAt
       FROM ops_events
       WHERE group_id=? AND sent_at>=? AND user_id IN (${placeholders})
       ORDER BY sent_at DESC, seq DESC LIMIT 200`,
      )
      .all(groupId, sinceIso, ...staffIds) as unknown as RecentMeetingNotice[];
  }
  public students(groupId: string): OpsStudent[] {
    this.scope(groupId);
    const order = new Map(
      this.config.groups.find((g) => g.id === groupId)!.roster.map((s, index) => [s.qqId, index]),
    );
    const rows = this.db
      .prepare(
        'SELECT group_id AS groupId,qq_id AS qqId,name,display_name AS displayName,active FROM ops_students WHERE group_id=? ORDER BY name',
      )
      .all(groupId) as unknown as OpsStudent[];
    const choices = this.enrollmentChoices(groupId);
    const hidden = new Set(this.legacyHiddenNames(groupId).map(studentNameKey));
    // A verified QQ supersedes its temporary site identity, without erasing history.
    const current = rows.filter(
      (s) =>
        !s.qqId.startsWith('site:') ||
        !rows.some(
          (other) =>
            !other.qqId.startsWith('site:') &&
            studentNameKey(other.name) === studentNameKey(s.name),
        ),
    );
    return current
      .map((s) => {
        const exact = choices.find((c) => c.studentKey === s.qqId);
        const named = choices.filter((c) => studentNameKey(c.name) === studentNameKey(s.name));
        const choice =
          exact ?? (new Set(named.map((c) => c.active)).size === 1 ? named[0] : undefined);
        const active = choice ? choice.active : hidden.has(studentNameKey(s.name)) ? 0 : s.active;
        return {
          ...s,
          active,
        };
      })
      .sort((a, b) => (order.get(a.qqId) ?? Infinity) - (order.get(b.qqId) ?? Infinity));
  }
  private enrollmentChoices(groupId: string) {
    return this.db
      .prepare(
        'SELECT student_key AS studentKey,name,active FROM ops_student_enrollment WHERE group_id=?',
      )
      .all(groupId) as unknown as Array<{ studentKey: string; name: string; active: number }>;
  }
  private saveEnrollment(
    groupId: string,
    studentKey: string,
    name: string,
    active: boolean,
    actor: string,
  ) {
    this.db
      .prepare(
        'INSERT INTO ops_student_enrollment VALUES (?,?,?,?,?,?) ON CONFLICT(group_id,student_key) DO UPDATE SET name=excluded.name,active=excluded.active,actor=excluded.actor,updated_at=excluded.updated_at',
      )
      .run(groupId, studentKey, name, active ? 1 : 0, actor, new Date().toISOString());
  }
  public setActive(groupId: string, qqId: string, active: boolean, actor = 'teacher'): void {
    this.scope(groupId);
    this.assertClosureWritable(groupId);
    const student = this.students(groupId).find((s) => s.qqId === qqId);
    if (!student) throw Error('学生尚未导入本班名单');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Keep a name-level choice for the site's temporary identity -> verified QQ transition.
      for (const choice of this.enrollmentChoices(groupId).filter(
        (c) => studentNameKey(c.name) === studentNameKey(student.name),
      ))
        this.saveEnrollment(groupId, choice.studentKey, student.name, active, actor);
      this.saveEnrollment(
        groupId,
        'name:' + studentNameKey(student.name),
        student.name,
        active,
        actor,
      );
      this.saveEnrollment(groupId, qqId, student.name, active, actor);
      this.db
        .prepare('UPDATE ops_students SET active=? WHERE group_id=? AND qq_id=?')
        .run(active ? 1 : 0, groupId, qqId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  public setExcludedNames(groupId: string, value: unknown, actor = 'teacher'): string[] {
    this.scope(groupId);
    this.assertClosureWritable(groupId);
    const names = studentNames(value),
      hidden = new Set(names.map(studentNameKey));
    const previous = this.hiddenNames(groupId);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const name of studentNames([...previous, ...names])) {
        const active = !hidden.has(studentNameKey(name));
        for (const choice of this.enrollmentChoices(groupId).filter(
          (c) => studentNameKey(c.name) === studentNameKey(name),
        ))
          this.saveEnrollment(groupId, choice.studentKey, name, active, actor);
        this.saveEnrollment(groupId, 'name:' + studentNameKey(name), name, active, actor);
        for (const s of this.students(groupId).filter(
          (s) => studentNameKey(s.name) === studentNameKey(name),
        )) {
          this.saveEnrollment(groupId, s.qqId, s.name, active, actor);
          this.db
            .prepare('UPDATE ops_students SET active=? WHERE group_id=? AND qq_id=?')
            .run(active ? 1 : 0, groupId, s.qqId);
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.hiddenNames(groupId);
  }
  public setIncludedNames(groupId: string, value: unknown, actor = 'teacher'): string[] {
    this.scope(groupId);
    this.assertClosureWritable(groupId);
    const names = studentNames(value),
      selected = new Set(names.map(studentNameKey));
    const excluded = this.students(groupId)
      .filter((s) => !selected.has(studentNameKey(s.name)))
      .map((s) => s.name);
    this.setExcludedNames(groupId, excluded, actor);
    return this.students(groupId)
      .filter((s) => s.active)
      .map((s) => s.name);
  }
  public participationRevision(groupId: string): string {
    return createHash('sha256')
      .update(
        JSON.stringify([
          this.students(groupId)
            .map((s) => [s.qqId, s.name, s.active])
            .sort(),
          this.hiddenNames(groupId).map(studentNameKey).sort(),
        ]),
      )
      .digest('hex');
  }
  public filterPracticeReport(groupId: string, report: PracticeReport): PracticeReport {
    const roster = this.students(groupId),
      hidden = new Set(this.hiddenNames(groupId).map(studentNameKey));
    return selectPracticeRows(report, (row) => {
      if (hidden.has(studentNameKey(row.name))) return false;
      const exact = roster.find((s) => s.qqId === row.qqId);
      if (exact) return Boolean(exact.active);
      const named = roster.filter((s) => studentNameKey(s.name) === studentNameKey(row.name));
      return named.length === 1 && Boolean(named[0]!.active);
    });
  }
  public applyWebsiteRoster(groupId: string, changes: OpsStudent[]): void {
    this.scope(groupId);
    this.assertClosureWritable(groupId);
    if (!changes.length) return;
    // Read once before the transaction. A broken setting must never reactivate a refund.
    const choices = this.enrollmentChoices(groupId);
    const hidden = new Set(this.hiddenNames(groupId).map(studentNameKey));
    const upsert = this.db.prepare(
      'INSERT INTO ops_students (group_id,qq_id,name,display_name,active) VALUES (?,?,?,?,?) ' +
        'ON CONFLICT(group_id,qq_id) DO UPDATE SET active=excluded.active',
    );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of changes)
        upsert.run(
          groupId,
          row.qqId,
          row.name,
          row.displayName,
          (
            choices.find((c) => c.studentKey === row.qqId) ??
            choices.find((c) => c.studentKey === 'name:' + studentNameKey(row.name))
          )?.active ?? (hidden.has(studentNameKey(row.name)) ? 0 : row.active),
        );
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  public hiddenNames(groupId: string): string[] {
    const choices = this.enrollmentChoices(groupId);
    const legacy = this.legacyHiddenNames(groupId).filter(
      (name) => !choices.some((c) => studentNameKey(c.name) === studentNameKey(name) && c.active),
    );
    return studentNames([
      ...legacy,
      ...choices.filter((c) => !c.active).map((c) => c.name),
      ...this.students(groupId)
        .filter((s) => !s.active)
        .map((s) => s.name),
    ]);
  }
  private legacyHiddenNames(groupId: string): string[] {
    this.scope(groupId);
    const file = visibilityFileFor(this.file),
      marker = 'visibility:last-good:' + groupId;
    const saved = this.getOperationalState(marker);
    // Persist last valid restrictions so a missing/broken file after restart cannot reactivate refunds.
    if (!existsSync(file) && saved) return JSON.parse(saved) as string[];
    try {
      const names = getHiddenNames(file, groupId);
      const serialized = JSON.stringify(names);
      if (existsSync(file) && serialized !== saved) this.setOperationalState(marker, serialized);
      return names;
    } catch (error) {
      if (!saved) throw error;
      process.emitWarning('班级隐藏配置暂不可读，保留已保存的限制', {
        code: 'CLASS_VISIBILITY_READ',
      });
      return JSON.parse(saved) as string[];
    }
  }
  public refreshDisplay(groupId: string, qqId: string, displayName: string): void {
    this.scope(groupId);
    this.db
      .prepare('UPDATE ops_students SET display_name=? WHERE group_id=? AND qq_id=?')
      .run(displayName.slice(0, 200), groupId, qqId);
  }
  public capture(event: Omit<OpsEvent, 'seq' | 'attempts'>): void {
    this.scope(event.groupId);
    this.assertClosureWritable(event.groupId);
    if (this.isGraduated(event.groupId)) return;
    this.db
      .prepare(
        'INSERT OR IGNORE INTO ops_events(group_id,message_id,user_id,text,at_all,reply_id,sent_at) VALUES (?,?,?,?,?,?,?)',
      )
      .run(
        event.groupId,
        event.messageId,
        event.userId,
        event.text,
        event.atAll ? 1 : 0,
        event.replyId ?? null,
        event.sentAt,
      );
  }
  public next(deferred: number[] = []): OpsEvent | undefined {
    return this.db
      .prepare(
        `SELECT seq,message_id AS messageId,group_id AS groupId,user_id AS userId,text,at_all AS atAll,reply_id AS replyId,sent_at AS sentAt,attempts,error FROM ops_events WHERE state='pending' ${deferred.length ? 'AND seq NOT IN (' + deferred.map(() => '?').join(',') + ')' : ''} ORDER BY seq LIMIT 1`,
      )
      .get(...deferred) as unknown as OpsEvent | undefined;
  }
  public collectionEvent(groupId: string, messageId: string): OpsEvent | undefined {
    this.scope(groupId);
    return this.db
      .prepare(
        'SELECT seq,group_id AS groupId,message_id AS messageId,user_id AS userId,text,at_all AS atAll,reply_id AS replyId,sent_at AS sentAt,attempts,error FROM ops_events WHERE group_id=? AND message_id=?',
      )
      .get(groupId, messageId) as unknown as OpsEvent | undefined;
  }
  public collectionWasCorrected(event: OpsEvent): boolean {
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM ops_collection_decisions WHERE event_seq=? AND group_id=? AND reason LIKE '人工纠正：%'",
        )
        .get(event.seq, event.groupId),
    );
  }
  public collectionContext(event: OpsEvent): CollectionContext {
    this.scope(event.groupId);
    const group = this.config.groups.find((g) => g.id === event.groupId)!;
    const message = (e: OpsEvent): CollectionMessage => ({
      messageId: e.messageId,
      userId: e.userId,
      role:
        e.userId === this.config.ownerQq || group.staff.some((s) => s.qqId === e.userId)
          ? 'staff'
          : 'student',
      text: e.text.slice(0, 1600),
      sentAt: e.sentAt,
      taskIds: this.sourceTasks(e.groupId, e.messageId),
    });
    const since = new Date(Date.parse(event.sentAt) - 30 * 60000).toISOString();
    const rows = this.db
      .prepare(
        'SELECT seq,group_id AS groupId,message_id AS messageId,user_id AS userId,text,sent_at AS sentAt FROM ops_events WHERE group_id=? AND sent_at>=? AND (sent_at<? OR (sent_at=? AND seq<?)) ORDER BY sent_at DESC,seq DESC LIMIT 20',
      )
      .all(event.groupId, since, event.sentAt, event.sentAt, event.seq) as unknown as OpsEvent[];
    const recent = rows.reverse().map(message);
    const quoted = event.replyId ? this.collectionEvent(event.groupId, event.replyId) : undefined;
    return {
      recent,
      authorParts: this.db
        .prepare(
          'SELECT seq,message_id AS messageId,user_id AS userId,text,sent_at AS sentAt FROM ops_events WHERE group_id=? AND user_id=? AND sent_at>=? AND (sent_at<? OR (sent_at=? AND seq<?)) ORDER BY sent_at DESC,seq DESC LIMIT 8',
        )
        .all(
          event.groupId,
          event.userId,
          new Date(Date.parse(event.sentAt) - 4 * 60000).toISOString(),
          event.sentAt,
          event.sentAt,
          event.seq,
        )
        .reverse()
        .map((row) =>
          message({
            ...event,
            seq: Number(row.seq),
            messageId: String(row.messageId),
            userId: String(row.userId),
            text: String(row.text),
            sentAt: String(row.sentAt),
          }),
        )
        .filter((e) => e.role === 'student'),
      quoted: quoted ? message(quoted) : undefined,
    };
  }
  public collectionMessages(groupId: string): Array<CollectionMessage & { state: string }> {
    this.scope(groupId);
    const group = this.config.groups.find((g) => g.id === groupId)!;
    return this.db
      .prepare(
        "SELECT message_id AS messageId,user_id AS userId,text,sent_at AS sentAt,state FROM ops_events e WHERE group_id=? AND sent_at>=? AND (state IN ('review','failed') OR text LIKE '%日精进%' OR text LIKE '%接龙%' OR EXISTS (SELECT 1 FROM ops_sources s WHERE s.group_id=e.group_id AND s.message_id=e.message_id)) ORDER BY sent_at DESC,seq DESC LIMIT 16",
      )
      .all(groupId, new Date(Date.now() - 72 * 3600000).toISOString())
      .map((r) => ({
        messageId: String(r.messageId),
        userId: String(r.userId),
        text: String(r.text).slice(0, 1400),
        sentAt: String(r.sentAt),
        state: String(r.state),
        role: group.staff.some((s) => s.qqId === r.userId)
          ? ('staff' as const)
          : ('student' as const),
        taskIds: this.sourceTasks(groupId, String(r.messageId)),
      }));
  }
  /** Searches stored evidence, not a browser's first page. No messages are replayed or sent. */
  public searchCollection(input: CollectionSearch) {
    const q = collectionSearchSchema.parse(input);
    this.scope(q.groupId);
    const where = ['e.group_id=?'],
      values: Array<string | number> = [q.groupId];
    const contains = (column: string, value: string | undefined) => {
      if (value) {
        where.push(`instr(lower(${column}),lower(?))>0`);
        values.push(value);
      }
    };
    contains("coalesce(s.name,'')||' '||coalesce(s.display_name,'')", q.student);
    contains(
      "coalesce(s.name,'')||' '||e.user_id||' '||e.message_id||' '||e.text||' '||coalesce(e.error,'')",
      q.query,
    );
    contains("coalesce(e.error,'')||' '||coalesce(d.reason,'')", q.reason);
    if (q.qqId) {
      where.push('e.user_id=?');
      values.push(q.qqId);
    }
    if (q.messageId) {
      where.push('e.message_id=?');
      values.push(q.messageId);
    }
    if (q.state === 'unresolved') where.push("e.state IN ('pending','failed','review')");
    else if (q.state !== 'all') {
      where.push('e.state=?');
      values.push(q.state);
    }
    if (q.from) {
      where.push('e.sent_at>=?');
      values.push(new Date(q.from + 'T00:00:00+08:00').toISOString());
    }
    if (q.to) {
      where.push('e.sent_at<?');
      values.push(new Date(Date.parse(q.to + 'T00:00:00+08:00') + 86400000).toISOString());
    }
    if (q.taskId) {
      const task = this.task(q.taskId);
      if (!task || task.groupId !== q.groupId) throw Error('任务不属于所选班级');
      let taskWhere =
        "(EXISTS(SELECT 1 FROM ops_sources x WHERE x.group_id=e.group_id AND x.message_id=e.message_id AND x.task_id=?) OR d.task_id=? OR EXISTS(SELECT 1 FROM json_each(CASE WHEN json_valid(d.evidence_json) THEN d.evidence_json ELSE '{}' END,'$.candidateTaskIds') c WHERE c.value=?))";
      values.push(task.id, task.id, task.id);
      if (q.nearTask === '1' && q.qqId) {
        taskWhere = `(${taskWhere} OR (d.task_id IS NULL AND e.sent_at>=? AND e.sent_at<?))`;
        const day = Date.parse(task.day + 'T00:00:00+08:00');
        values.push(
          new Date(day - 86400000).toISOString(),
          new Date(day + 2 * 86400000).toISOString(),
        );
      }
      where.push(taskWhere);
    }
    const from = `FROM ops_events e LEFT JOIN ops_students s ON s.group_id=e.group_id AND s.qq_id=e.user_id LEFT JOIN ops_collection_decisions d ON d.event_seq=e.seq WHERE ${where.join(' AND ')}`;
    const total = Number(this.db.prepare('SELECT count(*) AS n ' + from).get(...values)?.n ?? 0);
    const rows = this.db
      .prepare(
        `SELECT e.seq,e.group_id AS groupId,e.message_id AS messageId,e.user_id AS userId,e.text,e.state,e.sent_at AS sentAt,e.error,e.attempts,s.name,d.task_id AS decisionTaskId,d.status AS decisionStatus,d.reason AS decisionReason,d.updated_at AS processedAt ${from} ORDER BY e.sent_at DESC,e.seq DESC LIMIT ? OFFSET ?`,
      )
      .all(...values, q.limit, q.offset);
    const items = (rows as unknown as CollectionEvidenceRow[]).map((row) => {
      const taskIds = [
        ...new Set([
          ...this.sourceTasks(q.groupId, String(row.messageId)),
          ...(row.decisionTaskId ? [String(row.decisionTaskId)] : []),
        ]),
      ];
      let recovery: unknown;
      try {
        const raw = this.getOperationalState('collection-retry:' + Number(row.seq));
        recovery = raw ? (JSON.parse(raw) as unknown) : undefined;
      } catch {
        /* Damaged optional retry metadata does not hide original evidence. */
      }
      return {
        ...row,
        name:
          row.name ??
          this.config.groups
            .find((g) => g.id === q.groupId)!
            .staff.find((s) => s.qqId === row.userId)?.name ??
          null,
        tasks: taskIds
          .map((id) => this.task(id))
          .filter((t) => t?.groupId === q.groupId)
          .map((t) => ({ id: t!.id, title: t!.title, day: t!.day })),
        manuallyCorrected: this.collectionWasCorrected({
          seq: Number(row.seq),
          groupId: q.groupId,
        } as OpsEvent),
        recoverable: row.state === 'failed' && isTransientCollectionError(String(row.error ?? '')),
        recovery,
      };
    });
    return {
      groupId: q.groupId,
      total,
      offset: q.offset,
      limit: q.limit,
      items,
      hasMore: q.offset + items.length < total,
      coverage: 'stored_messages_only' as const,
    };
  }
  public correctionFingerprint(
    groupId: string,
    messageId: string,
    taskId: string,
    operation?: 'submit' | ChainOperation,
  ): string {
    this.scope(groupId);
    const event = this.collectionEvent(groupId, messageId),
      task = this.task(taskId);
    if (!event || !task || task.groupId !== groupId || task.status !== 'active')
      throw Error('请选同班真实原文与在用任务');
    const student = this.students(groupId).find((s) => s.qqId === event.userId);
    const staff =
      this.config.groups
        .find((g) => g.id === groupId)!
        .staff.some((s) => s.qqId === event.userId) || event.userId === this.config.ownerQq;
    if (operation) {
      if ((operation === 'submit') !== (task.kind === 'daily'))
        throw Error('日精进和接龙的修正方式不一致');
      if (!student?.active && !(task.kind === 'chain' && staff))
        throw Error('原文作者不是本班在读学生');
      if (task.kind === 'chain' && !parseChain(event.text, this.students(groupId)).ids.length)
        throw Error('原文没有可核实的接龙姓名');
    }
    const decision = this.db
      .prepare('SELECT * FROM ops_collection_decisions WHERE event_seq=?')
      .get(event.seq);
    const ids = [...new Set([...this.sourceTasks(groupId, messageId), task.id])].sort();
    const state = ids.map((id) => ({
      task: this.task(id),
      submissions: this.db
        .prepare('SELECT * FROM ops_submissions WHERE task_id=? AND qq_id=?')
        .all(id, event.userId),
      chain: this.db.prepare('SELECT * FROM ops_chains WHERE task_id=?').get(id),
    }));
    return createHash('sha256')
      .update(
        JSON.stringify({
          event,
          decision,
          state,
          student,
          staff,
          chainTargets:
            task.kind === 'chain' ? parseChain(event.text, this.students(groupId)) : undefined,
        }),
      )
      .digest('hex');
  }
  public correctionOutcome(
    groupId: string,
    messageId: string,
  ): { status: 'verified' | 'partial'; unmatched: string[] } {
    const event = this.collectionEvent(groupId, messageId);
    if (!event) throw Error('原文不存在');
    const row = this.db
      .prepare('SELECT evidence_json FROM ops_collection_decisions WHERE event_seq=?')
      .get(event.seq);
    const value: unknown = row ? JSON.parse(String(row.evidence_json)) : undefined;
    const unmatched =
      value && typeof value === 'object' && 'unmatched' in value && Array.isArray(value.unmatched)
        ? value.unmatched.filter((n): n is string => typeof n === 'string')
        : [];
    return { status: unmatched.length ? 'partial' : 'verified', unmatched };
  }
  public correctionApplied(
    groupId: string,
    messageId: string,
    taskId: string,
    operation: string,
    actor: string,
  ): boolean {
    const event = this.collectionEvent(groupId, messageId);
    if (!event) return false;
    const d = this.db
      .prepare('SELECT task_id,action,reason FROM ops_collection_decisions WHERE event_seq=?')
      .get(event.seq);
    return Boolean(
      d &&
      d.task_id === taskId &&
      d.action === operation &&
      d.reason === '人工纠正：' + actor &&
      this.sourceTasks(groupId, messageId).includes(taskId),
    );
  }
  /** Only failed transport/model calls are retried automatically; ambiguity stays review. */
  public requeueTransientFailures(now: number, groupId?: string, force = false): number {
    if (groupId) this.scope(groupId);
    const rows = this.db
      .prepare(
        "SELECT seq,group_id,error FROM ops_events WHERE state='failed' AND (? IS NULL OR group_id=?) ORDER BY seq LIMIT 200",
      )
      .all(groupId ?? null, groupId ?? null);
    let queued = 0;
    for (const row of rows) {
      const id = String(row.group_id),
        seq = Number(row.seq);
      if (
        !this.allowed(id) ||
        this.isGraduated(id) ||
        this.collectionWasCorrected({ seq, groupId: id } as OpsEvent) ||
        !isTransientCollectionError(String(row.error ?? ''))
      )
        continue;
      const key = 'collection-retry:' + seq;
      let previous: { cycles: number; dueAt: number } = { cycles: 0, dueAt: now + 300000 };
      try {
        const raw = this.getOperationalState(key);
        if (raw) previous = JSON.parse(raw) as typeof previous;
        else this.setOperationalState(key, JSON.stringify(previous));
      } catch {
        continue;
      }
      if (
        !Number.isInteger(previous.cycles) ||
        previous.cycles < 0 ||
        !Number.isFinite(previous.dueAt) ||
        (!force && (previous.cycles >= 3 || previous.dueAt > now))
      )
        continue;
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const changed = this.db
          .prepare(
            "UPDATE ops_events SET state='pending',attempts=0,error=NULL WHERE seq=? AND state='failed'",
          )
          .run(seq).changes;
        if (changed) {
          queued++;
          this.setOperationalState(
            key,
            JSON.stringify({
              cycles: previous.cycles + 1,
              dueAt: now + 300000 * 2 ** (previous.cycles + 1),
              queuedAt: now,
            }),
          );
        }
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    }
    return queued;
  }
  public recordCollection(
    event: OpsEvent,
    data: {
      taskId?: string;
      kind: string;
      status: 'accepted' | 'review' | 'ignored';
      action: string;
      reason: string;
      evidence?: unknown;
    },
  ): void {
    this.scope(event.groupId);
    this.assertClosureWritable(event.groupId);
    if (data.taskId && this.task(data.taskId)?.groupId !== event.groupId)
      throw Error('收集决定不能跨班');
    this.db
      .prepare(
        'INSERT INTO ops_collection_decisions VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(event_seq) DO UPDATE SET task_id=excluded.task_id,kind=excluded.kind,status=excluded.status,action=excluded.action,reason=excluded.reason,evidence_json=excluded.evidence_json,updated_at=excluded.updated_at',
      )
      .run(
        event.seq,
        event.groupId,
        data.taskId ?? null,
        data.kind,
        data.status,
        data.action,
        data.reason,
        JSON.stringify(data.evidence ?? {}),
        new Date().toISOString(),
      );
  }
  public correctCollection(
    groupId: string,
    messageId: string,
    taskId: string,
    operation: 'submit' | ChainOperation,
    actor: string,
  ): { status: 'verified' | 'partial'; unmatched: string[] } {
    this.assertClosureWritable(groupId);
    const event = this.collectionEvent(groupId, messageId),
      task = this.task(taskId);
    if (!event || !task || task.groupId !== groupId || task.status !== 'active')
      throw Error('请选同班真实原文与在用任务');
    const student = this.students(groupId).find((s) => s.qqId === event.userId && s.active);
    const staff =
      this.config.groups
        .find((g) => g.id === groupId)!
        .staff.some((s) => s.qqId === event.userId) || event.userId === this.config.ownerQq;
    if (!student && !(task.kind === 'chain' && staff))
      throw Error('原文作者不是本班在读学生，请核对，不代替其他人记名');
    if ((operation === 'submit') !== (task.kind === 'daily'))
      throw Error('日精进和接龙的修正方式不一致');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let unmatched: string[] = [];
      const links = this.sourceTasks(groupId, messageId);
      for (const oldId of links) {
        const oldTask = this.task(oldId);
        if (oldTask?.kind !== 'daily' || oldId === task.id) continue;
        const old = this.db
          .prepare('SELECT * FROM ops_submissions WHERE task_id=? AND qq_id=? AND event_seq=?')
          .get(oldId, event.userId, event.seq);
        this.db
          .prepare(
            'INSERT INTO ops_assignment_repairs(group_id,message_id,task_id,reason,previous_submission,corrected_at) VALUES (?,?,?,?,?,?)',
          )
          .run(
            groupId,
            messageId,
            oldId,
            '人工纠正：' + actor,
            old ? JSON.stringify(old) : null,
            new Date().toISOString(),
          );
        this.db
          .prepare('DELETE FROM ops_submissions WHERE task_id=? AND qq_id=? AND event_seq=?')
          .run(oldId, event.userId, event.seq);
        this.db
          .prepare('DELETE FROM ops_sources WHERE group_id=? AND message_id=? AND task_id=?')
          .run(groupId, messageId, oldId);
        if (old) {
          const previous = this.db
            .prepare(
              "SELECT e.seq,e.message_id,e.text,e.sent_at FROM ops_sources s JOIN ops_events e ON e.group_id=s.group_id AND e.message_id=s.message_id LEFT JOIN ops_collection_decisions d ON d.event_seq=e.seq WHERE s.group_id=? AND s.task_id=? AND e.user_id=? AND e.state='processed' AND coalesce(d.reason,'')!='同一作者的分段已合并收集' ORDER BY e.sent_at DESC,e.seq DESC",
            )
            .all(groupId, oldId, event.userId)
            .find(
              (r) => String(r.text).length >= 16 && !dailyTaskConflict(String(r.text), oldTask),
            );
          if (previous)
            this.db
              .prepare('INSERT OR IGNORE INTO ops_submissions VALUES (?,?,?,?,?,?)')
              .run(
                oldId,
                event.userId,
                String(previous.text),
                Number(previous.seq),
                String(previous.message_id),
                String(previous.sent_at),
              );
        }
      }
      if (operation === 'submit')
        this.submit(event, task.id, {
          quote: event.text.slice(0, 160),
          confidence: 1,
          manualActor: actor,
        });
      else {
        const parsed = parseChain(event.text, this.students(groupId));
        unmatched = parsed.unknown;
        if (!parsed.ids.length) throw Error('原文没有可核实的接龙姓名，请核对原文');
        const old = this.db.prepare('SELECT qq_ids FROM ops_chains WHERE task_id=?').get(task.id);
        const previous = old ? (JSON.parse(String(old.qq_ids)) as string[]) : [];
        const expected =
          operation === 'add'
            ? [...new Set([...previous, ...parsed.ids])]
            : operation === 'remove'
              ? previous.filter((id) => !parsed.ids.includes(id))
              : parsed.ids;
        this.chain(event, task.id, parsed.ids, parsed.unknown, {
          operation,
          manualActor: actor,
          inTransaction: true,
        });
        const actual = this.db
          .prepare('SELECT qq_ids FROM ops_chains WHERE task_id=?')
          .get(task.id);
        if (
          !actual ||
          JSON.stringify((JSON.parse(String(actual.qq_ids)) as string[]).sort()) !==
            JSON.stringify([...expected].sort())
        )
          throw Error('接龙修正结果未核实，原记录已保留，请检查消息时间');
      }
      this.recordCollection(event, {
        taskId: task.id,
        kind: task.kind,
        status: unmatched.length ? 'review' : 'accepted',
        action: operation,
        reason: '人工纠正：' + actor,
        evidence: { messageId, actor, previousTaskIds: links, unmatched },
      });
      if (unmatched.length)
        this.markReview(
          event.seq,
          `接龙名单待核对：${unmatched.length}行未匹配，已保留能确认的姓名。`,
        );
      else this.finish(event.seq);
      this.db.exec('COMMIT');
      return { status: unmatched.length ? 'partial' : 'verified', unmatched };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  public finish(seq: number): void {
    this.db.prepare("UPDATE ops_events SET state='processed',error=NULL WHERE seq=?").run(seq);
  }
  public fail(seq: number, reason = '识别或归档失败，待管理端核对'): void {
    this.db
      .prepare(
        "UPDATE ops_events SET attempts=attempts+1,state=CASE WHEN attempts>=1 THEN 'failed' ELSE 'pending' END,error=? WHERE seq=?",
      )
      .run(reason.slice(0, 500), seq);
  }
  public markReview(seq: number, reason: string): void {
    this.db
      .prepare("UPDATE ops_events SET state='review',error=? WHERE seq=?")
      .run(reason.slice(0, 500), seq);
    const raw = this.db.prepare('SELECT group_id,message_id FROM ops_events WHERE seq=?').get(seq);
    if (
      raw &&
      !this.db.prepare('SELECT 1 FROM ops_collection_decisions WHERE event_seq=?').get(seq)
    ) {
      const event = this.collectionEvent(String(raw.group_id), String(raw.message_id));
      if (event) {
        const kind = reason.startsWith('接龙') ? 'chain' : 'daily';
        this.recordCollection(event, {
          kind,
          status: 'review',
          action: 'unresolved',
          reason,
          evidence: {
            candidateTaskIds: this.tasks(event.groupId, kind)
              .filter((t) => t.status === 'active' && !dailyTaskConflict(event.text, t))
              .map((t) => t.id),
          },
        });
      }
    }
  }
  public retryReviews(groupId: string): void {
    this.scope(groupId);
    this.db
      .prepare(
        "UPDATE ops_events SET state='pending',attempts=0 WHERE state='review' AND group_id=? AND coalesce(error,'') NOT LIKE '接龙名单待核对：%'",
      )
      .run(groupId);
  }
  public onboardingContext(id: string): { since: number; until: number } | undefined {
    const raw = this.getOperationalState('onboarding-task:' + id);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !('since' in parsed) ||
      !('until' in parsed) ||
      typeof parsed.since !== 'number' ||
      typeof parsed.until !== 'number'
    )
      throw Error('开班任务上下文格式无效');
    return { since: parsed.since, until: parsed.until };
  }
  private onboardingSource(groupId: string, messageId: string, now: number, linkRepeat = false) {
    this.scope(groupId);
    const group = this.config.groups.find((g) => g.id === groupId)!;
    const source = this.db
      .prepare(
        `SELECT seq,message_id AS messageId,group_id AS groupId,user_id AS userId,text,at_all AS atAll,reply_id AS replyId,sent_at AS sentAt,attempts FROM ops_events WHERE group_id=? AND message_id=?`,
      )
      .get(groupId, messageId) as unknown as OpsEvent | undefined;
    if (
      !source ||
      (source.userId !== this.config.ownerQq && !group.staff.some((s) => s.qqId === source.userId))
    )
      return;
    const title = onboardingNoticeHeading(source.text);
    const sent = Date.parse(source.sentAt);
    if (!title || !Number.isFinite(sent) || sent > now || now - sent > 7 * 86400000) return;
    const day = shanghaiDay(new Date(sent));
    const since = Date.parse(day + 'T00:00:00+08:00');
    const active = this.tasks(groupId, 'daily').find(
      (t) => t.status === 'active' && this.onboardingContext(t.id),
    );
    const normalize = (text: string) => text.normalize('NFKC').replace(/\s+/gu, '');
    const sameNotice =
      active && linkRepeat && normalize(active.instruction) === normalize(source.text);
    if (
      active
        ? active.sourceId !== messageId && !sameNotice
        : this.sourceTasks(groupId, messageId).length > 0
    )
      return;
    return { group, source, title, day, since, active, until: since + 7 * 86400000 - 1 };
  }
  public previewOnboardingTask(groupId: string, messageId: string, now = Date.now()) {
    const selected = this.onboardingSource(groupId, messageId, now);
    if (!selected) return;
    const { group, source, title, day, since, until, active } = selected;
    const roster = this.students(groupId)
      .filter((s) => s.active)
      .sort((a, b) => a.qqId.localeCompare(b.qqId));
    const byId = new Map(roster.map((s) => [s.qqId, s]));
    const oldest = Math.max(since, now - 72 * 3600000);
    const rows =
      oldest <= until
        ? this.db
            .prepare(
              `SELECT message_id AS messageId,user_id AS userId,text,sent_at AS sentAt
      FROM ops_events WHERE group_id=? AND sent_at BETWEEN ? AND ?
      AND state IN ('pending','review','failed') AND text LIKE '%开班前%' ORDER BY sent_at DESC,seq DESC`,
            )
            .all(
              groupId,
              new Date(oldest).toISOString(),
              new Date(Math.min(now, until)).toISOString(),
            )
        : [];
    const candidates = new Map<
      string,
      { name: string; messageId: string; at: string; excerpt: string; hash: string }
    >();
    for (const row of rows) {
      const id = String(row.userId),
        text = String(row.text),
        student = byId.get(id);
      if (
        !student ||
        candidates.has(id) ||
        !onboardingHeading(text) ||
        dailyTaskConflict(text, { kind: 'daily', title })
      )
        continue;
      candidates.set(id, {
        name: student.name,
        messageId: String(row.messageId),
        at: String(row.sentAt),
        excerpt: text.slice(0, 180),
        hash: createHash('sha256').update(text).digest('hex'),
      });
    }
    const token = createHash('sha256')
      .update(
        JSON.stringify([
          groupId,
          messageId,
          source.sentAt,
          source.text,
          active?.id,
          roster.map((s) => [s.qqId, s.name]),
          [...candidates].map(([id, v]) => [id, v.messageId, v.hash]),
        ]),
      )
      .digest('hex');
    return {
      token,
      title,
      day,
      classCode: group.classCode,
      sourceId: source.messageId,
      sourceAuthor: group.staff.find((s) => s.qqId === source.userId)?.name ?? '负责人',
      sourceExcerpt: source.text.slice(0, 1200),
      registeredId: active?.id,
      roster: roster.map((s) => s.name),
      candidateCount: candidates.size,
      examples: [...candidates.values()]
        .slice(0, 8)
        .map(({ hash: _hash, ...evidence }) => evidence),
    };
  }
  public registerOnboardingTask(
    groupId: string,
    messageId: string,
    now = Date.now(),
    linkRepeat = false,
  ): string | undefined {
    const selected = this.onboardingSource(groupId, messageId, now, linkRepeat);
    if (!selected) return;
    const { source, title, day, since, until, active } = selected;
    if (active) {
      if (linkRepeat)
        this.db
          .prepare('INSERT OR IGNORE INTO ops_sources VALUES (?,?,?)')
          .run(groupId, messageId, active.id);
      return active.id;
    }
    const taskId = 'onboarding:' + groupId + ':' + messageId;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('INSERT INTO ops_tasks VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(
          taskId,
          groupId,
          'daily',
          title,
          day,
          source.text,
          '',
          messageId,
          'active',
          new Date(now).toISOString(),
        );
      this.db.prepare('INSERT INTO ops_sources VALUES (?,?,?)').run(groupId, messageId, taskId);
      this.setOperationalState('onboarding-task:' + taskId, JSON.stringify({ since, until }));
      this.setOperationalState(
        'onboarding-audit:' + taskId,
        JSON.stringify({ messageId, actor: 'local-owner', at: now }),
      );
      this.db.exec('COMMIT');
      return taskId;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  public teachingArchiveCounts(groupId: string): Record<string, number> {
    this.scope(groupId);
    const directly = (table: string) =>
      Number(
        this.db.prepare(`SELECT count(*) n FROM ${table} WHERE group_id=?`).get(groupId)?.n ?? 0,
      );
    const byTask = (table: string) =>
      Number(
        this.db
          .prepare(
            `SELECT count(*) n FROM ${table} WHERE task_id IN (SELECT id FROM ops_tasks WHERE group_id=?)`,
          )
          .get(groupId)?.n ?? 0,
      );
    return {
      roster: directly('ops_students'),
      enrollment: directly('ops_student_enrollment'),
      events: directly('ops_events'),
      tasks: directly('ops_tasks'),
      sources: directly('ops_sources'),
      submissions: byTask('ops_submissions'),
      chains: byTask('ops_chains'),
      sends: directly('ops_owner_sends'),
    };
  }
  public isGraduated(groupId: string): boolean {
    return this.getOperationalState('graduated:' + groupId) === 'yes';
  }
  public graduationReflections(groupId: string) {
    this.scope(groupId);
    const group = this.config.groups.find((g) => g.id === groupId)!;
    const studentNames = new Map(this.students(groupId).map((s) => [s.qqId, s.name]));
    const confirmed = this.db
      .prepare(
        `SELECT t.day, t.title, s.qq_id AS qqId, s.text, s.submitted_at AS at, s.source_id AS sourceId
      FROM ops_submissions s JOIN ops_tasks t ON t.id=s.task_id
      WHERE t.group_id=? AND t.kind='daily' AND NOT EXISTS (SELECT 1 FROM ops_task_merges m WHERE m.old_id=t.id)
      ORDER BY t.day,t.id,s.submitted_at,s.qq_id`,
      )
      .all(groupId);
    const recorded = new Set(confirmed.map((row) => String(row.sourceId)));
    const uncertain = this.db
      .prepare(
        `SELECT e.sent_at AS at,e.message_id AS sourceId,e.user_id AS qqId,e.text FROM ops_events e
      WHERE e.group_id=? AND (e.state IN ('pending','failed','review') OR (
        e.state='processed' AND NOT EXISTS (
          SELECT 1 FROM ops_sources src JOIN ops_tasks task ON task.id=src.task_id
          WHERE src.group_id=e.group_id AND src.message_id=e.message_id AND task.kind='daily'
        )
      )) ORDER BY e.sent_at,e.seq`,
      )
      .all(groupId);
    return {
      classCode: group.classCode,
      confirmed: confirmed.map((row) => ({
        day: String(row.day),
        title: String(row.title),
        student: studentNames.get(String(row.qqId)) ?? '姓名未匹配',
        at: String(row.at),
        sourceId: String(row.sourceId),
        text: String(row.text),
      })),
      review: uncertain.flatMap((row) => {
        const student = studentNames.get(String(row.qqId)),
          title = dailyHeading(String(row.text));
        return student && title && !recorded.has(String(row.sourceId))
          ? [
              {
                day: shanghaiDay(new Date(String(row.at))),
                title,
                student,
                at: String(row.at),
                sourceId: String(row.sourceId),
                text: String(row.text),
              },
            ]
          : [];
      }),
    };
  }
  public closureExportData(groupId: string): Record<string, unknown[]> {
    this.scope(groupId);
    const all = (sql: string) => this.db.prepare(sql).all(groupId);
    return {
      students: all('SELECT qq_id AS qqId,name,display_name AS displayName,active FROM ops_students WHERE group_id=?'),
      enrollment: all('SELECT student_key AS studentKey,active FROM ops_student_enrollment WHERE group_id=?'),
      tasks: all('SELECT id,kind,title,day,instruction,slogan,status,updated_at AS updatedAt FROM ops_tasks WHERE group_id=?'),
      submissions: all(
        `SELECT task_id AS taskId,qq_id AS qqId,text,submitted_at AS submittedAt FROM ops_submissions WHERE task_id IN (SELECT id FROM ops_tasks WHERE group_id=?)`,
      ),
      submissionFirst: all(
        `SELECT task_id AS taskId,qq_id AS qqId,first_submitted_at AS firstSubmittedAt FROM ops_submission_first WHERE task_id IN (SELECT id FROM ops_tasks WHERE group_id=?)`,
      ),
      sources: all('SELECT group_id AS groupId,message_id AS messageId,task_id AS taskId FROM ops_sources WHERE group_id=?'),
      events: all('SELECT seq,message_id AS messageId,user_id AS userId,text,at_all AS atAll,sent_at AS sentAt,state FROM ops_events WHERE group_id=?'),
      reviewCases: all('SELECT id,message_id AS messageId,author_id AS authorId,task_id AS taskId,candidate_ids AS candidateIds,reason,state FROM ops_review_cases WHERE group_id=?'),
      lifecycles: all('SELECT task_id AS taskId,anchor_day AS anchorDay,due_at AS dueAt,closed_at AS closedAt,summary_state AS summaryState FROM ops_task_lifecycle WHERE group_id=?'),
      ownerSends: all('SELECT id,state,created_at AS createdAt,updated_at AS updatedAt,outbound_id AS outboundId FROM ops_owner_sends WHERE group_id=?'),
    };
  }
  public isClosureFrozen(groupId: string): boolean {
    return this.getOperationalState('closure-freeze:' + groupId) === 'yes';
  }
  /** 结课准备后，所有业务写路径都必须让位给已冻结的导出快照。 */
  private assertClosureWritable(groupId: string): void {
    if (this.isClosureFrozen(groupId))
      throw Error('结课准备中，本班名单、消息与任务暂不能修改');
  }
  public setClosureFrozen(groupId: string, frozen: boolean): void {
    this.setOperationalState('closure-freeze:' + groupId, frozen ? 'yes' : '');
  }
  /** Counts shown before closure; no mutation. */
  public closureCounts(groupId: string): Record<string, number> {
    this.scope(groupId);
    const n = (sql: string, ...params: SQLInputValue[]) =>
      Number((this.db.prepare(sql).get(...params) as { n?: number } | undefined)?.n ?? 0);
    const tasks = this.db
      .prepare('SELECT id FROM ops_tasks WHERE group_id=?')
      .all(groupId)
      .map((row) => String(row.id));
    return {
      roster: n('SELECT COUNT(*) AS n FROM ops_students WHERE group_id=?', groupId),
      enrollment: n('SELECT COUNT(*) AS n FROM ops_student_enrollment WHERE group_id=?', groupId),
      events: n('SELECT COUNT(*) AS n FROM ops_events WHERE group_id=?', groupId),
      tasks: tasks.length,
      sources: n('SELECT COUNT(*) AS n FROM ops_sources WHERE group_id=?', groupId),
      submissions: n(
        `SELECT COUNT(*) AS n FROM ops_submissions WHERE task_id IN (SELECT id FROM ops_tasks WHERE group_id=?)`,
        groupId,
      ),
      reviewCases: n("SELECT COUNT(*) AS n FROM ops_review_cases WHERE group_id=? AND state!='resolved'", groupId),
      ownerSends: n('SELECT COUNT(*) AS n FROM ops_owner_sends WHERE group_id=?', groupId),
      lifecycles: n('SELECT COUNT(*) AS n FROM ops_task_lifecycle WHERE group_id=?', groupId),
      batches: n('SELECT COUNT(*) AS n FROM ops_review_batches WHERE group_id=?', groupId),
      chains: n(
        `SELECT COUNT(*) AS n FROM ops_chains WHERE task_id IN (SELECT id FROM ops_tasks WHERE group_id=?)`,
        groupId,
      ),
    };
  }
  /**
   * Exact class closure purge. Only rows owned by this group/task/event/case are
   * removed. The minimal graduated marker, closure audit and all other groups
   * remain. Callers must pass an already-authorized group.
   */
  public clearClassBusiness(groupId: string): Record<string, number> {
    this.scope(groupId);
    if (this.isGraduated(groupId)) return { alreadyClosed: 1 };
    const taskIds = this.db
      .prepare('SELECT id FROM ops_tasks WHERE group_id=?')
      .all(groupId)
      .map((row) => String(row.id));
    const eventSeqs = this.db
      .prepare('SELECT seq FROM ops_events WHERE group_id=?')
      .all(groupId)
      .map((row) => Number(row.seq));
    const caseIds = this.db
      .prepare('SELECT id FROM ops_review_cases WHERE group_id=?')
      .all(groupId)
      .map((row) => String(row.id));
    const sendIds = this.db
      .prepare('SELECT id FROM ops_owner_sends WHERE group_id=?')
      .all(groupId)
      .map((row) => String(row.id));
    const deleted: Record<string, number> = {};
    const del = (table: string, sql: string, ...params: SQLInputValue[]) => {
      deleted[table] = (deleted[table] ?? 0) + Number(this.db.prepare(sql).run(...params).changes);
    };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const caseId of caseIds)
        del('ops_review_alert_links', 'DELETE FROM ops_review_alert_links WHERE review_case_id=?', caseId);
      del('ops_review_cases', 'DELETE FROM ops_review_cases WHERE group_id=?', groupId);
      del('ops_review_batches', 'DELETE FROM ops_review_batches WHERE group_id=?', groupId);
      del('ops_collection_decisions', 'DELETE FROM ops_collection_decisions WHERE group_id=?', groupId);
      for (const taskId of taskIds) {
        for (const table of ['ops_submissions', 'ops_submission_first', 'ops_chains', 'ops_task_expiry'])
          del(table, `DELETE FROM ${table} WHERE task_id=?`, taskId);
        del('ops_task_lifecycle', 'DELETE FROM ops_task_lifecycle WHERE task_id=?', taskId);
      }
      del('ops_assignment_repairs', 'DELETE FROM ops_assignment_repairs WHERE group_id=?', groupId);
      del('ops_task_merges', 'DELETE FROM ops_task_merges WHERE group_id=?', groupId);
      del('ops_sources', 'DELETE FROM ops_sources WHERE group_id=?', groupId);
      del('ops_events', 'DELETE FROM ops_events WHERE group_id=?', groupId);
      del('ops_tasks', 'DELETE FROM ops_tasks WHERE group_id=?', groupId);
      del('ops_students', 'DELETE FROM ops_students WHERE group_id=?', groupId);
      del('ops_student_enrollment', 'DELETE FROM ops_student_enrollment WHERE group_id=?', groupId);
      del('ops_owner_sends', 'DELETE FROM ops_owner_sends WHERE group_id=?', groupId);
      for (const id of sendIds)
        del('ops_scheduled_notices', 'DELETE FROM ops_scheduled_notices WHERE id=?', id);
      // Delete only group/task/event-scoped operational metadata; preserve
      // closure audit and the graduated marker.
      for (const taskId of taskIds)
        for (const prefix of [
          'reflection-context:',
          'assessment-task:',
          'onboarding-task:',
          'onboarding-audit:',
        ])
          del('ops_meta', 'DELETE FROM ops_meta WHERE key=?', 'operational:' + prefix + taskId);
      for (const seq of eventSeqs) {
        del('ops_meta', 'DELETE FROM ops_meta WHERE key=?', 'operational:reflection-recheck-event:' + seq);
        del(
          'ops_meta',
          "DELETE FROM ops_meta WHERE key LIKE ?",
          'operational:reflection-recheck:' + seq + ':%',
        );
      }
      for (const prefix of ['history:', 'task-notice-cutoff:', 'surf-opt-in:', 'closure-freeze:'])
        del('ops_meta', 'DELETE FROM ops_meta WHERE key=?', 'operational:' + prefix + groupId);
      del('ops_meta', "DELETE FROM ops_meta WHERE key LIKE ?", 'operational:reflection-evidence:' + groupId + ':%');
      del('ops_meta', 'DELETE FROM ops_meta WHERE key=?', 'graduation-flow:' + groupId);
      del('ops_alerts', 'DELETE FROM ops_alerts WHERE key LIKE ?', '%:' + groupId);
      // practice-* is a shared map: remove only this group's entries.
      for (const row of this.db
        .prepare("SELECT key,value FROM ops_meta WHERE key LIKE 'operational:practice-%'")
        .all()) {
        let value: unknown;
        try {
          value = JSON.parse(String(row.value));
        } catch {
          continue;
        }
        if (Array.isArray(value)) {
          const kept = value.filter(
            (item) =>
              !item ||
              typeof item !== 'object' ||
              !('groupId' in item) ||
              (item as { groupId?: unknown }).groupId !== groupId,
          );
          if (kept.length !== value.length)
            del('ops_meta', 'UPDATE ops_meta SET value=? WHERE key=?', JSON.stringify(kept), String(row.key));
        } else if (
          value &&
          typeof value === 'object' &&
          'groupId' in value &&
          value.groupId === groupId
        ) {
          del('ops_meta', 'DELETE FROM ops_meta WHERE key=?', String(row.key));
        }
      }
      this.setOperationalState('graduated:' + groupId, 'yes');
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return deleted;
  }

  public clearGraduatedClass(groupId: string, handoffIds: readonly string[] = []): void {
    this.scope(groupId);
    if (this.isGraduated(groupId)) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const ids = this.db
        .prepare('SELECT id FROM ops_tasks WHERE group_id=?')
        .all(groupId)
        .map((r) => String(r.id));
      const events = this.db
        .prepare('SELECT seq FROM ops_events WHERE group_id=?')
        .all(groupId)
        .map((r) => String(r.seq));
      const dropMeta = this.db.prepare('DELETE FROM ops_meta WHERE key=?');
      for (const id of ids) {
        for (const table of ['ops_submissions', 'ops_chains', 'ops_task_expiry'])
          this.db.prepare(`DELETE FROM ${table} WHERE task_id=?`).run(id);
        for (const prefix of [
          'reflection-context:',
          'assessment-task:',
          'onboarding-task:',
          'onboarding-audit:',
        ])
          dropMeta.run('operational:' + prefix + id);
      }
      const dropLike = this.db.prepare('DELETE FROM ops_meta WHERE key LIKE ?');
      for (const seq of events) {
        dropMeta.run('operational:reflection-recheck-event:' + seq);
        dropLike.run('operational:reflection-recheck:' + seq + ':%');
      }
      dropLike.run('operational:reflection-evidence:' + groupId + ':%');
      for (const prefix of ['history:', 'task-notice-cutoff:', 'surf-opt-in:'])
        dropMeta.run('operational:' + prefix + groupId);
      for (const id of handoffIds)
        for (const prefix of [
          'handoff-resolved:',
          'handoff-reminder:staff:',
          'handoff-reminder:student:',
        ])
          dropMeta.run('operational:' + prefix + id);
      for (const row of this.db
        .prepare("SELECT key,value FROM ops_meta WHERE key LIKE 'operational:practice-%'")
        .all()) {
        const value: unknown = JSON.parse(String(row.value));
        if (Array.isArray(value)) {
          const kept = (value as unknown[]).filter(
            (item) =>
              !item ||
              typeof item !== 'object' ||
              !('groupId' in item) ||
              (item as { groupId?: unknown }).groupId !== groupId,
          );
          if (kept.length !== value.length)
            this.db
              .prepare('UPDATE ops_meta SET value=? WHERE key=?')
              .run(JSON.stringify(kept), String(row.key));
        } else if (
          value &&
          typeof value === 'object' &&
          'groupId' in value &&
          value.groupId === groupId
        )
          dropMeta.run(String(row.key));
      }
      for (const table of [
        'ops_sources',
        'ops_tasks',
        'ops_events',
        'ops_students',
        'ops_student_enrollment',
        'ops_assignment_repairs',
        'ops_collection_decisions',
        'ops_owner_sends',
        'ops_task_merges',
      ])
        this.db.prepare(`DELETE FROM ${table} WHERE group_id=?`).run(groupId);
      this.db.prepare('DELETE FROM ops_alerts WHERE key LIKE ?').run('%:' + groupId);
      this.setOperationalState('graduated:' + groupId, 'yes');
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  public requeueReflectionReviews(now: number): void {
    const cutoff = new Date(now - 72 * 3600000).toISOString();
    for (const group of this.config.groups) {
      const tasks = this.tasks(group.id, 'daily').filter(
        (t) =>
          t.status === 'active' &&
          (this.assessmentTaskContext(t.id) || this.onboardingContext(t.id)),
      );
      if (!tasks.length) continue;
      const rows = this.db
        .prepare(
          `SELECT seq,text,sent_at AS sentAt,user_id AS userId FROM ops_events
        WHERE group_id=? AND sent_at>=? AND state='review'
        AND (error LIKE '考核周任务待同步：%' OR error LIKE '开班前见面待绑定：%')
        ORDER BY seq LIMIT 200`,
        )
        .all(group.id, cutoff);
      const active = new Set(
        this.students(group.id)
          .filter((s) => s.active)
          .map((s) => s.qqId),
      );
      for (const row of rows) {
        if (!active.has(String(row.userId))) continue;
        const heading = dailyHeading(String(row.text));
        const scene = heading && assessmentHeadingScene(heading);
        if (!heading || !scene || scene === 'course') continue;
        const onboarding = Boolean(onboardingHeading(heading));
        const sentAt = String(row.sentAt);
        const candidates = tasks.filter((t) => {
          if (dailyTaskConflict(String(row.text), t)) return false;
          const context = this.onboardingContext(t.id);
          return onboarding
            ? context && Date.parse(sentAt) >= context.since && Date.parse(sentAt) <= context.until
            : !context && this.assessmentTaskAccepts(t, sentAt, scene);
        });
        if (candidates.length !== 1) continue;
        const marker = 'reflection-recheck:' + Number(row.seq) + ':' + candidates[0]!.id;
        if (this.getOperationalState(marker)) continue;
        this.db.exec('BEGIN IMMEDIATE');
        try {
          if (this.claimOperationalState(marker, new Date(now).toISOString())) {
            this.setOperationalState(
              'reflection-recheck-event:' + Number(row.seq),
              candidates[0]!.id,
            );
            this.db
              .prepare(
                "UPDATE ops_events SET state='pending',attempts=0,error='自动复核：需要原文证据' WHERE seq=? AND state='review'",
              )
              .run(Number(row.seq));
          }
          this.db.exec('COMMIT');
        } catch (error) {
          this.db.exec('ROLLBACK');
          throw error;
        }
      }
    }
  }
  public queueInfo(groupId?: string): { pending: number; failed: number } {
    if (groupId) this.scope(groupId);
    const rows = this.db
      .prepare(
        'SELECT state,count(*) AS n FROM ops_events WHERE (? IS NULL OR group_id=?) GROUP BY state',
      )
      .all(groupId ?? null, groupId ?? null);
    return {
      pending: Number(rows.find((r) => r.state === 'pending')?.n ?? 0),
      failed:
        Number(rows.find((r) => r.state === 'failed')?.n ?? 0) +
        Number(rows.find((r) => r.state === 'review')?.n ?? 0),
    };
  }
  public retryFailed(groupId?: string): void {
    if (groupId) this.scope(groupId);
    this.db
      .prepare(
        "UPDATE ops_events SET state='pending',attempts=0,error=NULL WHERE state IN ('failed','review') AND (? IS NULL OR group_id=?)",
      )
      .run(groupId ?? null, groupId ?? null);
  }
  public reviewEvents(groupId?: string): unknown[] {
    if (groupId) this.scope(groupId);
    return this.db
      .prepare(
        `SELECT e.seq,e.group_id AS groupId,e.message_id AS messageId,e.user_id AS userId,e.text,e.state,e.sent_at AS sentAt,e.error,s.name FROM ops_events e LEFT JOIN ops_students s ON s.group_id=e.group_id AND s.qq_id=e.user_id WHERE e.state IN ('pending','failed','review') AND (? IS NULL OR e.group_id=?) ORDER BY e.seq LIMIT 100`,
      )
      .all(groupId ?? null, groupId ?? null)
      .filter((row) => this.allowed(String(row.groupId)));
  }
  public tasks(groupId: string, kind?: OpsKind, day?: string): OpsTask[] {
    this.scope(groupId);
    return this.db
      .prepare(
        `SELECT id,group_id AS groupId,kind,title,day,instruction,slogan,source_id AS sourceId,status,updated_at AS updatedAt FROM ops_tasks WHERE group_id=? AND id NOT IN (SELECT old_id FROM ops_task_merges) ${kind ? 'AND kind=?' : ''} ${day ? 'AND day=?' : ''} ORDER BY day DESC,updated_at DESC LIMIT 200`,
      )
      .all(groupId, ...(kind ? [kind] : []), ...(day ? [day] : [])) as unknown as OpsTask[];
  }
  /** Read-only repair audit for one Beijing calendar day, used by the daily
   *  assistant digest. Repairs never rewrite history, they are listed as-is. */
  public assignmentRepairs(
    groupId: string,
    day: string,
  ): { taskId: string; messageId: string; reason: string; correctedAt: string }[] {
    this.scope(groupId);
    const rows = this.db
      .prepare(
        'SELECT task_id AS taskId,message_id AS messageId,reason,corrected_at AS correctedAt FROM ops_assignment_repairs WHERE group_id=? ORDER BY id DESC LIMIT 200',
      )
      .all(groupId) as unknown as {
      taskId: string;
      messageId: string;
      reason: string;
      correctedAt: string;
    }[];
    return rows.filter((row) => {
      const at = Date.parse(String(row.correctedAt));
      return Number.isFinite(at) && shanghaiDay(new Date(at)) === day;
    });
  }
  public enableScheduledAssessments(groupId: string): void {
    this.scope(groupId);
    this.scheduledAssessments.add(groupId);
  }
  public hasScheduledAssessments(groupId: string): boolean {
    return this.scheduledAssessments.has(groupId);
  }
  public assessmentTaskContext(taskId: string): AssessmentTaskContext | undefined {
    const value = this.getOperationalState('assessment-task:' + taskId);
    return value ? (JSON.parse(value) as AssessmentTaskContext) : undefined;
  }
  public upsertAssessmentTask(
    groupId: string,
    context: AssessmentTaskContext,
    title: string,
    now: number,
    anchorDay?: string,
  ): OpsTask {
    this.scope(groupId);
    this.assertClosureWritable(groupId);
    const id = `assessment-week:${groupId}:${context.examId}:${context.scene}`;
    const existing = Boolean(this.task(id));
    this.db
      .prepare(`INSERT INTO ops_tasks VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`)
      .run(
        id,
        groupId,
        'daily',
        title,
        context.start,
        '教学后台已发布的全班考核日精进；完成以QQ群实际提交为准。',
        '',
        id,
        'active',
        new Date(now).toISOString(),
      );
    this.setOperationalState('assessment-task:' + id, JSON.stringify(context));
    if (!existing) this.ensureTaskLifecycle(this.task(id)!, 'assessment', anchorDay ?? context.end);
    else if (!this.taskLifecycle(id))
      this.ensureTaskLifecycle(this.task(id)!, 'assessment', anchorDay ?? context.end);
    else this.updateAssessmentLifecycle(id, anchorDay ?? context.end);
    // Also reconcile late submissions and newly recognized heading aliases.
    this.copyMatchedAssessmentSubmissions(groupId, id, context);
    if (context.scene === 'meeting') this.linkTeacherSummaryAliases(groupId, id, context);
    return this.task(id)!;
  }
  private linkTeacherSummaryAliases(
    groupId: string,
    id: string,
    context: AssessmentTaskContext,
  ): void {
    // Only the two agreed generic labels, within this published exam window.
    // Numbered, topic-specific, onboarding and lesson tasks remain separate.
    const aliases = this.tasks(groupId, 'daily').filter(
      (task) =>
        task.id !== id &&
        !this.assessmentTaskContext(task.id) &&
        task.status === 'active' &&
        task.day >= context.start &&
        task.day <= context.end &&
        /^(?:大学规划总结|老师总结(?:日精进)?|教师总结(?:日精进)?|指导总结(?:日精进)?)$/u.test(
          task.title.replace(/\s+/gu, ''),
        ),
    );
    const overlapping = this.tasks(groupId, 'daily').filter((task) => {
      const other = this.assessmentTaskContext(task.id);
      return other?.scene === 'meeting' && other.start <= context.end && other.end >= context.start;
    });
    if (!aliases.length || overlapping.length !== 1) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const task of aliases) {
        const submissions = this.db
          .prepare('SELECT * FROM ops_submissions WHERE task_id=?')
          .all(task.id);
        // Never alias a task containing submissions outside this particular exam's window.
        if (
          submissions.some(
            (row) => !this.assessmentTaskAccepts(this.task(id)!, String(row.submitted_at)),
          )
        )
          continue;
        this.db
          .prepare('INSERT OR IGNORE INTO ops_task_merges VALUES (?,?,?,?,?,?)')
          .run(
            task.id,
            id,
            groupId,
            '已确认的大学规划/老师总结名称别名，限定同班已发布考核周，原文及提交保留',
            JSON.stringify({ duplicate: task, duplicateSubmissions: submissions }),
            new Date().toISOString(),
          );
        this.db
          .prepare(
            'INSERT OR IGNORE INTO ops_sources SELECT group_id,message_id,? FROM ops_sources WHERE task_id=? AND group_id=?',
          )
          .run(id, task.id, groupId);
        this.db.prepare("UPDATE ops_tasks SET status='closed' WHERE id=?").run(task.id);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  private copyMatchedAssessmentSubmissions(
    groupId: string,
    id: string,
    context: AssessmentTaskContext,
  ): void {
    const since = new Date(Date.parse(context.start + 'T00:00:00+08:00')).toISOString();
    const until = new Date(context.receiveUntil).toISOString();
    const rows = this.db
      .prepare(
        `SELECT s.* FROM ops_submissions s JOIN ops_tasks t ON t.id=s.task_id
       WHERE t.group_id=? AND t.kind='daily' AND t.id NOT LIKE 'assessment-week:%'
       AND t.day BETWEEN ? AND ? AND s.submitted_at BETWEEN ? AND ?`,
      )
      .all(groupId, context.start, context.end, since, until);
    for (const row of rows) {
      const heading = dailyHeading(String(row.text));
      if (!heading || assessmentHeadingScene(heading) !== context.scene) continue;
      this.db
        .prepare(
          `INSERT INTO ops_submissions VALUES (?,?,?,?,?,?) ON CONFLICT(task_id,qq_id) DO UPDATE SET text=excluded.text,event_seq=excluded.event_seq,source_id=excluded.source_id,submitted_at=excluded.submitted_at WHERE excluded.submitted_at>ops_submissions.submitted_at OR (excluded.submitted_at=ops_submissions.submitted_at AND excluded.event_seq>ops_submissions.event_seq)`,
        )
        .run(
          id,
          String(row.qq_id),
          String(row.text),
          Number(row.event_seq),
          String(row.source_id),
          String(row.submitted_at),
        );
      this.db
        .prepare('INSERT OR IGNORE INTO ops_sources VALUES (?,?,?)')
        .run(groupId, String(row.source_id), id);
    }
  }
  public assessmentTaskAccepts(task: OpsTask, sentAt: string, scene?: ReflectionScene): boolean {
    const context = this.assessmentTaskContext(task.id);
    if (!context || (scene && scene !== context.scene)) return false;
    const time = Date.parse(sentAt);
    return time >= Date.parse(context.start + 'T00:00:00+08:00') && time <= context.receiveUntil;
  }
  public linkAssessmentNotice(task: OpsTask, event: OpsEvent): void {
    this.scope(event.groupId);
    if (task.groupId !== event.groupId || !this.assessmentTaskContext(task.id)) return;
    this.db
      .prepare('INSERT OR IGNORE INTO ops_sources VALUES (?,?,?)')
      .run(event.groupId, event.messageId, task.id);
  }
  public closeTaskWithRetention(id: string, now: number): void {
    const task = this.task(id);
    if (!task) return;
    this.setTaskStatus(id, 'closed');
    if (task.kind === 'daily') {
      this.db.prepare('DELETE FROM ops_task_expiry WHERE task_id=?').run(id);
      return;
    }
    this.db
      .prepare('INSERT OR IGNORE INTO ops_task_expiry VALUES (?,?)')
      .run(id, now + 7 * 86400000);
  }
  public expireCompletedTasks(groupId: string, now: number): string[] {
    this.scope(groupId);
    const due = this.db
      .prepare(
        "SELECT t.id FROM ops_task_expiry e JOIN ops_tasks t ON t.id=e.task_id WHERE t.group_id=? AND t.kind!='daily' AND t.status='closed' AND e.expires_at<=?",
      )
      .all(groupId, now)
      .map((row) => String(row.id));
    if (!due.length) return [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const id of due) {
        const aliases = this.db
          .prepare(
            `WITH RECURSIVE linked(id) AS (SELECT ? UNION SELECT m.old_id FROM ops_task_merges m JOIN linked l ON l.id=m.canonical_id WHERE m.group_id=?) SELECT id FROM linked`,
          )
          .all(id, groupId)
          .map((row) => String(row.id));
        for (const taskId of aliases) {
          for (const table of [
            'ops_sources',
            'ops_submissions',
            'ops_chains',
            'ops_assignment_repairs',
            'ops_task_expiry',
          ])
            this.db.prepare(`DELETE FROM ${table} WHERE task_id=?`).run(taskId);
          this.db
            .prepare('DELETE FROM ops_task_merges WHERE old_id=? AND group_id=?')
            .run(taskId, groupId);
          this.db
            .prepare('DELETE FROM ops_meta WHERE key IN (?,?)')
            .run('reflection-context:' + taskId, 'assessment-task:' + taskId);
          this.db.prepare('DELETE FROM ops_tasks WHERE id=? AND group_id=?').run(taskId, groupId);
        }
      }
      this.db.exec('COMMIT');
      return due;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  /** Explicit, offline maintenance: quarantine provably conflicting assignments, retaining originals and an audit. */
  public mergeDuplicateAssessmentTasks(
    groupId: string,
    onlyIds?: string[],
  ): Array<{ oldId: string; canonicalId: string; title: string }> {
    this.scope(groupId);
    this.assertClosureWritable(groupId);
    const tasks = this.tasks(groupId, 'daily')
      .filter((t) => t.status === 'active' && (!onlyIds || onlyIds.includes(t.id)))
      .sort((a, b) => a.day.localeCompare(b.day) || a.id.localeCompare(b.id));
    const consumed = new Set<string>(),
      results: Array<{ oldId: string; canonicalId: string; title: string }> = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const canonical of tasks) {
        if (consumed.has(canonical.id)) continue;
        for (const duplicate of tasks) {
          if (
            duplicate.id === canonical.id ||
            consumed.has(duplicate.id) ||
            !sameExplicitAssessmentTask(canonical.title, duplicate.title)
          )
            continue;
          const rows = this.db
            .prepare('SELECT * FROM ops_submissions WHERE task_id=?')
            .all(duplicate.id);
          const snapshot = {
            canonical,
            duplicate,
            previousCanonical: this.db
              .prepare('SELECT * FROM ops_submissions WHERE task_id=?')
              .all(canonical.id),
            duplicateSubmissions: rows,
          };
          this.db
            .prepare('INSERT INTO ops_task_merges VALUES (?,?,?,?,?,?)')
            .run(
              duplicate.id,
              canonical.id,
              groupId,
              '同一明确考核主题/轮次的跨日重复模板，原记录保留，按实际消息时间取每人最新版',
              JSON.stringify(snapshot),
              new Date().toISOString(),
            );
          for (const row of rows) {
            this.db
              .prepare(
                `INSERT INTO ops_submissions VALUES (?,?,?,?,?,?) ON CONFLICT(task_id,qq_id) DO UPDATE SET text=excluded.text,event_seq=excluded.event_seq,source_id=excluded.source_id,submitted_at=excluded.submitted_at WHERE excluded.submitted_at>ops_submissions.submitted_at OR (excluded.submitted_at=ops_submissions.submitted_at AND excluded.event_seq>ops_submissions.event_seq)`,
              )
              .run(
                canonical.id,
                String(row.qq_id),
                String(row.text),
                Number(row.event_seq),
                String(row.source_id),
                String(row.submitted_at),
              );
          }
          this.db
            .prepare(
              'INSERT OR IGNORE INTO ops_sources SELECT group_id,message_id,? FROM ops_sources WHERE task_id=? AND group_id=?',
            )
            .run(canonical.id, duplicate.id, groupId);
          this.db.prepare("UPDATE ops_tasks SET status='closed' WHERE id=?").run(duplicate.id);
          consumed.add(duplicate.id);
          results.push({ oldId: duplicate.id, canonicalId: canonical.id, title: canonical.title });
        }
      }
      this.db.exec('COMMIT');
      return results;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  /** Explicit, offline maintenance: quarantine provably conflicting assignments, retaining originals and an audit. */
  public repairDailyAssignments(): Array<{
    messageId: string;
    taskId: string;
    reason: string;
    restored: boolean;
  }> {
    const repairs: Array<{ messageId: string; taskId: string; reason: string; restored: boolean }> =
      [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const links = this.db
        .prepare(
          `SELECT e.seq,e.group_id AS groupId,e.message_id AS messageId,e.user_id AS userId,e.text,e.sent_at AS sentAt,os.task_id AS taskId FROM ops_sources os JOIN ops_events e ON e.group_id=os.group_id AND e.message_id=os.message_id JOIN ops_tasks t ON t.id=os.task_id JOIN ops_students s ON s.group_id=e.group_id AND s.qq_id=e.user_id WHERE t.kind='daily' ORDER BY e.seq`,
        )
        .all();
      for (const link of links) {
        const groupId = String(link.groupId),
          messageId = String(link.messageId),
          taskId = String(link.taskId),
          userId = String(link.userId);
        if (
          !this.allowed(groupId) ||
          this.isGraduated(groupId) ||
          this.isClosureFrozen(groupId) ||
          this.config.groups.find((g) => g.id === groupId)!.staff.some((s) => s.qqId === userId)
        )
          continue;
        const task = this.task(taskId)!;
        const reason = dailyTaskConflict(String(link.text), task);
        if (!reason) continue;
        const previous = this.db
          .prepare('SELECT * FROM ops_submissions WHERE task_id=? AND qq_id=? AND event_seq=?')
          .get(taskId, userId, Number(link.seq));
        this.db
          .prepare(
            'INSERT INTO ops_assignment_repairs(group_id,message_id,task_id,reason,previous_submission,corrected_at) VALUES (?,?,?,?,?,?)',
          )
          .run(
            groupId,
            messageId,
            taskId,
            reason,
            previous ? JSON.stringify(previous) : null,
            new Date().toISOString(),
          );
        this.db
          .prepare('DELETE FROM ops_sources WHERE group_id=? AND message_id=? AND task_id=?')
          .run(groupId, messageId, taskId);
        let restored = false;
        if (previous) {
          this.db
            .prepare('DELETE FROM ops_submissions WHERE task_id=? AND qq_id=? AND event_seq=?')
            .run(taskId, userId, Number(link.seq));
          const candidates = this.db
            .prepare(
              `SELECT e.seq,e.message_id,e.text,e.sent_at FROM ops_sources os JOIN ops_events e ON e.group_id=os.group_id AND e.message_id=os.message_id WHERE os.group_id=? AND os.task_id=? AND e.user_id=? AND e.state='processed' ORDER BY e.sent_at DESC,e.seq DESC`,
            )
            .all(groupId, taskId, userId);
          const valid = candidates.find(
            (candidate) => !dailyTaskConflict(String(candidate.text), task),
          );
          if (valid) {
            this.db
              .prepare('INSERT INTO ops_submissions VALUES (?,?,?,?,?,?)')
              .run(
                taskId,
                userId,
                String(valid.text),
                Number(valid.seq),
                String(valid.message_id),
                String(valid.sent_at),
              );
            restored = true;
          }
        }
        this.markReview(Number(link.seq), reason + '；原文保留待归类，未计入任何不匹配任务');
        repairs.push({ messageId, taskId, reason, restored });
      }
      this.db.exec('COMMIT');
      return repairs;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  public task(id: string): OpsTask | undefined {
    for (let depth = 0; depth < 10; depth++) {
      const merged = this.db
        .prepare('SELECT canonical_id FROM ops_task_merges WHERE old_id=?')
        .get(id);
      if (!merged) break;
      id = String(merged.canonical_id);
      if (depth === 9) throw Error('任务别名链异常');
    }
    const r = this.db
      .prepare(
        'SELECT id,group_id AS groupId,kind,title,day,instruction,slogan,source_id AS sourceId,status,updated_at AS updatedAt FROM ops_tasks WHERE id=?',
      )
      .get(id) as unknown as OpsTask | undefined;
    if (r) this.scope(r.groupId);
    return r;
  }
  public taskLifecycle(taskId: string): TaskLifecycle | undefined {
    const row = this.db
      .prepare(
        'SELECT task_id AS taskId,group_id AS groupId,anchor_day AS anchorDay,due_at AS dueAt,closed_at AS closedAt,summary_due_at AS summaryDueAt,summary_sent_at AS summarySentAt,summary_state AS summaryState,source,deadline_unknown AS deadlineUnknown FROM ops_task_lifecycle WHERE task_id=?',
      )
      .get(taskId) as unknown as TaskLifecycle | undefined;
    return row;
  }
  public ensureTaskLifecycle(
    task: OpsTask,
    source: TaskLifecycleSource = 'notice',
    anchorDay = task.day,
  ): TaskLifecycle | undefined {
    const dueAt = naturalDayDueAt(anchorDay);
    if (dueAt === undefined) return undefined;
    this.db
      .prepare(
        'INSERT OR IGNORE INTO ops_task_lifecycle(task_id,group_id,anchor_day,due_at,closed_at,summary_due_at,summary_sent_at,summary_state,source,deadline_unknown) VALUES (?,?,?,?,NULL,NULL,NULL,NULL,?,0)',
      )
      .run(task.id, task.groupId, anchorDay, dueAt, source);
    return this.taskLifecycle(task.id);
  }
  public dueTaskLifecycles(now: number): TaskLifecycle[] {
    return this.db
      .prepare(
        "SELECT l.task_id AS taskId,l.group_id AS groupId,l.anchor_day AS anchorDay,l.due_at AS dueAt,l.closed_at AS closedAt,l.summary_due_at AS summaryDueAt,l.summary_sent_at AS summarySentAt,l.summary_state AS summaryState,l.source,l.deadline_unknown AS deadlineUnknown FROM ops_task_lifecycle l JOIN ops_tasks t ON t.id=l.task_id WHERE t.status='active' AND l.closed_at IS NULL AND l.deadline_unknown=0 AND l.due_at<=? ORDER BY l.due_at",
      )
      .all(now) as unknown as TaskLifecycle[];
  }
  public updateAssessmentLifecycle(taskId: string, anchorDay: string): boolean {
    const dueAt = naturalDayDueAt(anchorDay);
    if (dueAt === undefined) return false;
    const changed = this.db
      .prepare(
        "UPDATE ops_task_lifecycle SET anchor_day=?,due_at=?,summary_due_at=?,deadline_unknown=0 WHERE task_id=? AND source='assessment' AND closed_at IS NULL",
      )
      .run(anchorDay, dueAt, nextShanghaiSummaryAt(dueAt), taskId).changes;
    return Number(changed) > 0;
  }
  public setTaskLifecycleDueAt(taskId: string, dueAt: number): boolean {
    if (!Number.isFinite(dueAt) || dueAt <= 0) return false;
    const task = this.task(taskId);
    if (task) this.assertClosureWritable(task.groupId);
    const changed = this.db
      .prepare(
        "UPDATE ops_task_lifecycle SET due_at=?,summary_due_at=?,source='notice-explicit',deadline_unknown=0 WHERE task_id=? AND source IN ('notice','assessment') AND closed_at IS NULL",
      )
      .run(dueAt, nextShanghaiSummaryAt(dueAt), taskId).changes;
    return Number(changed) > 0;
  }
  public markTaskDeadlineUnknown(taskId: string): void {
    this.db
      .prepare(
        "UPDATE ops_task_lifecycle SET deadline_unknown=1 WHERE task_id=? AND closed_at IS NULL AND source IN ('notice','assessment')",
      )
      .run(taskId);
  }
  public closeTaskLifecycle(taskId: string, now: number): TaskLifecycle | undefined {
    const current = this.taskLifecycle(taskId);
    if (!current || current.closedAt) return current;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          'UPDATE ops_task_lifecycle SET closed_at=?,summary_due_at=? WHERE task_id=? AND closed_at IS NULL',
        )
        .run(now, nextShanghaiSummaryAt(current.dueAt), taskId);
      this.db.prepare("UPDATE ops_tasks SET status='closed' WHERE id=?").run(taskId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.taskLifecycle(taskId);
  }
  public pendingTaskSummaries(now: number): TaskLifecycle[] {
    return this.db
      .prepare(
        "SELECT l.task_id AS taskId,l.group_id AS groupId,l.anchor_day AS anchorDay,l.due_at AS dueAt,l.closed_at AS closedAt,l.summary_due_at AS summaryDueAt,l.summary_sent_at AS summarySentAt,l.summary_state AS summaryState,l.source FROM ops_task_lifecycle l JOIN ops_tasks t ON t.id=l.task_id WHERE t.status='closed' AND l.closed_at IS NOT NULL AND l.summary_sent_at IS NULL AND (l.summary_state IS NULL OR l.summary_state='pending') AND l.summary_due_at<=? ORDER BY l.summary_due_at",
      )
      .all(now) as unknown as TaskLifecycle[];
  }
  public markTaskSummarySent(taskId: string, now = Date.now()): void {
    this.db
      .prepare(
        "UPDATE ops_task_lifecycle SET summary_sent_at=?,summary_state='sent' WHERE task_id=?",
      )
      .run(now, taskId);
  }
  public markTaskSummaryAttempt(
    taskId: string,
    state: 'pending' | 'sending' | 'uncertain',
    now = Date.now(),
  ): void {
    this.db
      .prepare(
        'UPDATE ops_task_lifecycle SET summary_state=?,summary_sent_at=NULL WHERE task_id=? AND summary_sent_at IS NULL',
      )
      .run(state, taskId);
    void now;
  }
  private reviewCase(row: Record<string, unknown>): ReviewCase {
    const optionalText = (value: unknown): string | undefined =>
      typeof value === 'string' ? value : typeof value === 'number' ? String(value) : undefined;
    return {
      id: String(row.id),
      groupId: String(row.group_id),
      messageId: String(row.message_id),
      authorId: String(row.author_id),
      taskId: optionalText(row.task_id),
      candidateIds: JSON.parse(String(row.candidate_ids)) as string[],
      reason: String(row.reason),
      state: String(row.state) as ReviewCaseState,
      alertMessageId: optionalText(row.alert_message_id),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      notifiedAt: optionalText(row.notified_at),
      resolvedAt: optionalText(row.resolved_at),
      morningAt: optionalText(row.morning_at),
    };
  }
  public recordReviewCase(
    event: OpsEvent,
    reason: string,
    candidateIds: string[] = [],
    taskId?: string,
  ): ReviewCase {
    this.scope(event.groupId);
    this.assertClosureWritable(event.groupId);
    const id = createHash('sha256')
      .update(JSON.stringify([event.groupId, event.messageId, reason]))
      .digest('hex')
      .slice(0, 24);
    const now = new Date().toISOString();
    this.db
      .prepare(
        'INSERT OR IGNORE INTO ops_review_cases(id,group_id,message_id,author_id,task_id,candidate_ids,reason,state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        id,
        event.groupId,
        event.messageId,
        event.userId,
        taskId ?? null,
        JSON.stringify(candidateIds),
        reason,
        'open',
        now,
        now,
      );
    this.db
      .prepare("UPDATE ops_review_cases SET updated_at=? WHERE id=? AND state='open'")
      .run(now, id);
    return this.reviewCase(
      this.db.prepare('SELECT * FROM ops_review_cases WHERE id=?').get(id) as Record<
        string,
        unknown
      >,
    );
  }
  public reviewCasesByAlert(messageId: string): ReviewCase[] {
    return this.db
      .prepare(
        "SELECT c.* FROM ops_review_cases c JOIN ops_review_alert_links l ON l.review_case_id=c.id WHERE l.alert_message_id=? AND c.state IN ('open','notified') ORDER BY c.created_at",
      )
      .all(messageId)
      .map((row) => this.reviewCase(row as Record<string, unknown>));
  }
  public linkReviewAlert(caseId: string, alertMessageId: string, recipient = ''): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        'INSERT OR IGNORE INTO ops_review_alert_links(review_case_id,alert_message_id,recipient,created_at) VALUES (?,?,?,?)',
      )
      .run(caseId, alertMessageId, recipient, now);
    this.db
      .prepare(
        "UPDATE ops_review_cases SET alert_message_id=?,state='notified',notified_at=?,updated_at=? WHERE id=? AND state IN ('open','notified')",
      )
      .run(alertMessageId, now, now, caseId);
  }
  public openReviewCases(): ReviewCase[] {
    return this.db
      .prepare("SELECT * FROM ops_review_cases WHERE state='open' ORDER BY created_at")
      .all()
      .map((row) => this.reviewCase(row as Record<string, unknown>));
  }
  public morningReviewCases(now = Date.now()): ReviewCase[] {
    const today = shanghaiDay(new Date(now));
    return this.db
      .prepare(
        "SELECT * FROM ops_review_cases WHERE state IN ('open','notified') ORDER BY created_at",
      )
      .all()
      .map((row) => this.reviewCase(row as Record<string, unknown>))
      .filter((item) => !item.morningAt || shanghaiDay(new Date(item.morningAt)) !== today);
  }
  public markReviewMorning(caseId: string, now = Date.now()): void {
    this.db
      .prepare('UPDATE ops_review_cases SET morning_at=?,updated_at=? WHERE id=?')
      .run(new Date(now).toISOString(), new Date(now).toISOString(), caseId);
  }
  public ensureReviewBatch(groupId: string, now = Date.now()): string {
    const pending = this.db
      .prepare(
        "SELECT id FROM ops_review_batches WHERE group_id=? AND state IN ('pending','sending') ORDER BY due_at LIMIT 1",
      )
      .get(groupId) as { id?: string } | undefined;
    if (pending?.id) return String(pending.id);
    const hadBatch = Boolean(
      this.db.prepare('SELECT 1 FROM ops_review_batches WHERE group_id=? LIMIT 1').get(groupId),
    );
    const id = `review-batch:${groupId}:${now}`;
    this.db
      .prepare(
        "INSERT OR IGNORE INTO ops_review_batches(id,group_id,due_at,state,outbound_id,created_at,updated_at) VALUES (?,?,?,'pending',NULL,?,?)",
      )
      .run(
        id,
        groupId,
        hadBatch ? now + 15 * 60_000 : now,
        new Date(now).toISOString(),
        new Date(now).toISOString(),
      );
    return id;
  }
  public dueReviewBatches(now = Date.now()): Array<{ id: string; groupId: string }> {
    return this.db
      .prepare(
        "SELECT id,group_id AS groupId FROM ops_review_batches WHERE state='pending' AND due_at<=? ORDER BY due_at",
      )
      .all(now) as Array<{ id: string; groupId: string }>;
  }
  public claimReviewBatch(id: string): boolean {
    return (
      this.db
        .prepare(
          "UPDATE ops_review_batches SET state='sending',updated_at=? WHERE id=? AND state='pending'",
        )
        .run(new Date().toISOString(), id).changes === 1
    );
  }
  public finishReviewBatch(id: string, state: 'sent' | 'uncertain', outboundId?: string): void {
    this.db
      .prepare('UPDATE ops_review_batches SET state=?,outbound_id=?,updated_at=? WHERE id=?')
      .run(state, outboundId ?? null, new Date().toISOString(), id);
  }
  public resolveReviewCasesForMessage(groupId: string, messageId: string): number {
    const now = new Date().toISOString();
    return Number(
      this.db
        .prepare(
          "UPDATE ops_review_cases SET state='resolved',resolved_at=?,updated_at=? WHERE group_id=? AND message_id=? AND state IN ('open','notified')",
        )
        .run(now, now, groupId, messageId).changes,
    );
  }
  public upsertTask(
    event: OpsEvent,
    input: { kind: OpsKind; title: string; day: string; slogan?: string; existingTaskId?: string },
  ): string {
    this.scope(event.groupId);
    this.assertClosureWritable(event.groupId);
    let current = input.existingTaskId ? this.task(input.existingTaskId) : undefined;
    if (current && (current.groupId !== event.groupId || current.kind !== input.kind))
      current = undefined;
    if (current && dailyTaskConflict(input.title, current)) current = undefined;
    if (
      current &&
      input.kind === 'daily' &&
      (this.reflectionContext(current)?.scene ?? reflectionScene(current.title)) === 'course' &&
      current.day !== input.day
    )
      current = undefined;
    if (!current && input.kind === 'daily') {
      const same = this.tasks(event.groupId, 'daily').filter(
        (t) => t.status === 'active' && sameExplicitAssessmentTask(input.title, t.title),
      );
      if (same.length === 1) current = same[0];
    }
    const isNew = !current;
    const taskId =
      current?.id ??
      createHash('sha256')
        .update([event.groupId, input.kind, input.day, input.title.replace(/\s+/g, '')].join('|'))
        .digest('hex')
        .slice(0, 24);
    this.db
      .prepare(
        `INSERT INTO ops_tasks VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET instruction=excluded.instruction,slogan=excluded.slogan,source_id=excluded.source_id,updated_at=excluded.updated_at`,
      )
      .run(
        taskId,
        event.groupId,
        input.kind,
        input.title,
        current?.day ?? input.day,
        event.text,
        input.slogan ?? '',
        event.messageId,
        'active',
        event.sentAt,
      );
    this.db
      .prepare('INSERT OR IGNORE INTO ops_sources VALUES (?,?,?)')
      .run(event.groupId, event.messageId, taskId);
    if (input.kind === 'daily' && isNew) {
      const created = this.task(taskId);
      if (created) this.ensureTaskLifecycle(created, 'notice', shanghaiDay(new Date(event.sentAt)));
    }
    return taskId;
  }
  public sourceTasks(groupId: string, messageId: string): string[] {
    this.scope(groupId);
    return this.db
      .prepare('SELECT task_id AS id FROM ops_sources WHERE group_id=? AND message_id=?')
      .all(groupId, messageId)
      .map((r) => String(r.id));
  }
  public setReflectionContext(
    taskId: string,
    event: OpsEvent,
    scene?: ReflectionScene,
    classDay?: string,
  ): void {
    const task = this.task(taskId);
    if (task) this.assertClosureWritable(task.groupId);
    if (!task || task.kind !== 'daily' || task.groupId !== event.groupId) return;
    const explicit = reflectionScene(task.title);
    // A model cannot override a provably different heading scene.
    const actual = explicit ?? scene;
    if (!actual) return;
    const key = 'reflection-context:' + task.id;
    const previous = this.reflectionContext(task);
    if (previous && Date.parse(previous.noticeAt) >= Date.parse(event.sentAt)) return;
    const noticeDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(
      new Date(event.sentAt),
    );
    const selectedDay = classDay ?? noticeDay;
    const age = Date.parse(noticeDay) - Date.parse(selectedDay);
    if (
      !/^\d{4}-\d{2}-\d{2}$/u.test(selectedDay) ||
      !Number.isFinite(age) ||
      age < 0 ||
      age > 7 * 86400000
    )
      return;
    // Repeated templates update wording, not an already-established lesson date.
    const day = actual === 'course' && previous?.scene === 'course' ? previous.day : selectedDay;
    this.setOperationalState(key, JSON.stringify({ scene: actual, day, noticeAt: event.sentAt }));
  }
  public reflectionContext(
    task: OpsTask,
  ): { scene: ReflectionScene; day: string; noticeAt: string } | undefined {
    const raw = this.getOperationalState('reflection-context:' + task.id);
    if (!raw) return;
    const value = JSON.parse(raw) as { scene: ReflectionScene; day: string; noticeAt: string };
    return value;
  }
  /** First actual teaching-staff publication, not the lesson date or a repost. */
  public firstTaskNoticeAt(taskId: string): string | undefined {
    const task = this.task(taskId);
    if (!task) return undefined;
    const staff = [
      ...new Set([
        this.config.ownerQq,
        ...this.config.groups.flatMap((group) => group.staff.map((member) => member.qqId)),
      ]),
    ];
    const row = this.db
      .prepare(
        `SELECT e.sent_at AS at FROM ops_sources s JOIN ops_events e ON e.group_id=s.group_id AND e.message_id=s.message_id
       WHERE s.task_id=? AND e.user_id IN (${staff.map(() => '?').join(',')})
       ORDER BY julianday(e.sent_at),e.seq LIMIT 1`,
      )
      .get(task.id, ...staff) as { at?: string } | undefined;
    if (row?.at) return row.at;
    const lifecycle = this.taskLifecycle(task.id);
    if (
      lifecycle &&
      !this.assessmentTaskContext(task.id) &&
      ['notice', 'notice-explicit', 'legacy-migration'].includes(lifecycle.source)
    )
      return lifecycle.anchorDay + 'T00:00:00+08:00';
    return this.reflectionContext(task)?.noticeAt;
  }
  /** Includes resubmissions that day; never mistakes the accumulated total for a date filter. */
  public submittedStudentIdsOnDay(taskId: string, day: string): string[] {
    if (!this.task(taskId) || !/^\d{4}-\d{2}-\d{2}$/u.test(day)) return [];
    const start = Date.parse(day + 'T00:00:00+08:00');
    if (!Number.isFinite(start)) return [];
    const since = new Date(start).toISOString(),
      until = new Date(start + 86_400_000).toISOString();
    const rows = this.db
      .prepare(
        `SELECT e.user_id AS qqId FROM ops_sources s JOIN ops_events e ON e.group_id=s.group_id AND e.message_id=s.message_id
       WHERE s.task_id=? AND julianday(e.sent_at)>=julianday(?) AND julianday(e.sent_at)<julianday(?)
       UNION SELECT qq_id AS qqId FROM ops_submissions WHERE task_id=?
        AND julianday(submitted_at)>=julianday(?) AND julianday(submitted_at)<julianday(?)
       UNION SELECT qq_id AS qqId FROM ops_submission_first WHERE task_id=?
        AND julianday(first_submitted_at)>=julianday(?) AND julianday(first_submitted_at)<julianday(?)`,
      )
      .all(taskId, since, until, taskId, since, until, taskId, since, until) as Array<{
      qqId: string;
    }>;
    return rows.map((row) => String(row.qqId));
  }
  /** Pending matching submissions suppress accusations while the recognition queue catches up. */
  public unresolvedReflection(task: OpsTask, qqId: string, since: number, until: number): boolean {
    this.scope(task.groupId);
    if (
      this.db
        .prepare(
          "SELECT 1 FROM ops_collection_decisions d JOIN ops_events e ON e.seq=d.event_seq WHERE d.group_id=? AND e.user_id=? AND d.status='review' AND e.state IN ('pending','failed','review') AND e.sent_at>=? AND e.sent_at<=? AND (d.task_id=? OR (d.task_id IS NULL AND instr(d.evidence_json,?)>0))",
        )
        .get(
          task.groupId,
          qqId,
          new Date(since).toISOString(),
          new Date(until).toISOString(),
          task.id,
          task.id,
        )
    )
      return true;
    return this.db
      .prepare(
        "SELECT text FROM ops_events WHERE group_id=? AND user_id=? AND state IN ('pending','failed','review') AND sent_at>=? AND sent_at<=?",
      )
      .all(task.groupId, qqId, new Date(since).toISOString(), new Date(until).toISOString())
      .some((r) => {
        const heading = dailyHeading(String(r.text));
        const scene = heading && assessmentHeadingScene(heading);
        const assessment = this.assessmentTaskContext(task.id);
        return (
          Boolean(heading) &&
          (!assessment || !scene || scene === assessment.scene) &&
          !dailyTaskConflict(String(r.text), task)
        );
      });
  }
  public submit(
    event: OpsEvent,
    taskId: string,
    evidence?: {
      quote: string;
      confidence: number;
      sourceMessageIds?: string[];
      manualActor?: string;
      semanticTopicEvidence?: string;
    },
  ): void {
    const task = this.task(taskId);
    if (!task || task.groupId !== event.groupId || task.kind === 'chain')
      throw new Error('任务范围不符');
    const conflict = dailyTaskConflict(event.text, task);
    if (
      conflict &&
      !evidence?.manualActor &&
      !(
        conflict.startsWith('日精进主题不符') &&
        evidence?.semanticTopicEvidence &&
        task.instruction.includes(evidence.semanticTopicEvidence)
      )
    )
      throw new DailyReviewError(conflict);
    if (
      !evidence?.manualActor &&
      this.assessmentTaskContext(task.id) &&
      !this.assessmentTaskAccepts(
        task,
        event.sentAt,
        assessmentHeadingScene(dailyHeading(event.text) ?? ''),
      )
    )
      throw new DailyReviewError('考核日精进的日期或类别与全班任务不符');
    if (!this.students(event.groupId).some((s) => s.qqId === event.userId && s.active)) return;
    this.db
      .prepare(
        `INSERT INTO ops_submissions VALUES (?,?,?,?,?,?) ON CONFLICT(task_id,qq_id) DO UPDATE SET text=excluded.text,event_seq=excluded.event_seq,source_id=excluded.source_id,submitted_at=excluded.submitted_at WHERE excluded.submitted_at>ops_submissions.submitted_at OR (excluded.submitted_at=ops_submissions.submitted_at AND excluded.event_seq>ops_submissions.event_seq)`,
      )
      .run(taskId, event.userId, event.text, event.seq, event.messageId, event.sentAt);
    this.db
      .prepare(
        `INSERT INTO ops_submission_first(task_id,qq_id,first_submitted_at) VALUES (?,?,?)
         ON CONFLICT(task_id,qq_id) DO UPDATE SET first_submitted_at=MIN(first_submitted_at,excluded.first_submitted_at)`,
      )
      .run(taskId, event.userId, event.sentAt);
    this.db
      .prepare('INSERT OR IGNORE INTO ops_sources VALUES (?,?,?)')
      .run(event.groupId, event.messageId, taskId);
    for (const messageId of evidence?.sourceMessageIds ?? []) {
      const original = this.collectionEvent(event.groupId, messageId);
      if (original?.userId === event.userId) {
        this.db
          .prepare('INSERT OR IGNORE INTO ops_sources VALUES (?,?,?)')
          .run(event.groupId, messageId, taskId);
        this.finish(original.seq);
        this.recordCollection(original, {
          taskId,
          kind: 'daily',
          status: 'accepted',
          action: 'submit',
          reason: '同一作者的分段已合并收集',
          evidence: { combinedSource: event.messageId },
        });
      }
    }
    if (evidence)
      this.setOperationalState(
        'reflection-evidence:' + event.groupId + ':' + event.messageId + ':' + taskId,
        JSON.stringify({
          ...evidence,
          sourceMessageId: event.messageId,
          taskId,
          at: new Date().toISOString(),
        }),
      );
  }
  public chainSize(taskId: string): number {
    if (!this.task(taskId)) return 0;
    const row = this.db.prepare('SELECT qq_ids FROM ops_chains WHERE task_id=?').get(taskId);
    return row ? (JSON.parse(String(row.qq_ids)) as string[]).length : 0;
  }
  public chain(
    event: OpsEvent,
    taskId: string,
    qqIds: string[],
    unknown: string[] = [],
    change?: { operation: ChainOperation; manualActor?: string; inTransaction?: boolean },
  ): void {
    const task = this.task(taskId);
    if (!task || task.kind !== 'chain' || task.groupId !== event.groupId)
      throw new Error('接龙范围不符');
    const valid = new Set(this.students(event.groupId).map((s) => s.qqId));
    if (qqIds.some((id) => !valid.has(id))) throw new Error('接龙含未匹配学员');
    const old = this.db
      .prepare('SELECT qq_ids,submitted_at,event_seq FROM ops_chains WHERE task_id=?')
      .get(taskId);
    const previous: string[] = old ? (JSON.parse(String(old.qq_ids)) as string[]) : [];
    const operation = change?.operation ?? 'snapshot';
    const next =
      operation === 'add'
        ? [...new Set([...previous, ...qqIds])]
        : operation === 'remove'
          ? previous.filter((id) => !qqIds.includes(id))
          : qqIds;
    const timestamp = change?.manualActor ? new Date().toISOString() : event.sentAt;
    if (!change?.inTransaction) this.db.exec('BEGIN IMMEDIATE');
    try {
      if (qqIds.length || !unknown.length) {
        this.db
          .prepare(
            `INSERT INTO ops_chains VALUES (?,?,?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET qq_ids=excluded.qq_ids,text=excluded.text,event_seq=excluded.event_seq,source_id=excluded.source_id,submitted_at=excluded.submitted_at WHERE excluded.submitted_at>ops_chains.submitted_at OR (excluded.submitted_at=ops_chains.submitted_at AND excluded.event_seq>=ops_chains.event_seq)`,
          )
          .run(
            taskId,
            JSON.stringify([...new Set(next)]),
            event.text,
            event.seq,
            event.messageId,
            timestamp,
          );
      }
      this.db
        .prepare('INSERT OR IGNORE INTO ops_sources VALUES (?,?,?)')
        .run(event.groupId, event.messageId, taskId);
      const newer = this.db
        .prepare(
          `SELECT 1 FROM ops_sources s JOIN ops_events e ON e.group_id=s.group_id AND e.message_id=s.message_id
         WHERE s.group_id=? AND s.task_id=? AND (e.sent_at>? OR (e.sent_at=? AND e.seq>?)) LIMIT 1`,
        )
        .get(event.groupId, taskId, event.sentAt, event.sentAt, event.seq);
      if (unknown.length && !newer)
        this.markReview(
          event.seq,
          `接龙名单待核对：${unknown.length}行未匹配；${qqIds.length ? '已计入能确认的姓名' : '这份接龙没有可确认的姓名，未覆盖已有名单'}。未匹配内容：${unknown.join('；')}`,
        );
      else this.finish(event.seq);
      // A new full copy supersedes review notes on earlier copies of this task only.
      if (!newer && operation === 'snapshot')
        this.db
          .prepare(
            `UPDATE ops_events SET state='processed',error=NULL
         WHERE group_id=? AND state='review' AND error LIKE '接龙名单待核对：%'
           AND (sent_at<? OR (sent_at=? AND seq<?))
           AND message_id IN (SELECT message_id FROM ops_sources WHERE group_id=? AND task_id=?)`,
          )
          .run(event.groupId, event.sentAt, event.sentAt, event.seq, event.groupId, taskId);
      if (!change?.inTransaction) this.db.exec('COMMIT');
    } catch (error) {
      if (!change?.inTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }
  public setTaskStatus(id: string, status: 'active' | 'closed'): void {
    const task = this.task(id);
    if (!task) throw new Error('任务不存在');
    this.assertClosureWritable(task.groupId);
    this.db.prepare('UPDATE ops_tasks SET status=? WHERE id=?').run(status, id);
    if (status === 'active') this.db.prepare('DELETE FROM ops_task_expiry WHERE task_id=?').run(id);
  }
  public summary(taskId: string): OpsSummary {
    const task = this.task(taskId);
    if (!task) throw new Error('任务不存在');
    taskId = task.id;
    const lifecycle = this.taskLifecycle(task.id);
    const submissions = this.db
      .prepare('SELECT qq_id,text,source_id,submitted_at FROM ops_submissions WHERE task_id=?')
      .all(taskId);
    const chain = this.db
      .prepare('SELECT qq_ids,text,source_id,submitted_at FROM ops_chains WHERE task_id=?')
      .get(taskId);
    // 每条被归入该任务的来源消息都在 ops_sources 里，取最早的一条就是
    // “首次被记为提交”的时间。submissions 表里的 submitted_at 会被后来的
    // 提交覆盖，不能用来判断“统计截止前是否已经交过”。
    const firstSubmissions = new Map<string, string>(
      this.db
        .prepare(
          `SELECT e.user_id AS qq_id, MIN(e.sent_at) AS first_at
             FROM ops_sources s JOIN ops_events e ON e.group_id=s.group_id AND e.message_id=s.message_id
            WHERE s.group_id=? AND s.task_id=?
            GROUP BY e.user_id`,
        )
        .all(task.groupId, task.id)
        .map((r) => [String(r.qq_id), String(r.first_at ?? '')]),
    );
    const chainIds = new Set<string>(chain ? (JSON.parse(String(chain.qq_ids)) as string[]) : []);
    const explanations = new Map(
      this.db
        .prepare(
          'SELECT e.message_id,d.reason FROM ops_collection_decisions d JOIN ops_events e ON e.seq=d.event_seq WHERE d.group_id=? AND d.task_id=?',
        )
        .all(task.groupId, task.id)
        .map((r) => [String(r.message_id), String(r.reason)]),
    );
    const pending = new Set(
      this.db
        .prepare(
          "SELECT e.user_id FROM ops_collection_decisions d JOIN ops_events e ON e.seq=d.event_seq WHERE d.group_id=? AND d.status='review' AND e.state IN ('pending','review','failed') AND (d.task_id=? OR (d.task_id IS NULL AND instr(d.evidence_json,?)>0))",
        )
        .all(task.groupId, task.id, task.id)
        .map((r) => String(r.user_id)),
    );
    const rows = filterRoster(this.students(task.groupId), this.hiddenNames(task.groupId)).map(
      (s) => {
        const r = submissions.find((r) => r.qq_id === s.qqId);
        const completed = Boolean(s.active && (task.kind === 'chain' ? chainIds.has(s.qqId) : r));
        const firstAt = firstSubmissions.get(s.qqId) || (r ? String(r.submitted_at) : undefined);
        const source = task.kind === 'chain' ? chain : r;
        return {
          ...s,
          completed,
          late: Boolean(r && lifecycle && firstAt && Date.parse(firstAt) >= lifecycle.dueAt),
          collectionStatus: completed
            ? ('received' as const)
            : pending.has(s.qqId)
              ? ('review' as const)
              : ('unrecorded' as const),
          collectionReason: source ? explanations.get(String(source.source_id)) : undefined,
          content: completed ? String(source?.text ?? '') : '',
          submittedAt: completed ? String(source?.submitted_at ?? '') : undefined,
          firstSubmittedAt: completed
            ? firstSubmissions.get(s.qqId) || String(source?.submitted_at ?? '')
            : undefined,
          sourceId: completed ? String(source?.source_id ?? '') : undefined,
        };
      },
    );
    return {
      task,
      rows,
      active: rows.filter((r) => r.active).length,
      completed: rows.filter((r) => r.completed).length,
      missing: rows
        .filter((r) => r.active && !r.completed && r.collectionStatus !== 'review')
        .map((r) => r.name),
      review: rows.filter((r) => r.active && r.collectionStatus === 'review').map((r) => r.name),
      dueAt: lifecycle?.deadlineUnknown ? undefined : lifecycle?.dueAt,
      closedAt: lifecycle?.closedAt,
    };
  }
  public exportDaily(groupId: string, taskId?: string): string {
    this.scope(groupId);
    const tasks = taskId
      ? [this.task(taskId)].filter((t): t is OpsTask =>
          Boolean(t && t.groupId === groupId && t.kind === 'daily'),
        )
      : this.db
          .prepare(
            "SELECT id FROM ops_tasks WHERE group_id=? AND kind='daily' AND id NOT IN (SELECT old_id FROM ops_task_merges) ORDER BY day,updated_at",
          )
          .all(groupId)
          .map((r) => this.task(String(r.id))!);
    const header = [
      `${this.config.groups.find((g) => g.id === groupId)!.name}｜日精进纯文本汇总`,
      `导出时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`,
      '同一学生同一任务仅导出最后一次有效内容。',
      `统计起点：${this.enabledAt(groupId)}（此前历史未补录）。待处理${this.queueInfo(groupId).pending}条，待核对${this.queueInfo(groupId).failed}条；非零时结果可能不完整。`,
      '',
    ];
    if (!tasks.length)
      header.push(
        '尚未识别到日精进任务。花名册：',
        ...this.students(groupId).map(
          (s) => `${s.name}：${s.active ? '0（尚无任务，不代表未提交）' : '0（停用）'}`,
        ),
      );
    for (const task of tasks) {
      header.push(`\n========== ${task.day}｜${task.title} ==========`);
      for (const row of this.summary(task.id).rows)
        header.push(
          `\n【${row.name}】${!row.active ? '0（停用）' : row.completed ? '已提交' : '0（未记录到有效提交）'}`,
          row.submittedAt ? `提交时间：${row.submittedAt}` : '',
          row.content || '',
        );
    }
    return header.join('\n');
  }
  public claimAlert(key: string, now = Date.now()): boolean {
    const last = this.db.prepare('SELECT last_at FROM ops_alerts WHERE key=?').get(key);
    if (last && now - Number(last.last_at) < 900000) return false;
    this.db
      .prepare(
        'INSERT INTO ops_alerts VALUES (?,?) ON CONFLICT(key) DO UPDATE SET last_at=excluded.last_at',
      )
      .run(key, now);
    return true;
  }
}
