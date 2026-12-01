import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { scryptSync } from 'node:crypto';
import { Script } from 'node:vm';
import Fastify from 'fastify';
import { DatabaseSync } from 'node:sqlite';
import { ClassEnrollmentService } from '../src/class-ops/enrollment-service.js';
import {
  enrollmentParser,
  parseEnrollmentText,
  enrollmentConfirmation,
} from '../src/class-ops/enrollment-input.js';
import { discoverEnrollment, type EnrollmentFacts } from '../src/class-ops/enrollment-source.js';
import { ClassOpsStore } from '../src/class-ops/store.js';
import { classOpsConfigSchema } from '../src/class-ops/config.js';
import { writeJsonAtomic } from '../src/class-ops/settings-file.js';
import { ENROLLMENT_SCRIPT, registerEnrollmentRoutes } from '../src/admin/enrollment-routes.js';
import { MstTeachingClient } from '../src/class-ops/mst-client.js';
import type { LlmProvider } from '../src/llm/llm-provider.js';
import { createAdminApp } from '../src/admin/admin-app.js';
import { loadConfig } from '../src/config/env.js';
import type { OneBotHttpApi } from '../src/onebot/types.js';

const close: Array<() => unknown> = [];
interface FixtureFile {
  groups: Array<{ managerQq?: string }>;
  individual: Array<{ hash: string; salt: string; groupIds: string[] }>;
  additionalClasses: Array<{ mstClassId: number; dataSource: string }>;
  customPreserve: { value: boolean };
  [key: string]: unknown;
}
afterEach(async () => {
  for (const fn of close.splice(0).reverse()) await fn();
  vi.restoreAllMocks();
});
const paste = `班级名称
M1-9001 演练新班
QQ群号
20010
上课时间
周五晚上、周六下午
文本课老师 Ava 姐
表演课老师 Erin 姐
助教 Felix
APP数据达标要求
90分钟，300次，80%有效率
班级名单
虚构甲
虚构乙
虚构丙`;
function fixture(existing = false) {
  const dir = mkdtempSync(path.join(tmpdir(), 'echo-enroll-'));
  close.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = (s: string) => path.join(dir, s);
  const config = classOpsConfigSchema.parse({
    enabled: true,
    ownerQq: '100001',
    groups: [
      {
        id: '10010',
        name: '旧演练班',
        classCode: 'M1-9000',
        managerQq: '60001',
        staff: [
          { name: 'Vivian', qqId: '60001', role: '班级助教' },
          { name: '黄侠 Ava', qqId: '50001', role: '文本课老师' },
          { name: 'Erin', qqId: '50002', role: '表演课老师' },
        ],
        roster: [{ name: '旧班对照', qqId: '71000', active: false }],
      },
    ],
    integrations: {
      appPractice: { enabled: false, times: [], timezone: 'Asia/Shanghai', reason: '' },
      assessmentReminders: { enabled: false, leadMinutes: 5, reason: '' },
    },
    outboundGroupNotificationsEnabled: true,
  });
  const cfg = file('class-ops.json'),
    ti = file('teaching.json'),
    th = file('thresholds.json'),
    acc = file('accounts.json');
  if (existing) {
    config.groups[0]!.coManagerQqs = ['60002'];
    config.groups[0]!.staff.push({ name: 'Felix', qqId: '60002', role: '班级助教' });
  }
  writeJsonAtomic(cfg, { ...config, customPreserve: { value: true } });
  writeJsonAtomic(ti, {
    enabled: true,
    dataSource: 'mst',
    classCode: 'M1-9000',
    groupId: '10010',
    ownerQq: '100001',
    classId: 0,
    mstClassId: 9000,
    baseUrl: 'https://example.test',
    pythonPath: 'python',
    credentialScript: 'none.py',
    artifactNode: 'node',
    renderer: 'none.mjs',
    reportDirectory: file('reports'),
    databasePath: file('teaching.db'),
    additionalClasses: [],
  });
  writeJsonAtomic(th, { '10010': { minutes: 80, recordings: 200, validRate: 70 } });
  const salt = 'a'.repeat(32),
    account = {
      username: 'vivian',
      qqId: '60001',
      salt,
      hash: scryptSync('existing-pass', salt, 32).toString('hex'),
      groupIds: ['10010'],
    };
  writeJsonAtomic(acc, {
    individual: existing ? [account, { ...account, username: 'felix', qqId: '60002' }] : [account],
  });
  const store = new ClassOpsStore(file('ops.db'), config);
  close.push(() => store.close());
  const facts: EnrollmentFacts = {
    group: { id: '20010', name: '演练群' },
    members: [
      { userId: '50001', nickname: 'Ava' },
      { userId: '50002', card: 'Erin老师' },
      { userId: '60002', card: '爱大家的助教Felix' },
      { userId: '70001', card: '虚构甲' },
      { userId: '70002', card: '虚构乙' },
      { userId: '70003', card: '虚构丙 Felix' },
    ],
    mst: {
      id: 9001,
      name: 'M1-9001 演练新班',
      students: ['虚构甲', '虚构乙', '虚构丙', '名单外学生'].map((name, i) => ({
        name,
        uid: String(80001 + i),
      })),
    },
    warnings: [],
  };
  let now = Date.now();
  const discovery = vi.fn(async () => structuredClone(facts));
  const options = {
    configFile: cfg,
    teachingFile: ti,
    thresholdsFile: th,
    accountsFile: acc,
    databaseFile: file('enrollment.db'),
    store,
    discover: discovery,
    parse: enrollmentParser(),
    now: () => now,
  };
  const service = new ClassEnrollmentService(options);
  close.push(() => service.close());
  return {
    service,
    options,
    store,
    facts,
    discovery,
    cfg,
    ti,
    th,
    acc,
    account,
    advance: () => {
      now += 31 * 60000;
    },
    read: (f: string) => JSON.parse(readFileSync(f, 'utf8')) as FixtureFile,
  };
}

