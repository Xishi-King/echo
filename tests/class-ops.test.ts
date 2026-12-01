import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { scryptSync } from 'node:crypto';
import path from 'node:path';
import { classOpsConfigSchema, shanghaiDay, type ClassOpsConfig } from '../src/class-ops/config.js';
import { ClassOpsStore, naturalDayDueAt, type OpsEvent } from '../src/class-ops/store.js';
import { planRetiredCleanup, applyRetiredCleanup } from '../src/class-ops/retired-cleanup.js';
import { ClassOpsService } from '../src/class-ops/service.js';
import { LlmOpsInterpreter, type OpsInterpreter } from '../src/class-ops/model.js';
import { sloganMatches, parseChain, validSlogan } from '../src/class-ops/rules.js';
import { CLASS_OPS_SCRIPT, registerClassOpsRoutes } from '../src/admin/class-ops-routes.js';
import { createAdminApp } from '../src/admin/admin-app.js';
import { loadConfig } from '../src/config/env.js';
import type { OneBotMessageEvent, OneBotHttpApi } from '../src/onebot/types.js';
import { OneBotHttpClient } from '../src/onebot/http-client.js';
import type { LlmProvider } from '../src/llm/llm-provider.js';
import { MessageRouter } from '../src/router/message-router.js';
import { TriggerChecker } from '../src/router/trigger-checker.js';
import { dailyTaskConflict } from '../src/class-ops/daily-task-policy.js';
import { DailyHistoryBackfill } from '../src/class-ops/history-backfill.js';
import type { PracticeReport } from '../src/class-ops/teaching-policy.js';
import { ClassHandoffWorkflow } from '../src/class-ops/handoff-workflow.js';
import { StaffQqVerification } from '../src/admin/staff-qq-verification.js';
import { ClassGraduationService } from '../src/class-ops/graduation.js';
import {
  classGeneratedReports,
  removeClassGeneratedReports,
} from '../src/class-ops/graduation-local.js';
import type { PrismaClient } from '@prisma/client';

const config: ClassOpsConfig = {
  enabled: true,
  ownerQq: '800',
  groups: [
    {
      id: '100',
      name: '测试班',
      classCode: 'M1-9001',
      staff: [
        { qqId: '900', name: '测试老师', role: '教师' },
        { qqId: '902', name: '测试助教', role: '助教' },
      ],
      roster: Array.from({ length: 40 }, (_, i) => ({
        name: i === 0 ? '测试甲' : i === 1 ? '测试乙' : `学员${i + 1}`,
        qqId: String(4000 + i),
        displayName: i === 0 ? '测试甲 Alice' : `学员${i + 1}`,
        active: true,
      })),
    },
  ],
  integrations: {
    appPractice: {
      enabled: false,
      times: ['14:00', '18:00', '20:00', '22:00'],
      timezone: 'Asia/Shanghai',
      reason: '等待演示',
    },
    assessmentReminders: { enabled: false, leadMinutes: 5, reason: '等待排课' },
  },
  outboundGroupNotificationsEnabled: false,
};
const logger = Fastify({ logger: false }).log;

