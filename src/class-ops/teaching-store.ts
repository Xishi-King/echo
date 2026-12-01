import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { ReflectionJob } from './reflection-policy.js';

const groupReminderGapMs = 10 * 60_000;

export class TeachingStore {
  private readonly db: DatabaseSync;
  public constructor(file: string) {
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(
      `PRAGMA journal_mode=WAL;PRAGMA busy_timeout=5000;CREATE TABLE IF NOT EXISTS teaching_dispatch(key TEXT PRIMARY KEY,kind TEXT NOT NULL,state TEXT NOT NULL,created_at TEXT NOT NULL,finished_at TEXT,summary TEXT NOT NULL,artifact TEXT);CREATE TABLE IF NOT EXISTS teaching_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);`,
    );
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS reflection_jobs(key TEXT PRIMARY KEY,payload TEXT NOT NULL);',
    );
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS teaching_receipts(key TEXT PRIMARY KEY,outbound_id TEXT NOT NULL);',
    );
    const dispatchColumns = this.db.prepare('PRAGMA table_info(teaching_dispatch)').all();
    if (!dispatchColumns.some((column) => String(column.name) === 'error'))
      this.db.exec('ALTER TABLE teaching_dispatch ADD COLUMN error TEXT');
  }
  public close(): void {
    this.db.close();
  }
  public clearGraduatedClass(): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const table of [
        'teaching_dispatch',
        'teaching_receipts',
        'reflection_jobs',
        'teaching_meta',
      ])
        this.db.exec('DELETE FROM ' + table);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  /** Read-only snapshot of the local teaching mirror before a class is closed. */
  public exportData(): Record<string, unknown[]> {
    return {
      dispatch: this.db.prepare('SELECT * FROM teaching_dispatch').all(),
      reflections: this.db.prepare('SELECT * FROM reflection_jobs').all(),
      receipts: this.db.prepare('SELECT * FROM teaching_receipts').all(),
      meta: this.db.prepare('SELECT * FROM teaching_meta').all(),
    };
  }
  public has(key: string): boolean {
    return Boolean(this.db.prepare('SELECT key FROM teaching_dispatch WHERE key=?').get(key));
  }
  public saveReflection(job: ReflectionJob): void {
    this.db
      .prepare(
        'INSERT INTO reflection_jobs VALUES (?,?) ON CONFLICT(key) DO UPDATE SET payload=excluded.payload',
      )
      .run(job.key, JSON.stringify(job));
  }
  public reflections(): ReflectionJob[] {
    return this.db
      .prepare('SELECT payload FROM reflection_jobs')
      .all()
      .map((r) => JSON.parse(String(r.payload)) as ReflectionJob);
  }
  public dispatchState(key: string): string | undefined {
    const row = this.db.prepare('SELECT state FROM teaching_dispatch WHERE key=?').get(key);
    return row ? String(row.state) : undefined;
  }
  public dispatchFinishedAt(key: string): number | undefined {
    const row = this.db.prepare('SELECT finished_at FROM teaching_dispatch WHERE key=?').get(key);
    const value = Date.parse(String(row?.finished_at ?? ''));
    return Number.isFinite(value) ? value : undefined;
  }
  public removeCourseReflection(groupId: string, taskId: string): void {
    this.db
      .prepare('DELETE FROM reflection_jobs WHERE key=?')
      .run(`reflection:course:${groupId}:${taskId}`);
  }
  public claim(key: string, kind: string, summary: string): boolean {
    return (
      Number(
        this.db
          .prepare(
            `INSERT OR IGNORE INTO teaching_dispatch(key,kind,state,created_at,summary) VALUES (?,?,'sending',?,?)`,
          )
          .run(key, kind, new Date().toISOString(), summary).changes,
      ) > 0
    );
  }
  public finish(
    key: string,
    state: 'sent' | 'uncertain' | 'failed' | 'skipped',
    artifact?: string,
    now = Date.now(),
    error?: string,
  ): void {
    this.db
      .prepare('UPDATE teaching_dispatch SET state=?,finished_at=?,artifact=?,error=? WHERE key=?')
      .run(state, new Date(now).toISOString(), artifact ?? null, error ?? null, key);
  }
  public set(key: string, value: unknown): void {
    this.db
      .prepare(
        'INSERT INTO teaching_meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      )
      .run(key, JSON.stringify(value));
  }
  public get(key: string): unknown {
    const r = this.db.prepare('SELECT value FROM teaching_meta WHERE key=?').get(key);
    return r ? JSON.parse(String(r.value)) : undefined;
  }
  // TeachingAutomation owns one store per authorized group.
  public lastGroupReminderAt(): number {
    const value = this.get('lastGroupReminderAt');
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  }
  public markGroupReminder(at = Date.now()): void {
    if (Number.isFinite(at) && at > this.lastGroupReminderAt()) this.set('lastGroupReminderAt', at);
  }
  public groupReminderGapOk(now: number, gapMs = groupReminderGapMs): boolean {
    const last = this.lastGroupReminderAt();
    return last === 0 || now - last >= gapMs;
  }
  public canSendGroupReflection(now: number, expiry: number): boolean {
    if (now >= expiry) return false;
    // Near the end of the original window, do not defer a due reminder.
    return this.groupReminderGapOk(now) || now + groupReminderGapMs >= expiry;
  }
  public recent(): unknown[] {
    return this.db
      .prepare(
        'SELECT d.kind,d.state,d.created_at AS createdAt,d.summary,d.artifact,d.error,r.outbound_id AS outboundId FROM teaching_dispatch d LEFT JOIN teaching_receipts r ON r.key=d.key ORDER BY d.created_at DESC LIMIT 30',
      )
      .all();
  }
  public recordReceipt(key: string, outboundId: string): void {
    if (/^-?[1-9]\d*$/u.test(outboundId))
      this.db
        .prepare('INSERT OR IGNORE INTO teaching_receipts(key,outbound_id) VALUES (?,?)')
        .run(key, outboundId);
  }
  public confirmedFinalReport(
    groupId: string,
    day: string,
  ): { artifact: string; finishedAt: string } | undefined {
    const row = this.db
      .prepare(
        "SELECT artifact,finished_at AS finishedAt FROM teaching_dispatch WHERE key=? AND kind='app' AND state='sent'",
      )
      .get(`app:${groupId}:${day}:00:01`);
    if (typeof row?.artifact === 'string' && typeof row.finishedAt === 'string')
      return { artifact: row.artifact, finishedAt: row.finishedAt };
  }
  public alertDue(now: number): boolean {
    const last = Number(this.get('lastAlert') ?? 0);
    if (now - last < 900000) return false;
    this.set('lastAlert', now);
    return true;
  }
}
