import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { ClassOpsStore } from '../src/class-ops/store.js';
import { classOpsConfigSchema } from '../src/class-ops/config.js';
import { applyRetiredCleanup, planRetiredCleanup } from '../src/class-ops/retired-cleanup.js';

const parent = 'D:/OpenAI下载/1.中间文件/Echo_rc11/Codex/fixtures';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    const rel = path.relative(path.resolve(parent), path.resolve(dir));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw Error('Unsafe fixture cleanup');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
function seed() {
  fs.mkdirSync(parent, { recursive: true });
  const dir = fs.mkdtempSync(path.join(parent, 'cleanup-'));
  dirs.push(dir);
  const file = path.join(dir, 'synthetic.db');
  const config = classOpsConfigSchema.parse({
    enabled: true,
    ownerQq: '800',
    groups: [],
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
      'retired-a',
      '100',
      'chain',
      '虚构旧接龙A',
      '2026-11-28',
      '合成专用原文',
      '',
      '9000001',
      'active',
      '2026-11-28T00:00:00Z',
    );
    task.run(
      'retired-b',
      '100',
      'reply',
      '虚构旧口号B',
      '2026-11-28',
      '合成共用原文',
      '',
      '9000002',
      'active',
      '2026-11-28T00:00:00Z',
    );
    task.run(
      'daily-a',
      '100',
      'daily',
      '必须保留的日精进',
      '2026-11-28',
      '合成共用原文',
      '',
      '9000002',
      'active',
      '2026-11-28T00:00:00Z',
    );
    const event = db.prepare(
      'INSERT INTO ops_events(seq,group_id,message_id,user_id,text,at_all,sent_at,state) VALUES (?,?,?,?,?,?,?,?)',
    );
    event.run(10, '100', '9000001', '900', '合成接龙原文', 0, '2026-11-28T00:00:00Z', 'processed');
    event.run(20, '100', '9000002', '900', '合成共用原文', 0, '2026-11-28T00:00:00Z', 'processed');
    event.run(
      30,
      '200',
      '9000001',
      '901',
      '另一个班的普通原文',
      0,
      '2026-11-28T00:00:00Z',
      'review',
    );
    const source = db.prepare('INSERT INTO ops_sources VALUES (?,?,?)');
    source.run('100', '9000001', 'retired-a');
    source.run('100', '9000002', 'retired-b');
    source.run('100', '9000002', 'daily-a');
    db.prepare('INSERT INTO ops_collection_decisions VALUES (?,?,?,?,?,?,?,?,?)').run(
      10,
      '100',
      'retired-a',
      'chain',
      'applied',
      'record',
      '合成依据',
      '{}',
      '2026-11-28T00:00:00Z',
    );
    const review = db.prepare(
      'INSERT INTO ops_review_cases(id,group_id,message_id,author_id,task_id,candidate_ids,reason,state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    );
    review.run(
      'retired-review',
      '100',
      '9000001',
      '900',
      'retired-a',
      '["retired-a"]',
      '合成待核对',
      'open',
      '2026-11-28',
      '2026-11-28',
    );
    review.run(
      'shared-daily-review',
      '100',
      '9000002',
      '900',
      'daily-a',
      '["daily-a"]',
      '合成共用待核对',
      'open',
      '2026-11-28',
      '2026-11-28',
    );
    review.run(
      'other-class-review',
      '200',
      '9000001',
      '901',
      null,
      '[]',
      '另一个班的待核对',
      'open',
      '2026-11-28',
      '2026-11-28',
    );
    db.prepare('INSERT INTO ops_meta(key,value) VALUES (?,?)').run(
      'reflection-context:retired-a',
      '{}',
    );
  } finally {
    db.close();
  }
  return file;
}

describe('rc11 independent exact cleanup acceptance', () => {
  it('cleans a message shared only by two retired tasks rather than mistaking it for daily sharing', () => {
    const file = seed();
    const db = new DatabaseSync(file);
    db.prepare('INSERT INTO ops_sources VALUES (?,?,?)').run('100', '9000001', 'retired-b');
    db.close();
    const plan = planRetiredCleanup(file);
    expect(plan.protected.sharedSources.some((s) => s.messageId === '9000001')).toBe(false);
    expect(() => applyRetiredCleanup(file, plan)).not.toThrow();
    const after = new DatabaseSync(file, { readOnly: true });
    try {
      expect(after.prepare('SELECT seq FROM ops_events ORDER BY seq').all()).toEqual([
        { seq: 20 },
        { seq: 30 },
      ]);
      expect(after.prepare('SELECT task_id FROM ops_sources').all()).toEqual([
        { task_id: 'daily-a' },
      ]);
    } finally {
      after.close();
    }
  });

  it('rejects a stale plan when an original message becomes shared with daily before execution', () => {
    const file = seed();
    const plan = planRetiredCleanup(file);
    const db = new DatabaseSync(file);
    db.prepare('INSERT INTO ops_sources VALUES (?,?,?)').run('100', '9000001', 'daily-a');
    db.close();
    expect(() => applyRetiredCleanup(file, plan)).toThrow();
    const after = new DatabaseSync(file, { readOnly: true });
    try {
      expect(after.prepare('SELECT COUNT(*) AS n FROM ops_tasks').get()?.n).toBe(3);
      expect(after.prepare('SELECT text FROM ops_events WHERE seq=10').get()?.text).toBe(
        '合成接龙原文',
      );
      expect(after.prepare('SELECT COUNT(*) AS n FROM ops_sources').get()?.n).toBe(4);
    } finally {
      after.close();
    }
  });

  it('rejects a plan tampered to include a daily task rather than deleting the unapproved object', () => {
    const file = seed();
    const plan = structuredClone(planRetiredCleanup(file));
    plan.deletions.tasks.push('daily-a');
    expect(() => applyRetiredCleanup(file, plan)).toThrow();
    const after = new DatabaseSync(file, { readOnly: true });
    try {
      expect(after.prepare('SELECT COUNT(*) AS n FROM ops_tasks').get()?.n).toBe(3);
    } finally {
      after.close();
    }
  });

  it('applies once, is idempotent, and preserves daily records and another class', () => {
    const file = seed();
    const plan = planRetiredCleanup(file);
    applyRetiredCleanup(file, plan);
    expect(applyRetiredCleanup(file, plan).alreadyApplied).toBe(true);
    const after = new DatabaseSync(file, { readOnly: true });
    try {
      expect(after.prepare('SELECT id FROM ops_tasks ORDER BY id').all()).toEqual([
        { id: 'daily-a' },
      ]);
      expect(after.prepare('SELECT seq FROM ops_events ORDER BY seq').all()).toEqual([
        { seq: 20 },
        { seq: 30 },
      ]);
      expect(after.prepare('SELECT id FROM ops_review_cases ORDER BY id').all()).toEqual([
        { id: 'other-class-review' },
        { id: 'shared-daily-review' },
      ]);
      expect(
        after.prepare("SELECT COUNT(*) AS n FROM ops_sources WHERE task_id!='daily-a'").get()?.n,
      ).toBe(0);
      expect(after.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
      expect(after.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      after.close();
    }
  });

  it('identifies event primary keys, never mistakes QQ message IDs for event_seq', () => {
    const file = seed();
    const before = fs.readFileSync(file);
    const plan = planRetiredCleanup(file);
    expect(plan.deletions.events).toEqual([10]);
    expect(plan.protected.sharedEvents).toContain(20);
    expect(fs.readFileSync(file)).toEqual(before);
  });

  it('removes retired source links while keeping the original shared daily message', () => {
    const plan = planRetiredCleanup(seed());
    expect(plan.deletions.sources).toEqual(
      expect.arrayContaining([
        { groupId: '100', messageId: '9000001', taskId: 'retired-a' },
        { groupId: '100', messageId: '9000002', taskId: 'retired-b' },
      ]),
    );
    expect(plan.deletions.sources).not.toContainEqual({
      groupId: '100',
      messageId: '9000002',
      taskId: 'daily-a',
    });
    expect(plan.deletions.events).not.toContain(20);
  });

  it('keeps daily-shared and other-class reviews, including equal message IDs across groups', () => {
    const plan = planRetiredCleanup(seed());
    expect(plan.deletions.reviewCases).toContain('retired-review');
    expect(plan.deletions.reviewCases).not.toContain('shared-daily-review');
    expect(plan.deletions.reviewCases).not.toContain('other-class-review');
  });

  it('includes the exact retired decision event_seq', () => {
    const plan = planRetiredCleanup(seed());
    expect(plan.deletions.decisions).toContain(10);
  });

  it('counts only actually existing metadata objects and leaves enrollment metadata alone', () => {
    const plan = planRetiredCleanup(seed());
    expect(plan.deletions.metaKeys).toEqual(['reflection-context:retired-a']);
    expect(plan.counts.metaKeys).toBe(1);
  });

  it('deletes a retired decision even when its original message is shared with daily', () => {
    const file = seed();
    const db = new DatabaseSync(file);
    db.prepare('INSERT INTO ops_collection_decisions VALUES (?,?,?,?,?,?,?,?,?)').run(
      20,
      '100',
      'retired-b',
      'reply',
      'applied',
      'record',
      '合成旧口号归属',
      '{}',
      '2026-11-28T00:00:00Z',
    );
    db.close();
    const plan = planRetiredCleanup(file);
    expect(plan.deletions.decisions).toContain(20);
    applyRetiredCleanup(file, plan);
    const after = new DatabaseSync(file, { readOnly: true });
    try {
      expect(
        after.prepare('SELECT * FROM ops_collection_decisions WHERE event_seq=20').get(),
      ).toBeUndefined();
      expect(after.prepare('SELECT seq FROM ops_events WHERE seq=20').get()).toMatchObject({
        seq: 20,
      });
      expect(
        after.prepare('SELECT task_id FROM ops_sources WHERE message_id=?').all('9000002'),
      ).toEqual([{ task_id: 'daily-a' }]);
    } finally {
      after.close();
    }
  });

  it('rejects an unrelated event added to the deletion list instead of trusting opaque ids', () => {
    const file = seed();
    const plan = planRetiredCleanup(file);
    plan.deletions.events.push(30);
    expect(() => applyRetiredCleanup(file, plan)).toThrow();
    const after = new DatabaseSync(file, { readOnly: true });
    try {
      expect(after.prepare('SELECT seq FROM ops_events WHERE seq=30').get()).toMatchObject({
        seq: 30,
      });
    } finally {
      after.close();
    }
  });
});
