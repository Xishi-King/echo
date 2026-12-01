import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { unzipSync } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import { classOpsConfigSchema } from '../src/class-ops/config.js';
import { ClassOpsStore } from '../src/class-ops/store.js';
import { ClassClosureService } from '../src/class-ops/class-closure.js';
import { registerClassClosureRoutes } from '../src/admin/class-closure-routes.js';
import { registerClassOpsRoutes } from '../src/admin/class-ops-routes.js';

const stores: ClassOpsStore[] = [];
const roots: string[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture(reportFiles?: () => Promise<string[]>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rc12-independent-'));
  roots.push(root);
  const config = classOpsConfigSchema.parse({
    enabled: true,
    outboundGroupNotificationsEnabled: true,
    ownerQq: '800',
    groups: [
      {
        id: '100', classCode: 'M1-9901', name: '独立验收一班',
        staff: [{ qqId: '900', name: '虚构教师甲', role: '教师' }],
        roster: [{ qqId: '1', name: '虚构学员甲', active: true }],
      },
      {
        id: '200', classCode: 'M1-9902', name: '独立验收二班',
        staff: [{ qqId: '901', name: '虚构教师乙', role: '教师' }],
        roster: [{ qqId: '2', name: '虚构学员乙', active: true }],
      },
    ],
    integrations: {
      appPractice: { enabled: false, times: [], timezone: 'Asia/Shanghai', reason: 'isolated' },
      assessmentReminders: { enabled: false, leadMinutes: 5, reason: 'isolated' },
    },
  });
  const store = new ClassOpsStore(path.join(root, 'ops.db'), config);
  stores.push(store);
  const closure = new ClassClosureService({
    store, dataRoot: root,
    clearExternal: async () => undefined,
    leaveGroup: async () => 'confirmed',
    reportFiles,
  });
  return { root, store, closure };
}

describe('RC12 independent destructive-boundary acceptance', () => {
  it('does not allow a second session to unpause a class while its export is frozen', async () => {
    const { store, closure } = fixture();
    await closure.prepare('owner', '100', ['roster']);
    const pause = store.getOperationalState('pause-teaching:100');
    try { store.setAutomationPaused('100', false); } catch { /* rejection preserves the freeze */ }
    expect(store.automationPaused('100')).toBe(true);
    expect(store.getOperationalState('pause-teaching:100')).toBe(pause);
  });

  it('does not let the thresholds web route mutate a class whose export is already prepared', async () => {
    const { store, closure } = fixture();
    const app = Fastify({ logger: false });
    registerClassOpsRoutes(app, store);
    try {
      const before = (await app.inject('/admin/api/class-ops/thresholds?groupId=100')).json<unknown>();
      await closure.prepare('owner', '100', ['app']);
      const changed = await app.inject({
        method: 'POST', url: '/admin/api/class-ops/thresholds',
        payload: { groupId: '100', minutes: 70, recordings: 260, validRate: 80 },
      });
      expect(changed.statusCode).toBeGreaterThanOrEqual(400);
      expect((await app.inject('/admin/api/class-ops/thresholds?groupId=100')).json()).toEqual(before);
    } finally { await app.close(); }
  });

  it('blocks group sends during export preparation and restores them on cancellation', async () => {
    const { store, closure } = fixture();
    expect(store.canSendGroup('100')).toBe(true);
    const prepared = await closure.prepare('owner', '100', ['roster']) as { operationId: string };
    expect(store.canSendGroup('100')).toBe(false);
    await closure.cancel(prepared.operationId, 'owner');
    expect(store.canSendGroup('100')).toBe(true);
  });

  it('does not grant cross-class closure merely because ordinary management scope includes both classes', async () => {
    const { store, closure } = fixture();
    const app = Fastify({ logger: false });
    registerClassClosureRoutes(app, store, closure, () => ['100', '200'], () => 'staff:qq:900');
    try {
      const response = await app.inject({
        method: 'POST', url: '/admin/api/class-ops/closure/prepare',
        payload: { groupId: '200', selections: ['roster'] },
      });
      expect(response.statusCode).toBe(403);
      expect(store.isClosureFrozen('200')).toBe(false);
    } finally { await app.close(); }
  });

  it('requires the export to have been downloaded, not just a fabricated saved=true', async () => {
    const { store, closure } = fixture();
    const app = Fastify({ logger: false });
    registerClassClosureRoutes(app, store, closure, () => undefined, () => undefined);
    try {
      const prepare = await app.inject({
        method: 'POST', url: '/admin/api/class-ops/closure/prepare',
        payload: { groupId: '100', selections: ['roster'] },
      });
      const operationId = prepare.json<{ operationId: string }>().operationId;
      const response = await app.inject({
        method: 'POST', url: '/admin/api/class-ops/closure/commit',
        payload: { operationId, confirmation: '结课 M1-9901', saved: true },
      });
      expect(response.statusCode).toBe(409);
      expect(store.isGraduated('100')).toBe(false);
      expect(store.students('100')).toHaveLength(1);
    } finally { await app.close(); }
  });

  it('preserves the prepared roster while the class is frozen', async () => {
    const { store, closure } = fixture();
    const original = store.students('100')[0]?.active;
    await closure.prepare('owner', '100', ['roster']);
    try { store.setActive('100', '1', false, 'other-web-session'); } catch { /* a rejection is safe */ }
    expect(Number(store.students('100')[0]?.active)).toBe(1);
    expect(typeof store.students('100')[0]?.active).toBe(typeof original);
  });

  it('does not archive new group messages into a class with a prepared export', async () => {
    const { store, closure } = fixture();
    await closure.prepare('owner', '100', ['chat']);
    try {
      store.capture({
        groupId: '100', userId: '1', messageId: 'after-freeze',
        text: '虚构消息：导出期间不应新增归档', atAll: false,
        sentAt: '2026-11-30T10:00:00+08:00',
      });
    } catch { /* a rejection is safe */ }
    expect(store.closureCounts('100').events).toBe(0);
  });

  it('does not resurrect an export that was cancelled while archive generation was pending', async () => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const { closure, store } = fixture(async () => { started(); await gate; return []; });
    const preparing = closure.prepare('owner', '100', ['app']);
    await entered;
    const operationId = closure.preview('100').activeOperationId!;
    await closure.cancel(operationId, 'owner');
    release();
    await preparing.catch(() => undefined);
    expect(closure.status(operationId).state).toBe('cancelled');
    expect(store.isClosureFrozen('100')).toBe(false);
  });

  it('reports a missing selected report instead of silently producing a complete-looking archive', async () => {
    const { root, closure } = fixture(async () => [path.join(root, 'missing-report.png')]);
    const operation = await closure.prepare('owner', '100', ['app']) as { operationId: string };
    const exported = await closure.export(operation.operationId);
    const files = unzipSync(new Uint8Array(fs.readFileSync(exported.file)));
    const manifest = Buffer.from(files['manifest.json']!).toString('utf8');
    expect(manifest).toMatch(/missing|缺失|未取得|unavailable/u);
  });

  it('rejects a foreign Origin on a destructive request, including same-site siblings', async () => {
    const { store, closure } = fixture();
    const app = Fastify({ logger: false });
    registerClassClosureRoutes(app, store, closure, () => undefined, () => undefined);
    try {
      const response = await app.inject({
        method: 'POST', url: '/admin/api/class-ops/closure/prepare',
        headers: { origin: 'https://untrusted.example', 'sec-fetch-site': 'same-site' },
        payload: { groupId: '100', selections: ['roster'] },
      });
      expect(response.statusCode).toBe(403);
      expect(store.isClosureFrozen('100')).toBe(false);
    } finally { await app.close(); }
  });
});
