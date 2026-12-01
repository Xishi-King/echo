import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { PrismaClient } from '@prisma/client';

import type { AppConfig } from '../config/env.js';
import { createLogger } from '../logging/logger.js';
import { registerRuntimeRoutes, type RuntimeOverviewDeps } from './runtime-routes.js';
import type { OneBotHttpApi } from '../onebot/types.js';
import { registerTeamRoutes } from './team-routes.js';
import { registerAdminDataRoutes } from './admin-routes.js';
import { GroupNameResolver } from './group-name-resolver.js';
import { StudentStatsService } from './student-stats-service.js';
import { registerZoomChatRoutes } from './zoom-chat-routes.js';
import { ZoomChatService } from './zoom-chat-service.js';
import { classOpsConfigSchema, canManageClass, readClassOpsConfig } from '../class-ops/config.js';
import { ClassOpsStore } from '../class-ops/store.js';
import {
  registerClassOpsRoutes,
  type ClassHandoffView,
  type ClassMemoryView,
  type ClassTeachingView,
} from './class-ops-routes.js';
import { OneBotHttpClient } from '../onebot/http-client.js';
import { LifeGateway } from '../runtime/echo-life.js';
import { PASSWORD_PAGE } from './password-page.js';
import { ECHO_VERSION } from '../version.js';
import { WORKSPACE_THEME } from './workspace-theme.js';
import { MstTeachingClient } from '../class-ops/mst-client.js';
import { writeJsonAtomic } from '../class-ops/settings-file.js';
import type { StaffQqVerification } from './staff-qq-verification.js';
import { readTeachingConfigs } from '../class-ops/teaching-automation.js';
import { TeachingStore } from '../class-ops/teaching-store.js';
import { object } from '../class-ops/teaching-policy.js';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';
import { readFile as readFileAsync, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { ClassGraduationService } from '../class-ops/graduation.js';
import { ClassClosureService, type ClosureCategory } from '../class-ops/class-closure.js';
import { exportGraduationWorkbook, graduationFileHash } from '../class-ops/graduation-workbook.js';
import type { ClassEnrollmentService } from '../class-ops/enrollment-service.js';
import { registerEnrollmentRoutes } from './enrollment-routes.js';
import {
  checkedClassDataPath,
  classGeneratedReports,
  removeClassGeneratedReports,
} from '../class-ops/graduation-local.js';

const LOGIN_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
  <title>Echo 管理端登录</title>
  <style>
    body { font-family: system-ui, "Microsoft YaHei", sans-serif; background: #0f172a; color: #e2e8f0; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
    form { background: #1e293b; padding: 28px; border-radius: 12px; width: 300px; }
    label { display: block; margin: 10px 0 4px; font-size: 13px; }
    input { width: 100%; box-sizing: border-box; padding: 8px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #e2e8f0; }
    button { margin-top: 16px; width: 100%; padding: 9px; border-radius: 8px; border: 0; background: #38bdf8; color: #0f172a; font-weight: 600; cursor: pointer; }
    .err { color: #f87171; font-size: 13px; margin-top: 10px; }
  </style>
<style>${WORKSPACE_THEME}
body{min-height:100svh;height:auto;padding:28px 18px}form{width:100%;max-width:400px;background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:32px}form label{font-size:14px;margin-top:18px}form button{background:var(--accent);color:white;min-height:46px}form button:hover{background:var(--accent-hover);color:white}form input{background:var(--surface);color:var(--ink);border-color:#b4c5cc}form .err{font-size:14px;color:var(--danger)}
</style></head>
<body>
  <form method="post" action="/admin/login">
    <div class="page-brand"><span class="brand-mark" aria-hidden="true">E</span><b>Echo</b><span class="release-version">v${ECHO_VERSION}</span></div>
    <h1>登录教学工作台</h1>
    <label for="username">账号</label>
    <input id="username" name="username" autocomplete="username" required />
    <label for="password">密码</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required />
    <button type="submit">登录</button>
    <p class="err" id="err"></p>
  </form>
</body>
</html>`;

function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    result[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return result;
}

export interface AdminAppHandle {
  app: FastifyInstance;
  close(): Promise<void>;
}

export async function createAdminApp(
  config: AppConfig,
  api: OneBotHttpApi,
  mode: 'owner' | 'staff' = 'owner',
  verification?: StaffQqVerification,
  enrollment?: ClassEnrollmentService,
  /** 运行监测数据来源；只有 owner 端会用到。不传就不注册该接口。 */
  runtimeInfo?: Omit<RuntimeOverviewDeps, 'prisma'>,
  /** 结课导出/清理前的按班在途等待，由 runtime 注入。 */
  closureWait?: (groupId: string) => Promise<void>,
): Promise<AdminAppHandle> {
  const logger = createLogger(config);
  const prisma = new PrismaClient({
    datasources: { db: { url: config.DATABASE_URL } },
  });
  const app = Fastify({ loggerInstance: logger });
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (request, body, done) => {
      try {
        const params = new URLSearchParams(String(body));
        const parsed: Record<string, string> = {};
        for (const [key, value] of params) parsed[key] = value;
        done(null, parsed);
      } catch (error) {
        done(error as Error, undefined);
      }
    },
  );
  const stats = new StudentStatsService(prisma, new GroupNameResolver(api));
  const zoomChats = new ZoomChatService(config.ZOOM_CHAT_DIR);
  const opsConfig = readClassOpsConfig(config.CLASS_OPS_CONFIG_PATH);
  const opsStore =
    opsConfig && config.ADMIN_PASSWORD
      ? new ClassOpsStore(config.CLASS_OPS_DB_PATH, opsConfig)
      : undefined;
  if (mode === 'owner' && opsStore && config.TEAM_ACCESS_KEY) {
    const gateway =
      config.QQ_TRANSPORT === 'onebot'
        ? new OneBotHttpClient({
            baseUrl: config.ONEBOT_HTTP_BASE_URL,
            readOnly: config.ONEBOT_READ_ONLY,
            accessToken: config.ONEBOT_ACCESS_TOKEN,
            timeoutMs: config.ONEBOT_HTTP_TIMEOUT_MS,
            retries: 0,
          })
        : undefined;
    registerTeamRoutes(
      app,
      config.CLASS_OPS_CONFIG_PATH,
      opsStore,
      config.TEAM_ACCESS_KEY,
      gateway && {
        group: async (id, segments) =>
          (await gateway.sendGroupMessage(id, segments)).messageId ?? '',
        private: async (id, content) =>
          (await gateway.sendPrivateMessage(id, [{ type: 'text', data: { text: content } }]))
            .messageId ?? '',
      },
      (groupId) => {
        const state = teachingArchives.get(groupId);
        const appointment = state?.get('appointmentIssue');
        const incidents = state?.get('operationalIncidents');
        return { appointment, incidents };
      },
    );
  }
  const teachingStores: TeachingStore[] = [];
  const teachingArchives = new Map<string, TeachingStore>();
  const teachingArchivePaths = new Map<
    string,
    { databasePath: string; reportDirectory: string; classCode: string }
  >();
  let teachingConfigScanFailed = false;
  const teachingViews = new Map<string, ClassTeachingView>();
  const refreshTeachingViews = (): void => {
    if (opsConfig && opsStore)
      try {
        for (const teachingConfig of readTeachingConfigs(
          config.TEACHING_SITE_CONFIG_PATH,
          opsConfig,
        )) {
          if (teachingViews.has(teachingConfig.groupId)) continue;
          const state = new TeachingStore(teachingConfig.databasePath);
          teachingArchives.set(teachingConfig.groupId, state);
          teachingArchivePaths.set(teachingConfig.groupId, teachingConfig);
          teachingStores.push(state);
          teachingViews.set(teachingConfig.groupId, {
            roster: async (day) => {
              const source = new MstTeachingClient(teachingConfig);
              try {
                return await source.students(day);
              } finally {
                source.close();
              }
            },
            groupId: teachingConfig.groupId,
            reportStale: () => {
              const latest = state.get('latestReport') as
                { enrollmentRevision?: string } | undefined;
              return Boolean(
                latest &&
                latest.enrollmentRevision !==
                  opsStore.participationRevision(teachingConfig.groupId),
              );
            },
            restrictedAppointmentIssues: () => state.get('appointmentIssueDetails'),
            insights: () => ({
              report: state.get('insights:latest') ?? null,
              assistant: state.get('insights:assistant-latest') ?? null,
              dispatches: (state.recent() as Array<Record<string, unknown>>).filter((entry) => {
                const kind = entry.kind;
                return typeof kind === 'string' && kind.startsWith('class-insights');
              }),
            }),
            status: () => {
              const latest = state.get('latestReport');
              return {
                enabled: true,
                recipientName: teachingConfig.recipientName ?? teachingConfig.ownerName ?? '班主任',
                reflectionConfiguration: state.get('reflectionConfiguration'),
                reflectionLastCheck: state.get('reflectionLastCheck'),
                reflectionLastHold: state.get('reflectionLastHold'),
                lastCheck: state.get('lastCheck'),
                lastSuccess: state.get('lastSuccess'),
                lastError: state.get('lastError'),
                appointmentIssue: state.get('appointmentIssue'),
                nextReminder: state.get('nextReminder'),
                latestReport: latest ? { available: true } : undefined,
                recent: state.recent().map((row) => {
                  const item = object(row);
                  return {
                    kind: item.kind,
                    state: item.state === 'skipped' ? '未发送（全部已交）' : item.state,
                    createdAt: item.createdAt,
                    outboundId: item.outboundId,
                    summary: item.summary,
                  };
                }),
              };
            },
            file: (format) => {
              const latest = state.get('latestReport');
              if (!latest) return;
              if (
                (latest as { enrollmentRevision?: string }).enrollmentRevision !==
                opsStore.participationRevision(teachingConfig.groupId)
              )
                return;
              const file = object(latest)[format];
              if (typeof file !== 'string') return;
              const relative = path.relative(
                path.resolve(teachingConfig.reportDirectory),
                path.resolve(file),
              );
              if (
                relative.startsWith('..') ||
                path.isAbsolute(relative) ||
                path.extname(file) !== '.' + format ||
                !existsSync(file)
              )
                return;
              return file;
            },
          });
        }
      } catch {
        teachingConfigScanFailed = true;
        logger.warn('网站自动任务的看板状态暂不可读取');
        throw Error('新班教学状态尚未加载，请查看开通结果。');
      }
  };
  try {
    refreshTeachingViews();
  } catch {
    /* Existing dashboard remains available. */
  }
  const credential = z.object({
    username: z.string().regex(/^[a-z0-9][a-z0-9-]{1,31}$/),
    salt: z.string().regex(/^[a-f0-9]{32}$/),
    hash: z.string().regex(/^[a-f0-9]{64}$/),
  });
  const handoff: ClassHandoffView = {
    list: async (groupId) => {
      if (groupId === null) {
        const rows = await prisma.handoffRecord.findMany({
          where: { groupId: null, status: { in: ['PENDING', 'CLAIMED'] } },
          select: {
            id: true,
            reason: true,
            status: true,
            groupId: true,
            createdAt: true,
            userId: true,
            messageLog: { select: { originalText: true, transcriptText: true } },
          },
          orderBy: { createdAt: 'asc' },
          take: 100,
        });
        return rows.map(({ messageLog, ...row }) => ({
          ...row,
          preview: (messageLog?.transcriptText || messageLog?.originalText || '').slice(0, 180),
        }));
      }
      return prisma.handoffRecord.findMany({
        where: { groupId, status: { in: ['PENDING', 'CLAIMED'] } },
        select: { id: true, reason: true, status: true, groupId: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
        take: 100,
      });
    },
    async transition(groupId, id, action, actor, notifyStudent) {
      const claim = action === 'claim';
      const at = new Date();
      const notify = !claim && notifyStudent === true;
      const closed = await prisma.$transaction(async (tx) => {
        const result = await tx.handoffRecord.updateMany({
          where: { id, groupId, status: claim ? 'PENDING' : 'CLAIMED' },
          data: claim ? { status: 'CLAIMED' } : { status: 'RESOLVED', resolvedAt: at },
        });
        if (result.count !== 1) return;
        await tx.$executeRaw`CREATE TABLE IF NOT EXISTS HandoffWebAudit (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id TEXT NOT NULL, group_id TEXT,
          action TEXT NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL
        )`;
        await tx.$executeRaw`INSERT INTO HandoffWebAudit (ticket_id, group_id, action, actor, at)
          VALUES (${id}, ${groupId}, ${action}, ${actor}, ${at.toISOString()})`;
        if (!notify) return {};
        await tx.$executeRaw`INSERT INTO HandoffWebAudit (ticket_id, group_id, action, actor, at)
          VALUES (${id}, ${groupId}, 'notify-requested', ${actor}, ${at.toISOString()})`;
        const record = await tx.handoffRecord.findUnique({
          where: { id },
          select: {
            userId: true,
            messageLog: {
              select: { userId: true, groupId: true, sourceType: true, chatKey: true },
            },
          },
        });
        return { record };
      });
      if (!closed) return false;
      if (!notify) return true;
      let notification: 'sent' | 'not_eligible' | 'offline' | 'uncertain' = 'not_eligible';
      const record = closed.record,
        userId = record?.userId,
        original = record?.messageLog;
      const isStudent = (id: string) =>
        Boolean(
          opsStore && userId && opsStore.students(id).some((s) => s.active && s.qqId === userId),
        );
      const isKnownStudent = groupId
        ? isStudent(groupId)
        : opsStore?.config.groups.some((g) => isStudent(g.id));
      const privateOriginal =
        original?.chatKey === 'private:' + userId &&
        /^private_(?:text|voice)$/u.test(original.sourceType);
      const validOriginal =
        original?.userId === userId &&
        original?.groupId === groupId &&
        (groupId ? /^group_(?:text|voice)$/u.test(original.sourceType) : privateOriginal);
      if (userId && /^\d+$/u.test(userId) && isKnownStudent && validOriginal) {
        notification = 'offline';
        if (config.QQ_TRANSPORT === 'onebot' && config.BOT_QQ) {
          const gateway = new LifeGateway({
            baseUrl: config.ONEBOT_HTTP_BASE_URL,
            token: config.ONEBOT_ACCESS_TOKEN,
          });
          const connected = await gateway.confirmAccount(config.BOT_QQ).catch(() => false);
          if (connected) {
            notification = 'uncertain';
            try {
              const sender =
                api instanceof OneBotHttpClient
                  ? new OneBotHttpClient({
                      baseUrl: config.ONEBOT_HTTP_BASE_URL,
                      readOnly: config.ONEBOT_READ_ONLY,
                      accessToken: config.ONEBOT_ACCESS_TOKEN,
                      timeoutMs: Math.min(config.ONEBOT_HTTP_TIMEOUT_MS, 8000),
                      retries: 0,
                    })
                  : api;
              const sent = await sender.sendPrivateMessage(userId, [
                {
                  type: 'text',
                  data: {
                    text: '你之前找助教帮忙的问题已标记为处理完成。如果还有疑问，可以再联系班级助教。',
                  },
                },
              ]);
              if (sent.messageId && /^-?[1-9]\d*$/u.test(sent.messageId)) notification = 'sent';
            } catch {
              /* A missing receipt is not permission to resend. */
            }
          }
        }
      }
      try {
        await prisma.$executeRaw`INSERT INTO HandoffWebAudit (ticket_id, group_id, action, actor, at)
          VALUES (${id}, ${groupId}, ${'notify-' + notification}, ${actor}, ${new Date().toISOString()})`;
      } catch {
        logger.warn('转人工结案通知结果未能补记审计，不会自动重发');
      }
      return { ok: true, notification };
    },
  };
  const memoryFilter = (groupId: string) => ({
    OR: [
      { groupId },
      { chatKey: 'group:' + groupId },
      { chatKey: { startsWith: 'group:' + groupId + ':user:' } },
      {
        kind: 'mention',
        OR: [
          { content: { contains: '"chatKey":"group:' + groupId + '"' } },
          { content: { contains: '"chatKey":"group:' + groupId + ':user:' } },
        ],
      },
    ],
  });
  const memory: ClassMemoryView | undefined =
    mode === 'owner' && api instanceof OneBotHttpClient && opsStore && config.BOT_QQ
      ? {
          async preview(groupId) {
            const [messages, turns, notes, groupHistory, groupProfiles, handoffs] =
              await Promise.all([
                prisma.messageLog.count({ where: { groupId } }),
                prisma.conversationTurn.count({ where: { groupId } }),
                prisma.studentMemory.count({ where: memoryFilter(groupId) }),
                prisma.groupMemoryEntry.count({ where: { groupId } }),
                prisma.groupMemberProfile.count({ where: { groupId } }),
                prisma.handoffRecord.count({
                  where: { OR: [{ groupId }, { messageLog: { groupId } }] },
                }),
              ]);
            return { messages, turns, notes, groupHistory, groupProfiles, handoffs };
          },
          async clear(groupId) {
            const detached = opsStore.classDetachedAt(groupId);
            const gateway = new LifeGateway({
              baseUrl: config.ONEBOT_HTTP_BASE_URL,
              token: config.ONEBOT_ACCESS_TOKEN,
            });
            if (
              !detached ||
              !(await gateway.confirmAccount(config.BOT_QQ!)) ||
              (await api.listJoinedGroupIds()).includes(groupId) ||
              detached !== opsStore.classDetachedAt(groupId) ||
              !opsStore.automationPaused(groupId)
            )
              throw new Error('无法证实机器人已离开指定班群');
            const key = 'class-memory-clear:' + groupId + ':' + randomBytes(10).toString('hex');
            opsStore.setOperationalState(
              key,
              JSON.stringify({
                groupId,
                actor: 'local-owner',
                at: new Date().toISOString(),
                state: 'started',
              }),
            );
            try {
              const result = await prisma.$transaction(async (tx) => {
                const handoffs = await tx.handoffRecord.deleteMany({
                  where: { OR: [{ groupId }, { messageLog: { groupId } }] },
                });
                const messages = await tx.messageLog.deleteMany({ where: { groupId } });
                const turns = await tx.conversationTurn.deleteMany({ where: { groupId } });
                const notes = await tx.studentMemory.deleteMany({ where: memoryFilter(groupId) });
                const groupHistory = await tx.groupMemoryEntry.deleteMany({ where: { groupId } });
                const groupProfiles = await tx.groupMemberProfile.deleteMany({
                  where: { groupId },
                });
                return {
                  messages: messages.count,
                  turns: turns.count,
                  notes: notes.count,
                  groupHistory: groupHistory.count,
                  groupProfiles: groupProfiles.count,
                  handoffs: handoffs.count,
                };
              });
              opsStore.setOperationalState(
                key,
                JSON.stringify({
                  groupId,
                  actor: 'local-owner',
                  at: new Date().toISOString(),
                  state: 'cleared',
                  counts: result,
                }),
              );
              return result;
            } catch (error) {
              opsStore.setOperationalState(
                key,
                JSON.stringify({
                  groupId,
                  actor: 'local-owner',
                  at: new Date().toISOString(),
                  state: 'requires_review',
                }),
              );
              throw error;
            }
          },
        }
      : undefined;
  async function rosterFileForGraduation(groupId: string) {
    const configFile = await realpath(config.CLASS_OPS_CONFIG_PATH);
    const dataRoot = await realpath(path.resolve('data'));
    const relative = path.relative(dataRoot, configFile);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
      throw Error('教学数据范围未核实：班级配置不在本项目数据目录');
    const raw = await readFileAsync(configFile, 'utf8');
    const object = JSON.parse(raw) as {
      groups: Array<{ id: string; classCode: string; roster: unknown[] }>;
    };
    classOpsConfigSchema.parse(object);
    const group = object.groups.find((row) => row.id === groupId);
    if (!group || group.classCode !== opsConfig?.groups.find((g) => g.id === groupId)?.classCode)
      throw Error('教学数据范围未核实：班级配置已变更');
    return { configFile, raw, object, group };
  }
  async function replaceGraduationConfig(configFile: string, raw: string, object: unknown) {
    const scratch = configFile + '.' + randomBytes(6).toString('hex') + '.tmp';
    await writeFile(scratch, JSON.stringify(object, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    try {
      if ((await readFileAsync(configFile, 'utf8')) !== raw)
        throw Error('教学数据范围未核实：班级配置在清理期间变更');
      await rename(scratch, configFile);
    } finally {
      await unlink(scratch).catch(() => undefined);
    }
  }
  async function eraseConfiguredRoster(groupId: string) {
    const { configFile, raw, object, group } = await rosterFileForGraduation(groupId);
    if (!group.roster.length) return;
    group.roster = [];
    await replaceGraduationConfig(configFile, raw, object);
  }
  async function teachingFilesForGraduation(groupId: string) {
    const teaching = teachingArchivePaths.get(groupId);
    if (!teaching) return;
    const dataRoot = await realpath(path.resolve('data'));
    const database = await checkedClassDataPath(dataRoot, teaching.databasePath);
    for (const [id, other] of teachingArchivePaths) {
      if (
        id !== groupId &&
        (database?.toLowerCase() === (await realpath(other.databasePath)).toLowerCase() ||
          path.resolve(other.reportDirectory).toLowerCase() ===
            path.resolve(teaching.reportDirectory).toLowerCase())
      )
        throw Error('教学数据范围未核实：多个班共用同一份报表或数据库');
    }
    const file = (await checkedClassDataPath(dataRoot, config.TEACHING_SITE_CONFIG_PATH))!;
    const raw = await readFileAsync(file, 'utf8');
    const settings = JSON.parse(raw) as {
      groupId: string;
      classCode: string;
      approvedPracticeBinding?: unknown;
      additionalClasses?: Array<{
        groupId: string;
        classCode: string;
        approvedPracticeBinding?: unknown;
      }>;
    };
    const row = [settings, ...(settings.additionalClasses ?? [])].find(
      (entry) => entry.groupId === groupId && entry.classCode === teaching.classCode,
    );
    if (!row) throw Error('教学数据范围未核实：教学班级配置已变更');
    return { teaching, dataRoot, file, raw, settings, row };
  }
  const graduation =
    memory && opsStore && api instanceof OneBotHttpClient && config.BOT_QQ
      ? new ClassGraduationService({
          store: opsStore,
          async checkDetached(groupId) {
            const detached = opsStore.classDetachedAt(groupId);
            if (
              !detached ||
              Date.now() - detached < 5 * 60000 ||
              !opsStore.automationPaused(groupId)
            )
              throw Error(
                '请先确认班级已结班，并让 Echo 退群；系统暂停本班任务 5 分钟后才能归档清理',
              );
            if (teachingConfigScanFailed) throw Error('教学数据范围未核实，不能开始结班清理');
            await rosterFileForGraduation(groupId);
            const files = await teachingFilesForGraduation(groupId);
            if (files)
              await classGeneratedReports(
                files.dataRoot,
                files.teaching.reportDirectory,
                files.teaching.classCode,
              );
            const gateway = new LifeGateway({
              baseUrl: config.ONEBOT_HTTP_BASE_URL,
              token: config.ONEBOT_ACCESS_TOKEN,
            });
            if (
              !(await gateway.confirmAccount(config.BOT_QQ!).catch(() => false)) ||
              (await api.listJoinedGroupIds()).includes(groupId) ||
              detached !== opsStore.classDetachedAt(groupId) ||
              !opsStore.automationPaused(groupId)
            )
              throw Error('无法核实 Echo 在线并已离开这个班群，未清理');
          },
          build: exportGraduationWorkbook,
          hash: graduationFileHash,
          friends: () => api.listFriendIds(),
          sendFile: (qqId, file) =>
            api.uploadPrivateFile(qqId, pathToFileURL(file).href, path.basename(file)),
          handoffIds: async (groupId) => {
            const rows = await prisma.handoffRecord.findMany({
              where: { OR: [{ groupId }, { messageLog: { groupId } }] },
              select: { id: true },
            });
            return rows.map((row) => row.id);
          },
          async clearChatAndTeaching(groupId) {
            const files = await teachingFilesForGraduation(groupId);
            await memory.clear(groupId);
            teachingArchives.get(groupId)?.clearGraduatedClass();
            if (files) {
              await removeClassGeneratedReports(
                files.dataRoot,
                files.teaching.reportDirectory,
                files.teaching.classCode,
              );
              if ('approvedPracticeBinding' in files.row) {
                delete files.row.approvedPracticeBinding;
                await replaceGraduationConfig(files.file, files.raw, files.settings);
              }
            }
            const auditTable = await prisma.$queryRaw<Array<{ name: string }>>`
          SELECT name FROM sqlite_master WHERE type='table' AND name='HandoffWebAudit'
        `;
            if (auditTable.length)
              await prisma.$executeRaw`DELETE FROM HandoffWebAudit WHERE group_id=${groupId}`;
            await eraseConfiguredRoster(groupId);
          },
        })
      : undefined;
  async function clearClassMemory(groupId: string) {
    await prisma.$transaction(async (tx) => {
      await tx.handoffRecord.deleteMany({
        where: { OR: [{ groupId }, { messageLog: { groupId } }] },
      });
      await tx.messageLog.deleteMany({ where: { groupId } });
      await tx.conversationTurn.deleteMany({ where: { groupId } });
      await tx.studentMemory.deleteMany({ where: memoryFilter(groupId) });
      await tx.groupMemoryEntry.deleteMany({ where: { groupId } });
      await tx.groupMemberProfile.deleteMany({ where: { groupId } });
    });
  }
  // Existing records, no new store and no external crawl: chat/memory rows that
  // clearExternal removes must be inside the selected export before deletion.
  async function exportClosureExternal(
    groupId: string,
    categories: readonly ClosureCategory[],
  ): Promise<{ files?: Record<string, string>; missing?: string[] }> {
    const files: Record<string, string> = {};
    const missing: string[] = [];
    const cap = 5000;
    const json = (rows: unknown[]) => JSON.stringify(rows, null, 2);
    let teachingSafe = true;
    if (categories.includes('reflections') || categories.includes('app')) {
      try {
        await teachingFilesForGraduation(groupId);
      } catch (error) {
        teachingSafe = false;
        missing.push(
          '教学库/报表范围未核实，未导出教学镜像：' +
            (error instanceof Error ? error.message : '共享目录或配置不可信'),
        );
      }
    }
    if (categories.includes('chat')) {
      const [messages, turns, notes, groupHistory, groupProfiles, handoffs] = await Promise.all([
        prisma.messageLog.findMany({ where: { groupId }, take: cap + 1 }),
        prisma.conversationTurn.findMany({ where: { groupId }, take: cap + 1 }),
        prisma.studentMemory.findMany({ where: memoryFilter(groupId), take: cap + 1 }),
        prisma.groupMemoryEntry.findMany({ where: { groupId }, take: cap + 1 }),
        prisma.groupMemberProfile.findMany({ where: { groupId }, take: cap + 1 }),
        prisma.handoffRecord.findMany({
          where: { OR: [{ groupId }, { messageLog: { groupId } }] },
          take: cap + 1,
        }),
      ]);
      const rows = { messages, turns, notes, groupHistory, groupProfiles, handoffs };
      for (const [name, values] of Object.entries(rows)) {
        files[`chat/${name}.json`] = json(values.slice(0, cap));
        if (values.length > cap) missing.push(`chat/${name}.json 超过 ${cap} 条上限，已截断`);
      }
      missing.push('聊天附件文件本体不在本包，仅保留消息/记忆中的附件引用');
    }
    if (categories.includes('reflections') && teachingSafe) {
      const teaching = teachingArchives.get(groupId);
      if (teaching) {
        for (const [name, values] of Object.entries(teaching.exportData())) {
          files[`teaching/${name}.json`] = json(values.slice(0, cap));
          if (values.length > cap)
            missing.push(`teaching/${name}.json 超过 ${cap} 条上限，已截断`);
        }
      } else {
        missing.push('教学库镜像未启动，日精进以 ops 提交/首提/待核对记录为准');
      }
    }
    return { files, missing };
  }
  const closure =
    opsStore
      ? new ClassClosureService({
          store: opsStore,
          dataRoot: path.resolve('data'),
          async leaveGroup(groupId) {
            if (!(api instanceof OneBotHttpClient)) return 'failed';
            try {
              const before = await api.listJoinedGroupIds();
              if (!before.includes(groupId)) return 'confirmed';
              await api.leaveGroup(groupId);
              const after = await api.listJoinedGroupIds();
              return after.includes(groupId) ? 'uncertain' : 'confirmed';
            } catch {
              return 'uncertain';
            }
          },
          async reportFiles(groupId) {
            const files = await teachingFilesForGraduation(groupId);
            if (!files) return [];
            return await classGeneratedReports(
              files.dataRoot,
              files.teaching.reportDirectory,
              files.teaching.classCode,
            );
          },
          exportExternal: exportClosureExternal,
          waitForClassIdle: closureWait,
          async clearExternal(groupId) {
            // Validate the teaching archive before destroying anything: a shared
            // database/report directory belongs to another class and must stop
            // this step as partial.
            const files = await teachingFilesForGraduation(groupId);
            await clearClassMemory(groupId);
            teachingArchives.get(groupId)?.clearGraduatedClass();
            if (files)
              await removeClassGeneratedReports(
                files.dataRoot,
                files.teaching.reportDirectory,
                files.teaching.classCode,
              );
            await eraseConfiguredRoster(groupId);
            const auditTable = await prisma.$queryRaw<Array<{ name: string }>>`
              SELECT name FROM sqlite_master WHERE type='table' AND name='HandoffWebAudit'
            `;
            if (auditTable.length)
              await prisma.$executeRaw`DELETE FROM HandoffWebAudit WHERE group_id=${groupId}`;
          },
        })
      : undefined;
  const groupId = z.string().regex(/^\d+$/);
  const sharedCredential = credential.extend({ groupIds: z.array(groupId).min(1) });
  const individualCredentials = z.array(
    credential
      .extend({
        groupId: groupId.optional(),
        groupIds: z.array(groupId).min(1).optional(),
        qqId: groupId,
      })
      .refine((value) => value.groupId !== undefined || value.groupIds !== undefined),
  );
  const staffSchema = z.union([
    sharedCredential,
    individualCredentials,
    z.object({ shared: sharedCredential.optional(), individual: individualCredentials }),
  ]);
  const staff: Array<
    z.infer<typeof credential> & { groupIds: string[]; named: boolean; qqId?: string }
  > = [];
  const refreshStaff = (): void => {
    staff.splice(0);
    if (mode === 'staff' && config.ADMIN_STAFF_CREDENTIALS_PATH) {
      try {
        const access = staffSchema.parse(
          JSON.parse(readFileSync(config.ADMIN_STAFF_CREDENTIALS_PATH, 'utf8')),
        );
        const individuals = Array.isArray(access)
          ? access
          : 'individual' in access
            ? access.individual
            : [];
        const shared = Array.isArray(access)
          ? undefined
          : 'individual' in access
            ? access.shared
            : access;
        const usernames = [
          ...individuals.map((u) => u.username),
          ...(shared ? [shared.username] : []),
        ];
        if (new Set(usernames).size !== usernames.length) throw new Error('看板用户名重复');
        for (const user of individuals) {
          const preferred = user.groupIds ?? (user.groupId ? [user.groupId] : []);
          const groupIds =
            opsConfig?.groups
              .filter(
                (g) => !opsStore?.isGraduated(g.id) && canManageClass(opsConfig, user.qqId, g.id),
              )
              .map((g) => g.id)
              .sort((a, b) => Number(preferred.includes(b)) - Number(preferred.includes(a))) ?? [];
          if (groupIds.length) staff.push({ ...user, groupIds, named: true });
        }
        if (shared) {
          if (
            new Set(shared.groupIds).size === shared.groupIds.length &&
            shared.groupIds.every((id) => opsConfig?.groups.some((g) => g.id === id))
          )
            staff.push({ ...shared, named: false });
          else logger.warn('共用看板账号的班级范围配置无效，未开放共用账号');
        }
      } catch {
        logger.warn('远程看板登录配置不可用，远程登录未开放');
      }
    }
  };
  refreshStaff();
  const sessions = new Map<
    string,
    {
      groupIds?: readonly string[];
      actor?: string;
      username?: string;
      qqId?: string;
      until: number;
    }
  >();
  const unsubscribeEnrollment = enrollment?.onApplied(() => {
    const fresh = readClassOpsConfig(config.CLASS_OPS_CONFIG_PATH);
    if (!fresh || !opsConfig) throw Error('看板班级配置暂不可读取');
    opsConfig.groups.splice(0, opsConfig.groups.length, ...fresh.groups);
    refreshTeachingViews();
    refreshStaff();
    for (const session of sessions.values()) {
      const current = staff.find((s) => s.named && s.username === session.username);
      if (current) session.groupIds = current.groupIds;
    }
  });
  const scopes = new WeakMap<FastifyRequest, readonly string[]>();
  const handoffActors = new WeakMap<FastifyRequest, string>();
  const staffQqs = new WeakMap<FastifyRequest, string>();
  const closureStaffAllowed = (request: FastifyRequest, groupId: string): boolean => {
    const qqId = staffQqs.get(request);
    if (!qqId || !opsStore) return false;
    return Boolean(
      opsStore.config.groups
        .find((group) => group.id === groupId)
        ?.staff.some((member) => member.qqId === qqId),
    );
  };
  const cookieName = mode === 'staff' ? 'echo_staff' : 'echo_admin';
  const sessionCookie = (token: string, maxAge: number) =>
    `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${mode === 'staff' ? '; Secure' : ''}`;
  const currentToken = (request: FastifyRequest) =>
    parseCookies(request.headers.cookie)[cookieName];
  const canLoginOwner = (request: FastifyRequest) =>
    !config.ADMIN_OWNER_LOCAL_PORT ||
    (['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.ip) &&
      /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(request.headers.host ?? '') &&
      !['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto'].some(
        (h) => request.headers[h],
      ));
  const loginAttempts = new Map<string, { count: number; until: number }>();

  const requireAuth = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const token = currentToken(request);
    const session = token ? sessions.get(token) : undefined;
    let visibleGroups = session?.groupIds;
    if (mode === 'staff' && session?.actor && opsStore) {
      const qqId =
        session.qqId ?? staff.find((s) => s.named && s.username === session.username)?.qqId;
      if (qqId) staffQqs.set(request, qqId);
      else staffQqs.delete(request);
      const managed = qqId
        ? opsStore.config.groups
            .filter((g) => canManageClass(opsStore.config, qqId, g.id))
            .map((g) => g.id)
            .sort(
              (a, b) => Number(session.groupIds?.[0] === b) - Number(session.groupIds?.[0] === a),
            )
        : [];
      session.groupIds = managed;
      visibleGroups = managed.filter((id) => !opsStore.isGraduated(id));
    }
    if (
      session &&
      session.until > Date.now() &&
      (mode === 'staff' ? session.groupIds?.length : canLoginOwner(request))
    ) {
      if (session.groupIds) scopes.set(request, visibleGroups ?? []);
      if (session.actor) handoffActors.set(request, session.actor);
      reply.header('cache-control', 'no-store');
      return;
    }
    if (request.url.startsWith('/admin/api/')) {
      reply.status(401).send({ error: 'unauthorized' });
      return;
    }
    reply.redirect('/admin/login');
  };

  if (mode === 'staff') {
    const accountFor = (request: FastifyRequest) => {
      const token = currentToken(request);
      const username = token ? sessions.get(token)?.username : undefined;
      return staff.find((user) => user.named && user.username === username);
    };
    app.get('/admin/password', { preHandler: requireAuth }, async (request, reply) => {
      if (!accountFor(request))
        return reply.code(403).send({ error: '请使用具名个人账号修改密码' });
      return reply.type('text/html; charset=utf-8').send(PASSWORD_PAGE);
    });
    const passwordBody = z
      .object({
        oldPassword: z.string().max(128),
        newPassword: z.string().min(8).max(64).regex(/[a-z]/i).regex(/\d/),
      })
      .strict();
    app.post('/admin/api/account/password', { preHandler: requireAuth }, async (request, reply) => {
      const me = accountFor(request);
      if (!me || !config.ADMIN_STAFF_CREDENTIALS_PATH)
        return reply.code(403).send({ error: '请使用具名个人账号修改密码' });
      const origin = request.headers.origin;
      let sameOrigin = true;
      if (origin) {
        try {
          const url = new URL(origin);
          sameOrigin =
            ['http:', 'https:'].includes(url.protocol) && url.host === request.headers.host;
        } catch {
          sameOrigin = false;
        }
      }
      if (
        !sameOrigin ||
        request.headers['sec-fetch-site'] === 'cross-site' ||
        !request.headers['content-type']?.startsWith('application/json')
      )
        return reply.code(403).send({ error: '请从当前看板修改密码' });
      const parsed = passwordBody.safeParse(request.body);
      if (!parsed.success)
        return reply.code(400).send({ error: '新密码需要8至64位，并包含字母和数字' });
      const { oldPassword, newPassword } = parsed.data;
      if (oldPassword === newPassword)
        return reply.code(400).send({ error: '新密码不能与原密码相同' });
      try {
        // Synchronous read-modify-rename is one event-loop transaction. Concurrent requests
        // in this process always read the preceding completed write, preserving other accounts.
        const saved = staffSchema.parse(
          JSON.parse(readFileSync(config.ADMIN_STAFF_CREDENTIALS_PATH, 'utf8')),
        );
        const individuals = Array.isArray(saved)
          ? saved
          : 'individual' in saved
            ? saved.individual
            : [];
        const current = individuals.find((user) => user.username === me.username);
        if (
          !current ||
          !timingSafeEqual(
            scryptSync(oldPassword, current.salt, 32),
            Buffer.from(current.hash, 'hex'),
          )
        )
          return reply.code(400).send({ error: '原密码不正确' });
        const salt = randomBytes(16).toString('hex');
        const hash = scryptSync(newPassword, salt, 32).toString('hex');
        current.salt = salt;
        current.hash = hash;
        writeJsonAtomic(config.ADMIN_STAFF_CREDENTIALS_PATH, saved);
        me.salt = salt;
        me.hash = hash;
        for (const [token, session] of sessions)
          if (session.username === me.username) sessions.delete(token);
        reply.header('set-cookie', sessionCookie('', 0));
        return { ok: true, loginRequired: true };
      } catch {
        logger.warn('个人密码保存未完成，原会话和内存凭据未更改');
        return reply.code(503).send({ error: '密码保存未完成，请稍后重试' });
      }
    });
  }
  app.get('/admin/login', async (_request, reply) => {
    return reply
      .type('text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(LOGIN_HTML.replace('Echo 管理端</h2>', `Echo 管理端 v${ECHO_VERSION}</h2>`));
  });

  app.get('/', async (_request, reply) => {
    return reply.redirect(mode === 'staff' ? '/admin/ops' : '/admin');
  });

  app.post('/admin/login', async (request, reply) => {
    refreshStaff();
    const ip = request.ip;
    const attempt = loginAttempts.get(ip);
    if (attempt && attempt.until > Date.now()) {
      return reply
        .status(429)
        .type('text/html; charset=utf-8')
        .send('<p>尝试太频繁，请稍后再试。<a href="/admin/login">返回</a></p>');
    }
    const body = (request.body ?? {}) as { username?: unknown; password?: unknown };
    const username = typeof body.username === 'string' ? body.username : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const user =
      mode === 'staff'
        ? staff.find((u) => u.username === username.trim().toLowerCase())
        : undefined;
    const staffOk =
      user &&
      password.length <= 128 &&
      timingSafeEqual(scryptSync(password, user.salt, 32), Buffer.from(user.hash, 'hex'));
    const ownerOk =
      mode === 'owner' &&
      canLoginOwner(request) &&
      Boolean(config.ADMIN_PASSWORD) &&
      username === config.ADMIN_USERNAME &&
      password === config.ADMIN_PASSWORD;
    if (staffOk || ownerOk) {
      loginAttempts.delete(ip);
      for (const [key, session] of sessions) if (session.until <= Date.now()) sessions.delete(key);
      if (sessions.size >= 1000) sessions.delete(sessions.keys().next().value!);
      const token = randomBytes(32).toString('hex');
      sessions.set(token, {
        username: user?.named ? user.username : undefined,
        qqId: user?.named ? user.qqId : undefined,
        groupIds: user?.groupIds,
        until: Date.now() + 86400000,
        actor: ownerOk
          ? 'owner:' + config.ADMIN_USERNAME
          : user?.named
            ? 'staff:' + user.username
            : undefined,
      });
      return reply
        .header('set-cookie', sessionCookie(token, 86400))
        .redirect(mode === 'staff' ? '/admin/ops' : '/admin');
    }
    const current = loginAttempts.get(ip) ?? { count: 0, until: 0 };
    current.count += 1;
    if (current.count >= 5) {
      current.until = Date.now() + 60_000;
      current.count = 0;
    }
    loginAttempts.set(ip, current);
    return reply
      .status(401)
      .type('text/html; charset=utf-8')
      .send('<p>账号或密码错误。<a href="/admin/login">返回重试</a></p>');
  });

  app.get('/admin/logout', async (request, reply) => {
    const token = currentToken(request);
    if (token) {
      sessions.delete(token);
      verification?.cancel(token);
    }
    return reply
      .header(
        'set-cookie',
        `${cookieName}=; Path=/; HttpOnly; Max-Age=0${mode === 'staff' ? '; Secure' : ''}`,
      )
      .redirect('/admin/login');
  });

  if (mode === 'staff') {
    if (opsStore)
      await app.register(async (protectedRoutes) => {
        protectedRoutes.addHook('preHandler', requireAuth);
        registerClassOpsRoutes(
          protectedRoutes,
          opsStore,
          teachingViews,
          (q) => scopes.get(q) ?? [],
          handoff,
          config.GROUP_SURF_ENABLED,
          undefined,
          (q) => handoffActors.get(q),
          Boolean(verification),
          undefined,
          closure,
          closureStaffAllowed,
        );
        if (verification) {
          const verifyBody = z.object({ action: z.enum(['start', 'finish']) }).strict();
          protectedRoutes.post('/admin/api/class-ops/staff-qq', async (request, reply) => {
            const token = currentToken(request);
            const session = token ? sessions.get(token) : undefined;
            const parsed = verifyBody.safeParse(request.body);
            if (
              !token ||
              !session?.groupIds?.length ||
              session.actor ||
              !parsed.success ||
              request.headers['sec-fetch-site'] === 'cross-site' ||
              !request.headers['content-type']?.startsWith('application/json')
            )
              return reply.code(403).send({ error: '请在当前共用看板会话发起验证' });
            const resolveGroups = (qqId: string) =>
              opsStore.config.groups
                .filter(
                  (g) => !opsStore.isGraduated(g.id) && canManageClass(opsStore.config, qqId, g.id),
                )
                .map((g) => g.id);
            if (parsed.data.action === 'start') {
              const challenge = verification.start(token, resolveGroups);
              if (!challenge) return reply.code(429).send({ error: '验证请求较多，请稍后重试' });
              return { state: 'pending', ...challenge };
            }
            const result = verification.finish(token);
            if (result.state !== 'verified') return result;
            const ids = resolveGroups(result.staff.qqId).filter((id) =>
              result.staff.groupIds.includes(id),
            );
            const maxAge = Math.floor((session.until - Date.now()) / 1000);
            if (!ids.length || maxAge <= 0) return { state: 'expired' };
            const replacement = randomBytes(32).toString('hex');
            sessions.delete(token);
            sessions.set(replacement, {
              groupIds: ids,
              actor: 'staff:qq:' + result.staff.qqId,
              qqId: result.staff.qqId,
              until: session.until,
            });
            reply.header('set-cookie', sessionCookie(replacement, maxAge));
            return { state: 'verified' };
          });
        }
      });
  } else if (config.ADMIN_PUBLIC_NO_LOGIN && !config.ADMIN_OWNER_LOCAL_PORT) {
    registerAdminDataRoutes(app, stats);
    registerZoomChatRoutes(app, zoomChats);
    if (opsStore)
      await app.register(async (protectedRoutes) => {
        protectedRoutes.addHook('preHandler', requireAuth);
        registerClassOpsRoutes(
          protectedRoutes,
          opsStore,
          teachingViews,
          (q) => (canLoginOwner(q) ? undefined : []),
          handoff,
          config.GROUP_SURF_ENABLED,
          memory,
          (q) => handoffActors.get(q),
          false,
          graduation,
          closure,
          closureStaffAllowed,
        );
      });
  } else {
    await app.register(
      async (protectedRoutes) => {
        protectedRoutes.addHook('preHandler', requireAuth);
        registerAdminDataRoutes(protectedRoutes, stats);
        registerZoomChatRoutes(protectedRoutes, zoomChats);
        if (opsStore)
          registerClassOpsRoutes(
            protectedRoutes,
            opsStore,
            teachingViews,
            (q) => (canLoginOwner(q) ? undefined : []),
            handoff,
            config.GROUP_SURF_ENABLED,
            memory,
            (q) => handoffActors.get(q),
            false,
            graduation,
            closure,
            closureStaffAllowed,
          );
        if (runtimeInfo) registerRuntimeRoutes(protectedRoutes, { ...runtimeInfo, prisma });
      },
      { prefix: '' },
    );
  }

  if (enrollment)
    await app.register(async (routes) => {
      routes.addHook('preHandler', requireAuth);
      registerEnrollmentRoutes(
        routes,
        enrollment,
        (q) =>
          mode === 'owner' && canLoginOwner(q)
            ? 'web:owner'
            : handoffActors.get(q)
              ? 'web:' + handoffActors.get(q)
              : undefined,
        (q, id) =>
          Boolean(opsStore?.allowed(id)) &&
          ((mode === 'owner' && canLoginOwner(q)) || Boolean(scopes.get(q)?.includes(id))),
      );
    });
  return {
    app,
    close: async () => {
      await app.close();
      unsubscribeEnrollment?.();
      opsStore?.close();
      teachingStores.forEach((state) => state.close());
      await prisma.$disconnect();
    },
  };
}
