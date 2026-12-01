import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { registerRuntimeRoutes, type RuntimeOverview } from '../src/admin/runtime-routes.js';
import { assistantText, type AssistantDigest } from '../src/class-ops/class-insights.js';
import {
  InMemoryMessageRepository,
  type MessageRepository,
} from '../src/database/message-repository.js';
import { OneBotDeliveryUncertain } from '../src/onebot/http-client.js';
import { CapturingMessageSender } from '../src/onebot/message-sender.js';
import { DeliveryLedger, DeliverySuppressedError } from '../src/services/delivery-ledger.js';
import { ReplyService } from '../src/services/reply-service.js';
import { DeliveryJournal } from '../src/runtime/delivery-journal.js';
import { DeliveryReconciler } from '../src/runtime/delivery-reconciler.js';
import { RuntimeMaintenance, maintenanceReport } from '../src/runtime/maintenance.js';
import { AppError } from '../src/utils/errors.js';
import { failureRecord } from '../src/utils/failure.js';
import { createTextTestHarness } from './helpers/test-harness.js';

const silentLogger = {
  fatal: () => undefined,
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
} as never;

const roots: string[] = [];
const tempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage5-hardening-'));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  vi.useRealTimers();
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const say = { text: '你好' };

/** 前 N 次"写完成状态"失败，模拟消息已送达但数据库写不进去。 */
function repositoryFailingComplete(
  real: InMemoryMessageRepository,
  times: number,
): MessageRepository {
  let remaining = times;
  return {
    start: (input) => real.start(input),
    fail: (...args) => real.fail(...args),
    listUnsettled: (...args) => real.listUnsettled(...args),
    recoverStaleProcessing: (...args) => real.recoverStaleProcessing(...args),
    flagJournalUnavailable: (...args) => real.flagJournalUnavailable(...args),
    getDeliveryVerdict: (...args) => real.getDeliveryVerdict(...args),
    complete: async (...args) => {
      if (remaining > 0) {
        remaining -= 1;
        throw new Error('database is locked');
      }
      await real.complete(...args);
    },
  };
}

const startOf = (
  repository: InMemoryMessageRepository,
  messageId: string,
  ageMs = 30 * 60_000,
): void => {
  repository.messages.set(messageId, {
    messageId,
    userId: '10001',
    chatKey: 'private:10001',
    sourceType: 'private_text',
    messageTime: new Date(Date.now() - ageMs),
    status: 'PROCESSING',
  });
};