describe('existing class MST binding', () => {
  it('keeps a recovery journal after roster commit and retries a failed final state write', async () => {
    const f = bindingFixture(),
      p = await f.service.previewMstBinding('web:owner', '10010');
    const control = new DatabaseSync(f.options.databaseFile);
    close.push(() => control.close());
    control.exec(
      "CREATE TRIGGER fail_binding_commit BEFORE UPDATE OF status ON enrollment_drafts WHEN NEW.status='applied' BEGIN SELECT RAISE(ABORT,'simulated state failure'); END;",
    );
    await expect(f.service.confirmMstBinding('web:owner', p.id)).rejects.toThrow(
      '名单与绑定已保存',
    );
    expect(
      control.prepare('SELECT status FROM enrollment_drafts WHERE id=?').get(p.id)?.status,
    ).toBe('applying');
    expect(
      control.prepare('SELECT count(*) n FROM enrollment_journal WHERE id=?').get(p.id)?.n,
    ).toBe(1);
    control.exec('DROP TRIGGER fail_binding_commit');
    expect((await f.service.confirmMstBinding('web:owner', p.id)).runtimeApplied).toBe(true);
  });
  it('adds a new MST connection to an existing class without changing the primary class', async () => {
    const f = fixture(),
      mst = f.facts.mst;
    f.facts.mst = undefined;
    const draft = await f.service.preview('web:owner', paste);
    await f.service.confirm('web:owner', draft.id);
    f.facts.mst = mst;
    const original = f.read(f.ti),
      p = await f.service.previewMstBinding('web:owner', '20010');
    await f.service.confirmMstBinding('web:owner', p.id);
    const after = f.read(f.ti);
    expect(after.additionalClasses).toHaveLength(1);
    expect(after.additionalClasses[0]).toMatchObject({
      mstClassId: 9001,
      dataSource: 'mst',
      groupId: '20010',
    });
    expect({ ...after, additionalClasses: [] }).toEqual({ ...original, additionalClasses: [] });
    expect(f.store.config.groups).toHaveLength(2);
  });
  it('restores the binding config when the atomic roster import fails', async () => {
    const f = bindingFixture(),
      p = await f.service.previewMstBinding('web:owner', '10010'),
      before = readFileSync(f.ti, 'utf8');
    const spy = vi.spyOn(f.store, 'applyWebsiteRoster').mockImplementationOnce(() => {
      throw Error('simulated import failure');
    });
    await expect(f.service.confirmMstBinding('web:owner', p.id)).rejects.toThrow('simulated');
    expect(readFileSync(f.ti, 'utf8')).toBe(before);
    spy.mockRestore();
    expect((await f.service.confirmMstBinding('web:owner', p.id)).runtimeApplied).toBe(true);
  });
  it('supersedes a temporary site identity without duplicating the visible student', async () => {
    const f = bindingFixture();
    f.store.applyWebsiteRoster('10010', [
      { groupId: '10010', qqId: 'site:80001', name: '虚构甲', displayName: '虚构甲', active: 1 },
    ]);
    const p = await f.service.previewMstBinding('web:owner', '10010');
    await f.service.confirmMstBinding('web:owner', p.id);
    expect(f.store.students('10010').filter((s) => s.name === '虚构甲')).toHaveLength(1);
    expect(f.store.students('10010').find((s) => s.name === '虚构甲')?.qqId).toBe('70001');
  });
  function bindingFixture() {
    const f = fixture();
    f.facts.group.id = '10010';
    f.facts.mst!.id = 9000;
    f.facts.mst!.name = 'M1-9000 演练班';
    f.facts.mst!.students.unshift({ uid: '82000', name: '旧班对照' });
    return f;
  }
  it('previews without changing class files or students, then preserves inactive choices and account', async () => {
    const f = bindingFixture(),
      before = [f.cfg, f.ti, f.acc, f.th].map((p) => readFileSync(p, 'utf8')),
      students = f.store.students('10010');
    const p = await f.service.previewMstBinding('web:owner', '10010');
    expect(p).toMatchObject({ total: 5, matched: 4 });
    expect(p.unmatched).toContain('名单外学生');
    expect([f.cfg, f.ti, f.acc, f.th].map((p) => readFileSync(p, 'utf8'))).toEqual(before);
    expect(f.store.students('10010')).toEqual(students);
    const applied = vi.fn();
    f.service.onApplied(applied);
    const r = await f.service.confirmMstBinding('web:owner', p.id);
    expect(r.runtimeApplied).toBe(true);
    expect(f.store.students('10010').find((s) => s.name === '旧班对照')?.active).toBe(0);
    expect(f.store.students('10010').some((s) => s.name === '虚构甲' && s.qqId === '70001')).toBe(
      true,
    );
    expect([f.cfg, f.acc, f.th].map((p) => readFileSync(p, 'utf8'))).toEqual([
      before[0],
      before[2],
      before[3],
    ]);
    expect(f.read(f.ti).additionalClasses).toHaveLength(0);
    expect(applied).toHaveBeenCalledTimes(1);
    await f.service.confirmMstBinding('web:owner', p.id);
    expect(applied).toHaveBeenCalledTimes(1);
  });
  it('does not allow another actor, expired drafts, or changed teacher settings', async () => {
    const f = bindingFixture();
    let p = await f.service.previewMstBinding('web:owner', '10010');
    await expect(f.service.confirmMstBinding('web:other', p.id)).rejects.toThrow();
    f.advance();
    await expect(f.service.confirmMstBinding('web:owner', p.id)).rejects.toThrow('失效');
    p = await f.service.previewMstBinding('web:owner', '10010');
    f.store.applyWebsiteRoster('10010', [
      { groupId: '10010', qqId: '99991', name: '新对照', displayName: '新对照', active: 1 },
    ]);
    await expect(f.service.confirmMstBinding('web:owner', p.id)).rejects.toThrow('变化');
  });
  it('refuses missing or wrong group sources and does not require every QQ to match', async () => {
    const f = bindingFixture();
    f.facts.mst = undefined;
    await expect(f.service.previewMstBinding('web:owner', '10010')).rejects.toThrow('未找到');
    f.facts.group.id = '20010';
    await expect(f.service.previewMstBinding('web:owner', '10010')).rejects.toThrow('不一致');
  });
  it('rejects a binding draft at the new-class confirmation endpoint', async () => {
    const f = bindingFixture(),
      p = await f.service.previewMstBinding('web:owner', '10010');
    await expect(f.service.confirm('web:owner', p.id)).rejects.toThrow('班级设置');
  });
  it('retries runtime activation without importing twice', async () => {
    const f = bindingFixture(),
      callback = vi.fn().mockRejectedValueOnce(Error('offline')).mockResolvedValue(undefined);
    f.service.onApplied(callback);
    const p = await f.service.previewMstBinding('web:owner', '10010');
    expect((await f.service.confirmMstBinding('web:owner', p.id)).runtimeApplied).toBe(false);
    const count = f.store.students('10010').length;
    expect((await f.service.confirmMstBinding('web:owner', p.id)).runtimeApplied).toBe(true);
    expect(f.store.students('10010')).toHaveLength(count);
  });
  it('checks authentication, class scope and cross-site requests on binding routes', async () => {
    const f = bindingFixture(),
      app = Fastify();
    close.push(() => app.close());
    registerEnrollmentRoutes(
      app,
      f.service,
      (q) => (q.headers['x-actor'] === 'yes' ? 'web:owner' : undefined),
      (_q, id) => id === '10010',
    );
    const url = '/admin/api/class-enrollment/mst-preview',
      payload = { groupId: '10010' };
    expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url,
          payload,
          headers: { 'x-actor': 'yes', 'sec-fetch-site': 'cross-site' },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url,
          payload: { groupId: '20010' },
          headers: { 'x-actor': 'yes' },
        })
      ).statusCode,
    ).toBe(403);
    const response = await app.inject({
      method: 'POST',
      url,
      payload,
      headers: { 'x-actor': 'yes' },
    });
    expect(response.statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/admin/api/class-enrollment/mst-confirm',
          payload: { id: response.json<{ id: string }>().id },
          headers: { 'x-actor': 'yes' },
        })
      ).statusCode,
    ).toBe(200);
  });
});