describe('daily operations reconciliation and access', () => {
  it('opens a blank teacher onboarding notice without dashboard or model, and links a repeated source only once', async () => {
    const s = store(),
      { svc, m } = service(s);
    const template =
      '🌱 M1-9001｜开班前见面日精进模板\n姓名：\n① 今日核心收获（3点）\n② 今日感受与反思\n③ 学习目标与具体行动落地';
    svc.capture(event(template, '4000'));
    svc.capture(event(template.replace('姓名：', '姓名：张老师'), '900'));
    svc.capture(
      event(template.replace('姓名：', '姓名：（张老师）') + '\n请大家参考写法。', '900'),
    );
    await svc.drain();
    expect(s.tasks('100')).toHaveLength(0);
    const first = event(template, '900'),
      repeat = event(template, '900');
    svc.capture(first);
    await svc.drain();
    svc.capture(repeat);
    await svc.drain();
    const tasks = s.tasks('100', 'daily');
    expect(tasks).toHaveLength(1);
    expect(s.sourceTasks('100', String(first.message_id))).toEqual([tasks[0]!.id]);
    expect(s.sourceTasks('100', String(repeat.message_id))).toEqual([tasks[0]!.id]);
    expect(m.notice).not.toHaveBeenCalled();
  });

  it('clears only the confirmed class after verified archive and teacher receipts, never after an uncertain send', async () => {
    const cfg = structuredClone(config);
    cfg.groups.push({ ...cfg.groups[0]!, id: '200', classCode: 'M1-9007' });
    cfg.groups[0]!.staff.push(
      { qqId: '902', name: '第二位老师', role: '表演课老师' },
      { qqId: '903', name: '仅助教', role: '班级助教' },
      { qqId: '900', name: '测试老师', role: '文本课老师' },
    );
    const s = new ClassOpsStore(':memory:', cfg);
    stores.push(s);
    const seed = (groupId: string) => {
      const original = saved('日精进\n我今天练习了完整的英文自我介绍。', '4000', { groupId });
      const id = s.upsertTask(original, {
        kind: 'daily',
        title: '课后日精进',
        day: shanghaiDay(new Date()),
      });
      s.capture(original);
      const pending = s.next()!;
      s.submit(pending, id);
      s.finish(pending.seq);
      return id;
    };
    const a = seed('100'),
      b = seed('200'),
      order: string[] = [];
    const build = vi.fn(async (_data: ReturnType<ClassOpsStore['graduationReflections']>) => {
      order.push('build');
      return { file: 'example.xlsx', sha256: 'good' };
    });
    const clearChatAndTeaching = vi.fn(async (id: string) => {
      order.push('clear:' + id);
    });
    const sendFile = vi.fn(async (qq: string) => {
      order.push('send:' + qq);
      return 'receipt';
    });
    const service = new ClassGraduationService({
      store: s,
      checkDetached: async () => {},
      build,
      hash: async () => 'good',
      friends: async () => ['900', '902', '903'],
      sendFile,
      handoffIds: async () => [],
      clearChatAndTeaching,
    });
    expect(service.preview('100')).toMatchObject({
      confirmed: 1,
      teachers: ['测试老师', '第二位老师'],
    });
    await expect(service.run('100', '结班 M1-9007')).rejects.toThrow('班级确认');
    expect(build).not.toHaveBeenCalled();
    await service.run('100', '结班 M1-9001');
    expect(order).toEqual(['build', 'send:900', 'send:902', 'clear:100']);
    expect(s.isGraduated('100')).toBe(true);
    expect(s.teachingArchiveCounts('100')).toMatchObject({
      roster: 0,
      tasks: 0,
      events: 0,
      submissions: 0,
    });
    expect(s.task(a)).toBeUndefined();
    expect(s.task(b)).toBeDefined();
    await service.run('100', '结班 M1-9001');
    expect(sendFile).toHaveBeenCalledTimes(2);
    sendFile.mockRejectedValueOnce(new Error('网络断开'));
    await expect(service.run('200', '结班 M1-9007')).rejects.toThrow('网络断开');
    await expect(service.run('200', '结班 M1-9007')).rejects.toThrow('未确认');
    expect(s.isGraduated('200')).toBe(false);
    expect(s.task(b)).toBeDefined();
    expect(clearChatAndTeaching).toHaveBeenCalledTimes(1);
    expect(sendFile).toHaveBeenCalledTimes(3);
  });

  it('clears only identified generated practice files and never a sibling or nested class report', async () => {
    const folder = realpathSync(mkdtempSync(path.join(tmpdir(), 'echo-graduation-')));
    closes.push(async () => {
      rmSync(folder, { recursive: true, force: true });
    });
    const root = path.join(folder, 'reports'),
      day = '2026-11-05_final_1794322434189';
    const own = path.join(root, day),
      nested = path.join(root, 'M1-2222', day);
    const mixed = path.join(root, '2026-11-06_final_1794322434189');
    for (const dir of [own, nested, mixed]) mkdirSync(dir, { recursive: true });
    const ownReport = path.join(own, '1111_APP_2026-11-05_最终.xlsx');
    const ownInput = path.join(own, 'input.json');
    const otherReport = path.join(own, '2222_APP_2026-11-05_最终.xlsx');
    const nestedReport = path.join(nested, '2222_APP_2026-11-05_最终.xlsx');
    const mixedInput = path.join(mixed, 'input.json');
    const mixedReport = path.join(mixed, '1111_APP_2026-11-06_最终.xlsx');
    for (const file of [ownReport, otherReport, nestedReport, mixedReport])
      writeFileSync(file, 'synthetic');
    writeFileSync(ownInput, JSON.stringify({ classCode: 'M1-1111' }));
    writeFileSync(mixedInput, JSON.stringify({ classCode: 'M1-2222' }));
    expect(await classGeneratedReports(folder, root, 'M1-1111')).toEqual([ownInput, ownReport]);
    await expect(classGeneratedReports(folder, folder, 'M1-1111')).rejects.toThrow('超出');
    await removeClassGeneratedReports(folder, root, 'M1-1111');
    expect(
      [ownInput, ownReport, otherReport, nestedReport, mixedInput, mixedReport].map(existsSync),
    ).toEqual([false, false, true, true, true, true]);
  });

  it('requires an owner preview and refreshes it when onboarding evidence changes', async () => {
    const s = store(),
      app = Fastify();
    closes.push(() => app.close());
    registerClassOpsRoutes(app, s, undefined, (q) =>
      q.headers['x-fixture-owner'] ? undefined : ['100'],
    );
    const source = saved('开班前见面日精进\n请大家把见面的感受发到群里。', '900');
    const first = saved('开班前见面日精进\n今天我练习了自我介绍。');
    s.capture(source);
    s.capture(first);
    const post = (data: object, owner = true) =>
      app.inject({
        method: 'POST',
        url: '/admin/api/class-ops/onboarding',
        headers: owner ? { 'x-fixture-owner': '1' } : {},
        payload: { groupId: '100', messageId: source.messageId, ...data },
      });
    expect((await post({ action: 'register' })).statusCode).toBe(409);
    expect((await post({ action: 'preview' }, false)).statusCode).toBe(403);
    expect((await post({ action: 'preview', messageId: first.messageId })).statusCode).toBe(409);
    const a = (await post({ action: 'preview' })).json().preview;
    expect(a).toMatchObject({
      title: '开班前见面日精进',
      sourceAuthor: '测试老师',
      sourceId: source.messageId,
      candidateCount: 1,
      examples: [{ name: '测试甲', messageId: first.messageId, excerpt: first.text }],
    });
    expect(a.roster).toHaveLength(40);
    expect(s.tasks('100')).toHaveLength(0);
    s.capture(saved('开班前见面日精进\n我复盘了怎么规划英语练习。', '4001'));
    expect((await post({ action: 'register', token: a.token })).statusCode).toBe(409);
    const b = (await post({ action: 'preview' })).json().preview;
    expect(b.candidateCount).toBe(2);
    expect((await post({ action: 'register', token: b.token })).statusCode).toBe(200);
    expect((await post({ action: 'preview' })).json().preview.registeredId).toBeTruthy();
    expect(s.tasks('100')).toHaveLength(1);
  });

  it('previews retained teaching counts for one class without calling archive cleanup', async () => {
    const cfg = structuredClone(config);
    cfg.groups.push({ ...cfg.groups[0]!, id: '200', classCode: 'M1-9007' });
    const s = new ClassOpsStore(':memory:', cfg),
      app = Fastify();
    stores.push(s);
    closes.push(() => app.close());
    const event100 = saved(),
      event200 = saved('其他班测试', '4000', { groupId: '200' });
    const id = s.upsertTask(event100, {
      kind: 'daily',
      title: '本班日精进',
      day: shanghaiDay(new Date()),
    });
    s.capture(event100);
    s.capture(event200);
    s.submit(event100, id);
    s.upsertTask(event200, { kind: 'daily', title: '其他班日精进', day: shanghaiDay(new Date()) });
    const clear = vi.fn(async () => ({ messages: 1 }));
    registerClassOpsRoutes(
      app,
      s,
      undefined,
      (q) => (q.headers['x-fixture-owner'] ? undefined : ['100']),
      undefined,
      false,
      { preview: async () => ({ messages: 7 }), clear },
    );
    const request = (payload: object, owner = true) =>
      app.inject({
        method: 'POST',
        url: '/admin/api/class-ops/memory',
        headers: owner ? { 'x-fixture-owner': '1' } : {},
        payload: { groupId: '100', ...payload },
      });
    expect((await request({ action: 'preview' }, false)).statusCode).toBe(403);
    expect((await request({ action: 'preview' })).json()).toMatchObject({
      counts: { messages: 7 },
      clearable: ['chat'],
      teachingCounts: { events: 1, tasks: 1, submissions: 1, roster: 40 },
    });
    expect(
      (await request({ action: 'clear', scope: 'teaching', confirmation: '清理 M1-9001' }))
        .statusCode,
    ).toBe(403);
    expect(clear).not.toHaveBeenCalled();
  });
  it('rechecks a missed onboarding reflection only against a verified class task and literal evidence', async () => {
    const s = store(),
      { svc, m } = service(s);
    const evidence = '我学会了如何介绍自己的兴趣';
    const text = '开班前见面日精进\n今天测试老师讲了练习方法，' + evidence + '，接下来会多练口语。';
    svc.capture(event(text));
    await svc.drain();
    expect(s.reviewEvents()[0]).toMatchObject({
      error: expect.stringContaining('开班前见面待绑定'),
    });
    const student = saved(text),
      teacher = saved('开班前见面日精进\n请大家提交。', '900');
    s.capture(student);
    s.capture(teacher);
    expect(s.registerOnboardingTask('100', student.messageId)).toBeUndefined();
    const id = s.registerOnboardingTask('100', teacher.messageId)!;
    expect(id).toBeTruthy();
    vi.mocked(m.submission).mockImplementation(async (e) => ({
      isSubmission: true,
      taskId: id,
      confidence: 0.98,
      evidence: e.userId === '4000' ? evidence : '捏造证据',
    }));
    await svc.drain();
    svc.capture(event(text, '4001'));
    await svc.drain();
    expect(s.summary(id).completed).toBe(1);
    expect(s.reviewEvents()[0]).toMatchObject({ error: expect.stringContaining('证据不足') });
    const checked = s.summary(id).rows.find((r) => r.completed)!;
    expect(
      s.getOperationalState('reflection-evidence:100:' + checked.sourceId + ':' + id),
    ).toContain(evidence);
    expect(s.registerOnboardingTask('100', teacher.messageId)).toBe(id);
  });

  it('scopes dashboard data and denies shared accounts operational writes', async () => {
    const cfg = structuredClone(config);
    cfg.groups.push({ ...cfg.groups[0]!, id: '200', classCode: 'M1-9007', statisticsOnly: true });
    const s = new ClassOpsStore(':memory:', cfg),
      app = Fastify();
    stores.push(s);
    const teaching = new Map([
      ['100', { status: () => ({ enabled: true }), file: () => undefined }],
    ]);
    const transition = vi.fn(async () => true);
    registerClassOpsRoutes(
      app,
      s,
      teaching,
      (q) => (q.headers['x-fixture-owner'] ? undefined : ['200']),
      {
        list: async (id) => [{ id }],
        transition,
      },
      false,
      undefined,
      (q) => (q.headers['x-fixture-owner'] ? 'owner:fixture' : undefined),
    );
    closes.push(() => app.close());
    const req = (name: string, payload: Record<string, unknown>, owner = false) =>
      app.inject({
        method: 'POST',
        url: '/admin/api/class-ops/' + name,
        payload,
        headers: owner ? { 'x-fixture-owner': '1' } : {},
      });
    const overview = await app.inject('/admin/api/class-ops/today?groupId=200');
    expect(overview.json().classes).toHaveLength(1);
    expect(overview.json().handoffs).toEqual([{ id: '200' }]);
    expect(overview.json().privateHandoffs).toEqual([]);
    expect((await app.inject('/admin/api/class-ops/today?groupId=100')).statusCode).toBe(403);
    expect((await req('pause', { groupId: '100', paused: true })).statusCode).toBe(403);
    expect((await req('pause', { groupId: '100', paused: true }, true)).statusCode).toBe(200);
    expect(s.automationPaused('100')).toBe(true);
    expect(s.automationPaused('200')).toBe(false);
    expect((await req('handoff', { groupId: '200', id: 'test', action: 'claim' })).statusCode).toBe(
      403,
    );
    expect(
      (await req('handoff', { groupId: '100', id: 'test', action: 'claim' }, true)).statusCode,
    ).toBe(200);
    expect(transition).toHaveBeenCalledWith('100', 'test', 'claim', 'owner:fixture');
    expect((await req('surf', { groupId: '100', enabled: true }, true)).statusCode).toBe(409);
  });

  it('notifies once per new overdue ticket and only resolves verified staff quotes', async () => {
    const s = store();
    let now = Date.now(),
      open = true;
    const id = 'ticket-test';
    const findMany = vi.fn(async ({ where }: { where: { groupId: unknown } }) =>
      open && where.groupId !== null ? [{ id, groupId: '100', userId: '4000' }] : [],
    );
    const findFirst = vi.fn(async () => (open ? { id } : null));
    const updateMany = vi.fn(async () => {
      open = false;
      return { count: 1 };
    });
    const send = vi.fn(async (qq: string, _text: string) => 'test-' + qq);
    const workflow = new ClassHandoffWorkflow({
      prisma: { handoffRecord: { findMany, findFirst, updateMany } } as unknown as PrismaClient,
      store: s,
      logger,
      send,
      now: () => now,
    });
    const enabled = now;
    now += 3600001;
    await workflow.check();
    await workflow.check();
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          createdAt: { gte: new Date(enabled), lte: new Date(now - 3600000) },
        }),
      }),
    );
    expect(send.mock.calls.map((c) => c[0])).toEqual(['800', '4000']);
    const quote = { replyId: '-55', sentAt: new Date(now).toISOString() };
    await workflow.observe(saved('已解决', '4000', quote));
    await workflow.observe(saved('我看看', '900', quote));
    await workflow.observe(saved('好了，谢谢', '900', quote));
    await workflow.observe(saved('还没处理好，谢谢', '900', quote));
    expect(updateMany).not.toHaveBeenCalled();
    await workflow.observe(saved('这个问题，已解决，谢谢！', '900', quote));
    expect(findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          groupId: '100',
          messageLog: expect.objectContaining({ onebotMessageId: '-55', groupId: '100' }),
        }),
      }),
    );
    expect(updateMany).toHaveBeenCalledOnce();
    expect(s.getOperationalState('handoff-resolved:' + id)).toContain('100');
  });

  it('privately reminds only the owner for new overdue private tickets, once even after restart', async () => {
    const s = store();
    let now = Date.now();
    const launch = now;
    s.claimOperationalState(
      'handoff-notifications-start',
      new Date(launch - 6 * 3600000).toISOString(),
    );
    s.setAutomationPaused('100', true);
    const tickets = [
      { id: 'historical', createdAt: new Date(launch - 1), status: 'PENDING' },
      { id: 'new', createdAt: new Date(launch + 1000), status: 'PENDING' },
      { id: 'closed', createdAt: new Date(launch + 1000), status: 'RESOLVED' },
      { id: 'recent', createdAt: new Date(launch + 3600000), status: 'PENDING' },
      { id: 'uncertain', createdAt: new Date(launch + 1000), status: 'CLAIMED' },
    ];
    const findMany = vi.fn(
      async ({
        where,
      }: {
        where: {
          groupId: unknown;
          createdAt: { gte: Date; lte: Date };
          status: { in: string[] };
        };
      }) =>
        where.groupId === null
          ? tickets.filter(
              (t) =>
                where.status.in.includes(t.status) &&
                t.createdAt >= where.createdAt.gte &&
                t.createdAt <= where.createdAt.lte,
            )
          : [],
    );
    const findFirst = vi.fn(async ({ where }: { where: { id: string; groupId: unknown } }) =>
      where.groupId === null
        ? tickets.find((t) => t.id === where.id && t.status !== 'RESOLVED')
        : null,
    );
    const send = vi.fn(async (_qq: string, text: string) =>
      text.includes('uncertain') ? undefined : 'private-id',
    );
    const prisma = { handoffRecord: { findMany, findFirst } } as unknown as PrismaClient;
    const start = () =>
      new ClassHandoffWorkflow({ prisma, store: s, logger, send, now: () => now });
    const workflow = start();
    await workflow.check();
    expect(send).not.toHaveBeenCalled();
    now += 3601000;
    await workflow.check();
    await start().check();
    expect(send.mock.calls.map((c) => c[0])).toEqual(['800', '800']);
    expect(send.mock.calls.map((c) => c[1])).toEqual([
      expect.stringContaining('编号 new'),
      expect.stringContaining('编号 uncertain'),
    ]);
    expect(s.getOperationalState('handoff-reminder:private-owner:new')).toBe('sent:private-id');
    expect(s.getOperationalState('handoff-reminder:private-owner:uncertain')).toBe('uncertain');
  });

  it('authenticates named staff and owner, scopes both inboxes, and commits audit with the transition', async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'echo-admin-demo-')));
    const configPath = path.join(dir, 'config.json');
    const accessPath = path.join(dir, 'staff.json');
    const dbPath = path.join(dir, 'fixture.db');
    const cfg = structuredClone(config);
    cfg.groups[0]!.managerQq = '901';
    cfg.groups[0]!.staff.push({ qqId: '901', name: '测试助教', role: '助教' });
    cfg.groups.push({
      ...cfg.groups[0]!,
      id: '200',
      classCode: 'M1-9007',
      managerQq: undefined,
      staff: [],
    });
    writeFileSync(configPath, JSON.stringify(cfg));
    const salt = '1'.repeat(32),
      password = 'fixture-staff-password';
    const hash = scryptSync(password, salt, 32).toString('hex');
    writeFileSync(
      accessPath,
      JSON.stringify({
        shared: { username: 'shared', salt, hash, groupIds: ['100', '200'] },
        individual: [{ username: 'named', salt, hash, groupId: '100', qqId: '901' }],
      }),
    );
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE MessageLog(id TEXT PRIMARY KEY, originalText TEXT, transcriptText TEXT,
        userId TEXT, groupId TEXT, sourceType TEXT, chatKey TEXT);
      CREATE TABLE HandoffRecord(id TEXT PRIMARY KEY, messageLogId TEXT, userId TEXT, groupId TEXT,
        reason TEXT, status TEXT, createdAt DATETIME, resolvedAt DATETIME);
      INSERT INTO MessageLog VALUES
        ('msg','fixture private text',NULL,'4011',NULL,'private_text','private:4011'),
        ('qq-msg','fixture group text',NULL,'4012','100','group_text','group:100:user:4012'),
        ('uncertain-msg','fixture group text',NULL,'4013','100','group_text','group:100:user:4013');
      INSERT INTO HandoffRecord VALUES
        ('private','msg','4011',NULL,'fixture','PENDING',1794280000000,NULL),
        ('local','local-msg','4012','100','fixture','PENDING',1794280000000,NULL),
        ('qq-verified','qq-msg','4012','100','fixture','PENDING',1794280000000,NULL),
        ('uncertain','uncertain-msg','4013','100','fixture','CLAIMED',1794280000000,NULL),
        ('foreign','foreign-msg','4013','200','fixture','PENDING',1794280000000,NULL);`);
    closes.push(async () => db.close());
    const c = loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      ADMIN_PASSWORD: 'test-owner-only',
      ADMIN_OWNER_LOCAL_PORT: '6110',
      ADMIN_STAFF_CREDENTIALS_PATH: accessPath,
      CLASS_OPS_CONFIG_PATH: configPath,
      CLASS_OPS_DB_PATH: path.join(dir, 'ops.db'),
      DATABASE_URL: 'file:' + dbPath.replaceAll('\\', '/'),
      BOT_QQ: '999',
    });
    const verification = new StaffQqVerification();
    const api = new OneBotHttpClient({
      baseUrl: c.ONEBOT_HTTP_BASE_URL,
      timeoutMs: 200,
      retries: 2,
    });
    const sendPrivateMessage = vi.spyOn(api, 'sendPrivateMessage');
    const staff = await createAdminApp(c, api, 'staff', verification);
    const owner = await createAdminApp(c, {} as OneBotHttpApi, 'owner');
    closes.push(
      () => staff.close(),
      () => owner.close(),
    );
    async function sign(app: typeof staff.app, username: string, pwd: string) {
      const response = await app.inject({
        method: 'POST',
        url: '/admin/login',
        headers: { host: '127.0.0.1:6110', 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({ username, password: pwd }).toString(),
      });
      expect(response.statusCode).toBe(302);
      return String(response.headers['set-cookie']).split(';')[0]!;
    }
    const named = await sign(staff.app, 'named', password);
    const shared = await sign(staff.app, 'shared', password);
    const otherBrowser = await sign(staff.app, 'shared', password);
    const localOwner = await sign(owner.app, 'admin', 'test-owner-only');
    const view = (app: typeof staff.app, cookie: string) =>
      app.inject({
        url: '/admin/api/class-ops/today?groupId=100',
        headers: { host: '127.0.0.1:6110', cookie },
      });
    const post = (app: typeof staff.app, cookie: string, route: string, payload: object) =>
      app.inject({
        method: 'POST',
        url: '/admin/api/class-ops/' + route,
        headers: { host: '127.0.0.1:6110', cookie },
        payload,
      });
    expect((await view(staff.app, named)).json()).toMatchObject({
      handoffWritable: true,
      privateHandoffs: [],
    });
    expect((await view(staff.app, shared)).json()).toMatchObject({
      handoffWritable: false,
      privateHandoffs: [],
    });
    expect((await view(staff.app, shared)).json().staffQqVerification).toBe(true);
    expect((await view(owner.app, localOwner)).json()).toMatchObject({
      handoffWritable: true,
      privateHandoffs: [{ id: 'private', preview: 'fixture private text' }],
    });
    const command = { groupId: '100', id: 'local', action: 'claim' };
    expect((await post(staff.app, shared, 'handoff', command)).statusCode).toBe(403);
    expect(
      (await post(staff.app, named, 'handoff', { ...command, id: 'foreign', groupId: '200' }))
        .statusCode,
    ).toBe(200);
    expect(
      (await post(staff.app, named, 'handoff', { ...command, id: 'private', queue: 'private' }))
        .statusCode,
    ).toBe(403);
    expect(
      (await post(staff.app, named, 'handoff', { ...command, id: 'private' })).statusCode,
    ).toBe(409);
    expect(
      (await post(staff.app, named, 'pause', { groupId: '100', paused: true })).statusCode,
    ).toBe(403);
    expect((await post(staff.app, named, 'handoff', command)).statusCode).toBe(200);
    expect((await post(staff.app, named, 'handoff', command)).statusCode).toBe(409);
    expect(
      (await post(staff.app, named, 'handoff', { ...command, action: 'resolve' })).statusCode,
    ).toBe(200);
    expect(
      (
        await post(owner.app, localOwner, 'handoff', {
          ...command,
          id: 'private',
          queue: 'private',
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await post(owner.app, localOwner, 'handoff', {
          ...command,
          id: 'private',
          queue: 'private',
          action: 'resolve',
        })
      ).statusCode,
    ).toBe(200);
    expect(
      db.prepare('SELECT ticket_id,group_id,action,actor FROM HandoffWebAudit ORDER BY seq').all(),
    ).toEqual([
      { ticket_id: 'foreign', group_id: '200', action: 'claim', actor: 'staff:named' },
      { ticket_id: 'local', group_id: '100', action: 'claim', actor: 'staff:named' },
      { ticket_id: 'local', group_id: '100', action: 'resolve', actor: 'staff:named' },
      { ticket_id: 'private', group_id: null, action: 'claim', actor: 'owner:admin' },
      { ticket_id: 'private', group_id: null, action: 'resolve', actor: 'owner:admin' },
    ]);
    const challenge = await post(staff.app, shared, 'staff-qq', { action: 'start' });
    const pairingPage = await staff.app.inject({ url: '/admin/ops', headers: { cookie: shared } });
    expect(pairingPage.body).toContain('请先加好友');
    expect(pairingPage.body).toContain('临时会话不能验证');
    expect(challenge.statusCode).toBe(200);
    const cmd = challenge.json().command;
    expect(cmd).toMatch(/^看板验证 [A-F0-9]{12}$/u);
    expect(verification.handlePrivateCommand('4012', cmd)).toBe(true);
    expect((await post(staff.app, shared, 'staff-qq', { action: 'finish' })).json().state).toBe(
      'pending',
    );
    expect(verification.handlePrivateCommand('901', cmd)).toBe(true);
    expect(
      (await post(staff.app, otherBrowser, 'staff-qq', { action: 'finish' })).json().state,
    ).toBe('expired');
    const verified = await post(staff.app, shared, 'staff-qq', { action: 'finish' });
    expect(verified.json().state).toBe('verified');
    expect(verified.headers['set-cookie']).toContain('Secure');
    const qqCookie = String(verified.headers['set-cookie']).split(';')[0]!;
    expect(qqCookie).not.toBe(shared);
    expect((await view(staff.app, shared)).statusCode).toBe(401);
    const elevated = await view(staff.app, qqCookie);
    expect(elevated.json()).toMatchObject({
      handoffWritable: true,
      privateHandoffs: [],
      staffQqVerification: false,
    });
    expect(elevated.json().classes.map((g: { classCode: string }) => g.classCode)).toEqual([
      'M1-9001',
      'M1-9007',
    ]);
    expect(
      (await post(staff.app, qqCookie, 'handoff', { ...command, id: 'foreign', groupId: '200' }))
        .statusCode,
    ).toBe(409);
    expect(
      (await post(staff.app, qqCookie, 'handoff', { ...command, id: 'private', queue: 'private' }))
        .statusCode,
    ).toBe(403);
    expect(
      (await post(staff.app, qqCookie, 'pause', { groupId: '100', paused: true })).statusCode,
    ).toBe(403);
    expect(
      (await post(staff.app, qqCookie, 'handoff', { ...command, id: 'qq-verified' })).statusCode,
    ).toBe(200);
    expect(
      db.prepare("SELECT actor FROM HandoffWebAudit WHERE ticket_id='qq-verified'").get(),
    ).toEqual({ actor: 'staff:qq:901' });
    expect(sendPrivateMessage).not.toHaveBeenCalled();
    const outbound: { user_id: number; message: Array<{ type: string }> }[] = [];
    const fakeGateway = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const endpoint = new URL(String(input)).pathname;
      if (endpoint === '/send_private_msg') {
        const payload = JSON.parse(String(init?.body));
        outbound.push(payload);
        if (payload.user_id === 4013) throw Error('fixture: connection reset after send');
        return Response.json({ status: 'ok', retcode: 0, data: { message_id: 321 } });
      }
      if (!['/get_status', '/get_login_info'].includes(endpoint))
        throw Error('unexpected live request');
      return Response.json({
        status: 'ok',
        retcode: 0,
        data: endpoint === '/get_status' ? { online: true, good: true } : { user_id: '999' },
      });
    });
    try {
      const notice = { ...command, id: 'qq-verified', action: 'resolve', notifyStudent: true };
      expect((await post(staff.app, qqCookie, 'handoff', notice)).json()).toEqual({
        ok: true,
        notification: 'sent',
      });
      expect((await post(staff.app, qqCookie, 'handoff', notice)).statusCode).toBe(409);
      expect(outbound).toHaveLength(1);
      expect(outbound[0]).toMatchObject({ user_id: 4012, message: [{ type: 'text' }] });
      expect(
        db
          .prepare("SELECT action FROM HandoffWebAudit WHERE ticket_id='qq-verified' ORDER BY seq")
          .all(),
      ).toEqual(
        ['claim', 'resolve', 'notify-requested', 'notify-sent'].map((action) => ({ action })),
      );
      const uncertain = { ...notice, id: 'uncertain' };
      expect((await post(staff.app, qqCookie, 'handoff', uncertain)).json()).toEqual({
        ok: true,
        notification: 'uncertain',
      });
      expect((await post(staff.app, qqCookie, 'handoff', uncertain)).statusCode).toBe(409);
      expect(outbound.filter((m) => m.user_id === 4013)).toHaveLength(1);
    } finally {
      fakeGateway.mockRestore();
    }
  });

  it('rejects an expired or canceled browser challenge even after a valid QQ approval', () => {
    let now = Date.now();
    const v = new StaffQqVerification(() => now);
    const eligible = (qq: string) => (qq === '901' ? ['100'] : []);
    const first = v.start('first', eligible)!;
    expect(v.handlePrivateCommand('901', first.command)).toBe(true);
    now += 5 * 60_000;
    expect(v.finish('first')).toEqual({ state: 'expired' });
    const second = v.start('second', eligible)!;
    v.cancel('second');
    expect(v.handlePrivateCommand('901', second.command)).toBe(true);
    expect(v.finish('second')).toEqual({ state: 'expired' });
  });

  it('accepts the staff proof only as direct text sent to the configured bot, before chat storage', async () => {
    const v = new StaffQqVerification(),
      challenge = v.start('browser', () => ['100'])!;
    const capture = vi.fn(),
      dedup = vi.fn(async () => false);
    const router = new MessageRouter({
      classOps: { capture, handleAdmin: async () => false, close: async () => {} },
      verifyStaffQq: v.handlePrivateCommand.bind(v),
      triggerChecker: { isTriggered: async () => false, botIdFor: () => '999' },
      deduplicator: { hasSeenOrMark: dedup },
      rateLimiter: { check: () => ({ allowed: true }) },
      textHandler: { handle: async () => {} },
      unsupportedHandler: { handle: async () => {} },
      replyService: {},
      logger,
    } as never);
    try {
      await router.handleEvent(event(challenge.command, '901'));
      await router.handleEvent(
        event(challenge.command, '901', { message_type: 'private', sub_type: 'group' }),
      );
      await router.handleEvent(
        event(challenge.command, '901', { message_type: 'private', self_id: '123' }),
      );
      expect(v.finish('browser').state).toBe('pending');
      const capturesBefore = capture.mock.calls.length,
        dedupBefore = dedup.mock.calls.length;
      expect(
        await router.handleEvent(event(challenge.command, '901', { message_type: 'private' })),
      ).toBe('handled_text');
      expect(capture).toHaveBeenCalledTimes(capturesBefore);
      expect(dedup).toHaveBeenCalledTimes(dedupBefore);
      expect(v.finish('browser')).toEqual({
        state: 'verified',
        staff: { qqId: '901', groupIds: ['100'] },
      });
    } finally {
      await router.close();
    }
  });
});

describe('daily task mismatch regression', () => {
  const show = { kind: 'daily' as const, title: '第二次 三人秀考核日精进' };
  const textSummary =
    '@全体成员 柜台点餐&我的一天文本文本考核日精进\n考核分数86\n收获：练习句子情感，明天继续巩固。';
  it('blocks text/show and different themes or rounds, but ignores body mentions and accepts loose title wording', () => {
    expect(dailyTaskConflict(textSummary, show)).toContain('类型不符');
    expect(
      dailyTaskConflict('交友文本考核日精进\n今天有收获', {
        kind: 'daily',
        title: '柜台点餐文本考核日精进',
      }),
    ).toContain('主题不符');
    expect(dailyTaskConflict('第三次三人秀考核日精进\n有收获', show)).toContain('轮次不符');
    expect(
      dailyTaskConflict('第2次 三人秀考核日精进\n这次还回顾了文本考核的建议', show),
    ).toBeUndefined();
    expect(
      dailyTaskConflict('点餐 文本考核日精进\n有收获', {
        kind: 'daily',
        title: '柜台点餐文本考核日精进',
      }),
    ).toBeUndefined();
    expect(dailyTaskConflict('日精进\n考核后有收获', show)).toBeUndefined();
  });
  it('rejects even a high-confidence model choice at the storage boundary', () => {
    const s = store(),
      id = task(s, 'daily', show.title);
    expect(() => s.submit(saved(textSummary), id)).toThrow('类型不符');
    expect(s.summary(id).completed).toBe(0);
  });
  it('keeps a conflicting heading in review without repeated model calls or auto-retries', async () => {
    const s = store(),
      id = task(s, 'daily', show.title),
      { svc, m, sendOwner } = service(s);
    svc.capture(event(textSummary));
    await svc.drain();
    await svc.drain();
    expect(m.submission).not.toHaveBeenCalled();
    expect(s.summary(id).completed).toBe(0);
    expect(s.queueInfo()).toEqual({ pending: 0, failed: 1 });
    expect(s.reviewEvents()[0]).toMatchObject({
      state: 'review',
      text: textSummary,
      error: expect.stringContaining('类型不符'),
    });
    expect(sendOwner).toHaveBeenCalledOnce();
  });
  it('holds review alerts during Shanghai 23–08 and flushes one merged unresolved notice at 08', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-29T15:30:00Z')); // 23:30 Asia/Shanghai
    try {
      const s = store(),
        id = task(s, 'daily', show.title),
        m = model(),
        sendOwner = vi.fn(async (_text: string) => 'synthetic-alert-id');
      const svc = new ClassOpsService({
        store: s,
        model: m,
        logger,
        sendOwner,
        sendManager: vi.fn(async (_qq: string, text: string) => sendOwner(text)),
        sendAssistant: vi.fn(async (_qq: string, text: string) => sendOwner(text)),
        quietHours: true,
      });
      services.push(svc);
      stores.splice(stores.indexOf(s), 1);
      const alertEvent = event(textSummary);
      svc.capture(alertEvent);
      await svc.drain();
      expect(s.summary(id).completed).toBe(0);
      expect(sendOwner).not.toHaveBeenCalled();
      expect(s.openReviewCases()).toHaveLength(1);

      vi.setSystemTime(new Date('2026-11-30T00:01:00Z')); // 08:01 Asia/Shanghai
      await svc.drain();
      expect(sendOwner).toHaveBeenCalledOnce();
      expect(String((sendOwner.mock.calls[0] as unknown[] | undefined)?.[0])).toContain(
        `原文消息 ${alertEvent.message_id}`,
      );
      const linked = s.reviewCasesByAlert('synthetic-alert-id');
      expect(linked).toHaveLength(1);
      expect(linked[0]?.state).toBe('notified');
      vi.setSystemTime(new Date('2026-12-01T00:02:00Z')); // next day 08:02
      await svc.drain();
      expect(sendOwner).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
  it('turns a reply to a review alert into one same-chat correction preview', async () => {
    const s = store(),
      target = task(s, 'daily', show.title),
      m = model(),
      sendOwner = vi.fn(async () => 'synthetic-alert-id');
    vi.mocked(m.admin).mockResolvedValue({
      action: 'correct_collection',
      taskId: target,
      collectionOperation: 'submit',
    });
    const { svc } = service(s, m, sendOwner);
    svc.capture(event(textSummary));
    await svc.drain();
    expect(s.reviewCasesByAlert('synthetic-alert-id')).toHaveLength(1);
    const handled = await svc.handleAdmin(
      event('算昨天文本课', '800', {
        message_type: 'private',
        message: [
          { type: 'reply', data: { id: 'synthetic-alert-id' } },
          { type: 'text', data: { text: '算昨天文本课' } },
        ],
      }),
    );
    expect(handled).toBe(true);
    expect(m.admin).toHaveBeenCalledOnce();
    expect(sendOwner).toHaveBeenCalledTimes(2);
    expect((sendOwner.mock.calls[1] as unknown[] | undefined)?.[0]).toContain('操作预览');
  });
  it('answers an on-demand chain query from bounded QQ history without creating a chain task', async () => {
    const s = store(),
      m = model();
    vi.mocked(m.admin).mockResolvedValue({ action: 'chain_lookup', view: 'completed' });
    const history = {
      botId: '999',
      online: vi.fn(async () => true),
      fetch: vi.fn(async () => [
        {
          post_type: 'message',
          message_type: 'group',
          self_id: '999',
          group_id: '100',
          message_id: 'synthetic-chain-1',
          user_id: '4000',
          time: Math.floor(Date.now() / 1000),
          message: [{ type: 'text', data: { text: '今日接龙\n1. 测试甲\n2. 测试乙' } }],
          sender: { nickname: '测试甲' },
        },
      ]),
      startTimer: false,
    };
    const svc = new ClassOpsService({
      store: s,
      model: m,
      logger,
      sendOwner: vi.fn(async (_text: string): Promise<void | string> => {}),
      history,
      quietHours: false,
    });
    services.push(svc);
    stores.splice(stores.indexOf(s), 1);
    const handled = await svc.handleAdmin(
      event('今天谁接龙了', '800', { message_type: 'private' }),
    );
    expect(handled).toBe(true);
    expect(m.admin).toHaveBeenCalledOnce();
    expect(history.fetch).toHaveBeenCalled();
    expect(s.tasks('100', 'chain')).toHaveLength(0);
  });
  it('filters mismatched candidates before AI selection when a correct task also exists', async () => {
    const s = store(),
      showId = task(s, 'daily', show.title),
      textId = task(s, 'daily', '柜台点餐&我的一天文本考核日精进'),
      { svc, m } = service(s);
    svc.capture(event(textSummary));
    await svc.drain();
    expect(vi.mocked(m.submission).mock.calls[0]?.[1].map((t) => t.id)).toEqual([textId]);
    expect(s.summary(showId).completed).toBe(0);
    expect(s.summary(textId).completed).toBe(1);
  });
  it('retains an unannounced summary and automatically re-evaluates it after a matching teacher notice', async () => {
    const s = store(),
      { svc, m } = service(s);
    svc.capture(event(textSummary));
    await svc.drain();
    expect(s.queueInfo().failed).toBe(1);
    expect(s.tasks('100')).toHaveLength(0);
    vi.mocked(m.notice).mockResolvedValue({
      tasks: [{ kind: 'daily', title: '柜台点餐&我的一天文本考核日精进', confidence: 0.99 }],
    });
    svc.capture(
      event('请完成柜台点餐&我的一天文本考核日精进。', '900', {
        message: [
          { type: 'at', data: { qq: 'all' } },
          { type: 'text', data: { text: '请完成柜台点餐&我的一天文本考核日精进。' } },
        ],
      }),
    );
    await svc.drain();
    expect(s.tasks('100')).toHaveLength(1);
    expect(s.summary(s.tasks('100')[0]!.id).completed).toBe(1);
    expect(s.queueInfo()).toEqual({ pending: 0, failed: 0 });
  });
  it('does not alert on the first transient failure when a retry succeeds', async () => {
    const s = store(),
      id = task(s),
      { svc, m, sendOwner } = service(s);
    vi.mocked(m.submission).mockRejectedValueOnce(new Error('temporary request failure'));
    svc.capture(event('课后日精进\n今天练习了词汇和句子，明天继续练习。'));
    await svc.drain();
    expect(sendOwner).not.toHaveBeenCalled();
    expect(s.queueInfo().pending).toBe(1);
    await svc.drain();
    expect(s.summary(id).completed).toBe(1);
    expect(sendOwner).not.toHaveBeenCalled();
  });
  it('never merges a new incompatible teacher task into an existing show task ID', () => {
    const s = store(),
      id = task(s, 'daily', show.title);
    const other = s.upsertTask(saved('通知', '900'), {
      kind: 'daily',
      title: '柜台点餐文本考核日精进',
      day: shanghaiDay(new Date()),
      existingTaskId: id,
    });
    expect(other).not.toBe(id);
    expect(s.task(id)?.title).toBe(show.title);
  });
  it('repairs legacy wrong assignments atomically, preserves raw text, restores a prior valid submission and is idempotent', () => {
    const root = './data/test-assignments';
    mkdirSync(root, { recursive: true });
    const dir = mkdtempSync(path.join(root, 'test-'));
    const file = path.join(dir, 'ops.db');
    const s = new ClassOpsStore(file, structuredClone(config));
    try {
      const id = task(s, 'daily', show.title);
      const goodText = '第二次三人秀考核日精进\n今天练习了表情和语调，明天继续。';
      s.capture(saved(goodText));
      const good = s.next()!;
      s.submit(good, id);
      s.finish(good.seq);
      for (const user of ['4000', '4001']) {
        s.capture(saved(textSummary, user));
        const bad = s.next()!;
        const legacy = new DatabaseSync(file);
        legacy
          .prepare(
            'INSERT INTO ops_submissions VALUES (?,?,?,?,?,?) ON CONFLICT(task_id,qq_id) DO UPDATE SET text=excluded.text,event_seq=excluded.event_seq,source_id=excluded.source_id,submitted_at=excluded.submitted_at',
          )
          .run(id, user, bad.text, bad.seq, bad.messageId, bad.sentAt);
        legacy
          .prepare('INSERT OR IGNORE INTO ops_sources VALUES (?,?,?)')
          .run('100', bad.messageId, id);
        legacy.close();
        s.finish(bad.seq);
      }
      const repairs = s.repairDailyAssignments();
      expect(repairs).toHaveLength(2);
      expect(repairs.filter((r) => r.restored)).toHaveLength(1);
      expect(s.summary(id).completed).toBe(1);
      expect(s.summary(id).rows.find((r) => r.qqId === '4000')?.content).toBe(goodText);
      expect(s.reviewEvents()).toHaveLength(2);
      expect(s.reviewEvents()[0]).toMatchObject({ text: textSummary, state: 'review' });
      expect(s.repairDailyAssignments()).toEqual([]);
      const check = new DatabaseSync(file, { readOnly: true });
      expect(check.prepare('SELECT count(*) AS n FROM ops_assignment_repairs').get()?.n).toBe(2);
      expect(check.prepare('PRAGMA quick_check').get()?.quick_check).toBe('ok');
      check.close();
    } finally {
      s.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
const stores: ClassOpsStore[] = [];
const services: ClassOpsService[] = [];
const closes: (() => Promise<void>)[] = [];
let serial = 0;
function store() {
  const s = new ClassOpsStore(':memory:', structuredClone(config));
  stores.push(s);
  return s;
}
function event(
  text: string,
  userId = '4000',
  overrides: Partial<OneBotMessageEvent> = {},
): OneBotMessageEvent {
  return {
    time: Math.floor(Date.now() / 1000),
    self_id: '999',
    post_type: 'message',
    message_type: 'group',
    group_id: overrides.message_type === 'private' ? undefined : '100',
    message_id: String(++serial),
    user_id: userId,
    message: [{ type: 'text', data: { text } }],
    ...overrides,
  };
}
function saved(
  text = '日精进：今天先练习单词再完整朗读，收获很多。',
  userId = '4000',
  extra: Partial<OpsEvent> = {},
): OpsEvent {
  return {
    seq: ++serial,
    messageId: String(serial),
    groupId: '100',
    userId,
    text,
    atAll: false,
    sentAt: new Date().toISOString(),
    attempts: 0,
    ...extra,
  };
}
function task(
  s: ClassOpsStore,
  kind: 'daily' | 'chain' | 'reply' = 'daily',
  title = '课后日精进',
  slogan?: string,
) {
  return s.upsertTask(saved(), { kind, title, day: shanghaiDay(new Date()), slogan });
}
function model(): OpsInterpreter {
  return {
    notice: vi.fn(async () => ({ tasks: [] })),
    submission: vi.fn(async (_e, tasks) => ({
      isSubmission: true,
      taskId: tasks[0]?.id ?? null,
      confidence: 0.99,
    })),
    admin: vi.fn(async () => ({ action: 'none' as const })),
  };
}
function service(
  s: ClassOpsStore,
  m = model(),
  sendOwner = vi.fn(async (_text: string): Promise<void | string> => {}),
) {
  const sendManager = vi.fn(async (_qq: string, text: string) => sendOwner(text));
  const svc = new ClassOpsService({
    store: s,
    model: m,
    logger,
    sendOwner,
    sendManager,
    sendAssistant: sendManager,
    quietHours: false,
  });
  services.push(svc);
  stores.splice(stores.indexOf(s), 1);
  return { svc, m, sendOwner };
}
afterEach(async () => {
  for (const close of closes.splice(0)) await close();
  for (const s of services.splice(0)) await s.close();
  for (const s of stores.splice(0)) s.close();
});

describe('class operations deterministic storage', () => {
  it('has forty independent roster members, excluding staff and never-active students from no roster assumptions', () => {
    const s = store();
    const id = task(s);
    expect(s.summary(id)).toMatchObject({ active: 40, completed: 0 });
    expect(s.students('100')).toHaveLength(40);
    expect(() => s.students('200')).toThrow('未授权');
    expect(() => s.capture(saved('', '4000', { groupId: '200' }))).toThrow();
  });
  it('anchors a daily task to D0/D1/D2, closes at D3 00, keeps data, and marks late submissions', () => {
    const s = store();
    const id = task(s);
    const day = shanghaiDay(new Date());
    const dueAt = naturalDayDueAt(day)!;
    expect(s.taskLifecycle(id)).toMatchObject({ anchorDay: day, dueAt });
    s.submit(saved('日精进：先练习单词再完整朗读，收获很多。'), id);
    expect(s.summary(id).rows.find((r) => r.qqId === '4000')?.late).toBe(false);
    s.submit(
      saved('日精进：补交昨天的单词和朗读练习。', '4000', {
        sentAt: new Date(dueAt).toISOString(),
      }),
      id,
    );
    expect(s.summary(id).rows.find((r) => r.qqId === '4000')?.late).toBe(true);
    const closed = s.closeTaskLifecycle(id, dueAt);
    expect(closed?.closedAt).toBe(dueAt);
    expect(s.task(id)?.status).toBe('closed');
    expect(s.summary(id).completed).toBe(1);
    expect(s.summary(id).rows.find((r) => r.qqId === '4000')?.content).toContain('补交');
  });
  it('sends one merged end-of-window summary at 08 and never repeats it', async () => {
    vi.useFakeTimers();
    try {
      const s = store(),
        id = task(s),
        dueAt = s.taskLifecycle(id)!.dueAt;
      s.closeTaskLifecycle(id, dueAt);
      vi.setSystemTime(new Date(dueAt + 9 * 3_600_000));
      const m = model(),
        sendOwner = vi.fn(async (_text: string): Promise<void | string> => 'summary-alert');
      const { svc } = service(s, m, sendOwner);
      await svc.drain();
      expect(sendOwner).toHaveBeenCalledOnce();
      expect(s.latestOwnerSend()).toMatchObject({ state: 'sent', outboundId: 'summary-alert' });
      expect(String(sendOwner.mock.calls[0]?.[0])).toContain('结束汇总');
      expect(s.pendingTaskSummaries(Date.now())).toHaveLength(0);
      await svc.drain();
      expect(sendOwner).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
  it('plans retired chain/reply cleanup without touching shared daily sources and is idempotent', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'echo-retired-cleanup-'));
    const file = path.join(dir, 'ops.db');
    try {
      const s = new ClassOpsStore(file, structuredClone(config));
      stores.push(s);
      const shared = saved('同一原文：日精进和接龙');
      const dailyId = s.upsertTask(shared, {
        kind: 'daily',
        title: '日精进',
        day: shanghaiDay(new Date()),
      });
      const chainId = s.upsertTask(shared, {
        kind: 'chain',
        title: '接龙',
        day: shanghaiDay(new Date()),
      });
      const replyEvent = saved('口号回复', '4000');
      const replyId = s.upsertTask(replyEvent, {
        kind: 'reply',
        title: '口号',
        day: shanghaiDay(new Date()),
      });
      const plan = planRetiredCleanup(file);
      expect(plan.retiredTasks.map((row) => row.id).sort()).toEqual([chainId, replyId].sort());
      expect(plan.counts.sharedSourcesProtected).toBe(1);
      expect(plan.protected.sharedSources[0]?.retiredTaskId).toBe(chainId);
      expect(plan.deletions.tasks).not.toContain(dailyId);
      expect(plan.deletions.sources).toEqual(
        expect.arrayContaining([
          { groupId: '100', messageId: shared.messageId, taskId: chainId },
          { groupId: '100', messageId: replyEvent.messageId, taskId: replyId },
        ]),
      );
      expect(plan.deletions.sources).not.toContainEqual({
        groupId: '100',
        messageId: shared.messageId,
        taskId: dailyId,
      });
      const again = planRetiredCleanup(file);
      expect(again.counts).toEqual(plan.counts);
      const applied = applyRetiredCleanup(file, plan);
      expect(applied).toMatchObject({ tasks: 2, alreadyApplied: false });
      expect(s.task(dailyId)).toBeTruthy();
      expect(s.task(chainId)).toBeUndefined();
      expect(s.task(replyId)).toBeUndefined();
      expect(applyRetiredCleanup(file, plan).alreadyApplied).toBe(true);
    } finally {
      /* temp directory is left for the OS temp cleaner; store closes in afterEach */
    }
  });
  it('anchors the template publish day, not the course day carried by the notice', () => {
    const s = store();
    const publishedAt = '2026-11-29T20:00:00+08:00';
    const id = s.upsertTask(saved('课后日精进', '4000', { sentAt: publishedAt }), {
      kind: 'daily',
      title: '2026-12-01 课程日精进',
      day: '2026-12-01',
    });
    expect(s.taskLifecycle(id)).toMatchObject({
      anchorDay: '2026-11-29',
      dueAt: Date.parse('2026-12-02T00:00:00+08:00'),
    });
  });
  it('accepts a late matching submission after close without a fixed day cutoff and marks it late', async () => {
    const s = store();
    const id = s.upsertTask(saved('旧日精进', '4000', { sentAt: '2026-11-01T20:00:00+08:00' }), {
      kind: 'daily',
      title: '周测日精进',
      day: '2026-11-01',
    });
    const dueAt = s.taskLifecycle(id)!.dueAt;
    s.closeTaskLifecycle(id, dueAt);
    const { svc } = service(s);
    svc.capture(event('周测日精进\n补交：今天补上单词和朗读练习。'));
    await svc.drain();
    const summary = s.summary(id);
    expect(summary.completed).toBe(1);
    expect(summary.rows.find((row) => row.qqId === '4000')?.late).toBe(true);
  });
  it('honors an explicit published deadline before the D3 default and does not renew on repeat', async () => {
    const s = store(),
      m = model();
    vi.mocked(m.notice).mockResolvedValue({
      tasks: [{ kind: 'daily', title: '期末复盘日精进', confidence: 0.99 }],
    });
    const { svc } = service(s, m);
    const text = '期末复盘日精进\n请大家完成。截止：2026-12-01 20:00';
    svc.capture(
      event(text, '900', {
        message: [
          { type: 'at', data: { qq: 'all' } },
          { type: 'text', data: { text } },
        ],
      }),
    );
    await svc.drain();
    const id = s.tasks('100', 'daily')[0]!.id;
    expect(s.taskLifecycle(id)?.dueAt).toBe(Date.parse('2026-12-01T20:00:00+08:00'));
    svc.capture(
      event(text.replace('2026-12-01 20:00', '2026-12-03 20:00'), '900', {
        message: [
          { type: 'at', data: { qq: 'all' } },
          { type: 'text', data: { text: text.replace('2026-12-01 20:00', '2026-12-03 20:00') } },
        ],
      }),
    );
    await svc.drain();
    expect(s.taskLifecycle(id)?.dueAt).toBe(Date.parse('2026-12-01T20:00:00+08:00'));
  });
  it('parses relative and date-only deadlines and leaves unparseable deadline for review', async () => {
    const s = store(),
      m = model();
    vi.mocked(m.notice).mockResolvedValue({
      tasks: [{ kind: 'daily', title: '相对截止日精进', confidence: 0.99 }],
    });
    const { svc } = service(s, m);
    const relative = '相对截止日精进\n明天18:00截止';
    svc.capture(
      event(relative, '900', {
        message: [
          { type: 'at', data: { qq: 'all' } },
          { type: 'text', data: { text: relative } },
        ],
      }),
    );
    await svc.drain();
    const relativeTask = s.tasks('100', 'daily').find((t) => t.title === '相对截止日精进')!;
    const tomorrow = new Date(Date.now() + 86_400_000);
    expect(s.taskLifecycle(relativeTask.id)?.dueAt).toBe(
      Date.parse(shanghaiDay(tomorrow) + 'T18:00:00+08:00'),
    );

    vi.mocked(m.notice).mockResolvedValue({
      tasks: [{ kind: 'daily', title: '日期截止日精进', confidence: 0.99 }],
    });
    const dateOnly = '日期截止日精进\n截止：2026-12-01';
    svc.capture(
      event(dateOnly, '900', {
        message: [
          { type: 'at', data: { qq: 'all' } },
          { type: 'text', data: { text: dateOnly } },
        ],
      }),
    );
    await svc.drain();
    const dateTask = s.tasks('100', 'daily').find((t) => t.title === '日期截止日精进')!;
    expect(s.taskLifecycle(dateTask.id)?.dueAt).toBe(Date.parse('2026-12-02T00:00:00+08:00'));

    vi.mocked(m.notice).mockResolvedValue({
      tasks: [{ kind: 'daily', title: '待定截止日精进', confidence: 0.99 }],
    });
    const unknown = '待定截止日精进\n截止时间待定';
    svc.capture(
      event(unknown, '900', {
        message: [
          { type: 'at', data: { qq: 'all' } },
          { type: 'text', data: { text: unknown } },
        ],
      }),
    );
    await svc.drain();
    const unknownTask = s.tasks('100', 'daily').find((t) => t.title === '待定截止日精进')!;
    expect(s.taskLifecycle(unknownTask.id)?.deadlineUnknown).toBeTruthy();
    expect(s.dueTaskLifecycles(Date.now() + 4 * 86_400_000)).not.toContainEqual(
      expect.objectContaining({ taskId: unknownTask.id }),
    );
  });
  it('updates an active assessment lifecycle when the last valid slot is rescheduled', () => {
    const s = store();
    const context = {
      examId: 77,
      scene: 'text' as const,
      start: '2026-11-20',
      end: '2026-11-20',
      receiveUntil: Date.now() + 86_400_000,
    };
    const first = s.upsertAssessmentTask(
      '100',
      context,
      '文本考核日精进',
      Date.now(),
      '2026-11-20',
    );
    expect(s.taskLifecycle(first.id)?.dueAt).toBe(naturalDayDueAt('2026-11-20'));
    const moved = s.upsertAssessmentTask(
      '100',
      { ...context, end: '2026-11-23' },
      '文本考核日精进',
      Date.now(),
      '2026-11-23',
    );
    expect(moved.id).toBe(first.id);
    expect(s.taskLifecycle(first.id)?.dueAt).toBe(naturalDayDueAt('2026-11-23'));
    const explicit = Date.parse('2026-11-25T20:00:00+08:00');
    expect(s.setTaskLifecycleDueAt(first.id, explicit)).toBe(true);
    expect(s.taskLifecycle(first.id)?.dueAt).toBe(explicit);
    expect(s.updateAssessmentLifecycle(first.id, '2026-11-26')).toBe(false);
    expect(s.taskLifecycle(first.id)?.dueAt).toBe(explicit);
  });
  it('rejects duplicate QQ mappings and enabled external jobs', () => {
    const c = structuredClone(config);
    c.groups[0]!.roster[1]!.qqId = '4000';
    expect(classOpsConfigSchema.safeParse(c).success).toBe(false);
    expect(
      classOpsConfigSchema.safeParse({ ...config, outboundGroupNotificationsEnabled: true })
        .success,
    ).toBe(true);
  });
  it('treats a model-filled today date as current as-of-now for who-has-not-submitted', async () => {
    const s = store(),
      m = model(),
      old = s.upsertTask(saved(), {
        kind: 'daily',
        title: '昨日仍活跃日精进',
        day: shanghaiDay(new Date(Date.now() - 86_400_000)),
      });
    const { svc, sendOwner } = service(s, m);
    vi.mocked(m.admin).mockResolvedValue({
      action: 'query',
      groupId: '100',
      date: shanghaiDay(new Date()),
      view: 'missing',
    });
    const handled = await svc.handleAdmin(event('今天谁没交', '800', { message_type: 'private' }));
    expect(handled).toBe(true);
    expect(sendOwner).toHaveBeenLastCalledWith(expect.stringContaining(s.task(old)!.title));
  });
  it('only allows distinct, verified staff as co-managers of the same class', () => {
    const c = structuredClone(config);
    const group = c.groups[0]!;
    group.managerQq = group.staff[0]!.qqId;
    group.coManagerQqs = ['99991'];
    expect(classOpsConfigSchema.safeParse(c).success).toBe(false);
    group.staff.push({ qqId: '99991', name: '搭班助教', role: '助教' });
    expect(classOpsConfigSchema.safeParse(c).success).toBe(true);
    group.coManagerQqs.push(group.managerQq);
    expect(classOpsConfigSchema.safeParse(c).success).toBe(false);
  });
  it('last version replaces only its own student and task, not all students', () => {
    const s = store(),
      id = task(s),
      other = task(s, 'daily', '另一次考核总结');
    s.submit(saved('第一版'), id);
    s.submit(saved('第二版'), id);
    s.submit(saved('另一人', '4001'), id);
    s.submit(saved('另一项任务'), other);
    s.submit(saved('迟到的旧事件', '4000', { seq: 0, sentAt: '2026-01-01T00:00:00.000Z' }), id);
    const summary = s.summary(id);
    expect(summary.completed).toBe(2);
    expect(summary.rows.find((r) => r.qqId === '4000')?.content).toBe('第二版');
    expect(summary.rows.find((r) => r.qqId === '4002')?.content).toBe('');
    expect(s.summary(other).completed).toBe(1);
  });
  it('uses latest full chain snapshot including corrections and not a cumulative union', () => {
    const s = store(),
      id = task(s, 'chain', '周末接龙');
    s.chain(saved('第一版'), id, ['4000', '4001', '4001']);
    s.chain(saved('修改版'), id, ['4001', '4002']);
    expect(s.summary(id).completed).toBe(2);
    expect(s.summary(id).missing).toContain('测试甲');
    expect(() => s.chain(saved(), id, ['9999'])).toThrow();
  });
  it('inactive students leave current statistics and history is recoverable when reactivated', () => {
    const s = store(),
      id = task(s);
    s.submit(saved('已交过的原文'), id);
    s.setActive('100', '4000', false);
    expect(s.summary(id)).toMatchObject({ active: 39, completed: 0 });
    expect(s.summary(id).rows.find((r) => r.qqId === '4000')).toBeUndefined();
    s.setActive('100', '4000', true);
    expect(s.summary(id).rows.find((r) => r.qqId === '4000')?.content).toBe('已交过的原文');
  });
  it('keeps edits to task notices attached to the original task and old source IDs', () => {
    const s = store(),
      e = saved();
    const id = s.upsertTask(e, {
      kind: 'daily',
      title: '同一日精进',
      day: shanghaiDay(new Date()),
    });
    const e2 = saved();
    expect(
      s.upsertTask(e2, {
        kind: 'daily',
        title: '补充要求',
        existingTaskId: id,
        day: shanghaiDay(new Date()),
      }),
    ).toBe(id);
    expect(s.tasks('100')).toHaveLength(1);
    expect(s.sourceTasks('100', e.messageId)).toEqual([id]);
    expect(s.sourceTasks('100', e2.messageId)).toEqual([id]);
  });
  it('exports all students and all historical tasks, latest pure text only', () => {
    const s = store();
    let last = '';
    for (let i = 0; i < 205; i++) last = task(s, 'daily', `任务${i}`);
    s.submit(saved('旧原文'), last);
    s.submit(saved('新原文\n保留换行 <script>纯文本</script>'), last);
    const result = s.exportDaily('100');
    expect(result).toContain('任务0');
    expect(result).toContain('任务204');
    expect(result).toContain('学员40');
    expect(result).toContain('新原文\n保留换行');
    expect(result).not.toContain('旧原文');
  });
});

describe('class operations recognition and silent collection', () => {
  it('numbered learning reflections remain daily and legacy chain tasks stop auto-updating', async () => {
    const s = store(),
      daily = task(s),
      chain = task(s, 'chain', '周末见面接龙');
    task(s, 'chain', '下周出勤接龙');
    const { svc } = service(s);
    svc.capture(event('课后日精进\n1. 今天练了词尾发音\n2. 明天继续练习连读和语调。'));
    await svc.drain();
    expect(s.summary(daily).completed).toBe(1);
    expect(s.queueInfo()).toEqual({ pending: 0, failed: 0 });
    svc.capture(event('周末见面接龙\n1. 测试老师\n2. 测试甲\n3. 测试乙'));
    await svc.drain();
    expect(s.summary(chain).completed).toBe(0);
  });
  it('identifies group staff by configured account rather than display name', () => {
    const { svc } = service(store());
    expect(svc.isGroupStaff('100', '900')).toBe(true);
    expect(svc.isGroupStaff('200', '900')).toBe(true);
    expect(svc.isGroupStaff('100', '800')).toBe(true);
    expect(svc.isGroupStaff('100', '4000')).toBe(false);
  });
  it('keeps class reports and teacher all-member notices silent, but explicit requests and other groups unchanged', () => {
    const s = store(),
      { svc } = service(s);
    task(s, 'reply', '回复', '姓名 今天认真练习');
    expect(svc.keepQuiet(event('课后日精进：今天练习了连读。'))).toBe(true);
    expect(svc.keepQuiet(event('测试甲 今天认真练习'))).toBe(true);
    expect(
      svc.keepQuiet(
        event('通知', '900', {
          message: [
            { type: 'at', data: { qq: 'all' } },
            { type: 'text', data: { text: '通知' } },
          ],
        }),
      ),
    ).toBe(true);
    expect(
      svc.keepQuiet(
        event('日精进怎么写', '4000', {
          message: [
            { type: 'at', data: { qq: '999' } },
            { type: 'text', data: { text: '日精进怎么写' } },
          ],
        }),
      ),
    ).toBe(false);
    expect(svc.keepQuiet(event('日精进', '4000', { group_id: '200' }))).toBe(false);
    expect(svc.keepQuiet(event('今天挺开心的'))).toBe(false);
  });
  it('captures unmentioned text with paragraph boundaries, ignores other groups/private/media/stale history', async () => {
    const s = store(),
      id = task(s),
      { svc, m, sendOwner } = service(s);
    const original = '课后日精进\n姓名：测试甲\n今天练了连读，下次继续完整输出。';
    svc.capture(event(original));
    svc.capture(event('不应处理', '4001', { group_id: '200' }));
    svc.capture(event('不应处理', '4001', { message_type: 'private' }));
    svc.capture(event('旧历史', '4001', { time: 1 }));
    svc.capture(event('', '4001', { message: [{ type: 'image', data: { file: 'test' } }] }));
    await svc.drain();
    expect(s.summary(id).completed).toBe(1);
    expect(s.summary(id).rows.find((r) => r.qqId === '4000')?.content).toBe(original);
    expect(m.submission).toHaveBeenCalledTimes(1);
    expect(sendOwner).not.toHaveBeenCalled();
  });
  it('only registered staff @all can create tasks; retires reply/chain and keeps daily', async () => {
    const s = store(),
      m = model();
    vi.mocked(m.notice).mockResolvedValue({
      tasks: [
        { kind: 'daily', title: '当晚文本考核总结', confidence: 0.99 },
        { kind: 'reply', title: '当晚到课回复', slogan: '姓名 今晚带着问题来', confidence: 0.99 },
      ],
    });
    const { svc } = service(s, m);
    const text = '大家写当晚文本考核总结。回复口号：\n姓名 今晚带着问题来';
    svc.capture(
      event(text, '4000', {
        message: [
          { type: 'at', data: { qq: 'all' } },
          { type: 'text', data: { text } },
        ],
      }),
    );
    svc.capture(
      event(text, '900', {
        message: [
          { type: 'at', data: { qq: 'all' } },
          { type: 'text', data: { text } },
        ],
      }),
    );
    await svc.drain();
    expect(m.notice).toHaveBeenCalledTimes(1);
    expect(s.tasks('100')).toHaveLength(1);
    expect(s.tasks('100', 'daily')[0]?.title).toBe('当晚文本考核总结');
    expect(s.tasks('100', 'reply')).toHaveLength(0);
    expect(s.tasks('100', 'chain')).toHaveLength(0);
  });
  it('retired reply slogans no longer auto-count legacy tasks', async () => {
    const s = store(),
      id = task(s, 'reply', '准备回复', '姓名 新的一天认真出发'),
      { svc } = service(s);
    svc.capture(event('测试甲 新的一天认真出发'));
    svc.capture(event('收到', '4001'));
    await svc.drain();
    expect(s.summary(id).completed).toBe(0);
  });
  it('leaves legacy chain updates unprocessed after the retirement boundary', async () => {
    const s = store(),
      id = task(s, 'chain', '周末接龙'),
      { svc, sendOwner } = service(s);
    svc.capture(event('周末接龙\n1. 测试甲\n2. 不存在的名字'));
    await svc.drain();
    expect(s.summary(id).completed).toBe(0);
    expect(s.queueInfo()).toEqual({ pending: 0, failed: 0 });
    expect(s.reviewEvents()).toEqual([]);
    expect(sendOwner).not.toHaveBeenCalled();
    svc.capture(event('周末接龙\n1. 测试甲\n2. 另一个未匹配的姓名', '4001'));
    await svc.drain();
    expect(s.summary(id).completed).toBe(0);
    expect(s.reviewEvents()).toEqual([]);
  });
  it('does not replay legacy chain snapshots into persistent storage', async () => {
    const s = store(),
      id = task(s, 'chain', '出勤接龙'),
      { svc } = service(s);
    svc.capture(event('出勤接龙\n1. 测试甲\n2. 测试乙'));
    await svc.drain();
    expect(s.summary(id).completed).toBe(0);
    svc.capture(event('更正完整名单：出勤接龙\n1. 测试乙', '4001'));
    await svc.drain();
    expect(s.summary(id).completed).toBe(0);
  });
  it('ordinary chat / questions classified false do not become daily submissions', async () => {
    const s = store(),
      id = task(s),
      m = model();
    vi.mocked(m.submission).mockResolvedValue({
      isSubmission: false,
      taskId: null,
      confidence: 0.98,
    });
    const { svc } = service(s, m);
    svc.capture(event('老师，这个日精进是今天写还是明天写呀？'));
    await svc.drain();
    expect(s.summary(id).completed).toBe(0);
  });
  it('keeps uncertain recognition and provider failures without disrupting regular chat', async () => {
    const s = store();
    task(s);
    const m = model();
    vi.mocked(m.submission).mockRejectedValue(new Error('timeout'));
    const { svc, sendOwner } = service(s, m);
    svc.capture(event('今天日精进总结，已经练习很多遍连读，继续努力'));
    await svc.drain();
    await svc.drain();
    expect(s.queueInfo().failed).toBe(1);
    expect(sendOwner).toHaveBeenCalledTimes(1);
  });
  it('ignores a retired reply task instead of creating a review case for a guessed slogan', async () => {
    const s = store(),
      m = model();
    vi.mocked(m.notice).mockResolvedValue({
      tasks: [{ kind: 'reply', title: '假口号', slogan: '凭空编造', confidence: 1 }],
    });
    const { svc } = service(s, m);
    svc.capture(
      event('今晚开课，记得回复老师。', '900', {
        message: [
          { type: 'at', data: { qq: 'all' } },
          { type: 'text', data: { text: '今晚开课，记得回复老师。' } },
        ],
      }),
    );
    await svc.drain();
    expect(s.tasks('100')).toHaveLength(0);
    expect(s.queueInfo().pending).toBe(0);
  });
  it('refuses a model-selected task outside the supplied group candidates', async () => {
    const s = store(),
      id = task(s),
      m = model();
    vi.mocked(m.submission).mockResolvedValue({
      isSubmission: true,
      taskId: 'made-up',
      confidence: 1,
    });
    const { svc } = service(s, m);
    svc.capture(event('今天的日精进：我练习了英语发音和连读。'));
    await svc.drain();
    expect(s.summary(id).completed).toBe(0);
    expect(s.queueInfo().failed).toBe(1);
    expect(s.reviewEvents()[0]).toMatchObject({ state: 'review' });
  });
});

describe('owner natural language management boundaries', () => {
  it('looks up real task titles and latest chains without trusting a stale model date or kind', async () => {
    const s = store();
    const id = task(s, 'chain', '第三节文本课接龙');
    task(s, 'daily', '秀的日精进');
    s.chain(saved('完整名单'), id, ['4000', '4001']);
    const m = model();
    vi.mocked(m.admin).mockResolvedValue({ action: 'query', kind: 'daily', date: '2026-01-01' });
    const { svc, sendOwner } = service(s, m);
    const dm = (text: string) => svc.handleAdmin(event(text, '800', { message_type: 'private' }));
    for (const text of [
      '第三节文本课接龙',
      '第三节文本课接龙情况',
      '第三节文本课接龙接龙情况',
      '帮我看看０１班第3节文本课接龙有几个人',
      '最新接龙',
    ]) {
      expect(await dm(text)).toBe(true);
      expect(sendOwner.mock.lastCall?.[0], text).toContain('已接龙2人，尚未记录到接龙38人');
    }
    await dm('哪些同学接了？');
    expect(sendOwner).toHaveBeenLastCalledWith(expect.stringContaining('已完成：测试甲、测试乙'));
    expect(m.admin).not.toHaveBeenCalled();
    vi.mocked(m.admin).mockResolvedValue({
      action: 'task_status',
      groupId: '100',
      taskId: id,
      taskStatus: 'closed',
    });
    await dm('关闭第三节文本课接龙');
    expect(m.admin).toHaveBeenCalledTimes(1);
    expect(sendOwner).toHaveBeenLastCalledWith(expect.stringContaining('目前没有修改'));
    expect(s.task(id)?.status).toBe('active');
  });

  it('does not guess between same-title tasks and honors the user’s explicit class and date', async () => {
    const c = structuredClone(config);
    c.groups.push({
      id: '200',
      name: '第二个班',
      classCode: 'M1-9005',
      managerQq: '801',
      staff: [{ qqId: '801', name: '第二班助教', role: '助教' }],
      roster: [{ name: '第二班学生', qqId: '5001', active: true }],
    });
    const s = new ClassOpsStore(':memory:', c);
    stores.push(s);
    const title = '第三节文本课接龙';
    const first = s.upsertTask(saved(), { kind: 'chain', title, day: '2026-11-05' });
    const second = s.upsertTask(saved('通知', '801', { groupId: '200' }), {
      kind: 'chain',
      title,
      day: '2026-11-06',
    });
    s.chain(saved(), first, ['4000']);
    s.chain(saved('完整名单', '5001', { groupId: '200' }), second, ['5001']);
    const sendManager = vi.fn(async (_qq: string, _text: string) => 'ok');
    const sendOwner = vi.fn(async (_text: string) => {});
    const m = model();
    const svc = new ClassOpsService({ store: s, model: m, logger, sendOwner, sendManager });
    services.push(svc);
    stores.splice(stores.indexOf(s), 1);
    const dm = (text: string, qq = '800') =>
      svc.handleAdmin(event(text, qq, { message_type: 'private' }));
    await dm(title);
    expect(sendOwner).toHaveBeenLastCalledWith(expect.stringContaining('你想查哪一条'));
    expect(sendOwner.mock.lastCall?.[0]).toContain('M1-9001｜2026-11-05');
    expect(sendOwner.mock.lastCall?.[0]).toContain('M1-9005｜2026-11-06');
    await dm('11月6日第三节文本课接龙');
    expect(sendOwner).toHaveBeenLastCalledWith(expect.stringContaining('在读1人，已接龙1人'));
    await dm('01班第三节文本课接龙');
    expect(sendOwner).toHaveBeenLastCalledWith(expect.stringContaining('在读40人，已接龙1人'));
    await dm('01班第三节文本课接龙', '801');
    expect(sendManager).toHaveBeenLastCalledWith(
      '801',
      expect.stringContaining('在读40人，已接龙1人'),
    );
    expect(m.admin).not.toHaveBeenCalled();
  });

  it('identity is checked using QQ ID, never nickname and never group mentions', async () => {
    const s = store(),
      { svc, m } = service(s);
    expect(
      await svc.handleAdmin(
        event('谁没交', '4000', { message_type: 'private', sender: { nickname: '班主任' } }),
      ),
    ).toBe(false);
    expect(await svc.handleAdmin(event('谁没交', '800'))).toBe(false);
    expect(m.admin).not.toHaveBeenCalled();
  });
  it('natural language intents return real statistics or completed students, not persona guesses', async () => {
    const s = store(),
      id = task(s);
    s.submit(saved('今天我的收获是稳定输出完整的句子'), id);
    const m = model();
    vi.mocked(m.admin).mockResolvedValue({ action: 'query', kind: 'daily', view: 'completed' });
    const { svc, sendOwner } = service(s, m);
    await svc.handleAdmin(event('刚刚写完的是哪些同学呀', '800', { message_type: 'private' }));
    expect(sendOwner).toHaveBeenCalledWith(expect.stringContaining('已完成：测试甲'));
    expect(sendOwner).toHaveBeenCalledWith(expect.stringContaining('在读40人，已完成1人'));
  });
  it('rejects unapproved groups and never enables scheduled exports/reminders or sends to groups', async () => {
    const s = store(),
      m = model(),
      { svc, sendOwner } = service(s, m);
    for (const [intent, expected] of [
      [{ action: 'query', groupId: '9002' }, '只授权9001'],
      [{ action: 'app_data' }, '尚未启用'],
      [{ action: 'assessment' }, '提前5分钟'],
      [{ action: 'group_send' }, '没有向学生群'],
    ] as const) {
      vi.mocked(m.admin).mockResolvedValue(intent);
      await svc.handleAdmin(event('自然问法', '800', { message_type: 'private' }));
      expect(sendOwner).toHaveBeenLastCalledWith(expect.stringContaining(expected));
    }
  });
  it('status changes require a separate confirmation, and retain the roster', async () => {
    const s = store(),
      m = model(),
      { svc } = service(s, m);
    vi.mocked(m.admin).mockResolvedValue({
      action: 'set_active',
      studentName: '测试甲',
      active: false,
    });
    await svc.handleAdmin(event('把测试甲先不算在读了', '800', { message_type: 'private' }));
    expect(s.students('100')[0]?.active).toBe(1);
    vi.mocked(m.admin).mockResolvedValue({ action: 'confirm' });
    await svc.handleAdmin(event('行，确认吧', '800', { message_type: 'private' }));
    expect(s.students('100').find((r) => r.qqId === '4000')?.active).toBe(0);
    expect(s.students('100')).toHaveLength(40);
  });
  it('a send timeout never creates an automatic duplicate owner reply', async () => {
    const s = store(),
      m = model();
    vi.mocked(m.admin).mockResolvedValue({ action: 'tasks' });
    const send = vi.fn(async () => {
      throw Error('uncertain send');
    });
    const { svc } = service(s, m, send);
    expect(await svc.handleAdmin(event('任务呢', '800', { message_type: 'private' }))).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('scoped class pilot', () => {
  function pilotStore() {
    const c = structuredClone(config);
    c.outboundGroupNotificationsEnabled = true;
    c.groups.push({
      id: '200',
      name: '试点班',
      classCode: 'M1-9002',
      managerQq: '801',
      statisticsOnly: true,
      staff: [
        { qqId: '801', name: '助教', role: '助教' },
        { qqId: '901', name: '老师乙', role: '老师' },
      ],
      roster: [{ name: '试点学生', qqId: '5001', active: true }],
    });
    const s = new ClassOpsStore(':memory:', classOpsConfigSchema.parse(c));
    stores.push(s);
    return s;
  }
  function pilotService(s: ClassOpsStore, m = model()) {
    const sendOwner = vi.fn(async (_text: string) => 'owner-message');
    const sendManager = vi.fn(async (_qq: string, _text: string) => 'manager-message');
    const sendGroup = vi.fn(async () => 'group-message');
    const svc = new ClassOpsService({
      store: s,
      model: m,
      logger,
      sendOwner,
      sendManager,
      sendGroup,
    });
    services.push(svc);
    stores.splice(stores.indexOf(s), 1);
    return { svc, m, sendOwner, sendManager, sendGroup };
  }
  function dm(svc: ClassOpsService, text: string, qq = '801') {
    return svc.handleAdmin(event(text, qq, { message_type: 'private' }));
  }
  it('uses verified private QQ identity and allows internal teachers to access configured classes', async () => {
    const s = pilotStore(),
      { svc, m, sendOwner, sendManager } = pilotService(s);
    task(s, 'daily', '其他班保密任务');
    s.upsertTask(saved('通知', '901', { groupId: '200' }), {
      kind: 'daily',
      title: '本班日精进',
      day: shanghaiDay(new Date()),
    });
    vi.mocked(m.admin).mockResolvedValue({ action: 'query' });
    expect(await dm(svc, '帮我查任务', '901')).toBe(true);
    expect(await svc.handleAdmin(event('帮我查任务', '801', { group_id: '200' }))).toBe(false);
    await dm(svc, '帮我查任务');
    expect(sendManager).toHaveBeenLastCalledWith('801', expect.stringContaining('本班日精进'));
    expect(sendOwner).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(m.admin).mock.calls)).toMatch(/9001|测试甲|其他班保密任务/u);
    expect(svc.ownerContext('801', '200')).toBeUndefined();
    expect(svc.ownerContext('801')).toContain('"groupMention":true');
  });
  it('allows internal cross-class queries but rejects mismatched task IDs and unavailable integrations', async () => {
    const s = pilotStore(),
      { svc, m, sendManager, sendGroup } = pilotService(s);
    const foreign = task(s, 'daily', '其他班保密任务');
    await dm(svc, '查一下9001班名单');
    expect(m.admin).toHaveBeenCalledOnce();
    vi.mocked(m.admin).mockResolvedValue({
      action: 'task_status',
      taskId: foreign,
      taskStatus: 'closed',
    });
    await dm(svc, '关闭选中任务');
    expect(s.task(foreign)?.status).toBe('active');
    for (const action of ['app_data', 'assessment', 'group_send'] as const) {
      vi.mocked(m.admin).mockResolvedValue({ action, groupId: '200' });
      await dm(svc, '操作本班');
      expect(sendManager).toHaveBeenLastCalledWith(
        '801',
        expect.stringMatching(/尚未启用|未开放/u),
      );
    }
    expect(sendGroup).not.toHaveBeenCalled();
  });
  it('changes only the manager’s own class and requires a separate confirmation', async () => {
    const s = pilotStore(),
      { svc, m } = pilotService(s);
    vi.mocked(m.admin).mockResolvedValue({
      action: 'set_active',
      studentName: '试点学生',
      active: false,
    });
    await dm(svc, '试点学生改为停用');
    expect(s.students('200')[0]?.active).toBe(1);
    vi.mocked(m.admin).mockResolvedValue({ action: 'confirm' });
    await dm(svc, '确认', '800');
    expect(s.students('200')[0]?.active).toBe(1);
    await dm(svc, '确认一下他现在的状态');
    expect(s.students('200')[0]?.active).toBe(1);
    await dm(svc, '确认');
    expect(s.students('200')[0]?.active).toBe(0);
    expect(s.students('100').every((s) => s.active)).toBe(true);
    const id = s.upsertTask(saved('通知', '901', { groupId: '200' }), {
      kind: 'daily',
      title: '本班日精进',
      day: shanghaiDay(new Date()),
    });
    vi.mocked(m.admin).mockResolvedValue({
      action: 'task_status',
      taskId: id,
      taskStatus: 'closed',
    });
    await dm(svc, '关闭本班日精进');
    expect(s.task(id)?.status).toBe('active');
    await dm(svc, '确认');
    expect(s.task(id)?.status).toBe('closed');
  });
  it('keeps authorized live context without pulling pilot history or counting chat as work', async () => {
    const s = pilotStore(),
      { svc, m, sendOwner, sendGroup } = pilotService(s);
    const pilotEvent = (text: string, extras: Partial<OneBotMessageEvent> = {}) =>
      event(text, '5001', { group_id: '200', ...extras });
    const old = pilotEvent('日精进：这是启用之前的学生练习总结。', {
      time: Math.floor(Date.now() / 1000) - 60,
    });
    const chat = pilotEvent('这是普通聊天，不应进入运营统计。');
    const history = pilotEvent('日精进：这是历史提交，不应进入统计。');
    const live = pilotEvent('日精进：本次练习让我复习了今天的新词。');
    for (const item of [old, chat, live]) svc.capture(item);
    svc.capture(history, { historical: true });
    await svc.drain();
    for (const item of [old, history])
      expect(s.hasEvent('200', String(item.message_id))).toBe(false);
    expect(s.hasEvent('200', String(chat.message_id))).toBe(true);
    expect(s.hasEvent('200', String(live.message_id))).toBe(true);
    expect(m.submission).not.toHaveBeenCalled();
    expect(sendOwner).not.toHaveBeenCalled();
    expect(sendGroup).not.toHaveBeenCalled();
    const fetch = vi.fn(async () => []);
    const backfill = new DailyHistoryBackfill({
      store: s,
      botId: '999',
      logger,
      fetch,
      online: async () => true,
      ingest: () => 0,
      startTimer: false,
    });
    try {
      await backfill.sync();
      expect(fetch.mock.calls).toHaveLength(1);
      expect(fetch).toHaveBeenCalledWith('100', expect.any(Number), expect.any(Number));
    } finally {
      await backfill.close();
    }
  });
  it('allows notices and submissions in each class without merging records', async () => {
    const s = pilotStore(),
      { svc, m } = pilotService(s);
    const oldTask = task(s);
    vi.mocked(m.notice).mockResolvedValue({
      tasks: [{ kind: 'daily', title: '课后日精进', confidence: 1 }],
    });
    svc.capture(event('请提交课后日精进', '901', { group_id: '200' }));
    await svc.drain();
    const newTask = s.tasks('200')[0]!;
    expect(newTask.id).not.toBe(oldTask);
    svc.capture(
      event('课后日精进：我复习了句子发音，也练习了今天的课文。', '5001', { group_id: '200' }),
    );
    await svc.drain();
    expect(s.summary(newTask.id).completed).toBe(1);
    expect(s.summary(oldTask).completed).toBe(0);
  });
  it('isolates dashboard overview, queue, retry and report', async () => {
    const s = pilotStore();
    const a = saved('其他班待核对', '4000'),
      b = saved('本班待核对', '5001', { groupId: '200' });
    s.capture(a);
    s.markReview(s.next()!.seq, 'other');
    s.capture(b);
    s.markReview(s.next()!.seq, 'pilot');
    const app = Fastify();
    registerClassOpsRoutes(app, s, {
      groupId: '100',
      status: () => ({ enabled: true }),
      file: () => undefined,
    });
    closes.push(() => app.close());
    const view = await app.inject('/admin/api/class-ops/overview?groupId=200');
    expect(view.json()).toMatchObject({
      groupId: '200',
      statisticsOnly: true,
      queue: { pending: 0, failed: 1 },
    });
    expect(view.body).not.toMatch(/测试甲|其他班待核对/u);
    expect((await app.inject('/admin/api/class-ops/automation?groupId=200')).json()).toEqual({
      enabled: false,
    });
    expect((await app.inject('/admin/api/class-ops/automation?groupId=100')).json()).toEqual({
      enabled: true,
    });
    // 二期收紧后的契约：重试只捞暂时性故障，人工「待核对」不得被打回 pending。
    const transient = saved('本班待核对', '5002', { groupId: '200' });
    s.capture(transient);
    const transientSeq = s.collectionEvent('200', transient.messageId)!.seq;
    // 既有语义：首轮失败仍保持 pending，第二次失败才落 failed。
    s.fail(transientSeq, '模型调用超时，稍后重试');
    s.fail(transientSeq, '模型调用超时，稍后重试');
    const retried = await app.inject({
      method: 'POST',
      url: '/admin/api/class-ops/retry',
      payload: { groupId: '200' },
    });
    expect(retried.statusCode).toBe(200);
    expect(retried.json()).toMatchObject({
      ok: true,
      queued: 1,
      queue: { pending: 1, failed: 1 },
    });
    // 只重试本班暂时故障；归待核对记录与其他班一律不动。
    expect(s.queueInfo('100')).toEqual({ pending: 0, failed: 1 });
    expect(s.queueInfo('200')).toEqual({ pending: 1, failed: 1 });
    // 再点一次：已排队的暂时故障和人工「待核对」都不重复处理。
    const reopened = await app.inject({
      method: 'POST',
      url: '/admin/api/class-ops/retry',
      payload: { groupId: '200' },
    });
    expect(reopened.json()).toMatchObject({ queued: 0, queue: { pending: 1, failed: 1 } });
  });
});

describe('APP data in the same administrator conversation', () => {
  function appHarness() {
    const c = structuredClone(config);
    c.outboundGroupNotificationsEnabled = true;
    c.groups.push({
      id: '5400',
      name: 'M1-9005 测试',
      classCode: 'M1-9005',
      managerQq: '810',
      coManagerQqs: ['811'],
      staff: [
        { qqId: '810', name: '管理助教', role: '助教' },
        { qqId: '811', name: '搭班助教', role: '助教' },
        { qqId: '812', name: '未授权老师', role: '老师' },
      ],
      roster: [{ name: '测试学生', qqId: '1234', active: true }],
    });
    const s = new ClassOpsStore(':memory:', classOpsConfigSchema.parse(c));
    const m = model();
    vi.mocked(m.admin).mockResolvedValue({ action: 'app_data' });
    const report: PracticeReport = {
      day: shanghaiDay(new Date()),
      slot: '手动',
      final: false,
      asOf: '22:42',
      counts: { pass: 1, fail: 0, nodata: 0 },
      thresholds: { minutes: 70, recordings: 260, validRate: 75 },
      rankings: { minutes: [], recordings: [], validRate: [] },
      rows: [
        {
          qqId: '1234',
          name: '测试学生',
          minutes: 80,
          recordings: 300,
          validRate: 88,
          status: 'pass',
          order: 0,
        },
      ],
    };
    const other: PracticeReport = {
      ...report,
      asOf: '22:35',
      counts: { pass: 0, fail: 1, nodata: 1 },
      rows: [
        {
          qqId: '4000',
          name: '测试甲',
          minutes: 30,
          recordings: 160,
          validRate: 88,
          status: 'fail',
          order: 0,
        },
        {
          qqId: '4001',
          name: '测试乙',
          minutes: null,
          recordings: null,
          validRate: null,
          status: 'nodata',
          order: 1,
        },
      ],
    };
    const practiceData = vi.fn(async (group: string, opts: { image: boolean }) => ({
      report: group === '100' ? other : report,
      png: opts.image ? 'D:/test/app.png' : undefined,
    }));
    const renderPracticeSnapshot = vi.fn(
      async (_group: string, _report: PracticeReport) => 'D:/test/app.png',
    );
    const sendOwner = vi.fn(async (_text: string) => 'text-ok');
    const sendManager = vi.fn(async (_user: string, _text: string) => 'text-ok');
    const sendPracticePrivate = vi.fn(
      async (_user: string, _text: string, _png: string) => 'image-ok',
    );
    const sendGroup = vi.fn(async (_group: string, _segments: unknown[]) => 'group-ok');
    const svc = new ClassOpsService({
      store: s,
      model: m,
      logger,
      sendOwner,
      sendManager,
      practiceData,
      sendPracticePrivate,
      sendGroup,
      renderPracticeSnapshot,
      hasTeachingGroup: (group) => ['100', '5400'].includes(group),
    });
    services.push(svc);
    const dm = (text: string, user = '800') =>
      svc.handleAdmin(event(text, user, { message_type: 'private' }));
    return {
      svc,
      dm,
      m,
      s,
      practiceData,
      renderPracticeSnapshot,
      sendOwner,
      sendManager,
      sendPracticePrivate,
      sendGroup,
    };
  }

  it('refreshes the short class number without requiring APP, queries the student, and carries context into a picture request', async () => {
    const h = appHarness();
    await h.dm('刷新一下05班的数据，看一下测试学生现在的数据情况');
    expect(h.practiceData).toHaveBeenLastCalledWith(
      '5400',
      expect.objectContaining({ refresh: true, image: false, studentIds: ['1234'] }),
    );
    expect(h.sendOwner).toHaveBeenLastCalledWith(expect.stringContaining('测试学生：时长 80 分钟'));
    expect(h.s.getOperationalState('practice-context:800')).toContain('5400');
    await h.dm('把这个做成图');
    expect(h.practiceData).toHaveBeenLastCalledWith(
      '5400',
      expect.objectContaining({ refresh: false, image: true, studentIds: ['1234'] }),
    );
    expect(h.sendPracticePrivate).toHaveBeenLastCalledWith(
      '800',
      expect.stringContaining('有效率 88%'),
      'D:/test/app.png',
    );
    expect(h.sendGroup).not.toHaveBeenCalled();
  });

  it('accepts the actual class manager in the group, previews privately, and sends once after their confirmation', async () => {
    const h = appHarness();
    const input = '你再发一下这一次更新的我们班的 app 数据';
    expect(await h.svc.handleAdmin(event(input, '1234', { group_id: '5400' }))).toBe(false);
    expect(await h.svc.handleAdmin(event(input, '810', { group_id: '5400' }))).toBe(true);
    expect(h.sendPracticePrivate).toHaveBeenLastCalledWith(
      '810',
      expect.stringContaining('目前还没发群'),
      'D:/test/app.png',
    );
    expect(h.sendGroup).not.toHaveBeenCalled();
    await h.dm('确认发送', '800');
    expect(h.sendGroup).not.toHaveBeenCalled();
    await h.dm('确认发送', '810');
    expect(h.sendGroup).toHaveBeenCalledExactlyOnceWith('5400', [
      { type: 'text', data: { text: expect.stringContaining('M1-9005') } },
      { type: 'image', data: { file: expect.stringContaining('app.png') } },
    ]);
    await h.dm('确认发送', '810');
    expect(h.sendGroup).toHaveBeenCalledOnce();
  });

  it('cancels an APP image preview if a student leaves the class before confirmation', async () => {
    const h = appHarness();
    await h.svc.handleAdmin(
      event('你再发一下这一次更新的我们班的 app 数据', '810', { group_id: '5400' }),
    );
    expect(h.sendPracticePrivate).toHaveBeenCalled();
    h.s.setActive('5400', '1234', false);
    await h.dm('确认发送', '810');
    expect(h.sendGroup).not.toHaveBeenCalled();
    expect(h.sendManager.mock.lastCall?.[1]).toContain('名单刚刚发生变化');
  });

  it('allows another configured class and does not mistake a named reminder for a report command', async () => {
    const h = appHarness();
    await h.dm('刷新01班数据给我', '810');
    expect(h.practiceData).toHaveBeenCalledWith('100', expect.objectContaining({ refresh: true }));
    h.practiceData.mockClear();
    vi.mocked(h.m.admin).mockResolvedValue({
      action: 'group_send',
      groupId: '5400',
      studentNames: ['测试学生'],
      messageText: '练习未达标',
    });
    await h.dm('在群里@测试学生提醒数据未达标', '810');
    expect(h.practiceData).not.toHaveBeenCalled();
    expect(h.sendGroup).not.toHaveBeenCalled();
  });

  it('grants internal assistants cross-class collaboration without sharing confirmations', async () => {
    const h = appHarness();
    for (const user of ['810', '811']) {
      await h.dm('刷新本班数据给我做成图片', user);
      expect(h.practiceData).toHaveBeenLastCalledWith(
        '5400',
        expect.objectContaining({ refresh: true, image: true }),
      );
      expect(h.sendPracticePrivate).toHaveBeenLastCalledWith(
        user,
        expect.stringContaining('M1-9005'),
        'D:/test/app.png',
      );
      await h.dm('刷新01班数据给我', user);
      expect(h.practiceData).toHaveBeenLastCalledWith(
        '100',
        expect.objectContaining({ refresh: true }),
      );
    }
    expect(h.practiceData).toHaveBeenCalledTimes(4);
    expect(await h.dm('查一下本班APP数据', '812')).toBe(true);
    expect(await h.dm('查一下本班APP数据', '1234')).toBe(false);
    vi.mocked(h.m.admin).mockResolvedValue({
      action: 'group_send',
      groupId: '5400',
      studentNames: ['测试学生'],
      messageText: '记得练习',
    });
    await h.dm('在群里@测试学生提醒练习', '811');
    expect(h.sendManager).toHaveBeenLastCalledWith(
      '811',
      expect.stringContaining('准备发到M1-9005'),
    );
    vi.mocked(h.m.admin).mockResolvedValue({ action: 'confirm' });
    await h.dm('确认发送', '810');
    expect(h.sendGroup).not.toHaveBeenCalled();
    await h.dm('确认发送', '811');
    expect(h.sendGroup).toHaveBeenCalledExactlyOnceWith(
      '5400',
      expect.arrayContaining([{ type: 'at', data: { qq: '1234' } }]),
    );
  });

  it('runs read, render, and reminder tools across an unrelated turn, without re-reading or guessing the names', async () => {
    const h = appHarness();
    vi.mocked(h.m.admin)
      .mockResolvedValueOnce({
        action: 'practice_skill',
        practicePlan: {
          source: { tool: 'refresh_snapshot', groupId: '100' },
          output: { tool: 'render_image' },
        },
      })
      .mockResolvedValueOnce({ action: 'none' })
      .mockResolvedValueOnce({
        action: 'practice_skill',
        practicePlan: {
          source: { tool: 'recall_snapshot', groupId: '100' },
          output: { tool: 'preview_group_reminder', status: 'fail' },
        },
      });
    await h.dm('零一班刚更新完的数据给我做个图');
    expect(h.practiceData).toHaveBeenCalledExactlyOnceWith(
      '100',
      expect.objectContaining({ refresh: true, image: false }),
    );
    expect(h.renderPracticeSnapshot).toHaveBeenCalledOnce();
    expect(await h.dm('你今天还好吗')).toBe(false);
    expect(
      await h.svc.handleAdminVoice(
        event('', '800', { message_type: 'private' }),
        '回到零一班刚才那张，还差的同学帮我招呼一下',
      ),
    ).toMatchObject({
      status: 'replied',
      reply: expect.stringContaining('@测试甲'),
    });
    const preview = h.sendOwner.mock.lastCall?.[0];
    expect(preview).toContain('22:35');
    expect(preview).toContain('1 位没数据，不包含');
    expect(preview).not.toContain('@测试乙');
    expect(h.practiceData).toHaveBeenCalledOnce();
    expect(h.sendGroup).not.toHaveBeenCalled();
    await h.dm('确认发送');
    expect(h.sendGroup).toHaveBeenCalledExactlyOnceWith(
      '100',
      expect.arrayContaining([{ type: 'at', data: { qq: '4000' } }]),
    );
    expect(JSON.stringify(h.sendGroup.mock.calls)).not.toContain('4001');
  });

  it('recalls a filtered list without producing another image, and clarifies when two classes are possible', async () => {
    const h = appHarness();
    for (const groupId of ['100', '5400']) {
      vi.mocked(h.m.admin).mockResolvedValueOnce({
        action: 'practice_skill',
        practicePlan: { source: { tool: 'read_snapshot', groupId }, output: { tool: 'summarize' } },
      });
      await h.dm('看看这班数据');
    }
    vi.mocked(h.m.admin).mockResolvedValueOnce({
      action: 'practice_skill',
      practicePlan: {
        source: { tool: 'recall_snapshot' },
        output: { tool: 'preview_group_reminder', status: 'fail' },
      },
    });
    await h.dm('给刚才那批人提个醒');
    expect(h.sendOwner.mock.lastCall?.[0]).toMatch(/不止一份.*M1-9005.*M1-9001/u);
    vi.mocked(h.m.admin).mockResolvedValueOnce({
      action: 'practice_skill',
      practicePlan: {
        source: { tool: 'recall_snapshot', groupId: '100' },
        output: { tool: 'summarize', status: 'fail' },
      },
    });
    await h.dm('零一班那份还差哪些？');
    expect(h.sendOwner.mock.lastCall?.[0]).toContain('测试甲');
    expect(h.sendOwner.mock.lastCall?.[0]).not.toContain('测试乙');
    expect(h.practiceData).toHaveBeenCalledTimes(2);
    expect(h.renderPracticeSnapshot).not.toHaveBeenCalled();
    expect(h.sendGroup).not.toHaveBeenCalled();
  });

  it('rejects a different administrator using a guessed reference ID', async () => {
    const h = appHarness();
    vi.mocked(h.m.admin).mockResolvedValueOnce({
      action: 'practice_skill',
      practicePlan: {
        source: { tool: 'read_snapshot', groupId: '5400' },
        output: { tool: 'summarize' },
      },
    });
    await h.dm('给我这班的报表');
    const referenceId = JSON.parse(h.s.getOperationalState('practice-evidence:800')!)[0].id;
    vi.mocked(h.m.admin).mockResolvedValueOnce({
      action: 'practice_skill',
      practicePlan: {
        source: { tool: 'recall_snapshot', groupId: '5400', referenceId },
        output: { tool: 'summarize' },
      },
    });
    await h.dm('看看我之前那张', '810');
    expect(h.sendManager).toHaveBeenLastCalledWith('810', expect.stringContaining('没找到'));
    expect(h.practiceData).toHaveBeenCalledOnce();
  });

  it('answers 谁没达标 from the final report just delivered, even though the report is for yesterday', async () => {
    const h = appHarness();
    const day = shanghaiDay(new Date(Date.now() - 86400000));
    const { report } = await h.practiceData('100', { image: false });
    const final = { ...report, day, final: true, asOf: '00:01' };
    h.svc.rememberDeliveredFinalReport('800', '100', final, Date.now());
    // Verified internal staff may explicitly work with a different class.
    h.svc.rememberDeliveredFinalReport('810', '100', final, Date.now());
    expect(h.s.getOperationalState('practice-evidence:810')).toBeDefined();
    h.practiceData.mockClear();
    vi.mocked(h.m.admin).mockResolvedValueOnce({
      action: 'practice_skill',
      practicePlan: {
        source: { tool: 'recall_snapshot' },
        output: { tool: 'summarize', status: 'fail' },
      },
    });
    await h.dm('谁没达标？');
    expect(h.sendOwner.mock.lastCall?.[0]).toContain(day);
    expect(h.sendOwner.mock.lastCall?.[0]).toContain('测试甲');
    expect(h.sendOwner.mock.lastCall?.[0]).toContain('另有 1 人没数据，未计入');
    expect(h.practiceData).not.toHaveBeenCalled();
    expect(h.sendGroup).not.toHaveBeenCalled();
    expect(h.renderPracticeSnapshot).not.toHaveBeenCalled();
  });
});

describe('rules and dashboard security', () => {
  it('accepts a conservative minimal negative, but never an incomplete positive result', async () => {
    const generateReply = vi
      .fn()
      .mockResolvedValueOnce({ text: '{"isSubmission":false}', provider: 'fake' })
      .mockResolvedValue({ text: '{"isSubmission":true}', provider: 'fake' });
    const interpreter = new LlmOpsInterpreter({ generateReply });
    expect(await interpreter.submission(saved(), [])).toMatchObject({
      isSubmission: false,
      taskId: null,
    });
    expect(generateReply).toHaveBeenCalledTimes(1);
    await expect(interpreter.submission(saved(), [])).rejects.toThrow();
  });
  it('matches real slogans flexibly without treating a received or sample phrase as completion', () => {
    const s = store().students('100')[0]!;
    const actual = store()
      .students('100')
      .find((r) => r.qqId === '4000')!;
    expect(s).toBeDefined();
    expect(sloganMatches('Alice 今天准备充分！', '姓名 今天准备充分', actual)).toBe(true);
    expect(sloganMatches('收到', '姓名 今天准备充分', actual)).toBe(false);
    expect(validSlogan('瞎编', '请大家按要求回复')).toBe(false);
    expect(parseChain('例如这是示例\n1. 测试甲', [actual]).ids).toEqual([]);
  });
  it('prioritizes a full roster name over a shared English name and does not guess alias-only collisions', () => {
    const roster = [
      { groupId: '100', qqId: '4000', name: '测试甲', displayName: '测试甲 Luna', active: 1 },
      { groupId: '100', qqId: '4001', name: '测试乙', displayName: '测试乙 luna', active: 1 },
      { groupId: '100', qqId: '4002', name: '测试丙', displayName: '测试丙 Zelda', active: 1 },
    ];
    expect(
      parseChain(
        '1. 助教姓名 Helper准备好了\n2. 测试甲Luna 准备好了\n3. Zelda准备好了\n4. Luna 准备好了',
        roster,
        ['Helper'],
      ),
    ).toEqual({
      ids: ['4000', '4002'],
      unknown: ['Luna 准备好了'],
    });
    expect(parseChain('1. 某同学准备复盘 Zelda', roster).ids).toEqual([]);
  });
  it('has a syntactically valid client and all-student TXT export without script execution', async () => {
    expect(() => new Function(CLASS_OPS_SCRIPT)).not.toThrow();
    const s = store(),
      id = task(s);
    s.submit(saved('<script>alert(1)</script>\n真实总结'), id);
    const app = Fastify();
    registerClassOpsRoutes(app, s);
    closes.push(() => app.close());
    const html = await app.inject('/admin/ops');
    expect(html.body).toContain('for="kind"');
    expect(html.body).toContain('待核对原文');
    const response = await app.inject('/admin/api/class-ops/export?groupId=100');
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/plain');
    expect(response.body).toContain('学员40');
    expect(response.body).toContain('<script>alert(1)</script>');
    expect(CLASS_OPS_SCRIPT).not.toContain('innerHTML');
    expect((await app.inject('/admin/api/class-ops/export?groupId=200')).statusCode).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/admin/api/class-ops/student-status',
          headers: { 'sec-fetch-site': 'cross-site' },
          payload: { groupId: '100', qqId: '4000', active: false },
        })
      ).statusCode,
    ).toBe(403);
  });
  it.each([false, true])(
    'password protects operational records even when legacy public dashboard login bypass=%s',
    async (publicNoLogin) => {
      const dir = mkdtempSync('data/auth-test-');
      const configPath = path.join(dir, 'config.json');
      writeFileSync(configPath, JSON.stringify(config));
      const c = loadConfig({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        ADMIN_PASSWORD: 'test-only-secret',
        ADMIN_PUBLIC_NO_LOGIN: String(publicNoLogin),
        CLASS_OPS_CONFIG_PATH: configPath,
        CLASS_OPS_DB_PATH: path.join(dir, 'ops.db'),
      });
      const handle = await createAdminApp(c, {} as OneBotHttpApi);
      closes.push(() => handle.close());
      const unauth = await handle.app.inject('/admin/api/class-ops/overview');
      expect(unauth.statusCode).toBe(401);
      const login = await handle.app.inject({
        method: 'POST',
        url: '/admin/login',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: 'username=admin&password=test-only-secret',
      });
      expect(login.statusCode).toBe(302);
      const cookie = String(login.headers['set-cookie']).split(';')[0]!;
      const data = await handle.app.inject({
        url: '/admin/api/class-ops/overview',
        headers: { cookie },
      });
      expect(data.statusCode).toBe(200);
      expect(data.json().roster).toHaveLength(40);
    },
  );
  it.each([false, true])(
    'remote dashboard keeps deep links in scope (shared=%s)',
    async (shared) => {
      const dir = mkdtempSync('data/auth-test-');
      const configPath = path.join(dir, 'config.json');
      const credentials = path.join(dir, 'credentials.json');
      const database = path.join(dir, 'ops.db');
      const classes = {
        ...config,
        groups: [
          config.groups[0]!,
          {
            id: '200',
            name: '另一班',
            classCode: 'M1-9002',
            managerQq: '701',
            staff: [{ qqId: '701', name: '助教甲', role: '助教' }],
            roster: [],
          },
        ],
      };
      writeFileSync(configPath, JSON.stringify(classes));
      const salt = '2'.repeat(32);
      const password = 'test-staff-access-only';
      const auth = {
        username: 'helper',
        salt,
        hash: scryptSync(password, salt, 32).toString('hex'),
      };
      writeFileSync(
        credentials,
        JSON.stringify(
          shared
            ? { ...auth, groupIds: ['200', '100'] }
            : [{ ...auth, groupId: '200', qqId: '701' }],
        ),
      );
      const seed = new ClassOpsStore(database, classes);
      const foreignTask = task(seed);
      seed.close();
      const handle = await createAdminApp(
        loadConfig({
          NODE_ENV: 'test',
          LOG_LEVEL: 'silent',
          ADMIN_PASSWORD: 'test-owner-only',
          ADMIN_OWNER_LOCAL_PORT: '6110',
          ADMIN_STAFF_CREDENTIALS_PATH: credentials,
          CLASS_OPS_CONFIG_PATH: configPath,
          CLASS_OPS_DB_PATH: database,
        }),
        {} as OneBotHttpApi,
        'staff',
      );
      closes.push(() => handle.close());
      const login = (username: string, value: string) =>
        handle.app.inject({
          method: 'POST',
          url: '/admin/login',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          payload: new URLSearchParams({ username, password: value }).toString(),
        });
      expect((await login('admin', 'test-owner-only')).statusCode).toBe(401);
      const signed = await login('helper', password);
      expect(signed.headers.location).toBe('/admin/ops');
      expect(signed.headers['set-cookie']).toContain('Secure');
      const cookie = String(signed.headers['set-cookie']).split(';')[0]!;
      const get = (url: string) => handle.app.inject({ url, headers: { cookie } });
      const overview = await get('/admin/api/class-ops/overview');
      expect(overview.json().groupId).toBe('200');
      expect((await get('/admin/api/class-ops/overview?groupId=999')).statusCode).toBe(403);
      expect((await get('/admin')).statusCode).toBe(404);
      expect((await get('/admin/api/students')).statusCode).toBe(404);
      expect((await get('/admin/ops')).body).not.toContain('学生档案看板');
      if (shared) {
        expect(
          overview
            .json()
            .groups.map((g: { id: string }) => g.id)
            .sort(),
        ).toEqual(['100', '200']);
        expect((await get('/admin/api/class-ops/overview?groupId=100')).json().groupId).toBe('100');
        expect((await get('/admin/api/class-ops/task/' + foreignTask)).statusCode).toBe(200);
        expect((await get('/admin/api/class-ops/export?groupId=100')).statusCode).toBe(200);
        await get('/admin/logout');
        expect((await get('/admin/api/class-ops/overview')).statusCode).toBe(401);
        return;
      }
      expect(overview.json().groups).toHaveLength(2);
      for (const url of ['overview?groupId=100', 'automation?groupId=100', 'export?groupId=100'])
        expect((await get('/admin/api/class-ops/' + url)).statusCode).toBe(200);
      for (const url of [
        '/admin',
        '/admin/api/students',
        '/admin/api/class-ops/report?format=png&groupId=100',
      ])
        expect((await get(url)).statusCode).toBe(404);
      expect(
        (
          await handle.app.inject({
            method: 'POST',
            url: '/admin/api/class-ops/task-status',
            headers: { cookie },
            payload: { taskId: foreignTask, status: 'closed' },
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await handle.app.inject({
            method: 'POST',
            url: '/admin/api/class-ops/retry',
            headers: { cookie },
            payload: { groupId: '100' },
          })
        ).statusCode,
      ).toBe(200);
      await get('/admin/logout');
      expect((await get('/admin/api/class-ops/overview')).statusCode).toBe(401);
    },
  );
  it('recovers a malformed JSON model response once and validates business schemas', async () => {
    const generateReply = vi
      .fn()
      .mockResolvedValueOnce({ text: 'not JSON', provider: 'fake' })
      .mockResolvedValueOnce({
        text: '{"isSubmission":false,"taskId":null,"confidence":0.98}',
        provider: 'fake',
      });
    const m = new LlmOpsInterpreter({ generateReply } as LlmProvider);
    expect((await m.submission(saved(), [])).isSubmission).toBe(false);
    expect(generateReply).toHaveBeenCalledTimes(2);
  });
  it('collector runs before normal trigger gating and management bypasses normal chat', async () => {
    const capture = vi.fn(),
      handleAdmin = vi.fn(async () => false);
    const router = new MessageRouter({
      classOps: { capture, handleAdmin, close: async () => {} },
      triggerChecker: {
        isTriggered: async () => false,
        botIdFor: () => '999',
      } as unknown as TriggerChecker,
      deduplicator: { hasSeenOrMark: async () => false },
      rateLimiter: { check: () => ({ allowed: true }) },
      textHandler: { handle: async () => {} },
      unsupportedHandler: { handle: async () => {} },
      replyService: {} as never,
      logger,
    } as never);
    expect(await router.handleEvent(event('这是一条没有艾特的日精进'))).toBe(
      'ignored_not_triggered',
    );
    expect(capture).toHaveBeenCalledTimes(1);
    handleAdmin.mockResolvedValue(true);
    expect(await router.handleEvent(event('谁还没有交', '800', { message_type: 'private' }))).toBe(
      'handled_text',
    );
    await router.close();
  });
});