describe('发送成功但记账失败', () => {
  it('回复已送达、写库失败：只发一次，台账如实记下"已送达"，记录停在处理中', async () => {
    const dir = tempDir();
    const ledger = new DeliveryLedger(new DeliveryJournal({ dir }));
    const real = new InMemoryMessageRepository();
    const harness = createTextTestHarness({
      deliveryLedger: ledger,
      messageRepository: repositoryFailingComplete(real, 1),
    });

    const result = await harness.processor.process({
      text: 'procrastinate 是什么意思',
      userId: '10001',
      sourceType: 'private_text',
      messageId: 'm-sent-unrecorded',
    });

    // 对学生来说这是一次成功回复；后台记录确实没写上。
    expect(result.status).toBe('replied');
    expect(harness.sender.sent).toHaveLength(1);
    expect(real.messages.get('m-sent-unrecorded')?.status).toBe('PROCESSING');
    expect(ledger.recordOf('m-sent-unrecorded')).toMatchObject({ outcome: 'sent' });
  });

  it('核对任务按台账补记为"已完成"，而不是标成失败；再核对一遍也不会重复', async () => {
    const dir = tempDir();
    const ledger = new DeliveryLedger(new DeliveryJournal({ dir }));
    const real = new InMemoryMessageRepository();
    const harness = createTextTestHarness({
      deliveryLedger: ledger,
      messageRepository: repositoryFailingComplete(real, 1),
    });
    await harness.processor.process({
      text: 'procrastinate 是什么意思',
      userId: '10001',
      sourceType: 'private_text',
      messageId: 'm-repair',
    });

    const reconciler = new DeliveryReconciler({
      repository: real,
      journal: new DeliveryJournal({ dir }),
      logger: silentLogger,
    });
    const first = await reconciler.sweep(new Date());
    const second = await reconciler.sweep(new Date());

    expect(first).toEqual({
      scanned: 1,
      repaired: 1,
      deliveryUnknown: 0,
      undelivered: 0,
      journalUnavailable: 0,
    });
    expect(second).toEqual({
      scanned: 0,
      repaired: 0,
      deliveryUnknown: 0,
      undelivered: 0,
      journalUnavailable: 0,
    });
    expect(real.messages.get('m-repair')).toMatchObject({
      status: 'COMPLETED',
      errorType: 'RECORD_REPAIRED',
      outboundMessageId: 'captured-1',
    });
    // 核对只改数据库状态，从不触发发送。
    expect(harness.sender.sent).toHaveLength(1);
  });

  it('补记之后同一条消息又被投递：不发第二遍，只把记录写完整', async () => {
    const dir = tempDir();
    const ledger = new DeliveryLedger(new DeliveryJournal({ dir }));
    const real = new InMemoryMessageRepository();
    const harness = createTextTestHarness({
      deliveryLedger: ledger,
      messageRepository: repositoryFailingComplete(real, 1),
    });
    const input = {
      text: 'procrastinate 是什么意思',
      userId: '10001',
      sourceType: 'private_text' as const,
      messageId: 'm-redelivered',
    };
    await harness.processor.process(input);
    await new DeliveryReconciler({
      repository: real,
      journal: new DeliveryJournal({ dir }),
      logger: silentLogger,
    }).sweep(new Date());

    // 写库已恢复；网关把同一条消息又投了一遍。
    await harness.processor.process(input);

    expect(harness.sender.sent).toHaveLength(1);
    expect(real.messages.get('m-redelivered')).toMatchObject({
      status: 'COMPLETED',
      outboundMessageId: 'captured-1',
    });
  });
});