describe('self-service enrollment input', () => {
  it('understands the multiline paste without model access', () => {
    expect(parseEnrollmentText(paste)).toMatchObject({
      classCode: 'M1-9001',
      groupId: '20010',
      assistant: { name: 'Felix' },
      textTeacher: { name: 'Ava' },
      thresholds: { minutes: 90, recordings: 300, validRate: 80 },
      roster: ['虚构甲', '虚构乙', '虚构丙'],
    });
  });
  it('uses the model for natural corrections instead of treating 改成 as part of a name', async () => {
    const provider: LlmProvider = {
      generateReply: vi.fn(async () => ({
        text: '{"assistant":{"name":"Vivian"}}',
        provider: 'test',
      })),
    };
    expect(
      (
        await enrollmentParser(provider)('助教换成Vivian，其他不动', {
          classCode: 'M1-9001',
          assistant: { name: 'Felix' },
        })
      ).assistant?.name,
    ).toBe('Vivian');
  });
  it('never infers confirmation from quoted or negated confirmation words', () => {
    expect(enrollmentConfirmation('确认开通')).toBe(true);
    for (const s of ['不用确认开通', '他说“确认开通”', '确认开通之前，先换助教', '不要开通'])
      expect(enrollmentConfirmation(s)).toBe(false);
  });
  it('rejects unsafe thresholds', () => {
    expect(() => parseEnrollmentText(paste.replace('80%', '180%'))).toThrow();
  });
});

