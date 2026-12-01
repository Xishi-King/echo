import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { unzipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { classOpsConfigSchema } from '../src/class-ops/config.js';
import { ClassOpsStore, type OpsEvent } from '../src/class-ops/store.js';
import { ClassClosureService } from '../src/class-ops/class-closure.js';
import { registerClassClosureRoutes } from '../src/admin/class-closure-routes.js';

const dirs: string[] = [];
const stores: ClassOpsStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'echo-closure-'));
  dirs.push(dir);
  const config = classOpsConfigSchema.parse({
    enabled: true,
    ownerQq: '800',
    groups: [
      {
        id: '100',
        name: '虚构一班',
        classCode: 'M1-9901',
        staff: [{ qqId: '900', name: '虚构老师', role: '教师' }],
        roster: [
          { qqId: '1', name: '虚构甲', active: true },
          { qqId: '2', name: '虚构乙', active: true },
        ],
      },
      {
        id: '200',
        name: '虚构二班',
        classCode: 'M1-9902',
        staff: [{ qqId: '901', name: '另一位老师', role: '教师' }],
        roster: [{ qqId: '3', name: '别班学生', active: true }],
      },
    ],
    integrations: {
      appPractice: { enabled: false, times: [], timezone: 'Asia/Shanghai', reason: 'isolated' },
      assessmentReminders: { enabled: false, leadMinutes: 5, reason: 'isolated' },
    },
  });
  const store = new ClassOpsStore(path.join(dir, 'class-ops.db'), config);
  stores.push(store);
  const notice: OpsEvent = {
    seq: 0,
    attempts: 0,
    groupId: '100',
    userId: '900',
    messageId: 'notice-100',
    text: '日精进模板',
    sentAt: '2026-11-30T09:00:00+08:00',
    atAll: false,
  };
  const taskId = store.upsertTask(notice, {
    kind: 'daily',
    title: '今日日精进',
    day: '2026-11-30',
  });
  const submit: OpsEvent = {
    ...notice,
    userId: '1',
    messageId: 'submit-100',
    text: '日精进：今天练习了连读。',
    sentAt: '2026-11-30T10:00:00+08:00',
  };
  store.capture(submit);
  store.submit(submit, taskId);
  return { dir, store, taskId };
}
function service(store: ClassOpsStore, dir: string) {
  const clearExternal = vi.fn(async (_groupId: string) => undefined);
  const leaveGroup = vi.fn(async (_groupId: string) => 'confirmed' as const);
  const closure = new ClassClosureService({
    store,
    dataRoot: dir,
    clearExternal,
    leaveGroup,
  });
  return { closure, clearExternal, leaveGroup };
}

