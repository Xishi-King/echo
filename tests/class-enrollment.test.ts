import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Script } from 'node:vm';
import { ClassOpsStore, type OpsStudent } from '../src/class-ops/store.js';
import { classOpsConfigSchema } from '../src/class-ops/config.js';
import { planWebsiteRoster } from '../src/class-ops/website-roster.js';
import {
  practiceReport,
  reminders,
  type PracticeReport,
} from '../src/class-ops/teaching-policy.js';
import { registerClassOpsRoutes } from '../src/admin/class-ops-routes.js';
import { CLASSES_SCRIPT } from '../src/admin/classes-page.js';
import { setHiddenNames, visibilityFileFor } from '../src/class-ops/visibility.js';
import { OwnerGroupMessenger } from '../src/class-ops/owner-messenger.js';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
function config() {
  return classOpsConfigSchema.parse({
    enabled: true,
    ownerQq: '800',
    outboundGroupNotificationsEnabled: true,
    groups: ['100', '200'].map((id) => ({
      id,
      name: '演练班' + id,
      classCode: 'M1-9' + id,
      staff: [],
      roster: [{ qqId: '10001', name: '演练甲', active: true }],
    })),
    integrations: {
      appPractice: { enabled: false, times: [], timezone: 'Asia/Shanghai', reason: '' },
      assessmentReminders: { enabled: false, leadMinutes: 5, reason: '' },
    },
  });
}
function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'echo-enrollment-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ops.db'),
    store = new ClassOpsStore(file, config());
  cleanup.push(() => store.close());
  return { store, file };
}
const imported = (name = '演练乙', id = 2) => ({ id, name, status: 'active', qq: '' });
function importRows(
  store: ClassOpsStore,
  groupId = '100',
  rows = [imported('演练甲', 1), imported()],
) {
  const plan = planWebsiteRoster({ students: rows }, groupId, store.students(groupId));
  store.applyWebsiteRoster(groupId, plan.importedRoster);
  return store.students(groupId);
}
function report(store: ClassOpsStore, groupId = '100'): PracticeReport {
  const roster = store.students(groupId);
  return practiceReport(
    {
      ok: true,
      day: '2026-11-20',
      snap: 'final',
      students: roster.map((s) => ({
        name: s.name,
        st: 'pass',
        practice_min: 80,
        record_cnt: 300,
        valid_rate: 90,
      })),
    },
    roster,
    { day: '2026-11-20', final: true, slot: '最终', asOf: '2026-11-21 00:01:00' },
  );
}
function booking(names: string[]) {
  return [{ id: 8, day: '2026-11-21', label: '16:00-16:30', cat: 'text', booked: names }];
}
describe('teacher-owned class enrollment', () => {
  it('imports all source members including an unbound extra; the old static roster is not a second whitelist', () => {
    const { store } = fixture();
    expect(importRows(store).map((s) => [s.name, s.qqId, s.active])).toEqual([
      ['演练甲', '10001', 1],
      ['演练乙', 'site:2', 1],
    ]);
    store.setActive('100', 'site:2', false);
    const filtered = store.filterPracticeReport('100', report(store));
    expect(filtered.rows.map((s) => s.name)).toEqual(['演练甲']);
    expect(filtered.counts).toEqual({ pass: 1, fail: 0, nodata: 0 });
    expect(filtered.rankings.minutes).not.toContain('site:2');
  });
  it('preserves a manual opt-out after repeated website imports and a real SQLite reopen', () => {
    const { store, file } = fixture();
    importRows(store);
    store.setActive('100', 'site:2', false);
    importRows(store);
    importRows(store);
    expect(store.students('100').find((s) => s.qqId === 'site:2')?.active).toBe(0);
    const second = new ClassOpsStore(file, config());
    cleanup.push(() => second.close());
    importRows(second);
    expect(second.students('100').find((s) => s.qqId === 'site:2')?.active).toBe(0);
    second.setActive('100', 'site:2', true);
    importRows(store);
    expect(store.students('100').find((s) => s.qqId === 'site:2')?.active).toBe(1);
  });
  it('isolates the same QQ and name in another class, including exclusions, reports and reminders', () => {
    const { store } = fixture();
    store.setActive('100', '10001', false);
    expect(store.students('200')[0]?.active).toBe(1);
    expect(store.hiddenNames('200')).toEqual([]);
    expect(store.filterPracticeReport('200', report(store, '200')).counts.pass).toBe(1);
    expect(reminders(booking(['演练甲']), undefined, store.students('100')).items).toEqual([]);
    expect(
      reminders(booking(['演练甲']), undefined, store.students('200')).items[0]?.recipientIds,
    ).toEqual(['10001']);
  });
  it('carries the local decision from a source ID to the verified QQ and allows restoration', () => {
    const { store } = fixture();
    importRows(store);
    store.setActive('100', 'site:2', false);
    const detail = { students: [imported('演练甲', 1), imported()] };
    const plan = planWebsiteRoster(detail, '100', store.students('100'), [
      { userId: '10002', card: '演练乙' },
    ]);
    store.applyWebsiteRoster('100', plan.importedRoster);
    expect(store.students('100').filter((s) => s.name === '演练乙')).toMatchObject([
      { qqId: '10002', active: 0 },
    ]);
    store.setActive('100', '10002', true);
    expect(store.hiddenNames('100')).not.toContain('演练乙');
    expect(store.filterPracticeReport('100', report(store)).counts.pass).toBe(2);
  });
  it('uses the old visibility endpoint as the same enrollment decision, including a future import', () => {
    const { store } = fixture();
    store.setExcludedNames('100', ['演练乙']);
    importRows(store);
    expect(store.students('100').find((s) => s.name === '演练乙')?.active).toBe(0);
    store.setExcludedNames('100', []);
    importRows(store);
    expect(store.students('100').find((s) => s.name === '演练乙')?.active).toBe(1);
  });
  it('a teacher can restore a legacy hidden student without a separate out-of-graph checkbox', () => {
    const { store, file } = fixture();
    setHiddenNames(visibilityFileFor(file), '100', ['演练甲']);
    expect(store.students('100')[0]?.active).toBe(0);
    store.setActive('100', '10001', true);
    expect(store.hiddenNames('100')).toEqual([]);
    expect(store.students('100')[0]?.active).toBe(1);
  });
  it('does not mutate a single row when the imported roster is invalid or ambiguous', () => {
    const { store } = fixture(),
      before = store.students('100');
    expect(() =>
      importRows(store, '100', [imported('演练乙', 2), imported('演练乙', 3)]),
    ).toThrow();
    expect(store.students('100')).toEqual(before);
  });
  it('cancels a previewed reminder if its recipient is removed before confirmation', async () => {
    const { store } = fixture(),
      send = vi.fn(async () => 'mock-receipt');
    const messenger = new OwnerGroupMessenger(store, send);
    messenger.prepare(
      'example-draft',
      '100',
      { action: 'group_send', audience: 'named', messageText: '请补练习' },
      undefined,
      undefined,
      { ids: ['10001'], description: 'APP数据', practiceReminder: true },
    );
    store.setActive('100', '10001', false);
    await messenger.confirm('确认发送');
    expect(send).not.toHaveBeenCalled();
  });
  it('excludes stale cached-report rows and clears rankings and totals when everyone is inactive', () => {
    const { store } = fixture();
    importRows(store);
    const cached = report(store);
    for (const s of store.students('100')) store.setActive('100', s.qqId, false);
    expect(store.filterPracticeReport('100', cached)).toMatchObject({
      rows: [],
      counts: { pass: 0, fail: 0, nodata: 0 },
      rankings: { minutes: [], recordings: [], validRate: [] },
    });
  });
  it('previews and sends only verified QQ recipients without dropping source-only students from statistics', async () => {
    const { store } = fixture();
    importRows(store);
    const send = vi.fn(async () => 'fake-receipt'),
      messenger = new OwnerGroupMessenger(store, send);
    const preview = messenger.prepare('partial-qq-example', '100', {
      action: 'group_send',
      audience: 'all',
      messageText: '请记得练习',
    });
    expect(preview).toContain('演练乙 的 QQ 待核对');
    await messenger.confirm('确认发送');
    expect(send).toHaveBeenCalledOnce();
    expect(JSON.stringify(send.mock.calls)).not.toContain('site:2');
    expect(store.students('100').filter((s) => s.active)).toHaveLength(2);
  });
});
describe('dashboard enrollment integration', () => {
  async function web() {
    const { store } = fixture(),
      app = Fastify();
    cleanup.push(() => app.close());
    const roster = vi.fn(async () => [
      { uid: '1', name: '演练甲' },
      { uid: '2', name: '演练乙' },
    ]);
    let artifactRevision = store.participationRevision('100');
    registerClassOpsRoutes(
      app,
      store,
      new Map([
        [
          '100',
          {
            groupId: '100',
            roster,
            status: () => ({}),
            file: () => 'not-used.png',
            reportStale: () => artifactRevision !== store.participationRevision('100'),
          },
        ],
      ]),
      () => ['100'],
      undefined,
      false,
      undefined,
      () => 'staff:test',
    );
    const post = (url: string, payload: Record<string, unknown>) =>
      app.inject({ method: 'POST', url: '/admin/api/class-ops/' + url, payload });
    return {
      app,
      store,
      roster,
      post,
      generated: () => {
        artifactRevision = store.participationRevision('100');
      },
    };
  }
  it('imports, switches enrollment, reloads the page data and reimports without resetting the choice', async () => {
    const h = await web();
    expect((await h.post('mst-roster/import', { groupId: '100' })).statusCode).toBe(200);
    expect(
      (await h.post('student-status', { groupId: '100', qqId: 'site:2', active: false }))
        .statusCode,
    ).toBe(200);
    expect((await h.post('mst-roster/import', { groupId: '100' })).statusCode).toBe(200);
    const data = (await h.app.inject('/admin/api/class-ops/classes')).json<{
      groups: Array<{ students: OpsStudent[]; hidden: string[] }>;
    }>();
    expect(data.groups[0]!.students.find((s: OpsStudent) => s.name === '演练乙')?.active).toBe(0);
    expect(data.groups[0]!.hidden).toContain('演练乙');
    expect(
      (await h.post('student-status', { groupId: '100', qqId: 'site:2', active: true })).statusCode,
    ).toBe(200);
    expect(h.store.hiddenNames('100')).not.toContain('演练乙');
  });
  it('does not start an import on GET or on an unauthorized or cross-origin request', async () => {
    const h = await web();
    await h.app.inject('/admin/api/class-ops/classes');
    expect(h.roster).not.toHaveBeenCalled();
    expect((await h.post('mst-roster/import', { groupId: '200' })).statusCode).toBe(403);
    expect(
      (
        await h.app.inject({
          method: 'POST',
          url: '/admin/api/class-ops/mst-roster/import',
          headers: { origin: 'https://untrusted.invalid' },
          payload: { groupId: '100' },
        })
      ).statusCode,
    ).toBe(403);
    expect(h.roster).not.toHaveBeenCalled();
  });
  it('keeps the existing choices after an import failure and refuses stale downloadable images', async () => {
    const h = await web();
    h.store.setActive('100', '10001', false);
    h.roster.mockRejectedValueOnce(Error('mock offline'));
    expect((await h.post('mst-roster/import', { groupId: '100' })).statusCode).toBe(502);
    expect(h.store.students('100')[0]?.active).toBe(0);
    expect(
      (await h.app.inject('/admin/api/class-ops/report?groupId=100&format=png')).statusCode,
    ).toBe(409);
  });
  it('exposes a single clear enrollment control rather than another independent whitelist', () => {
    expect(() => new Script(CLASSES_SCRIPT)).not.toThrow();
    expect(CLASSES_SCRIPT).toContain('/student-status');
    expect(CLASSES_SCRIPT).toContain('/mst-roster/import');
    expect(CLASSES_SCRIPT).not.toContain('/approved-roster');
    expect(CLASSES_SCRIPT).not.toContain('innerHTML');
  });
});
