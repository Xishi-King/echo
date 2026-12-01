import type { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';

import type { MaintenanceStats } from '../runtime/maintenance.js';

export type ServiceState = 'ok' | 'degraded' | 'down' | 'unknown';

export interface RuntimeServiceCard {
  key: string;
  label: string;
  state: ServiceState;
  detail: string;
}

export interface RuntimeFailureRow {
  messageId: string;
  groupId?: string;
  sourceType: string;
  errorType?: string;
  errorMessage?: string;
  /** 故障分类：timeout / network / auth / delivery_uncertain … */
  failureKind?: string;
  /** 是否需要人工介入。false 表示可自愈，不该出现在"仍需人工"里。 */
  needsHuman: boolean;
  at: string;
}

export interface RuntimeOverview {
  checkedAt: string;
  process: {
    uptimeSeconds: number;
    rssMb: number;
    heapUsedMb: number;
    node: string;
  };
  services: RuntimeServiceCard[];
  messages: {
    windowHours: number;
    processing: number;
    completed: number;
    handoff: number;
    failed: number;
    blocked: number;
  };
  recovered: {
    lastRunAt?: string;
    runs: number;
    failures: number;
    windowHours: number;
    /** 真正恢复成功：回复已送达、只是没记账，已补记。 */
    repaired: number;
    /** 发送结果未知，需人工核实，不能重发。 */
    deliveryUnknown: number;
    /** 确定没送达：处理中断、学生没收到回复。 */
    undelivered: number;
    /** 例行清理（去重记录 / 台账文件），不属于恢复。 */
    dedupRows: number;
    journalPurged: number;
    /** 投递台账此刻是否不可信：写不进或读不出。 */
    journalDegraded: boolean;
    /** 统计窗口内没能写进台账的笔数。 */
    journalWriteFailures: number;
    journalError?: string;
    lastError?: string;
  };
  needsHuman: RuntimeFailureRow[];
}

export interface RuntimeOverviewDeps {
  prisma: PrismaClient;
  knowledge: () => { files: number; chunks: number };
  maintenance: () => MaintenanceStats | undefined;
  /** 探活 OneBot 网关；不提供就显示"未知"，不假装正常。 */
  probeOneBot?: () => Promise<{ online: boolean; good: boolean }>;
  now?: () => number;
  windowHours?: number;
}

const mb = (bytes: number): number => Math.round((bytes / 1024 / 1024) * 10) / 10;

/**
 * 运行监测接口。
 *
 * 原则是"只报事实，不粉饰"：探不到的项写未知，宁可让管理人员看到"不知道"，
 * 也不要因为一个健康检查没接上就显示绿灯。
 */
export function registerRuntimeRoutes(app: FastifyInstance, deps: RuntimeOverviewDeps): void {
  const now = deps.now ?? Date.now;
  const windowHours = deps.windowHours ?? 24;

  app.get('/admin/api/runtime/overview', async (): Promise<RuntimeOverview> => {
    const at = now();
    const since = new Date(at - windowHours * 3600_000);
    const services: RuntimeServiceCard[] = [];

    let dbOk = true;
    let counts: Array<{ status: string; _count: number }> = [];
    let failures: RuntimeFailureRow[] = [];
    try {
      counts = (
        await deps.prisma.messageLog.groupBy({
          by: ['status'],
          where: { messageTime: { gte: since } },
          _count: { _all: true },
        })
      ).map((row) => ({ status: row.status, _count: row._count._all }));
      const rows = await deps.prisma.messageLog.findMany({
        where: { status: 'FAILED', messageTime: { gte: since } },
        orderBy: { messageTime: 'desc' },
        take: 20,
        select: {
          onebotMessageId: true,
          groupId: true,
          sourceType: true,
          errorType: true,
          errorMessage: true,
          failureKind: true,
          failureNeedsHuman: true,
          messageTime: true,
        },
      });
      failures = rows
        // 能自愈的失败不该占「仍需人工」的位置；旧记录没有分类字段，按需人工处理。
        .filter((row) => row.failureNeedsHuman !== false)
        .slice(0, 8)
        .map((row) => ({
          messageId: row.onebotMessageId,
          groupId: row.groupId ?? undefined,
          sourceType: row.sourceType,
          errorType: row.errorType ?? undefined,
          errorMessage: row.errorMessage ? [...row.errorMessage].slice(0, 200).join('') : undefined,
          failureKind: row.failureKind ?? undefined,
          needsHuman: row.failureNeedsHuman ?? true,
          at: row.messageTime.toISOString(),
        }));
    } catch (error) {
      dbOk = false;
      services.push({
        key: 'database',
        label: '消息库',
        state: 'down',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    if (dbOk)
      services.push({
        key: 'database',
        label: '消息库',
        state: 'ok',
        detail: `最近 ${windowHours} 小时 ${counts.reduce(
          (sum, row) => sum + row._count,
          0,
        )} 条消息可查`,
      });

    const knowledge = deps.knowledge();
    services.push({
      key: 'knowledge',
      label: '课程资料库',
      state: knowledge.chunks > 0 ? 'ok' : 'degraded',
      detail: `${knowledge.files} 个文件 / ${knowledge.chunks} 个片段`,
    });

    if (deps.probeOneBot) {
      try {
        const status = await deps.probeOneBot();
        services.push({
          key: 'onebot',
          label: 'QQ 网关',
          state: status.online && status.good ? 'ok' : status.online ? 'degraded' : 'down',
          detail: status.online ? (status.good ? '在线' : '在线但状态异常') : '未连接',
        });
      } catch (error) {
        services.push({
          key: 'onebot',
          label: 'QQ 网关',
          state: 'down',
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    } else {
      services.push({
        key: 'onebot',
        label: 'QQ 网关',
        state: 'unknown',
        detail: '未配置探活，无法判断',
      });
    }

    const maintenance = deps.maintenance();
    services.push({
      key: 'maintenance',
      label: '自动维护',
      state: !maintenance
        ? 'unknown'
        : maintenance.failures > 0 || maintenance.journalDegraded
          ? 'degraded'
          : 'ok',
      detail: !maintenance
        ? '未启用'
        : `已运行 ${maintenance.runs} 轮，失败 ${maintenance.failures} 轮${
            maintenance.lastError ? `；最近错误：${maintenance.lastError}` : ''
          }${
            maintenance.journalDegraded
              ? `；投递台账不可用：${maintenance.journalError ?? '未记录错误'}`
              : ''
          }`,
    });

    const byStatus = (status: string): number =>
      counts.find((row) => row.status === status)?._count ?? 0;

    return {
      checkedAt: new Date(at).toISOString(),
      process: {
        uptimeSeconds: Math.round(process.uptime()),
        rssMb: mb(process.memoryUsage().rss),
        heapUsedMb: mb(process.memoryUsage().heapUsed),
        node: process.version,
      },
      services,
      messages: {
        windowHours,
        processing: byStatus('PROCESSING'),
        completed: byStatus('COMPLETED'),
        handoff: byStatus('HANDOFF'),
        failed: byStatus('FAILED'),
        blocked: byStatus('BLOCKED'),
      },
      recovered: {
        lastRunAt: maintenance?.lastRunAt
          ? new Date(maintenance.lastRunAt).toISOString()
          : undefined,
        runs: maintenance?.runs ?? 0,
        failures: maintenance?.failures ?? 0,
        windowHours: maintenance?.windowHours ?? 24,
        repaired: maintenance?.repaired ?? 0,
        deliveryUnknown: maintenance?.deliveryUnknown ?? 0,
        undelivered: maintenance?.undelivered ?? 0,
        dedupRows: maintenance?.dedupRows ?? 0,
        journalPurged: maintenance?.journalPurged ?? 0,
        journalDegraded: maintenance?.journalDegraded ?? false,
        journalWriteFailures: maintenance?.journalWriteFailures ?? 0,
        journalError: maintenance?.journalError,
        lastError: maintenance?.lastError,
      },
      needsHuman: failures,
    };
  });
}