describe('shared preview and confirm workflow', () => {
  it('only previews, without touching live files, passwords, roster or runtime', async () => {
    const h = fixture(),
      before = readFileSync(h.cfg, 'utf8');
    const p = await h.service.preview('web:alice', paste);
    expect(p).toMatchObject({
      ready: true,
      active: 3,
      matched: 3,
      inactive: ['名单外学生'],
      appConnected: true,
    });
    expect(readFileSync(h.cfg, 'utf8')).toBe(before);
    expect(h.store.config.groups).toHaveLength(1);
    expect(h.read(h.acc).individual).toHaveLength(1);
  });
  it('binds the assistant, not the student with the same English name', async () => {
    const h = fixture(),
      p = await h.service.preview('web:alice', paste);
    await h.service.confirm('web:alice', p.id);
    expect(h.read(h.cfg).groups[1]!.managerQq).toBe('60002');
    expect(h.store.students('20010').find((s) => s.qqId === '70003')?.active).toBe(1);
  });
  it('applies all settings, initializes enrollment, and activates runtime without restarting old classes', async () => {
    const h = fixture(),
      activated = vi.fn();
    h.service.onApplied(activated);
    const p = await h.service.preview('web:alice', paste),
      result = await h.service.confirm('web:alice', p.id);
    expect(result).toMatchObject({
      active: 3,
      runtimeApplied: true,
      account: { created: true, username: '60002' },
    });
    expect(result.account.initialPassword).toHaveLength(12);
    expect(h.read(h.cfg).customPreserve).toEqual({ value: true });
    expect(h.read(h.cfg).groups).toHaveLength(2);
    expect(h.read(h.ti).additionalClasses[0]).toMatchObject({
      mstClassId: 9001,
      dataSource: 'mst',
    });
    expect(h.read(h.th)['20010']).toEqual({ minutes: 90, recordings: 300, validRate: 80 });
    expect(h.read(h.acc).individual[0]).toEqual(h.account);
    expect(h.store.students('10010')[0]?.active).toBe(0);
    expect(h.store.students('20010').filter((s) => s.active)).toHaveLength(3);
    expect(activated).toHaveBeenCalledTimes(1);
  });
  it('reuses an existing account and preserves its password and original classes', async () => {
    const h = fixture(true),
      before = h.read(h.acc).individual[1]!,
      p = await h.service.preview('web:alice', paste);
    const r = await h.service.confirm('web:alice', p.id),
      after = h.read(h.acc).individual[1]!;
    expect(r.account).toEqual({ username: 'felix', created: false });
    expect(after.hash).toBe(before.hash);
    expect(after.salt).toBe(before.salt);
    expect(after.groupIds).toEqual(['10010', '20010']);
  });
  it('makes repeated confirmations idempotent including password issuance', async () => {
    const h = fixture(),
      p = await h.service.preview('web:alice', paste);
    const results = await Promise.all([
      h.service.confirm('web:alice', p.id),
      h.service.confirm('web:alice', p.id),
    ]);
    expect(results[0].account).toEqual(results[1].account);
    expect(h.read(h.cfg).groups).toHaveLength(2);
    expect(h.read(h.acc).individual).toHaveLength(2);
  });
  it('retries activation without repeating writes or creating a second account', async () => {
    const h = fixture(),
      listener = vi.fn().mockRejectedValueOnce(Error('not loaded')).mockResolvedValue(undefined);
    h.service.onApplied(listener);
    const p = await h.service.preview('web:alice', paste);
    const r = await h.service.confirm('web:alice', p.id);
    expect(r.runtimeApplied).toBe(false);
    expect((await h.service.confirm('web:alice', p.id)).runtimeApplied).toBe(true);
    expect(h.read(h.acc).individual).toHaveLength(2);
  });
  it('keeps unmatched students and does not block the rest of the class', async () => {
    const h = fixture();
    h.facts.members = h.facts.members.filter((m) => m.userId !== '70002');
    const p = await h.service.preview('web:alice', paste);
    expect(p).toMatchObject({ ready: true, active: 3, matched: 2, unmatched: ['虚构乙'] });
    await h.service.confirm('web:alice', p.id);
    expect(h.store.students('20010').find((s) => s.name === '虚构乙')).toMatchObject({ active: 1 });
  });
  it('does not require APP or assessment availability to open collection and the dashboard', async () => {
    const h = fixture();
    h.facts.mst = undefined;
    const p = await h.service.preview('web:alice', paste);
    expect(p.ready).toBe(true);
    expect(p.appConnected).toBe(false);
    expect((await h.service.confirm('web:alice', p.id)).appConnected).toBe(false);
    expect(h.read(h.ti).additionalClasses).toEqual([]);
  });
  it('leaves enrollment for the assistant to choose if no authoritative in-class list was supplied', async () => {
    const h = fixture(),
      p = await h.service.preview('web:alice', paste.split('班级名单')[0]!);
    expect(p.ready).toBe(true);
    expect(p.active).toBe(0);
    expect(p.inactive).toHaveLength(4);
  });
  it('asks only for genuinely missing assistant identity', async () => {
    const h = fixture();
    h.facts.members = h.facts.members.filter((m) => m.userId !== '60002');
    // Student Felix alone must not be promoted to assistant just because the assistant is missing.
    const p = await h.service.preview('web:alice', paste);
    expect(p.ready).toBe(false);
    expect(p.missing.join('')).toContain('助教');
  });
  it('replaces a preview token when edited and refuses the old token', async () => {
    const h = fixture(),
      p = await h.service.preview('web:alice', paste),
      next = await h.service.preview('web:alice', 'APP数据达标要求：80分钟，280次，75%', p.id);
    expect(next.id).not.toBe(p.id);
    expect(next.thresholds.minutes).toBe(80);
    await expect(h.service.confirm('web:alice', p.id)).rejects.toThrow('预览已失效');
  });
  it('rejects other actors, expiry, cancellation, and duplicate classes', async () => {
    const h = fixture(),
      p = await h.service.preview('web:alice', paste);
    await expect(h.service.confirm('web:bob', p.id)).rejects.toThrow('找不到');
    h.service.cancel('web:alice', p.id);
    await expect(h.service.confirm('web:alice', p.id)).rejects.toThrow();
    const p2 = await h.service.preview('web:alice', paste);
    h.advance();
    await expect(h.service.confirm('web:alice', p2.id)).rejects.toThrow();
    const p3 = await h.service.preview('web:alice', paste);
    await h.service.confirm('web:alice', p3.id);
    expect((await h.service.preview('web:alice', paste)).missing.join('')).toContain('已存在');
  });
  it('refuses stale file revisions rather than overwriting another teacher password change', async () => {
    const h = fixture(),
      p = await h.service.preview('web:alice', paste),
      changed = h.read(h.acc);
    changed.individual[0]!.hash = 'f'.repeat(64);
    writeJsonAtomic(h.acc, changed);
    await expect(h.service.confirm('web:alice', p.id)).rejects.toThrow('发生变化');
    expect(h.read(h.acc).individual[0]!.hash).toBe('f'.repeat(64));
    expect(h.read(h.cfg).groups).toHaveLength(1);
  });
  it('rolls back the candidate files if database initialization fails', async () => {
    const h = fixture(),
      before = [h.cfg, h.ti, h.th, h.acc].map((f) => readFileSync(f, 'utf8'));
    vi.spyOn(h.store, 'initializeAddedClass').mockImplementation(() => {
      throw Error('disk busy');
    });
    const p = await h.service.preview('web:alice', paste);
    await expect(h.service.confirm('web:alice', p.id)).rejects.toThrow('disk busy');
    expect([h.cfg, h.ti, h.th, h.acc].map((f) => readFileSync(f, 'utf8'))).toEqual(before);
  });
  it('uses the same preview/confirm path in private chat and ignores student requests', async () => {
    const h = fixture();
    expect(await h.service.handlePrivate('70001', paste)).toBeUndefined();
    expect(await h.service.handlePrivate('100001', paste)).toContain('开班预览');
    expect(h.read(h.cfg).groups).toHaveLength(1);
    expect(await h.service.handlePrivate('100001', '确认开通')).toContain('已开通');
    expect(h.read(h.cfg).groups).toHaveLength(2);
  });
});

