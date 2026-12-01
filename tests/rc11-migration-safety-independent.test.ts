import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { classOpsConfigSchema } from '../src/class-ops/config.js';
import { ClassOpsStore } from '../src/class-ops/store.js';
import { planLegacyLifecycleMigration } from '../src/class-ops/legacy-lifecycle-migration.js';

const base = 'D:/OpenAI下载/1.中间文件/Echo_rc11/Codex/fixtures';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    const rel = path.relative(path.resolve(base), path.resolve(dir));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw Error('UNSAFE_FIXTURE');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
function fixture(text: string, assessment = false) {
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'migration-'));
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
        staff: [{ qqId: '900', name: '虚构教师', role: '教师' }],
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
  db.prepare('INSERT INTO ops_tasks VALUES (?,?,?,?,?,?,?,?,?,?)').run(
    'legacy',
    '100',
    'daily',
    assessment ? '旧文本考核日精进' : '旧文本课日精进',
    '2026-11-25',
    text,
    '',
    'msg-1',
    'active',
    '2026-11-25T12:00:00Z',
  );
  db.prepare(
    'INSERT INTO ops_events(group_id,message_id,user_id,text,at_all,sent_at,state) VALUES (?,?,?,?,?,?,?)',
  ).run('100', 'msg-1', '900', text, 0, '2026-11-25T20:00:00+08:00', 'processed');
  db.prepare('INSERT INTO ops_sources VALUES (?,?,?)').run('100', 'msg-1', 'legacy');
  if (assessment)
    db.prepare('INSERT INTO ops_meta VALUES (?,?)').run(
      'assessment-task:legacy',
      JSON.stringify({ scene: 'text', start: '2026-11-25', end: '2026-12-05' }),
    );
  db.close();
  return { file, config };
}

describe('rc11 independent legacy migration safety', () => {
  it('does not replace an explicit teacher deadline with the three-day default', () => {
    const { file, config } = fixture('文本课日精进模板\n截止2026年12月5日');
    const plan = planLegacyLifecycleMigration(
      file,
      config,
      Date.parse('2026-11-30T03:00:00+08:00'),
    );
    const item = plan.items.find((value) => value.taskId === 'legacy');
    // Either honor the proven explicit date or leave it for review; never silently expire it.
    expect(item?.action).not.toBe('archive');
    if (item) expect(item.dueAt).toBe(Date.parse('2026-12-06T00:00:00+08:00'));
    else expect(plan.unknown.some((value) => value.taskId === 'legacy')).toBe(true);
  });

  it('does not fall back to a teacher notice date for an assessment missing real last-slot evidence', () => {
    const { file, config } = fixture('文本考核日精进模板', true);
    const plan = planLegacyLifecycleMigration(
      file,
      config,
      Date.parse('2026-11-30T03:00:00+08:00'),
    );
    expect(plan.items.some((value) => value.taskId === 'legacy')).toBe(false);
    expect(plan.unknown.some((value) => value.taskId === 'legacy')).toBe(true);
  });
});
