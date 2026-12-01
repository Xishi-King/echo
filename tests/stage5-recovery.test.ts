import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { registerRuntimeRoutes, type RuntimeOverview } from '../src/admin/runtime-routes.js';
import {
  assistantText,
  type AssistantDigest,
  type ClassInsightsService,
  type InsightReport,
} from '../src/class-ops/class-insights.js';
import { ClassInsightsSchedule } from '../src/class-ops/insights-schedule.js';
import { TeachingStore } from '../src/class-ops/teaching-store.js';
import { RateLimiter } from '../src/safety/rate-limiter.js';
import { RuntimeMaintenance } from '../src/runtime/maintenance.js';
import { createProcessGuardHandlers } from '../src/utils/process-guards.js';
import { SerialQueue } from '../src/utils/serial-queue.js';

const silentLogger = {
  fatal: () => undefined,
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
} as never;

describe('运行维护任务', () => {
  it('每轮收回卡住的消息并清理过期去重记录', async () => {
    const calls: string[] = [];
    const maintenance = new RuntimeMaintenance({
      database: {
        recoverStaleProcessing: async () => {
          calls.push('recover');
          return 2;
        },
        deleteExpiredDeduplicationRows: async () => {
          calls.push('dedup');
          return 17;
        },
      },
      logger: silentLogger,
      startTimer: false,
      now: () => 1_000_000,
    });

    await maintenance.tick();

    expect(calls).toEqual(['recover', 'dedup']);
    expect(maintenance.snapshot()).toMatchObject({
      runs: 1,
      failures: 0,
      undelivered: 2,
      dedupRows: 17,
      lastRunAt: 1_000_000,
    });
  });

  it('上一轮没跑完时不会重复进同一轮', async () => {
    let recoverCalls = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const maintenance = new RuntimeMaintenance({
      database: {
        recoverStaleProcessing: async () => {
          recoverCalls += 1;
          await gate;
          return 0;
        },
        deleteExpiredDeduplicationRows: async () => 0,
      },
      logger: silentLogger,
      startTimer: false,
    });

    const first = maintenance.tick();
    const second = maintenance.tick();
    release?.();
    await Promise.all([first, second]);

    expect(recoverCalls).toBe(1);
  });

  it('失败要如实记账，不能当成跑过了', async () => {
    const maintenance = new RuntimeMaintenance({
      database: {
        recoverStaleProcessing: async () => {
          throw new Error('database is locked');
        },
        deleteExpiredDeduplicationRows: async () => 0,
      },
      logger: silentLogger,
      startTimer: false,
    });

    await expect(maintenance.tick()).rejects.toThrow('database is locked');
    expect(maintenance.snapshot()).toMatchObject({ runs: 1, failures: 1 });
    expect(maintenance.snapshot().lastError).toContain('database is locked');
  });
});

describe('限流器不无限占内存', () => {
  it('过期窗口的计数桶会被清掉', () => {
    let now = 0;
    const limiter = new RateLimiter(10, 100, 60_000, () => now);

    for (let i = 0; i < 600; i += 1) limiter.check(`user-${i}`);
    expect(limiter.trackedKeys).toBe(600);

    // 推进两个窗口后，再有一个新用户触发清理。
    now = 130_000;
    limiter.check('user-fresh');

    expect(limiter.trackedKeys).toBeLessThan(10);
  });

  it('桶很少的时候不扫，避免把限流本身变成开销', () => {
    let now = 0;
    const limiter = new RateLimiter(10, 100, 60_000, () => now);
    limiter.check('user-1');
    now = 10 * 60_000;
    limiter.check('user-2');
    // 没到批量阈值，过期桶保留（不影响正确性，只是不清理）。
    expect(limiter.trackedKeys).toBe(2);
  });
});

