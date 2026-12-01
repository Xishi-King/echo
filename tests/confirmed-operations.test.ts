import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { makeFixture, fixedDay } from './helpers/operations-fixture.js';
import { ConfirmedOperations, type OperationPlan } from '../src/class-ops/confirmed-operations.js';
import { getThresholds, setThresholds, thresholdsFileFor } from '../src/class-ops/thresholds.js';

const fixtures: ReturnType<typeof makeFixture>[] = [];
const fixture = (options: Parameters<typeof makeFixture>[0] = {}) => {
  const f = makeFixture(options);
  fixtures.push(f);
  return f;
};
afterEach(() => {
  fixtures.splice(0).forEach((f) => f.store.close());
  vi.restoreAllMocks();
});
const deactivate = (): OperationPlan => ({
  groupId: '100',
  steps: [{ kind: 'set_active', studentNames: ['甲同学', '乙同学'], active: false }],
});
const thresholds = (): OperationPlan => ({
  groupId: '100',
  steps: [{ kind: 'set_thresholds', minutes: 70, recordings: 260, validRate: 80 }],
});
const combined = (): OperationPlan => ({
  groupId: '100',
  steps: [...deactivate().steps, { kind: 'report', day: fixedDay, format: 'image', status: 'all' }],
});

describe('isolated confirmed operations using real Echo business services', () => {
  it('A: confirms once, persists two status changes, preserves other class and historical events', async () => {
    const f = fixture();
    f.store.capture({
      groupId: '100',
      messageId: 'historical-1',
      userId: '4001',
      text: '虚构原始提交',
      atAll: false,
      sentAt: '2026-11-24T12:00:00.000Z',
    });
    const beforeOther = f.store.students('200');
    const draft = f.operations.prepare(deactivate(), '900', 'A');
    expect(f.store.students('100').every((s) => s.active)).toBe(true);
    await expect(f.operations.resume(draft.id, '900')).rejects.toThrow('确认');
    const result = await f.operations.confirm(draft.id, '900', '确认');
    expect(result.status).toBe('completed');
    expect(f.store.students('100').map((s) => s.active)).toEqual([0, 0, 1]);
    expect(f.store.students('200')).toEqual(beforeOther);
    const db = new DatabaseSync(f.store.file, { readOnly: true });
    expect(db.prepare('SELECT count(*) AS n FROM ops_events').get()!.n).toBe(1);
    db.close();
    const spy = vi.spyOn(f.store, 'setActive');
    expect((await f.operations.confirm(draft.id, '900', '确认')).status).toBe('completed');
    expect(spy).not.toHaveBeenCalled();
    expect(f.counters.qqCalls).toBe(0);
  });
  it('B: persists and reads back per-class thresholds without rewriting saved historical reports', async () => {
    const f = fixture();
    const historic = await f.capabilities.practice('100', fixedDay);
    const historicText = JSON.stringify(historic);
    const draft = f.operations.prepare(thresholds(), '900', 'B');
    expect(getThresholds(thresholdsFileFor(f.store.file), '100').validRate).toBe(75);
    expect((await f.operations.confirm(draft.id, '900', '确认')).status).toBe('completed');
    expect(getThresholds(thresholdsFileFor(f.store.file), '100').validRate).toBe(80);
    expect(
      (
        JSON.parse(fs.readFileSync(thresholdsFileFor(f.store.file), 'utf8')) as Record<
          string,
          { validRate: number }
        >
      )['100']!.validRate,
    ).toBe(80);
    expect(getThresholds(thresholdsFileFor(f.store.file), '200').validRate).toBe(75);
    expect(JSON.stringify(historic)).toBe(historicText);
    expect((await f.capabilities.practice('100', fixedDay)).thresholds.validRate).toBe(80);
  });
  it('C: renders a new real image and spreadsheet from the updated roster, never sends QQ', async () => {
    const f = fixture({ image: true });
    const draft = f.operations.prepare(combined(), '900', 'C');
    expect(f.counters.renders).toBe(0);
    const result = await f.operations.confirm(draft.id, '900', '确认');
    expect(result.status).toBe('completed');
    const output = result.results[1]!.output as {
      png: string;
      xlsx: string;
      report: { rows: Array<{ name: string }> };
    };
    expect(output.report.rows.map((r) => r.name)).toEqual(['丙同学']);
    expect(fs.readFileSync(output.png).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(fs.statSync(output.xlsx).size).toBeGreaterThan(100);
    expect(f.counters.qqCalls).toBe(0);
  });
  it('rejects ordinary students, unknown classes, other actors confirming and fake confirmation', async () => {
    const f = fixture();
    expect(() => f.operations.prepare(deactivate(), '4001', 'no')).toThrow('身份');
    expect(() => f.operations.prepare({ ...deactivate(), groupId: '999' }, '900', 'bad')).toThrow(
      '班级',
    );
    const d = f.operations.prepare(deactivate(), '900', 'valid');
    await expect(f.operations.confirm(d.id, '901', '确认')).rejects.toThrow('其他');
    await expect(f.operations.confirm(d.id, '900', '等一下先别改')).rejects.toThrow('确认');
  });
  it('permits verified cross-class collaboration with the same single business confirmation', async () => {
    const f = fixture();
    const d = f.operations.prepare({ ...deactivate(), groupId: '200' }, '900', 'cross');
    expect((await f.operations.confirm(d.id, '900', '确认')).status).toBe('completed');
    expect(f.store.students('100').every((s) => s.active)).toBe(true);
  });
  it('rejects unknown/duplicate names without touching any known student', () => {
    const f = fixture();
    expect(() =>
      f.operations.prepare(
        {
          groupId: '100',
          steps: [{ kind: 'set_active', studentNames: ['甲同学', '不存在'], active: false }],
        },
        '900',
        'missing',
      ),
    ).toThrow('不唯一');
    f.config.groups[0]!.roster.push({ name: '甲同学', qqId: '4999', active: true });
    // Insert a duplicate canonical name through the existing import method in this synthetic fixture.
    f.store.applyWebsiteRoster('100', [
      ...f.store.students('100'),
      { groupId: '100', name: '甲同学', qqId: '4999', displayName: '甲同学', active: 1 },
    ]);
    expect(() => f.operations.prepare(deactivate(), '900', 'duplicate')).toThrow('不唯一');
    expect(f.store.students('100').every((s) => s.active)).toBe(true);
  });
  it('cancels and expires drafts without applying any changes', async () => {
    let now = 100;
    const f = fixture({ overrides: { now: () => now } });
    const a = f.operations.prepare(deactivate(), '900', 'cancel');
    f.operations.cancel(a.id, '900');
    await expect(f.operations.confirm(a.id, '900', '确认')).rejects.toThrow('取消');
    const b = f.operations.prepare(thresholds(), '900', 'expire');
    now += 300001;
    await expect(f.operations.confirm(b.id, '900', '确认')).rejects.toThrow('过期');
  });
  it('invalidates confirmation when either roster or thresholds changed', async () => {
    const f = fixture();
    const a = f.operations.prepare(deactivate(), '900', 'drift');
    f.store.setActive('100', '4003', false);
    expect((await f.operations.confirm(a.id, '900', '确认')).status).toBe('failed');
    expect(f.store.students('100').find((s) => s.qqId === '4001')!.active).toBe(1);
    const b = f.operations.prepare(deactivate(), '900', 'threshold-drift');
    setThresholds(thresholdsFileFor(f.store.file), '100', {
      minutes: 80,
      recordings: 300,
      validRate: 85,
    });
    expect((await f.operations.confirm(b.id, '900', '确认')).status).toBe('failed');
  });
  it('reuses request IDs only for identical plans and denies malformed ranges/dates', () => {
    const f = fixture();
    const a = f.operations.prepare(deactivate(), '900', 'idempotent');
    expect(f.operations.prepare(deactivate(), '900', 'idempotent').id).toBe(a.id);
    expect(() => f.operations.prepare(thresholds(), '900', 'idempotent')).toThrow('已改变');
    expect(() =>
      f.operations.prepare(
        {
          groupId: '100',
          steps: [{ kind: 'report', day: '2026-02-30', format: 'text', status: 'all' }],
        },
        '900',
        'date',
      ),
    ).toThrow();
    expect(() =>
      f.operations.prepare(
        {
          groupId: '100',
          steps: [{ kind: 'set_thresholds', minutes: 70, recordings: 260, validRate: 101 }],
        },
        '900',
        'range',
      ),
    ).toThrow();
  });
  it('reads without confirmation but never runs an unconfirmed mutation', async () => {
    const f = fixture();
    const d = f.operations.prepare(
      {
        groupId: '100',
        steps: [{ kind: 'report', day: fixedDay, format: 'text', status: 'fail' }],
      },
      '900',
      'read',
    );
    const result = await f.operations.resume(d.id, '900');
    expect(result.status).toBe('completed');
    expect((result.results[0]!.output as { report: { rows: unknown[] } }).report.rows).toHaveLength(
      1,
    );
  });
  it('reopens SQLite after partial rendering failure and retries only unfinished work', async () => {
    const f = fixture({ image: true });
    const render = f.capabilities.render.bind(f.capabilities);
    f.capabilities.render = vi
      .fn()
      .mockRejectedValueOnce(Error('simulated render failure'))
      .mockImplementation(render);
    const d = f.operations.prepare(combined(), '900', 'resume');
    expect((await f.operations.confirm(d.id, '900', '确认')).status).toBe('partial');
    f.store.close();
    fixtures.splice(fixtures.indexOf(f), 1);
    const reopened = fixture({ image: true, directory: f.directory });
    const spy = vi.spyOn(reopened.store, 'setActive');
    expect((await reopened.operations.resume(d.id, '900')).status).toBe('completed');
    expect(spy).not.toHaveBeenCalled();
  });
  it('replaces an old pending confirmation when parameters change', async () => {
    const f = fixture();
    const first = f.operations.prepare(deactivate(), '900', 'first');
    const second = f.operations.prepare(thresholds(), '900', 'changed');
    await expect(f.operations.confirm(first.id, '900', '确认')).rejects.toThrow('取消');
    expect((await f.operations.confirm(second.id, '900', '确认')).status).toBe('completed');
    expect(f.store.students('100').every((s) => s.active)).toBe(true);
  });
  it('reconciles a committed mutation interrupted before journal completion', async () => {
    const f = fixture({
      overrides: {
        afterEffect: () => {
          throw Error('simulated crash gap');
        },
      },
    });
    const d = f.operations.prepare(deactivate(), '900', 'gap');
    expect((await f.operations.confirm(d.id, '900', '确认')).status).toBe('uncertain');
    const spy = vi.spyOn(f.store, 'setActive');
    const result = await new ConfirmedOperations(f.store, {
      ...f.capabilities,
      afterEffect: undefined,
    }).resume(d.id, '900');
    expect(result.status).toBe('completed');
    expect(result.results[0]!.recovered).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });
  it('serializes concurrent confirmations, producing only one mutation pass', async () => {
    const f = fixture();
    const d = f.operations.prepare(deactivate(), '900', 'parallel');
    const spy = vi.spyOn(f.store, 'setActive');
    await Promise.allSettled([
      f.operations.confirm(d.id, '900', '确认'),
      f.operations.confirm(d.id, '900', '确认'),
    ]);
    expect(f.operations.load(d.id, '900').status).toBe('completed');
    expect(spy).toHaveBeenCalledTimes(2);
  });
});
