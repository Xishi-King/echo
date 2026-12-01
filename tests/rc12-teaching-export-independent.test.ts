import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { unzipSync } from 'fflate';
import { createAdminApp, type AdminAppHandle } from '../src/admin/admin-app.js';
import { loadConfig } from '../src/config/env.js';
import { TeachingStore } from '../src/class-ops/teaching-store.js';
import type { OneBotHttpApi } from '../src/onebot/types.js';

const roots: string[] = [];
const handles: AdminAppHandle[] = [];
const pending: Array<() => Promise<unknown>> = [];
interface Coverage { included: string[]; missing: string[]; complete: boolean }
interface PreparedExport {
  operationId: string;
  archive: { downloadUrl: string };
  coverage: { reflections: Coverage; app: Coverage };
}
interface ExportManifest { coverage: PreparedExport['coverage']; missing: string[] }
afterEach(async () => {
  for (const cancel of pending.splice(0)) await cancel();
  for (const handle of handles.splice(0)) await handle.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function fixture(shared: boolean, count = 1, invalidReport = false) {
  // The production ownership guard intentionally only accepts data/ children.
  // Every path here is a fresh synthetic child, never an existing class database.
  const root = fs.mkdtempSync(path.resolve('data/rc12-export-independent-'));
  roots.push(root);
  const opsPath = path.join(root, 'ops.json');
  const teachingPath = path.join(root, 'teaching.json');
  const database = path.join(root, shared ? 'teaching-M1-9902.db' : 'teaching-M1-9901.db');
  const reports = path.join(root, 'reports');
  fs.mkdirSync(reports);
  if (invalidReport) {
    const report = path.join(reports, '2026-11-29_final_1795996800000');
    fs.mkdirSync(report);
    fs.writeFileSync(path.join(report, 'input.json'), 'invalid-json-fixture');
  }
  fs.writeFileSync(opsPath, JSON.stringify({
    enabled: true, ownerQq: '800', outboundGroupNotificationsEnabled: false,
    groups: ['100', '200'].map((id, index) => ({
      id, classCode: `M1-990${index + 1}`, name: `虚构验收${index + 1}班`, managerQq: `90${index}`,
      staff: [{ qqId: `90${index}`, name: `虚构助教${index + 1}`, role: '助教' }],
      roster: [{ qqId: `40${index}`, name: `虚构学员${index + 1}`, active: true }],
    })),
    integrations: {
      appPractice: { enabled: false, times: [], timezone: 'Asia/Shanghai', reason: 'isolated' },
      assessmentReminders: { enabled: false, leadMinutes: 5, reason: 'isolated' },
    },
  }));
  fs.writeFileSync(teachingPath, JSON.stringify({
    enabled: true, dataSource: 'mst', classId: 0,
    baseUrl: 'http://127.0.0.1:1', classCode: 'M1-9901', groupId: '100', ownerQq: '800',
    pythonPath: 'unused-python', credentialScript: 'unused-credentials',
    artifactNode: 'unused-node', renderer: 'unused-renderer', databasePath: database,
    reportDirectory: reports,
    additionalClasses: [{ classCode: 'M1-9902', groupId: '200', classId: 0, dataSource: 'mst' }],
  }));
  const teaching = new TeachingStore(database);
  teaching.close();
  const seed = new DatabaseSync(database);
  try {
    const insert = seed.prepare('INSERT INTO reflection_jobs(key,payload) VALUES (?,?)');
    seed.exec('BEGIN IMMEDIATE');
    for (let index = 0; index < count; index++)
      insert.run(`fixture-${index}`, JSON.stringify({
        key: `fixture-${index}`, groupId: shared ? '200' : '100',
        content: shared ? 'FOREIGN_CLASS_DO_NOT_EXPORT' : `OWN_CLASS_${index}`,
      }));
    seed.exec('COMMIT');
  } finally { seed.close(); }
  const config = loadConfig({
    NODE_ENV: 'test', LOG_LEVEL: 'silent', ADMIN_PASSWORD: 'synthetic-owner-secret',
    ADMIN_PUBLIC_NO_LOGIN: 'false', CLASS_OPS_CONFIG_PATH: opsPath,
    CLASS_OPS_DB_PATH: path.join(root, 'ops.db'), TEACHING_SITE_CONFIG_PATH: teachingPath,
    DATABASE_URL: 'file:' + path.join(root, 'chat.db').replaceAll('\\', '/'), BOT_QQ: '999',
  });
  // No QQ transport, model, automation timer or external data source is started.
  const handle = await createAdminApp(config, {} as OneBotHttpApi);
  handles.push(handle);
  const login = await handle.app.inject({
    method: 'POST', url: '/admin/login',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: 'username=admin&password=synthetic-owner-secret',
  });
  expect(login.statusCode).toBe(302);
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  async function prepare(selections: string[]) {
    const response = await handle.app.inject({
      method: 'POST', url: '/admin/api/class-ops/closure/prepare',
      headers: { cookie }, payload: { groupId: '100', selections },
    });
    expect(response.statusCode, response.body).toBe(200);
    const prepared = response.json<PreparedExport>();
    pending.push(() => handle.app.inject({
      method: 'POST', url: '/admin/api/class-ops/closure/cancel',
      headers: { cookie }, payload: { operationId: prepared.operationId },
    }));
    const exported = await handle.app.inject({
      url: prepared.archive.downloadUrl, headers: { cookie },
    });
    expect(exported.statusCode, exported.body.slice(0, 200)).toBe(200);
    const files = unzipSync(new Uint8Array(exported.rawPayload));
    const manifest = JSON.parse(Buffer.from(files['manifest.json']!).toString('utf8')) as ExportManifest;
    return { prepared, files, manifest };
  }
  return { prepare, database };
}

describe('RC12 independent production-adapter export boundaries', () => {
  it('never exports a shared teaching mirror and reports its missing coverage before confirmation', async () => {
    const { prepare, database } = await fixture(true);
    const { prepared, files, manifest } = await prepare(['reflections']);
    expect(prepared.coverage.reflections.complete).toBe(false);
    expect(prepared.coverage.reflections.missing.join(' ')).toContain('共用');
    expect(manifest.coverage).toEqual(prepared.coverage);
    expect(Object.keys(files).some((name) => name.startsWith('teaching/'))).toBe(false);
    expect(Object.values(files).map((bytes) => Buffer.from(bytes).toString('utf8')).join(' '))
      .not.toContain('FOREIGN_CLASS_DO_NOT_EXPORT');
    const check = new DatabaseSync(database);
    try { expect(check.prepare('SELECT COUNT(*) AS n FROM reflection_jobs').get()?.n).toBe(1); }
    finally { check.close(); }
  });

  it('labels a 5001-row teaching mirror as incomplete and exposes the same cap in its manifest', async () => {
    const { prepare } = await fixture(false, 5001);
    const { prepared, files, manifest } = await prepare(['reflections']);
    const rows = JSON.parse(Buffer.from(files['teaching/reflections.json']!).toString('utf8')) as unknown[];
    expect(rows).toHaveLength(5000);
    expect(prepared.coverage.reflections.complete).toBe(false);
    expect(prepared.coverage.reflections.missing.join(' ')).toMatch(/5000.*截断/u);
    expect(manifest.coverage).toEqual(prepared.coverage);
    expect(manifest.missing.join(' ')).toContain('teaching/reflections.json');
  });

  it('does not advertise a complete APP export when real report enumeration fails', async () => {
    const { prepare } = await fixture(false, 1, true);
    const { prepared, manifest } = await prepare(['app']);
    expect(prepared.coverage.app.complete).toBe(false);
    expect(prepared.coverage.app.missing.join(' ')).toContain('报告清单读取失败');
    expect(manifest.coverage).toEqual(prepared.coverage);
  });
});