describe('进程级兜底', () => {
  it('未处理的 Promise 拒绝只记录，不结束进程', () => {
    const errors: string[] = [];
    const handlers = createProcessGuardHandlers({
      logger: {
        fatal: () => undefined,
        error: () => errors.push('error'),
      } as never,
      exit: () => {
        errors.push('exit');
      },
      writeEmergency: () => undefined,
    });

    handlers.onRejection(new Error('boom'));

    expect(errors).toEqual(['error']);
  });

  it('未捕获异常一律退出：带着半截状态继续跑比下线更危险', () => {
    const events: string[] = [];
    const handlers = createProcessGuardHandlers({
      logger: {
        fatal: () => events.push('fatal'),
        error: () => undefined,
      } as never,
      exit: (code) => events.push(`exit:${code}`),
      writeEmergency: () => undefined,
    });

    handlers.onUncaught(new Error('boom'));

    // 第一次就退出，不再"记录一下继续跑"。
    expect(events).toEqual(['fatal', 'exit:1']);
  });

  it('未处理的拒绝偶发时继续，短时间反复出现才退出', () => {
    let clock = 0;
    const events: string[] = [];
    const handlers = createProcessGuardHandlers({
      logger: {
        fatal: () => events.push('fatal'),
        error: () => events.push('error'),
      } as never,
      exit: (code) => events.push(`exit:${code}`),
      writeEmergency: () => undefined,
      now: () => clock,
      rejectionLimit: 3,
      rejectionWindowMs: 60_000,
    });

    clock = 1_000;
    handlers.onRejection(new Error('first'));
    clock = 2_000;
    handlers.onRejection(new Error('second'));
    expect(events).toEqual(['error', 'error']);

    clock = 3_000;
    handlers.onRejection(new Error('third'));
    expect(events).toEqual(['error', 'error', 'fatal', 'exit:1']);
  });

  it('默认处理器真正调用 process.exit，而不是只改退出码', () => {
    // 旧实现默认 `process.exitCode = 1`，进程并不会停——"说要退出但没退"。
    const original = process.exit.bind(process);
    let calledWith: number | undefined;
    process.exit = ((code?: number) => {
      calledWith = code;
      throw new Error('__exit_called__');
    }).bind(process);
    try {
      const handlers = createProcessGuardHandlers({
        logger: { fatal: () => undefined, error: () => undefined },
      });
      expect(() => handlers.onUncaught(new Error('boom'))).toThrow('__exit_called__');
      expect(calledWith).toBe(1);
    } finally {
      process.exit = original;
    }
  });
});

describe('按会话串行', () => {
  it('同一个学生的任务按顺序执行', async () => {
    const order: string[] = [];
    const queue = new SerialQueue();

    const first = queue.run('student-1', async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      order.push('first');
    });
    const second = queue.run('student-1', async () => {
      order.push('second');
    });
    await Promise.all([first, second]);

    expect(order).toEqual(['first', 'second']);
  });

  it('不同学生互不阻塞', async () => {
    const order: string[] = [];
    const queue = new SerialQueue();

    const slow = queue.run('student-1', async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      order.push('slow');
    });
    const fast = queue.run('student-2', async () => {
      order.push('fast');
    });
    await Promise.all([slow, fast]);

    expect(order).toEqual(['fast', 'slow']);
  });

  it('前一条失败不影响后一条', async () => {
    const queue = new SerialQueue();
    const failed = queue.run('student-1', async () => {
      throw new Error('asr failed');
    });
    const next = queue.run('student-1', async () => 'ok');

    await expect(failed).rejects.toThrow('asr failed');
    await expect(next).resolves.toBe('ok');
  });
});

describe('运行监测接口', () => {
  const prisma = {
    messageLog: {
      groupBy: async () => [
        { status: 'COMPLETED', _count: { _all: 12 } },
        { status: 'FAILED', _count: { _all: 1 } },
      ],
      findMany: async () => [
        {
          onebotMessageId: 'm-9',
          groupId: '20001',
          sourceType: 'group_text',
          errorType: 'LLM_OR_PROCESSING_FAILURE',
          errorMessage: '模型超时',
          messageTime: new Date('2026-11-26T03:00:00Z'),
        },
      ],
    },
  } as never;

  it('网关探不通时如实显示异常，不假装正常', async () => {
    const app = Fastify();
    registerRuntimeRoutes(app, {
      prisma,
      knowledge: () => ({ files: 40, chunks: 900 }),
      maintenance: () => ({
        runs: 3,
        failures: 1,
        windowHours: 24,
        repaired: 2,
        deliveryUnknown: 1,
        undelivered: 3,
        dedupRows: 8,
        journalPurged: 0,
        journalDegraded: false,
        journalWriteFailures: 0,
        lastError: 'database is locked',
      }),
      probeOneBot: async () => {
        throw new Error('gateway down');
      },
    });

    const response = await app.inject({ url: '/admin/api/runtime/overview' });
    const body = response.json<RuntimeOverview>();

    expect(response.statusCode).toBe(200);
    expect(body.services.find((item) => item.key === 'onebot')?.state).toBe('down');
    expect(body.services.find((item) => item.key === 'maintenance')?.state).toBe('degraded');
    expect(body.messages).toMatchObject({ completed: 12, failed: 1 });
    expect(body.recovered).toMatchObject({ repaired: 2, deliveryUnknown: 1, undelivered: 3 });
    expect(body.needsHuman[0]).toMatchObject({
      messageId: 'm-9',
      errorType: 'LLM_OR_PROCESSING_FAILURE',
    });
    await app.close();
  });

  it('没接探活就写未知，而不是绿点', async () => {
    const app = Fastify();
    registerRuntimeRoutes(app, {
      prisma,
      knowledge: () => ({ files: 0, chunks: 0 }),
      maintenance: () => undefined,
    });

    const body = (await app.inject({ url: '/admin/api/runtime/overview' })).json<RuntimeOverview>();

    expect(body.services.find((item) => item.key === 'onebot')?.state).toBe('unknown');
    expect(body.services.find((item) => item.key === 'knowledge')?.state).toBe('degraded');
    await app.close();
  });
});