describe('authenticated enrollment routes', () => {
  it.each([false, true])(
    'hot-loads the real dashboard and account on confirm (existing account=%s)',
    async (existing) => {
      const h = fixture(existing);
      const handle = await createAdminApp(
        loadConfig({
          NODE_ENV: 'test',
          LOG_LEVEL: 'silent',
          ADMIN_PASSWORD: 'owner-test-only',
          DATABASE_URL:
            'file:' + path.join(path.dirname(h.cfg), 'admin.sqlite').replaceAll('\\', '/'),
          CLASS_OPS_CONFIG_PATH: h.cfg,
          CLASS_OPS_DB_PATH: h.options.store.file,
          ADMIN_STAFF_CREDENTIALS_PATH: h.acc,
          TEACHING_SITE_CONFIG_PATH: h.ti,
        }),
        {} as OneBotHttpApi,
        'staff',
        undefined,
        h.service,
      );
      close.push(() => handle.close());
      const login = async (username: string, password: string) => {
        const r = await handle.app.inject({
          method: 'POST',
          url: '/admin/login',
          payload: { username, password },
        });
        expect(r.statusCode).toBe(302);
        return String(r.headers['set-cookie']).split(';')[0]!;
      };
      const cookie = await login(existing ? 'felix' : 'vivian', 'existing-pass');
      const request = async (url: string, body?: unknown) =>
        handle.app.inject({
          url,
          method: body ? 'POST' : 'GET',
          headers: { cookie },
          ...(body ? { payload: body as Record<string, unknown> } : {}),
        });
      expect((await handle.app.inject('/admin/api/class-enrollment/preview')).statusCode).toBe(404);
      expect(
        (
          await handle.app.inject({
            method: 'POST',
            url: '/admin/api/class-enrollment/preview',
            payload: { text: paste },
          })
        ).statusCode,
      ).toBe(401);
      expect((await request('/admin/classes/new')).statusCode).toBe(200);
      const p = (await request('/admin/api/class-enrollment/preview', { text: paste })).json<{
        id: string;
      }>();
      const r = (await request('/admin/api/class-enrollment/confirm', { id: p.id })).json<{
        runtimeApplied: boolean;
        account: { username: string; initialPassword?: string };
      }>();
      expect(r.runtimeApplied).toBe(true);
      const newCookie = await login(
        r.account.username,
        r.account.initialPassword ?? 'existing-pass',
      );
      const overview = await handle.app.inject({
        url: '/admin/api/class-ops/overview?groupId=20010',
        headers: { cookie: newCookie },
      });
      expect(overview.statusCode).toBe(200);
      expect(
        overview.json<{ roster: Array<{ active: number }> }>().roster.filter((s) => s.active),
      ).toHaveLength(3);
      if (existing)
        expect((await request('/admin/api/class-ops/overview?groupId=20010')).statusCode).toBe(200);
    },
  );
  it('serves the form, compiles its browser script, enforces actor scope and same-origin writes', async () => {
    new Script(ENROLLMENT_SCRIPT);
    const h = fixture(),
      app = Fastify();
    close.push(() => {
      void app.close();
    });
    registerEnrollmentRoutes(
      app,
      h.service,
      (q) => q.headers['x-test-actor'] as string | undefined,
    );
    expect((await app.inject('/admin/classes/new')).body).toContain('确认一次后开通');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/admin/api/class-enrollment/preview',
          payload: { text: paste },
        })
      ).statusCode,
    ).toBe(403);
    const headers = { 'x-test-actor': 'web:alice' },
      preview = await app.inject({
        method: 'POST',
        url: '/admin/api/class-enrollment/preview',
        headers,
        payload: { text: paste },
      });
    expect(preview.statusCode).toBe(200);
    const id = preview.json<{ id: string }>().id;
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/admin/api/class-enrollment/confirm',
          headers: { ...headers, origin: 'https://evil.test' },
          payload: { id },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/admin/api/class-enrollment/confirm',
          headers: { 'x-test-actor': 'web:bob' },
          payload: { id },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/admin/api/class-enrollment/confirm',
          headers,
          payload: { id },
        })
      ).json(),
    ).toMatchObject({ runtimeApplied: true, active: 3 });
  });
});