describe('重启恢复', () => {
  const journalOptions = (dir: string) => ({ dir });

  it('新进程从磁盘台账读回"已送达"：重投不再发，返回原来的发送编号', async () => {
    const dir = tempDir();
    const firstSender = new CapturingMessageSender();
    const firstService = new ReplyService(
      firstSender,
      undefined,
      undefined,
      new DeliveryLedger(new DeliveryJournal(journalOptions(dir))),
    );
    const originalId = await firstService.reply({ ...say, userId: '1', messageId: 'm-1' });

    // 模拟重启：所有内存状态清空，只剩磁盘上的台账。
    const restartedSender = new CapturingMessageSender();
    const restartedService = new ReplyService(
      restartedSender,
      undefined,
      undefined,
      new DeliveryLedger(new DeliveryJournal(journalOptions(dir))),
    );
    const againId = await restartedService.reply({ ...say, userId: '1', messageId: 'm-1' });

    expect(originalId).toBe('captured-1');
    expect(restartedSender.sent).toHaveLength(0);
    expect(againId).toBe('captured-1');
  });

  it('进程在发送中途崩溃：台账停在"发送中"，核对标为结果未知且需人工，重投被拒', async () => {
    const dir = tempDir();
    const journal = new DeliveryJournal(journalOptions(dir));
    journal.record({ messageId: 'm-crash', outcome: 'attempting' });
    const repository = new InMemoryMessageRepository();
    startOf(repository, 'm-crash');

    const outcome = await new DeliveryReconciler({
      repository,
      journal,
      logger: silentLogger,
    }).sweep(new Date());
    expect(outcome).toEqual({
      scanned: 1,
      repaired: 0,
      deliveryUnknown: 1,
      undelivered: 0,
      journalUnavailable: 0,
    });
    expect(repository.messages.get('m-crash')).toMatchObject({
      status: 'FAILED',
      errorType: 'DELIVERY_UNKNOWN',
      failureKind: 'delivery_uncertain',
      failureNeedsHuman: true,
    });

    const sender = new CapturingMessageSender();
    const service = new ReplyService(
      sender,
      undefined,
      undefined,
      new DeliveryLedger(new DeliveryJournal(journalOptions(dir))),
    );
    await expect(
      service.reply({ ...say, userId: '1', messageId: 'm-crash' }),
    ).rejects.toBeInstanceOf(DeliverySuppressedError);
    expect(sender.sent).toHaveLength(0);
  });

  it('被拒的重投走完整业务链路：不发降级提示，记录为待核实', async () => {
    const dir = tempDir();
    const journal = new DeliveryJournal(journalOptions(dir));
    journal.record({ messageId: 'm-blocked', outcome: 'uncertain' });
    const real = new InMemoryMessageRepository();
    const harness = createTextTestHarness({
      deliveryLedger: new DeliveryLedger(journal),
      messageRepository: real,
    });

    const result = await harness.processor.process({
      text: 'procrastinate 是什么意思',
      userId: '10001',
      sourceType: 'private_text',
      messageId: 'm-blocked',
    });

    expect(harness.sender.sent).toHaveLength(0);
    expect(result.status).toBe('failed');
    expect(real.messages.get('m-blocked')).toMatchObject({
      status: 'FAILED',
      errorType: 'DELIVERY_UNKNOWN',
      failureNeedsHuman: true,
    });
  });

  it('同一进程内发送结果未知：台账和记录口径一致，都是"结果未知、需人工"', async () => {
    const dir = tempDir();
    const ledger = new DeliveryLedger(new DeliveryJournal({ dir }));
    const sender = new CapturingMessageSender();
    sender.sendReply = async () => {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    };
    const real = new InMemoryMessageRepository();
    const harness = createTextTestHarness({
      deliveryLedger: ledger,
      messageRepository: real,
      senderOverride: sender,
    });

    const result = await harness.processor.process({
      text: 'procrastinate 是什么意思',
      userId: '10001',
      sourceType: 'private_text',
      messageId: 'm-uncertain',
    });

    expect(result.status).toBe('failed');
    expect(ledger.recordOf('m-uncertain')?.outcome).toBe('uncertain');
    expect(real.messages.get('m-uncertain')).toMatchObject({
      status: 'FAILED',
      errorType: 'DELIVERY_UNKNOWN',
      failureKind: 'delivery_uncertain',
      failureNeedsHuman: true,
    });
    // 记录已经如实落定，核对任务不会再碰它，也不会把它改成"已送达"。
    const outcome = await new DeliveryReconciler({
      repository: real,
      journal: new DeliveryJournal({ dir }),
      logger: silentLogger,
    }).sweep(new Date());
    expect(outcome.scanned).toBe(0);
  });

  it('根本没发出去就中断：台账没有记录，核对标为未送达', async () => {
    // Keep the strict older-than boundary deterministic under parallel CPU load.
    // Without a fixed clock m-fresh may become one millisecond older during setup.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-30T12:00:00+08:00'));
    const dir = tempDir();
    const repository = new InMemoryMessageRepository();
    startOf(repository, 'm-never-sent');
    // 刚开始处理的消息不在核对范围内。
    startOf(repository, 'm-fresh', 0);

    const outcome = await new DeliveryReconciler({
      repository,
      journal: new DeliveryJournal(journalOptions(dir)),
      logger: silentLogger,
    }).sweep(new Date());

    expect(outcome).toEqual({
      scanned: 1,
      repaired: 0,
      deliveryUnknown: 0,
      undelivered: 1,
      journalUnavailable: 0,
    });
    expect(repository.messages.get('m-never-sent')).toMatchObject({
      status: 'FAILED',
      errorType: 'STALE_PROCESSING',
      failureNeedsHuman: true,
    });
    expect(repository.messages.get('m-fresh')?.status).toBe('PROCESSING');
  });
});