describe('安静恢复的汇总口径', () => {
  const digestOf = (extra: Partial<AssistantDigest> = {}): AssistantDigest => ({
    day: '2026-11-25',
    active: 3,
    tasks: [],
    changes: [],
    today: [],
    pendingReview: 0,
    lines: ['APP 达标 2/3 人；未达标 1 人：丙同学'],
    issues: ['张三：语音评分两次失败'],
    report: {} as AssistantDigest['report'],
    ...extra,
  });

  it('技术维护结论只留后台，不进 00:05 日报正文', () => {
    const text = assistantText(
      digestOf({
        recovered: ['自动收回 1 条处理超时的消息，已标记失败，未重复发送'],
      }),
      'M1-9001',
    );

    expect(text).toContain('教学简报');
    expect(text).toContain('未达标 1 人：丙同学');
    expect(text).not.toContain('已自动处理');
    expect(text).not.toContain('自动收回');
    expect(text).not.toContain('语音评分两次失败');
  });

  it('日报正文没有技术段标题，也没有来源异常之类的运维段落', () => {
    const text = assistantText(digestOf(), 'M1-9001');

    expect(text).not.toContain('已自动处理');
    expect(text).not.toContain('仍需人工处理');
    expect(text).not.toContain('语音评分两次失败');
    expect(text).toContain('教学简报');
  });

  it('运行维护结论不进助教收到的日报，教学事实照旧', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stage5-recovered-'));
    const store = new TeachingStore(path.join(root, 'teaching.db'));
    const sent: string[] = [];
    const report = {
      range: { from: '2026-11-19', to: '2026-11-25', days: [], label: '最近7天', live: false },
      query: { period: 'recent_7_days', metric: 'all', format: 'text' },
      matrix: {
        classCode: 'M1-9001',
        groupId: '100',
        from: '2026-11-19',
        to: '2026-11-25',
        generatedAt: '2026-11-26T00:05:00.000+08:00',
        students: [],
        columns: [],
        cells: {},
        thresholds: { minutes: 70, recordings: 260, validRate: 75 },
        sourceNotes: [],
        issues: [],
      },
      analysis: [],
    } as unknown as InsightReport;
    const schedule = new ClassInsightsSchedule({
      store,
      service: {
        build: async () => report,
        assistantDigest: async () => digestOf({ report }),
      } as unknown as ClassInsightsService,
      staff: () => [{ qqId: '900', name: '陈', role: '助教' }],
      classCode: 'M1-9001',
      groupId: '100',
      render: async () => [],
      sendStaff: async (_qqId, segments) => {
        sent.push((segments[0]?.data as { text?: string }).text ?? '');
        return '1';
      },
      now: () => Date.parse('2026-11-26T00:05:10+08:00'),
      startTimer: false,
      runtimeNote: () => ({
        recovered: ['2 条回复当时已送达，只是记录没写上，已自动补记'],
        needsHuman: ['3 条消息处理中断、回复没发出去，需要人工补答'],
        housekeeping: ['清理 17 条过期去重记录'],
      }),
    });

    try {
      await schedule.tick();
    } finally {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }

    const body = sent.join('\n');
    expect(body).toContain('教学简报');
    expect(body).toContain('丙同学');
    // rc.12：运行维护（补记/中断/去重）只留运行监测，不进教职 QQ 日报正文。
    expect(body).not.toContain('已自动处理');
    expect(body).not.toContain('仍需人工处理');
    expect(body).not.toContain('已送达');
    expect(body).not.toContain('处理中断');
    expect(body).not.toContain('去重');
    expect(body).not.toContain('语音评分两次失败');
  });

  it('旧的字符串写法不会让技术内容混进正文', () => {
    const text = assistantText(
      {
        ...digestOf(),
        lines: [],
        issues: [],
        recovered: ['某个已自动处理的事项'],
      },
      'M1-9001',
    );
    expect(text).not.toContain('某个已自动处理的事项');
    expect(text).not.toContain('已自动处理');
  });
});
