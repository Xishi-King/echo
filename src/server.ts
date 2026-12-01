import 'dotenv/config';

import { createAdminApp } from './admin/admin-app.js';
import { StaffQqVerification } from './admin/staff-qq-verification.js';
import { buildApp } from './app.js';
import { loadConfig } from './config/env.js';
import { createLogger } from './logging/logger.js';
import { createBotRuntime } from './runtime/bot-runtime.js';
import { installProcessGuards } from './utils/process-guards.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config);
  const staffVerification =
    config.ADMIN_ENABLED &&
    config.ADMIN_OWNER_LOCAL_PORT &&
    config.QQ_TRANSPORT === 'onebot' &&
    config.BOT_QQ &&
    config.ONEBOT_ACCESS_TOKEN
      ? new StaffQqVerification()
      : undefined;
  let runtime;
  let adminHandle: Awaited<ReturnType<typeof createAdminApp>> | undefined;
  let ownerAdminHandle: Awaited<ReturnType<typeof createAdminApp>> | undefined;
  try {
    runtime = await createBotRuntime(
      config,
      logger,
      staffVerification?.handlePrivateCommand.bind(staffVerification),
    );
  } catch (error) {
    logger.fatal({ err: error }, '机器人运行时初始化失败');
    process.exitCode = 1;
    return;
  }
  const app = await buildApp({ config, logger, runtime });
  // 最后一道防线要在服务开始接消息之前装好，否则启动期的异常没人接。
  installProcessGuards({ logger: app.log });
  const runtimeInfo = {
    knowledge: () => ({
      files: runtime.knowledgeFileCount,
      chunks: runtime.knowledgeChunkCount,
    }),
    maintenance: () => runtime.maintenance?.snapshot(),
    probeOneBot: async () => {
      const api = runtime.api as { getStatus?: () => Promise<{ online: boolean; good: boolean }> };
      if (!api.getStatus) throw new Error('当前消息通道不支持状态查询');
      return api.getStatus();
    },
  };

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, '收到关闭信号，正在安全停止服务');
    try {
      await adminHandle?.close();
      await ownerAdminHandle?.close();
      await app.close();
      process.exitCode = 0;
    } catch (error) {
      app.log.error({ err: error }, '服务关闭失败');
      process.exitCode = 1;
    } finally {
      if (process.connected) process.disconnect?.();
    }
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  // 一键启动守护进程使用 IPC 安全关闭，不直接中断数据库写入。
  process.on('message', (message: unknown) => {
    if (message === 'echo:shutdown') void shutdown('supervisor');
  });
  if (process.connected) process.once('disconnect', () => void shutdown('supervisor-disconnected'));

  try {
    await app.listen({ host: config.ONEBOT_WS_HOST, port: config.ONEBOT_WS_PORT });
    runtime.official?.start((event) => runtime.oneBotRouter.handleEvent(event));
    if (config.ADMIN_ENABLED && runtime) {
      if (config.ADMIN_OWNER_LOCAL_PORT) {
        ownerAdminHandle = await createAdminApp(
          config,
          runtime.api,
          'owner',
          undefined,
          runtime.enrollment,
          runtimeInfo,
          runtime.waitForClassIdle,
        );
        await ownerAdminHandle.app.listen({
          host: '127.0.0.1',
          port: config.ADMIN_OWNER_LOCAL_PORT,
        });
      }
      adminHandle = await createAdminApp(
        config,
        runtime.api,
        config.ADMIN_OWNER_LOCAL_PORT ? 'staff' : 'owner',
        staffVerification,
        runtime.enrollment,
        config.ADMIN_OWNER_LOCAL_PORT ? undefined : runtimeInfo,
        // 老师侧的结课在这里做，按班在途等待必须一并注入，不能只有 owner 端有。
        runtime.waitForClassIdle,
      );
      await adminHandle.app.listen({
        host: config.ADMIN_OWNER_LOCAL_PORT ? '127.0.0.1' : config.ADMIN_HOST,
        port: config.ADMIN_PORT,
      });
      app.log.info(
        { host: config.ADMIN_HOST, port: config.ADMIN_PORT },
        '公开管理端已启动（需要账号密码登录）',
      );
    }
    app.log.info(
      {
        host: config.ONEBOT_WS_HOST,
        port: config.ONEBOT_WS_PORT,
        health: `http://${config.ONEBOT_WS_HOST}:${config.ONEBOT_WS_PORT}/health`,
      },
      'Milestone English Bot 已启动',
    );
  } catch (error) {
    app.log.fatal({ err: error }, '服务启动失败');
    await app.close();
    process.exitCode = 1;
  }
}

void main();