describe('并发消息', () => {
  const slowSender = (): CapturingMessageSender => {
    const sender = new CapturingMessageSender();
    const original = sender.sendReply.bind(sender);
    sender.sendReply = async (input) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return original(input);
    };
    return sender;
  };

  it('同一条消息被并发处理两次：只发一条，两边拿到同一个发送编号', async () => {
    const sender = slowSender();
    const service = new ReplyService(
      sender,
      undefined,
      undefined,
      new DeliveryLedger(new DeliveryJournal({ dir: tempDir() })),
    );

    const [left, right] = await Promise.all([
      service.reply({ ...say, userId: '1', messageId: 'm-same' }),
      service.reply({ ...say, userId: '1', messageId: 'm-same' }),
    ]);

    expect(sender.sent).toHaveLength(1);
    expect(left).toBe('captured-1');
    expect(right).toBe('captured-1');
  });

  it('不同消息并发：互不阻塞，各发各的', async () => {
    const sender = slowSender();
    const service = new ReplyService(
      sender,
      undefined,
      undefined,
      new DeliveryLedger(new DeliveryJournal({ dir: tempDir() })),
    );

    await Promise.all([
      service.reply({ ...say, userId: '1', messageId: 'm-a' }),
      service.reply({ ...say, userId: '2', messageId: 'm-b' }),
    ]);

    expect(sender.sent.map((row) => row.replyToMessageId).sort()).toEqual(['m-a', 'm-b']);
  });

  it('发送失败后释放占位：确定没送到的消息可以补发一次', async () => {
    const sender = new CapturingMessageSender();
    let fail = true;
    const original = sender.sendReply.bind(sender);
    sender.sendReply = async (input) => {
      if (fail) {
        fail = false;
        throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      }
      return original(input);
    };
    const ledger = new DeliveryLedger(new DeliveryJournal({ dir: tempDir() }));
    const service = new ReplyService(sender, undefined, undefined, ledger);

    await expect(service.reply({ ...say, userId: '1', messageId: 'm-retry' })).rejects.toThrow();
    expect(ledger.recordOf('m-retry')?.outcome).toBe('not_sent');
    await expect(service.reply({ ...say, userId: '1', messageId: 'm-retry' })).resolves.toBe(
      'captured-1',
    );
  });
});