describe('verified QQ and MST discovery', () => {
  it('asks to join the target group rather than guessing membership', async () => {
    const discover = discoverEnrollment(
      {
        listJoinedGroupIds: async () => [],
        getGroupInfo: async () => ({ groupId: '20010', name: 'x' }),
        getGroupMemberList: async () => [],
      },
      () => undefined,
    );
    await expect(
      discover({ groupId: '20010', classCode: 'M1-9001' }, fixture().store.config),
    ).rejects.toThrow('拉进群');
  });
  it('follows real MST pagination and extracts only verified class-detail links', async () => {
    const pages: string[] = [];
    const client = new MstTeachingClient({
      enabled: true,
      baseUrl: 'https://example.test',
      classCode: 'M1-9001',
      groupId: '20010',
      classId: 0,
      ownerQq: '100001',
      pythonPath: '',
      credentialScript: '',
      renderer: '',
      artifactNode: '',
      databasePath: '',
      reportDirectory: '',
    });
    const fake = client as unknown as { getHtml(url: string): Promise<string> };
    vi.spyOn(fake, 'getHtml').mockImplementation(async (url) => {
      pages.push(url);
      return url.endsWith('page=1')
        ? '<tr><td><span>名称:</span><span>秋季M1-9001-Ava班</span></td><td><a href="/dc/v2/class/detail/9001?dateType=1">详情</a></td></tr><a href="/dc/v2/class/index?page=1&amp;page=2">2</a>'
        : '<tr><td>秋季M1-9002Erin班</td><td><a href="/dc/v2/class/detail/9002">详情</a></td></tr>';
    });
    expect(await client.listClasses()).toMatchObject([
      { id: 9001, classCode: 'M1-9001' },
      { id: 9002, classCode: 'M1-9002' },
    ]);
    expect(pages).toHaveLength(2);
    client.close();
  });
});