describe('rc12 class closure service', () => {
  it('previews, prepares an archive, freezes, exports and cancels safely', async () => {
    const { store, dir } = fixture();
    const { closure } = service(store, dir);
    const preview = closure.preview('100');
    expect(preview.classCode).toBe('M1-9901');
    expect(preview.canClose).toBe(true);
    expect(preview.categories.map((item) => item.key)).toEqual([
      'roster',
      'app',
      'reflections',
      'schedule',
      'chat',
    ]);
    await expect(closure.prepare('owner', '100', [])).rejects.toThrow('至少选择');
    const prepared = (await closure.prepare('owner', '100', ['roster', 'reflections'])) as {
      operationId: string;
      state: string;
      archive: { fileName: string; sha256: string };
    };
    expect(prepared.state).toBe('export_ready');
    expect(store.isClosureFrozen('100')).toBe(true);
    const exported = await closure.export(prepared.operationId);
    const files = unzipSync(new Uint8Array(fs.readFileSync(exported.file)));
    expect(Buffer.from(files['manifest.json']!).toString('utf8')).toContain('M1-9901');
    expect(Buffer.from(files['roster.csv']!).toString('utf8')).toContain('虚构甲');
    expect(files['app-sends.csv']).toBeUndefined();
    expect(exported.archive.sha256).toBe(prepared.archive.sha256);
    const cancelled = await closure.cancel(prepared.operationId, 'owner');
    expect(cancelled.state).toBe('cancelled');
    expect(store.isClosureFrozen('100')).toBe(false);
    expect(fs.existsSync(exported.file)).toBe(false);
  });

  it('requires exact confirmation and saved flag, purges only the target class and keeps audit', async () => {
    const { store, dir } = fixture();
    const { closure, clearExternal, leaveGroup } = service(store, dir);
    const prepared = (await closure.prepare('owner', '100', ['roster', 'reflections'])) as {
      operationId: string;
    };
    await closure.export(prepared.operationId);
    await expect(
      closure.commit(prepared.operationId, 'owner', '结课 M1-9902', true),
    ).rejects.toThrow('确认');
    await expect(
      closure.commit(prepared.operationId, 'owner', '结课 M1-9901', false),
    ).rejects.toThrow('勾选');
    const completed = (await closure.commit(
      prepared.operationId,
      'owner',
      '结课 M1-9901',
      true,
    )) as { state: string; purgeDone: boolean; leaveState: string; operationId: string };
    expect(completed).toMatchObject({ state: 'completed', purgeDone: true, leaveState: 'confirmed' });
    expect(clearExternal).toHaveBeenCalledWith('100');
    expect(leaveGroup).toHaveBeenCalledWith('100');
    expect(store.isGraduated('100')).toBe(true);
    expect(store.students('100')).toEqual([]);
    expect(store.students('200').map((row) => row.name)).toEqual(['别班学生']);
    expect(store.getOperationalState('closure-audit:100')).toContain('M1-9901');
    expect(store.getOperationalState('closure-audit:200')).toBeUndefined();
    expect(closure.status(prepared.operationId).state).toBe('completed');
  });

  it('keeps a failed leave state partial and reports it instead of claiming completed', async () => {
    const { store, dir } = fixture();
    const clearExternal = vi.fn(async () => undefined);
    const closure = new ClassClosureService({
      store,
      dataRoot: dir,
      clearExternal,
      leaveGroup: async () => 'uncertain',
    });
    const prepared = (await closure.prepare('owner', '100', ['roster'])) as { operationId: string };
    await closure.export(prepared.operationId);
    const result = (await closure.commit(
      prepared.operationId,
      'owner',
      '结课 M1-9901',
      true,
    )) as { state: string; leaveState: string; purgeDone: boolean };
    expect(result).toMatchObject({ state: 'partial', leaveState: 'uncertain', purgeDone: true });
    expect(store.isGraduated('100')).toBe(true);
  });

  it('restores an export-ready operation after a service restart', async () => {
    const { store, dir } = fixture();
    const first = service(store, dir).closure;
    const prepared = (await first.prepare('owner', '100', ['roster'])) as { operationId: string };
    const restarted = service(store, dir).closure;
    expect(restarted.status(prepared.operationId).state).toBe('export_ready');
    const exported = await restarted.export(prepared.operationId);
    expect(fs.existsSync(exported.file)).toBe(true);
    await restarted.cancel(prepared.operationId, 'owner');
    expect(store.isClosureFrozen('100')).toBe(false);
  });

  it('waits for real in-flight work before exporting', async () => {
    const { store, dir } = fixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const closure = new ClassClosureService({
      store,
      dataRoot: dir,
      clearExternal: async () => undefined,
      leaveGroup: async () => 'confirmed',
      waitForClassIdle: async () => gate,
    });
    const preparing = closure.prepare('owner', '100', ['roster']);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(closure.preview('100').activeState).toBe('preparing');
    release();
    const prepared = (await preparing) as { state: string };
    expect(prepared.state).toBe('export_ready');
  });

  it('keeps cancel terminal if it happens while waiting for in-flight work', async () => {
    const { store, dir } = fixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const closure = new ClassClosureService({
      store,
      dataRoot: dir,
      clearExternal: async () => undefined,
      leaveGroup: async () => 'confirmed',
      waitForClassIdle: async () => gate,
    });
    const preparing = closure.prepare('owner', '100', ['roster']);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const operationId = closure.preview('100').activeOperationId!;
    await closure.cancel(operationId, 'owner');
    release();
    await preparing.catch(() => undefined);
    expect(closure.status(operationId).state).toBe('cancelled');
    expect(store.isClosureFrozen('100')).toBe(false);
  });

  it('cancels preparation and restores pause when the idle wait rejects', async () => {
    const { store, dir } = fixture();
    const closure = new ClassClosureService({
      store,
      dataRoot: dir,
      clearExternal: async () => undefined,
      leaveGroup: async () => 'confirmed',
      waitForClassIdle: async () => {
        throw Error('still processing');
      },
    });
    await expect(closure.prepare('owner', '100', ['roster'])).rejects.toThrow('still processing');
    expect(store.isClosureFrozen('100')).toBe(false);
    expect(store.automationPaused('100')).toBe(false);
    expect(closure.preview('100').canClose).toBe(true);
  });

  it('turns a commit idle-wait failure into a cancellable partial without deleting', async () => {
    const { store, dir } = fixture();
    let waits = 0;
    const clearExternal = vi.fn(async () => undefined);
    const closure = new ClassClosureService({
      store,
      dataRoot: dir,
      clearExternal,
      leaveGroup: async () => 'confirmed',
      waitForClassIdle: async () => {
        waits += 1;
        if (waits === 2) throw Error('still processing');
      },
    });
    const prepared = (await closure.prepare('owner', '100', ['roster'])) as { operationId: string };
    await closure.export(prepared.operationId);
    const result = (await closure.commit(
      prepared.operationId,
      'owner',
      '结课 M1-9901',
      true,
    )) as { state: string; error?: string; purgeDone: boolean };
    expect(result).toMatchObject({ state: 'partial', purgeDone: false });
    expect(result.error).toContain('still processing');
    expect(clearExternal).not.toHaveBeenCalled();
    expect(store.isGraduated('100')).toBe(false);
    expect(store.students('100')).toHaveLength(2);
    const cancelled = await closure.cancel(prepared.operationId, 'owner');
    expect(cancelled.state).toBe('cancelled');
    expect(store.isClosureFrozen('100')).toBe(false);
  });

  it('reports a report-list read failure as an app gap, not as no reports', async () => {
    const { store, dir } = fixture();
    const closure = new ClassClosureService({
      store,
      dataRoot: dir,
      clearExternal: async () => undefined,
      leaveGroup: async () => 'confirmed',
      reportFiles: async () => {
        throw Error('report list unreadable');
      },
    });
    const prepared = (await closure.prepare('owner', '100', ['app'])) as {
      operationId: string;
      coverage: Record<string, { complete: boolean; missing: string[] }>;
    };
    expect(prepared.coverage.app?.complete).toBe(false);
    expect(prepared.coverage.app?.missing.join('/')).toContain('报告清单读取失败');
    const exported = await closure.export(prepared.operationId);
    const files = unzipSync(new Uint8Array(fs.readFileSync(exported.file)));
    expect(Buffer.from(files['manifest.json']!).toString('utf8')).toContain('报告清单读取失败');
  });

  it('clears a stale partial error when the retry completes', async () => {
    const { store, dir } = fixture();
    let fail = true;
    const closure = new ClassClosureService({
      store,
      dataRoot: dir,
      clearExternal: async () => {
        if (fail) {
          fail = false;
          throw Error('temporary external failure');
        }
      },
      leaveGroup: async () => 'confirmed',
    });
    const prepared = (await closure.prepare('owner', '100', ['roster'])) as { operationId: string };
    await closure.export(prepared.operationId);
    const first = (await closure.commit(
      prepared.operationId,
      'owner',
      '结课 M1-9901',
      true,
    )) as { state: string; error?: string };
    expect(first.state).toBe('partial');
    expect(first.error).toContain('temporary external failure');
    const retried = (await closure.commit(
      prepared.operationId,
      'owner',
      '结课 M1-9901',
      true,
    )) as { state: string; error?: string };
    expect(retried.state).toBe('completed');
    expect(retried.error).toBeUndefined();
  });

  it('keeps the prepared actor able to read final status after graduation', async () => {
    const { store, dir } = fixture();
    const { closure } = service(store, dir);
    const app = Fastify({ logger: false });
    let groups: readonly string[] = ['100'];
    registerClassClosureRoutes(
      app,
      store,
      closure,
      () => groups,
      () => 'staff:qq:900',
    );
    try {
      const prepared = await app.inject({
        method: 'POST',
        url: '/admin/api/class-ops/closure/prepare',
        headers: { 'content-type': 'application/json' },
        payload: { groupId: '100', selections: ['roster'] },
      });
      const operation = prepared.json<{ operationId: string }>();
      await app.inject({
        method: 'GET',
        url: `/admin/api/class-ops/closure/export?operationId=${operation.operationId}`,
      });
      const committed = await app.inject({
        method: 'POST',
        url: '/admin/api/class-ops/closure/commit',
        headers: { 'content-type': 'application/json' },
        payload: {
          operationId: operation.operationId,
          confirmation: '结课 M1-9901',
          saved: true,
        },
      });
      expect(committed.statusCode).toBe(200);
      groups = [];
      const status = await app.inject({
        method: 'GET',
        url: `/admin/api/class-ops/closure/status?operationId=${operation.operationId}`,
      });
      expect(status.statusCode).toBe(200);
      expect(status.json<{ state: string }>().state).toBe('completed');
    } finally {
      await app.close();
    }
  });

  it('serves the fixed closure API through the authenticated-scope adapter', async () => {
    const { store, dir } = fixture();
    const { closure } = service(store, dir);
    const app = Fastify({ logger: false });
    registerClassClosureRoutes(app, store, closure, () => undefined, () => undefined);
    try {
      const preview = await app.inject({
        method: 'GET',
        url: '/admin/api/class-ops/closure/preview?groupId=100',
      });
      expect(preview.statusCode).toBe(200);
      expect(preview.json()).toMatchObject({ classCode: 'M1-9901', canClose: true });
      const prepared = await app.inject({
        method: 'POST',
        url: '/admin/api/class-ops/closure/prepare',
        headers: { 'content-type': 'application/json' },
        payload: { groupId: '100', selections: ['roster'] },
      });
      expect(prepared.statusCode).toBe(200);
      const operation = prepared.json<{
        operationId: string;
        state: string;
        archive: { fileName: string };
      }>();
      expect(operation.state).toBe('export_ready');
      const exported = await app.inject({
        method: 'GET',
        url: `/admin/api/class-ops/closure/export?operationId=${operation.operationId}`,
      });
      expect(exported.statusCode).toBe(200);
      expect(exported.headers['content-type']).toContain('application/zip');
      expect(exported.rawPayload.byteLength).toBeGreaterThan(100);
      const committed = await app.inject({
        method: 'POST',
        url: '/admin/api/class-ops/closure/commit',
        headers: { 'content-type': 'application/json' },
        payload: {
          operationId: operation.operationId,
          confirmation: '结课 M1-9901',
          saved: true,
        },
      });
      expect(committed.statusCode).toBe(200);
      expect(committed.json<{ state: string; purgeDone: boolean }>()).toMatchObject({
        state: 'completed',
        purgeDone: true,
      });
      expect(store.isGraduated('100')).toBe(true);
    } finally {
      await app.close();
    }
  });
});
