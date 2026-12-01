import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { ClassOpsStore } from '../src/class-ops/store.js';
import { classOpsConfigSchema } from '../src/class-ops/config.js';
import {
  applyLegacyLifecycleMigration,
  planLegacyLifecycleMigration,
} from '../src/class-ops/legacy-lifecycle-migration.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function seed() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'echo-legacy-migration-'));
  dirs.push(dir);
  const file = path.join(dir, 'synthetic.db');
  const config = classOpsConfigSchema.parse({
    enabled: true,
    ownerQq: '800',
    groups: [
      {
        id: '100',
        name: '虚构班',
        classCode: 'M1-9901',
        staff: [{ qqId: '900', name: '虚构老师', role: '教师' }],
        roster: [],
      },
    ],
    integrations: {
      appPractice: { enabled: false, times: [], timezone: 'Asia/Shanghai', reason: 'isolated' },
      assessmentReminders: { enabled: false, leadMinutes: 5, reason: 'isolated' },
    },
  });
  new ClassOpsStore(file, config).close();
  const db = new DatabaseSync(file);
  try {
    const task = db.prepare('INSERT INTO ops_tasks VALUES (?,?,?,?,?,?,?,?,?,?)');
    task.run(
      'legacy-stale',
      '100',
      'daily',
      '旧模板已过期',
      '2026-11-18',
      '旧原文',
      '',
      '8001',
      'active',
      '2026-11-18T00:00:00Z',
    );
    task.run(
      'legacy-future',
      '100',
      'daily',
      '旧模板仍活跃',
      '2026-11-29',
      '旧原文',
      '',
      '8002',
      'active',
      '2026-11-29T00:00:00Z',
    );
    task.run(
      'legacy-unknown',
      '100',
      'daily',
      '没有可核验来源',
      '2026-11-10',
      '旧原文',
      '',
      '8003',
      'active',
      '2026-11-10T00:00:00Z',
    );
    task.run(
      'legacy-closed',
      '100',
      'daily',
      '旧关闭任务',
      '2026-11-01',
      '旧原文',
      '',
      '8004',
      'closed',
      '2026-11-01T00:00:00Z',
    );
    task.run(
      'legacy-assessment',
      '100',
      'daily',
      '旧考核任务',
      '2026-11-15',
      '旧原文',
      '',
      '8005',
      'active',
      '2026-11-15T00:00:00Z',
    );
    task.run(
      'legacy-assessment-no-slot',
      '100',
      'daily',
      '只有考核周end的旧任务',
      '2026-11-15',
      '旧原文',
      '',
      '8006',
      'active',
      '2026-11-15T00:00:00Z',
    );
    const event = db.prepare(
      'INSERT INTO ops_events(seq,group_id,message_id,user_id,text,at_all,sent_at,state) VALUES (?,?,?,?,?,?,?,?)',
    );
    event.run(1, '100', '9001', '900', '旧模板一', 0, '2026-11-18T10:00:00+08:00', 'processed');
    event.run(2, '100', '9002', '900', '旧模板二', 0, '2026-11-29T10:00:00+08:00', 'processed');
    event.run(3, '100', '9003', '900', '旧模板四', 0, '2026-11-01T10:00:00+08:00', 'processed');
    const source = db.prepare('INSERT INTO ops_sources VALUES (?,?,?)');
    source.run('100', '9001', 'legacy-stale');
    source.run('100', '9002', 'legacy-future');
    source.run('100', '9003', 'legacy-closed');
    db.prepare('INSERT INTO ops_meta(key,value) VALUES (?,?)').run(
      'assessment-task:legacy-assessment',
      JSON.stringify({ start: '2026-11-15', end: '2026-11-15', lastSlot: '2026-11-15' }),
    );
    db.prepare('INSERT INTO ops_meta(key,value) VALUES (?,?)').run(
      'assessment-task:legacy-assessment-no-slot',
      JSON.stringify({ start: '2026-11-15', end: '2026-11-15' }),
    );
  } finally {
    db.close();
  }
  return { file, config };
}

describe('legacy lifecycle migration', () => {
  it('plans only verifiable sources and lists unknown without writes', () => {
    const { file, config } = seed();
    const before = fs.readFileSync(file);
    const plan = planLegacyLifecycleMigration(
      file,
      config,
      Date.parse('2026-11-30T12:00:00+08:00'),
    );
    expect(plan.counts.tasks).toBe(6);
    expect(plan.items.map((item) => item.taskId)).toEqual(
      expect.arrayContaining([
        'legacy-stale',
        'legacy-future',
        'legacy-closed',
        'legacy-assessment',
      ]),
    );
    expect(plan.items.find((item) => item.taskId === 'legacy-stale')?.action).toBe('archive');
    expect(plan.items.find((item) => item.taskId === 'legacy-future')?.action).toBe('backfill');
    expect(plan.items.find((item) => item.taskId === 'legacy-closed')?.action).toBe('archive');
    expect(plan.items.find((item) => item.taskId === 'legacy-assessment')?.anchorSource).toBe(
      'assessment',
    );
    expect(plan.items.find((item) => item.taskId === 'legacy-assessment-no-slot')).toBeUndefined();
    expect(plan.unknown.map((item) => item.taskId)).toEqual(
      expect.arrayContaining(['legacy-unknown', 'legacy-assessment-no-slot']),
    );
    expect(
      plan.unknown.find((item) => item.taskId === 'legacy-assessment-no-slot')?.reason,
    ).toContain('没有真实 last-slot');
    expect(plan.unknown.find((item) => item.taskId === 'legacy-assessment-no-slot')?.title).toBe(
      '只有考核周end的旧任务',
    );
    expect(fs.readFileSync(file)).toEqual(before);
  });

  it('applies once, archives stale, preserves manual closure and is idempotent', () => {
    const { file, config } = seed();
    const plan = planLegacyLifecycleMigration(
      file,
      config,
      Date.parse('2026-11-30T12:00:00+08:00'),
    );
    const first = applyLegacyLifecycleMigration(
      file,
      plan,
      Date.parse('2026-11-30T12:00:00+08:00'),
    );
    expect(first.backfilled).toBe(1);
    expect(first.archived).toBe(3);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = db
        .prepare(
          'SELECT task_id AS taskId,source,summary_state AS summaryState FROM ops_task_lifecycle ORDER BY task_id',
        )
        .all() as Array<{ taskId: string; source: string; summaryState?: string }>;
      expect(rows).toHaveLength(4);
      expect(rows.find((row) => row.taskId === 'legacy-future')?.source).toBe('legacy-migration');
      expect(rows.find((row) => row.taskId === 'legacy-future')?.summaryState).toBeNull();
      expect(rows.find((row) => row.taskId === 'legacy-stale')?.summaryState).toBe('suppressed');
      expect(rows.find((row) => row.taskId === 'legacy-unknown')).toBeUndefined();
      expect(rows.find((row) => row.taskId === 'legacy-assessment-no-slot')).toBeUndefined();
      expect(
        db.prepare('SELECT status FROM ops_tasks WHERE id=?').get('legacy-stale'),
      ).toMatchObject({ status: 'closed' });
    } finally {
      db.close();
    }
    const second = applyLegacyLifecycleMigration(file, plan);
    expect(second.alreadyApplied).toBe(true);
    expect(second.backfilled + second.archived).toBe(0);
  });

  it('refuses a plan for another database', () => {
    const { file, config } = seed();
    const plan = planLegacyLifecycleMigration(file, config);
    expect(() => applyLegacyLifecycleMigration(file + '.other', plan)).toThrow();
  });
});