describe('故障分类进入业务失败记录', () => {
  const process = async (error: Error, messageId: string) => {
    const real = new InMemoryMessageRepository();
    const harness = createTextTestHarness({
      messageRepository: real,
      llmProvider: {
        callCount: 0,
        inputs: [],
        generateReply: async () => {
          throw error;
        },
      },
    });
    await harness.processor.process({
      text: 'procrastinate 是什么意思',
      userId: '10001',
      sourceType: 'private_text',
      messageId,
    });
    return real.messages.get(messageId);
  };

  it('模型超时：可重试、不需要人工', async () => {
    expect(
      await process(new AppError('TIMEOUT', '模型响应超时', { retryable: true }), 'm-timeout'),
    ).toMatchObject({
      status: 'FAILED',
      failureKind: 'timeout',
      failureRetryable: true,
      failureNeedsHuman: false,
    });
  });

  it('密钥失效：必须有人处理，不能当成网络抖动', async () => {
    expect(await process(new Error('401 unauthorized: invalid api key'), 'm-auth')).toMatchObject({
      status: 'FAILED',
      failureKind: 'auth',
      failureRetryable: false,
      failureNeedsHuman: true,
    });
  });

  it('发送结果未知：单独一类，必须人工核实', () => {
    expect(failureRecord(new OneBotDeliveryUncertain('send_private_msg', '请求超时'))).toEqual({
      kind: 'delivery_uncertain',
      retryable: false,
      needsHuman: true,
      code: 'NETWORK_ERROR',
    });
  });

  it('同一条消息先失败后完成：旧的故障分类被清掉，不留下自相矛盾的记录', async () => {
    const real = new InMemoryMessageRepository();
    let failFirst = true;
    const harness = createTextTestHarness({
      messageRepository: real,
      llmProvider: {
        callCount: 0,
        inputs: [],
        generateReply: async () => {
          if (failFirst) {
            failFirst = false;
            throw new Error('401 unauthorized');
          }
          return { text: '这是答案', provider: 'mock', model: 'mock-llm' };
        },
      },
    });
    const input = {
      text: 'procrastinate 是什么意思',
      userId: '10001',
      sourceType: 'private_text' as const,
      messageId: 'm-recover',
    };
    await harness.processor.process(input);
    expect(real.messages.get('m-recover')).toMatchObject({
      status: 'FAILED',
      failureKind: 'auth',
    });

    await harness.processor.process(input);

    expect(real.messages.get('m-recover')).toMatchObject({
      status: 'COMPLETED',
      failureKind: undefined,
      failureNeedsHuman: undefined,
      errorType: undefined,
    });
  });

  it('运行监测只把需要人工的失败列出来，并带上分类', async () => {
    const app = Fastify();
    registerRuntimeRoutes(app, {
      prisma: {
        messageLog: {
          groupBy: async () => [],
          findMany: async () => [
            {
              onebotMessageId: 'm-net',
              groupId: '20001',
              sourceType: 'group_text',
              errorType: 'LLM_OR_PROCESSING_FAILURE',
              errorMessage: '模型超时',
              failureKind: 'timeout',
              failureNeedsHuman: false,
              messageTime: new Date(),
            },
            {
              onebotMessageId: 'm-auth',
              groupId: '20001',
              sourceType: 'group_text',
              errorType: 'ASR_FAILURE',
              errorMessage: '401 unauthorized',
              failureKind: 'auth',
              failureNeedsHuman: true,
              messageTime: new Date(),
            },
          ],
        },
      } as never,
      knowledge: () => ({ files: 1, chunks: 1 }),
      maintenance: () => undefined,
    });

    const body = await app
      .inject({ url: '/admin/api/runtime/overview' })
      .then((r) => r.json<RuntimeOverview>());

    expect(body.needsHuman.map((row) => row.messageId)).toEqual(['m-auth']);
    expect(body.needsHuman[0]).toMatchObject({ failureKind: 'auth', needsHuman: true });
    await app.close();
  });
});

