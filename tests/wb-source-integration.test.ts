import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { scryptSync } from 'node:crypto';
import path from 'node:path';
import { ClassOpsStore, type OpsStudent } from '../src/class-ops/store.js';
import { classOpsConfigSchema } from '../src/class-ops/config.js';
import {
  applyHidden,
  filterRoster,
  setHiddenNames,
  visibilityFileFor,
} from '../src/class-ops/visibility.js';
import { exemptNames, withoutExempt } from '../src/class-ops/exemptions.js';
import { getThresholds, setThresholds, thresholdsFileFor } from '../src/class-ops/thresholds.js';
import { practiceReport, type PracticeReport } from '../src/class-ops/teaching-policy.js';
import { planWebsiteRoster } from '../src/class-ops/website-roster.js';
import { MstTeachingClient } from '../src/class-ops/mst-client.js';
import { createAdminApp } from '../src/admin/admin-app.js';
import { loadConfig } from '../src/config/env.js';
import type { OneBotHttpApi } from '../src/onebot/types.js';
import type { TeachingSiteConfig } from '../src/class-ops/teaching-site-client.js';
import { readTeachingConfigs } from '../src/class-ops/teaching-automation.js';
import { assessmentHeadingScene, dailyTaskConflict } from '../src/class-ops/daily-task-policy.js';
import { OwnerGroupMessenger } from '../src/class-ops/owner-messenger.js';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
function scratch() {
  const dir = mkdtempSync(path.join(tmpdir(), 'echo-060-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function config() {
  return classOpsConfigSchema.parse({
    enabled: true,
    ownerQq: '800',
    outboundGroupNotificationsEnabled: true,
    groups: [
      {
        id: '100',
        name: '测试班甲',
        classCode: 'M1-9001',
        managerQq: '90001',
        coManagerQqs: ['90002'],
        staff: [
          { qqId: '90001', name: '助教甲', role: '助教' },
          { qqId: '90002', name: '助教乙', role: '助教' },
        ],
        roster: [
          { qqId: '10001', name: '测试甲', active: true },
          { qqId: '10002', name: '测试乙', active: true },
        ],
      },
      {
        id: '200',
        name: '测试班乙',
        classCode: 'M1-9002',
        managerQq: '90002',
        staff: [{ qqId: '90002', name: '助教乙', role: '助教' }],
        roster: [],
      },
      {
        id: '300',
        name: '未授权班',
        classCode: 'M1-9003',
        managerQq: '90003',
        staff: [{ qqId: '90003', name: '助教丙', role: '助教' }],
        roster: [],
      },
    ],
    integrations: {
      appPractice: { enabled: false, times: [], timezone: 'Asia/Shanghai', reason: '' },
      assessmentReminders: { enabled: false, leadMinutes: 5, reason: '' },
    },
  });
}
function report(): PracticeReport {
  return {
    day: '2026-11-19',
    slot: '最终',
    final: true,
    asOf: '2026-11-20 00:01:00',
    thresholds: { minutes: 70, recordings: 260, validRate: 75 },
    counts: { pass: 4, fail: 0, nodata: 0 },
    rows: [0, 1, 2, 3].map((i) => ({
      qqId: String(i),
      name: `测试${i}`,
      minutes: 100 - i,
      recordings: 300,
      validRate: 90,
      status: 'pass',
      order: i,
    })),
    rankings: { minutes: ['0', '1', '2'], recordings: ['0', '1', '2'], validRate: ['0', '1', '2'] },
  };
}
const teaching: TeachingSiteConfig = {
  enabled: true,
  baseUrl: 'https://example.invalid/',
  classId: 0,
  mstClassId: 99,
  classCode: 'M1-9001',
  groupId: '100',
  ownerQq: '800',
  pythonPath: 'unused',
  credentialScript: 'unused',
  artifactNode: 'unused',
  renderer: 'unused',
  reportDirectory: 'unused',
  databasePath: ':memory:',
  dataSource: 'mst',
};
function requestUrl(input: Parameters<typeof fetch>[0]): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

describe('0.6.0 business regressions', () => {
  it('rechecks the exemption before a confirmed APP notification and preserves the report', async () => {
    const dir = scratch(),
      store = new ClassOpsStore(path.join(dir, 'ops.db'), config());
    cleanup.push(() => store.close());
    const send = vi.fn(async () => 'test-receipt'),
      messenger = new OwnerGroupMessenger(store, send);
    messenger.prepare(
      'preview-1',
      '100',
      { action: 'group_send', audience: 'named', messageText: '请补练习' },
      undefined,
      undefined,
      { ids: ['10001'], description: 'APP数据', practiceReminder: true },
    );
    expect(messenger.hasPending()).toBe(true);
    writeFileSync(path.join(dir, 'class-exemptions.json'), JSON.stringify({ '100': ['测试甲'] }));
    expect(await messenger.confirm('确认发送')).toContain('配置已变化');
    expect(send).not.toHaveBeenCalled();
  });
  it('links only the agreed same-week summary aliases, retaining submissions and other lessons', () => {
    const store = new ClassOpsStore(':memory:', config());
    cleanup.push(() => store.close());
    const event = {
      seq: 1,
      messageId: 'summary-original',
      groupId: '100',
      userId: '10001',
      text: '大学规划总结\n我确认了自己的目标，并且安排了练习时间。',
      atAll: false,
      attempts: 0,
      sentAt: '2026-11-18T10:00:00.000Z',
    };
    const old = store.upsertTask(event, {
      kind: 'daily',
      title: '大学规划总结',
      day: '2026-11-18',
    });
    store.submit(event, old);
    const other = store.upsertTask(
      { ...event, messageId: 'other-lesson' },
      { kind: 'daily', title: '英语课后总结', day: '2026-11-18' },
    );
    const context = {
      examId: 99,
      scene: 'meeting' as const,
      start: '2026-11-16',
      end: '2026-11-22',
      receiveUntil: Date.parse('2026-11-24T12:00:00+08:00'),
    };
    const current = store.upsertAssessmentTask('100', context, '老师总结日精进', Date.now());
    expect(store.summary(current.id).completed).toBe(1);
    expect(store.task(old)?.id).toBe(current.id);
    expect(store.task(other)?.status).toBe('active');
    const late = { ...event, seq: 2, userId: '10002', messageId: 'summary-late' };
    store.submit(late, current.id);
    store.upsertAssessmentTask('100', context, '老师总结日精进', Date.now());
    expect(store.summary(current.id).completed).toBe(2);
  });
  it('permits an empty visible roster and refills rankings using a consistent normalized name', () => {
    const original = report(),
      result = applyHidden(original, [' 测试0（家长） ']);
    expect(result.rows).toHaveLength(3);
    expect(result.rankings.minutes).toEqual(['1', '2', '3']);
    expect(applyHidden(result, ['测试0'])).toEqual(result);
    expect(original.rows).toHaveLength(4);
    expect(
      filterRoster(
        original.rows,
        original.rows.map((r) => r.name),
      ),
    ).toEqual([]);
    expect(
      applyHidden(
        original,
        original.rows.map((r) => r.name),
      ),
    ).toMatchObject({
      rows: [],
      counts: { pass: 0, fail: 0, nodata: 0 },
      rankings: { minutes: [], recordings: [], validRate: [] },
    });
  });
  it('retains real scores for exempt students and accepts both existing exemption formats', () => {
    const dir = scratch(),
      database = path.join(dir, 'ops.db');
    writeFileSync(
      path.join(dir, 'class-exemptions.json'),
      JSON.stringify({ '100': ['测试0', { name: '测试1', reason: '已有约定' }] }),
    );
    const original = report();
    expect(withoutExempt(original.rows, exemptNames(database, '100')).map((r) => r.qqId)).toEqual([
      '2',
      '3',
    ]);
    expect(original.counts.pass).toBe(4);
    expect(original.rows[0]?.status).toBe('pass');
    expect(JSON.stringify(original)).not.toContain('免催');
  });
  it('keeps hidden restrictions across sync, malformed settings and restart', () => {
    const dir = scratch(),
      database = path.join(dir, 'ops.db'),
      file = visibilityFileFor(database);
    let store = new ClassOpsStore(database, config());
    setHiddenNames(file, '100', ['测试甲']);
    store.applyWebsiteRoster('100', store.students('100'));
    expect(store.students('100').find((s) => s.name === '测试甲')?.active).toBe(0);
    store.close();
    writeFileSync(file, 'invalid json');
    store = new ClassOpsStore(database, config());
    cleanup.push(() => store.close());
    store.applyWebsiteRoster(
      '100',
      store.students('100').map((s) => ({ ...s, active: 1 })),
    );
    expect(store.students('100').find((s) => s.name === '测试甲')?.active).toBe(0);
  });
  it('uses class thresholds including 0% valid-rate without corrupting other classes', () => {
    const file = thresholdsFileFor(path.join(scratch(), 'ops.db'));
    setThresholds(file, '100', { minutes: 1, recordings: 0, validRate: 0 });
    expect(getThresholds(file, '100')).toEqual({ minutes: 1, recordings: 0, validRate: 0 });
    expect(getThresholds(file, '200')).toEqual({ minutes: 70, recordings: 260, validRate: 75 });
    const roster: OpsStudent[] = [
      { groupId: '100', qqId: '1', name: '测试甲', displayName: '甲', active: 1 },
    ];
    expect(
      practiceReport(
        {
          ok: true,
          day: '2026-11-19',
          snap: 'live',
          students: [{ name: '测试甲', st: 'pass', practice_min: 1, record_cnt: 0, valid_rate: 0 }],
          rule: { min_practice: 1, min_record: 0, min_valid: 0, from_day: '2026-11-01' },
        },
        roster,
        { day: '2026-11-19', slot: '查询', final: false, asOf: '' },
        { useWebsiteRule: true },
      ).counts.pass,
    ).toBe(1);
  });
  it('does not confuse a longer Chinese name or bind two names to one QQ', () => {
    const detail = {
      students: [
        { id: 1, name: '张三', status: 'active', qq: '' },
        { id: 2, name: '张三丰', status: 'active', qq: '' },
      ],
    };
    const plan = planWebsiteRoster(detail, '100', [], [{ userId: '10001', card: '张三丰' }]);
    expect(plan.roster.map((s) => s.qqId)).toEqual(['site:1', '10001']);
    expect(
      planWebsiteRoster(detail, '100', [], [{ userId: '10001', card: '张三', nickname: '张三丰' }])
        .changes,
    ).toEqual([]);
  });
  it('treats the approved list as authoritative and preserves an absent expected name as no-data', () => {
    const detail = {
      students: [
        { id: 1, name: '测试甲', status: 'active', qq: '' },
        { id: 2, name: '网站多出的人', status: 'active', qq: '' },
      ],
    };
    const plan = planWebsiteRoster(detail, '100', [], [], new Set(), ['测试甲', '测试乙']);
    expect(plan.roster.map((s) => s.name)).toEqual(['测试甲', '测试乙']);
    expect(plan.roster[1]?.active).toBe(0);
    expect(planWebsiteRoster(detail, '100', [], [], new Set(), []).roster).toEqual([]);
  });
  it('recognizes the agreed university-planning summary as a teacher-summary submission, preserving other conflicts', () => {
    expect(assessmentHeadingScene('大学规划总结\n姓名：测试甲')).toBe('meeting');
    expect(
      dailyTaskConflict('大学规划总结', { kind: 'daily', title: '老师总结日精进' }),
    ).toBeUndefined();
    expect(dailyTaskConflict('大学规划总结', { kind: 'daily', title: '文本考核日精进' })).toContain(
      '类型不符',
    );
  });
  it('supports practice-only MST classes without inventing teaching-site IDs or teachers', () => {
    const file = path.join(scratch(), 'teaching.json');
    writeFileSync(
      file,
      JSON.stringify({
        ...teaching,
        additionalClasses: [{ groupId: '200', classCode: 'M1-9002', mstClassId: 100 }],
      }),
    );
    expect(readTeachingConfigs(file, config())[1]).toMatchObject({
      classId: 0,
      mstClassId: 100,
      dataSource: 'mst',
      reflectionRemindersEnabled: false,
    });
  });
});

describe('MST fetch evidence', () => {
  function mockFetch() {
    vi.stubEnv('MST_USER', 'test-user');
    vi.stubEnv('MST_PASS', 'test-password');
    const html =
      '<table><tr><td>学员ID: 1 名字: 测试甲</td><td>x</td><td>x</td><td>70 分钟</td><td>260 次</td><td>75%</td></tr></table>';
    const fetcher = vi.fn<typeof fetch>(async (input) =>
      requestUrl(input).endsWith('/login')
        ? new Response('', {
            status: 302,
            headers: { 'set-cookie': 'JSESSIONID=test-only; Path=/' },
          })
        : new Response(html),
    );
    vi.stubGlobal('fetch', fetcher);
    return fetcher;
  }
  it('actually fetches the requested historical date before claiming sync succeeded', async () => {
    const fetcher = mockFetch(),
      source = new MstTeachingClient(teaching);
    cleanup.push(() => source.close());
    const sync = await source.syncState('2026-11-17', true);
    expect(sync).toMatchObject({
      timestampKind: 'fetched',
      rows: [{ day: '2026-11-17', snap: 'final', status: 'ok' }],
    });
    expect(
      fetcher.mock.calls.some(([url]) => requestUrl(url).includes('selectedDate=2026-11-17')),
    ).toBe(true);
    const result = await source.practice('2026-11-17', true, {
      minutes: 90,
      recordings: 300,
      validRate: 80,
    });
    expect(result).toMatchObject({
      students: [{ st: 'fail', practice_min: 70 }],
      rule: { min_practice: 90 },
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('does not fabricate success when fetching the roster fails', async () => {
    const fetcher = mockFetch();
    fetcher.mockRejectedValue(new Error('offline'));
    const source = new MstTeachingClient(teaching);
    cleanup.push(() => source.close());
    await expect(source.syncState('2026-11-17')).rejects.toThrow('offline');
  });
});

describe('account and class-settings HTTP integration', () => {
  async function fixture() {
    const dir = scratch(),
      access = path.join(dir, 'credentials.json'),
      ops = path.join(dir, 'config.json');
    writeFileSync(ops, JSON.stringify(config()));
    const salt = '1'.repeat(32),
      password = 'Original123';
    const credential = (username: string, qqId: string, extra: object) => ({
      username,
      qqId,
      salt,
      hash: scryptSync(password, salt, 32).toString('hex'),
      ...extra,
    });
    writeFileSync(
      access,
      JSON.stringify({
        individual: [
          credential('90001', '90001', { groupId: '100' }),
          credential('90002', '90002', { groupIds: ['100', '200', '300'] }),
        ],
      }),
    );
    const handle = await createAdminApp(
      loadConfig({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        ADMIN_PASSWORD: 'owner-test-only',
        CLASS_OPS_CONFIG_PATH: ops,
        CLASS_OPS_DB_PATH: path.join(dir, 'ops.db'),
        ADMIN_STAFF_CREDENTIALS_PATH: access,
        TEACHING_SITE_CONFIG_PATH: path.join(dir, 'absent.json'),
      }),
      {} as OneBotHttpApi,
      'staff',
    );
    cleanup.push(() => handle.close());
    const login = async (username: string, value = password) => {
      const r = await handle.app.inject({
        method: 'POST',
        url: '/admin/login',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({ username, password: value }).toString(),
      });
      return { r, cookie: String(r.headers['set-cookie']).split(';')[0]! };
    };
    const get = (url: string, cookie: string) => handle.app.inject({ url, headers: { cookie } });
    const change = (cookie: string, newPassword: string, extra: Record<string, string> = {}) =>
      handle.app.inject({
        method: 'POST',
        url: '/admin/api/account/password',
        headers: { cookie, ...extra },
        payload: { oldPassword: password, newPassword },
      });
    return { access, handle, login, get, change };
  }
  it('accepts numeric logins, legacy and multi-class schemas with verified internal collaboration', async () => {
    const h = await fixture(),
      a = await h.login('90001'),
      b = await h.login('90002');
    expect(a.r.statusCode).toBe(302);
    expect(b.r.statusCode).toBe(302);
    const result = await h.get('/admin/api/class-ops/classes', b.cookie);
    expect(result.json<{ groups: Array<{ id: string }> }>().groups.map((g) => g.id)).toEqual([
      '100',
      '200',
      '300',
    ]);
    expect((await h.get('/admin/api/class-ops/thresholds?groupId=300', b.cookie)).statusCode).toBe(
      200,
    );
  });
  it('revokes other sessions on password change and preserves simultaneous updates to different users', async () => {
    const h = await fixture(),
      a = await h.login('90001'),
      old = await h.login('90001'),
      b = await h.login('90002');
    const changed = await Promise.all([
      h.change(a.cookie, 'Changed123A'),
      h.change(b.cookie, 'Changed123B'),
    ]);
    expect(changed.map((r) => r.statusCode)).toEqual([200, 200]);
    expect((await h.get('/admin/api/class-ops/classes', old.cookie)).statusCode).toBe(401);
    expect((await h.login('90001', 'Changed123A')).r.statusCode).toBe(302);
    expect((await h.login('90002', 'Changed123B')).r.statusCode).toBe(302);
    const saved = JSON.parse(readFileSync(h.access, 'utf8')) as {
      individual: Array<{ username: string; hash: string; salt: string }>;
    };
    for (const user of saved.individual)
      expect(user.hash).toBe(
        scryptSync(
          user.username === '90001' ? 'Changed123A' : 'Changed123B',
          user.salt,
          32,
        ).toString('hex'),
      );
  });
  it('rejects cross-origin changes and permits verified internal cross-class settings edits', async () => {
    const h = await fixture(),
      user = await h.login('90001');
    expect(
      (await h.change(user.cookie, 'Changed123A', { origin: 'https://untrusted.invalid' }))
        .statusCode,
    ).toBe(403);
    const write = (groupId: string) =>
      h.handle.app.inject({
        method: 'POST',
        url: '/admin/api/class-ops/thresholds',
        headers: { cookie: user.cookie },
        payload: { groupId, minutes: 90, recordings: 300, validRate: 80 },
      });
    expect((await write('100')).statusCode).toBe(200);
    expect((await write('200')).statusCode).toBe(200);
    expect(
      (await h.get('/admin/api/class-ops/thresholds?groupId=100', user.cookie)).json(),
    ).toEqual({ thresholds: { minutes: 90, recordings: 300, validRate: 80 } });
  });
});