describe('「已自动处理」口径', () => {
  it('三类分开：补记才算自动处理，未送达/结果未知进需人工，去重清理只是家务', () => {
    const report = maintenanceReport({
      runs: 12,
      failures: 0,
      windowHours: 24,
      repaired: 2,
      deliveryUnknown: 1,
      undelivered: 3,
      dedupRows: 40,
      journalPurged: 1,
      journalDegraded: false,
      journalWriteFailures: 0,
    });

    expect(report.recovered).toHaveLength(1);
    expect(report.recovered[0]).toContain('2 条回复当时已送达');
    expect(report.needsHuman.join('\n')).toContain('1 条消息发送结果未知');
    expect(report.needsHuman.join('\n')).toContain('3 条消息处理中断');
    expect(report.housekeeping.join('\n')).toContain('40 条过期去重记录');
    // 去重清理不出现在给助教的两段结论里。
    expect([...report.recovered, ...report.needsHuman].join('\n')).not.toContain('去重');
  });

  it('rc.12：补记、结果未知、处理中断都只留后台，不进教职日报正文', () => {
    const base: AssistantDigest = {
      day: '2026-11-26',
      active: 4,
      tasks: [],
      changes: [],
      today: [],
      pendingReview: 0,
      lines: ['APP 达标 3/4 人；未达标 1 人：乙同学'],
      issues: ['张三：语音评分两次失败'],
      report: {} as AssistantDigest['report'],
    };

    const text = assistantText(
      {
        ...base,
        recovered: ['2 条回复当时已送达，只是记录没写上，已自动补记'],
        issues: [
          '1 条消息发送结果未知，请核实学生是否收到，不要直接重发',
          '3 条消息处理中断、回复没发出去，需要人工补答',
          ...base.issues,
        ],
      },
      'M1-9001',
    );

    // 教学事实在正文里，技术维护结论一律不出现。
    expect(text).toContain('未达标 1 人：乙同学');
    for (const technical of ['已自动处理', '仍需人工处理', '已送达', '发送结果未知', '处理中断', '语音评分'])
      expect(text).not.toContain(technical);
  });

  it('维护统计按窗口累计，过期后不再计入', async () => {
    let clock = 1_000_000;
    const maintenance = new RuntimeMaintenance({
      database: { deleteExpiredDeduplicationRows: async () => 5 },
      reconcile: {
        sweep: async () => ({
          scanned: 1,
          repaired: 1,
          deliveryUnknown: 0,
          undelivered: 1,
          journalUnavailable: 0,
        }),
      },
      logger: silentLogger,
      startTimer: false,
      now: () => clock,
      windowMs: 60_000,
    });
    await maintenance.tick();
    clock += 10_000;
    await maintenance.tick();

    expect(maintenance.snapshot()).toMatchObject({
      runs: 2,
      repaired: 2,
      undelivered: 2,
      dedupRows: 10,
      windowHours: 1,
    });

    clock += 120_000;
    expect(maintenance.snapshot()).toMatchObject({ repaired: 0, undelivered: 0, runs: 2 });
  });

  it('没有装核对器时退回旧做法，且如实归到"未送达"而不是"恢复"', async () => {
    const maintenance = new RuntimeMaintenance({
      database: {
        recoverStaleProcessing: async () => 4,
        deleteExpiredDeduplicationRows: async () => 0,
      },
      logger: silentLogger,
      startTimer: false,
    });
    await maintenance.tick();
    expect(maintenance.snapshot()).toMatchObject({ repaired: 0, undelivered: 4 });
    expect(maintenanceReport(maintenance.snapshot()).recovered).toHaveLength(0);
  });
});

describe('投递台账本身', () => {
  it('半行（写入中途被杀）不影响其它记录，同一条以最后一次为准', () => {
    const dir = tempDir();
    const journal = new DeliveryJournal({ dir, now: () => Date.parse('2026-11-26T10:00:00Z') });
    journal.record({ messageId: 'm-1', outcome: 'attempting' });
    journal.record({ messageId: 'm-1', outcome: 'sent', outboundMessageId: 'x' });
    journal.record({ messageId: 'm-2', outcome: 'sent' });
    const file = path.join(dir, 'delivery-2026-11-26.jsonl');
    fs.appendFileSync(file, '{"messageId":"m-3","outc');

    expect(journal.lookup('m-1')).toMatchObject({ outcome: 'sent', outboundMessageId: 'x' });
    // 旧台账没有消息回执：只能说结果未知，不能把标签当送达证据。
    expect(journal.lookup('m-2')?.outcome).toBe('uncertain');
    expect(journal.lookup('m-3')).toBeUndefined();
  });

  it('目录不可写时台账记录失败，但不抛异常', () => {
    const file = path.join(tempDir(), 'not-a-dir');
    fs.writeFileSync(file, 'x');
    const journal = new DeliveryJournal({ dir: path.join(file, 'journal') });

    expect(journal.record({ messageId: 'm-1', outcome: 'sent' })).toBe(false);
    expect(journal.health()).toMatchObject({ degraded: true, writeFailures: 1 });
    expect(journal.health().lastError).toBeTruthy();
  });
});
