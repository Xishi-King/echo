import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';

import { registerRuntimeRoutes, type RuntimeOverview } from '../src/admin/runtime-routes.js';
import {
  InMemoryMessageRepository,
  type MessageRepository,
} from '../src/database/message-repository.js';
import { CapturingMessageSender } from '../src/onebot/message-sender.js';
import type { OneBotMessageEvent } from '../src/onebot/types.js';
import { MessageRouter } from '../src/router/message-router.js';
import { InMemoryMessageDeduplicator } from '../src/router/message-deduplicator.js';
import { TriggerChecker } from '../src/router/trigger-checker.js';
import {
  DeliveryJournal,
  type DeliveryIntent,
  type JournalHealth,
  type JournalHealthEvent,
} from '../src/runtime/delivery-journal.js';
import { DeliveryReconciler } from '../src/runtime/delivery-reconciler.js';
import {
  RuntimeMaintenance,
  maintenanceReport,
  type MaintenanceStats,
} from '../src/runtime/maintenance.js';
import { DeliveryLedger, DeliverySuppressedError } from '../src/services/delivery-ledger.js';
import { ReplyService } from '../src/services/reply-service.js';
import { RateLimiter } from '../src/safety/rate-limiter.js';
import { createProcessGuardHandlers } from '../src/utils/process-guards.js';
import { createTextTestHarness, FakeOneBotApi } from './helpers/test-harness.js';

/**
 * 最终一轮：台账不可写时不误判、不重发；补记保留原始业务状态；关停前后状态一致。
 *
 * 每条测试对应一个真实会出事的场景，不是为了凑覆盖率。
 */

const quietLogger = {
  fatal: () => undefined,
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
};
const silentLogger = quietLogger as never;

const roots: string[] = [];
const tempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage5-final-'));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** 当天的台账文件路径（和 DeliveryJournal 的命名规则一致）。 */
const todayFile = (dir: string): string =>
  path.join(dir, `delivery-${new Date().toISOString().slice(0, 10)}.jsonl`);

/** 一个永远写不进去的台账目录：它的"父目录"其实是个文件。 */
const unwritableJournal = (): { dir: string } => {
  const file = path.join(tempDir(), 'not-a-dir');
  fs.writeFileSync(file, 'x');
  return { dir: path.join(file, 'journal') };
};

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

const startOf = (repository: InMemoryMessageRepository, messageId: string): void => {
  repository.messages.set(messageId, {
    messageId,
    userId: '10001',
    chatKey: 'private:10001',
    sourceType: 'private_text',
    messageTime: new Date(Date.now() - 30 * 60_000),
    status: 'PROCESSING',
  });
};

const restartInput = (messageId: string) => ({
  messageId,
  userId: '10001',
  chatKey: 'private:10001',
  sourceType: 'private_text' as const,
  messageTime: new Date(),
});

/** 和运行时装配一致：台账写不进 → 数据库留标记；查账时再问数据库。 */
function ledgerLikeRuntime(
  real: InMemoryMessageRepository,
  journal: DeliveryJournal,
): DeliveryLedger {
  return new DeliveryLedger(journal, {
    onWriteFailure: (record) => {
      void real.flagJournalUnavailable(record.messageId);
    },
    findPreviousVerdict: (messageId) => real.getDeliveryVerdict(messageId),
  });
}

const sweepWith = (repository: MessageRepository, journal: DeliveryJournal) =>
  new DeliveryReconciler({ repository, journal, logger: silentLogger }).sweep(new Date());

const UNKNOWN_OUTCOME = {
  scanned: 1,
  repaired: 0,
  deliveryUnknown: 1,
  undelivered: 0,
  journalUnavailable: 1,
};

const privateTextEvent = (messageId: string, text = 'procrastination 是什么意思？') =>
  ({
    time: 1_754_000_000,
    self_id: 999,
    post_type: 'message',
    message_type: 'private',
    message_id: messageId,
    user_id: 10001,
    message: [{ type: 'text', data: { text } }],
  }) as OneBotMessageEvent;

const ask = (messageId: string, text = 'procrastinate 是什么意思') => ({
  text,
  userId: '10001',
  sourceType: 'private_text' as const,
  messageId,
});

describe('台账不可写', () => {
  it('第一次写失败必须告警，连续失败不刷屏，恢复时再通知一次', () => {
    const dir = tempDir();
    const events: JournalHealthEvent[] = [];
    const journal = new DeliveryJournal({
      dir,
      onHealthChange: (event) => events.push(event),
    });
    // 让当天的台账文件"写不进"：在那个位置放一个目录。
    fs.mkdirSync(todayFile(dir));

    expect(journal.record({ messageId: 'm-1', outcome: 'sent' })).toBe(false);
    expect(events).toEqual(['write_failed']);
    expect(journal.health()).toMatchObject({ degraded: true, writeFailures: 1 });
    expect(journal.health().lastError).toBeTruthy();

    expect(journal.record({ messageId: 'm-2', outcome: 'sent' })).toBe(false);
    expect(events).toEqual(['write_failed']);
    expect(journal.health()).toMatchObject({ writeFailures: 2 });

    fs.rmdirSync(todayFile(dir));
    expect(journal.record({ messageId: 'm-3', outcome: 'sent' })).toBe(true);
    expect(events).toEqual(['write_failed', 'recovered']);
    // 累计数不清零：统计窗口靠它算"这一阵子坏了多少笔"。
    expect(journal.health()).toMatchObject({ degraded: false, writeFailures: 2 });
  });

  it('启动自检：一开始就写不进，立刻知道台账不可信', () => {
    const events: JournalHealthEvent[] = [];
    const journal = new DeliveryJournal({
      ...unwritableJournal(),
      onHealthChange: (event) => events.push(event),
    });
    expect(journal.probe()).toBe(false);
    expect(events).toEqual(['write_failed']);
    expect(journal.health().degraded).toBe(true);
  });

  it('读不出来不算"没有记录"：台账标为不可信，卡住的消息归待核实而不是未送达', async () => {
    const dir = tempDir();
    const journal = new DeliveryJournal({ dir });
    // 当天的台账文件读不了（那个位置是个目录）。
    fs.mkdirSync(todayFile(dir));
    const repository = new InMemoryMessageRepository();
    startOf(repository, 'm-unreadable');

    const outcome = await sweepWith(repository, journal);

    expect(journal.health()).toMatchObject({ degraded: true, readFailures: 1 });
    expect(outcome).toEqual(UNKNOWN_OUTCOME);
    expect(repository.messages.get('m-unreadable')).toMatchObject({
      status: 'FAILED',
      errorType: 'JOURNAL_UNAVAILABLE',
      failureKind: 'delivery_uncertain',
      failureNeedsHuman: true,
    });
  });

  it('发送成功但台账写不进、库也没记上：不判未送达；重启后重投不发第二遍', async () => {
    const real = new InMemoryMessageRepository();
    // 第一个进程：台账坏着，"写完成"也会失败一次。
    const harness = createTextTestHarness({
      deliveryLedger: ledgerLikeRuntime(real, new DeliveryJournal(unwritableJournal())),
      messageRepository: repositoryFailingComplete(real, 1),
    });

    const result = await harness.processor.process(ask('m-journal-down'));

    // 学生收到了回复，这是对的。但这一笔没能落盘，数据库里只留下"当时没记上"的标记。
    expect(result.status).toBe('replied');
    expect(harness.sender.sent).toHaveLength(1);
    expect(real.messages.get('m-journal-down')).toMatchObject({
      status: 'PROCESSING',
      failureKind: 'journal_unavailable',
      failureNeedsHuman: true,
    });

    // 核对：台账里查不到，不能当成"没发出去"，也不能重发。
    const outcome = await sweepWith(real, new DeliveryJournal(unwritableJournal()));
    expect(outcome).toEqual(UNKNOWN_OUTCOME);
    expect(real.messages.get('m-journal-down')).toMatchObject({
      status: 'FAILED',
      errorType: 'JOURNAL_UNAVAILABLE',
      failureKind: 'delivery_uncertain',
      failureRetryable: false,
      failureNeedsHuman: true,
    });

    // 进程重启：内存清空，台账换了好的。同一条消息被网关重投。
    const restarted = createTextTestHarness({
      deliveryLedger: ledgerLikeRuntime(real, new DeliveryJournal({ dir: tempDir() })),
      messageRepository: real,
    });
    const again = await restarted.processor.process(ask('m-journal-down'));

    expect(restarted.sender.sent).toHaveLength(0);
    expect(again.status).toBe('failed');
    expect(real.messages.get('m-journal-down')).toMatchObject({
      status: 'FAILED',
      errorType: 'DELIVERY_UNKNOWN',
      failureKind: 'delivery_uncertain',
      failureNeedsHuman: true,
    });
    // 已经落定为"待核实"，核对任务不会再碰它。
    expect(await sweepWith(real, new DeliveryJournal({ dir: tempDir() }))).toMatchObject({
      scanned: 0,
    });
  });

  it('台账已经恢复，但这条消息当时没记上：仍然不能判未送达', async () => {
    const real = new InMemoryMessageRepository();
    startOf(real, 'm-flagged');
    await real.flagJournalUnavailable('m-flagged');

    const outcome = await sweepWith(real, new DeliveryJournal({ dir: tempDir() }));

    expect(outcome).toEqual(UNKNOWN_OUTCOME);
    expect(real.messages.get('m-flagged')).toMatchObject({
      status: 'FAILED',
      errorType: 'JOURNAL_UNAVAILABLE',
    });
  });

  it('台账好的、也没打过标记：没有记录就是真的没发出去，照旧标未送达', async () => {
    const real = new InMemoryMessageRepository();
    startOf(real, 'm-never-sent');

    const outcome = await sweepWith(real, new DeliveryJournal({ dir: tempDir() }));

    expect(outcome).toEqual({
      scanned: 1,
      repaired: 0,
      deliveryUnknown: 0,
      undelivered: 1,
      journalUnavailable: 0,
    });
    expect(real.messages.get('m-never-sent')).toMatchObject({
      status: 'FAILED',
      errorType: 'STALE_PROCESSING',
    });
  });

  it('数据库里留着证据时，台账里有"已送达"记录才算数：以台账为准补记', async () => {
    const real = new InMemoryMessageRepository();
    startOf(real, 'm-proof');
    await real.flagJournalUnavailable('m-proof');
    const dir = tempDir();
    // 后来这一笔其实写进去了（下一次重试成功）。
    new DeliveryJournal({ dir }).record({
      messageId: 'm-proof',
      outcome: 'sent',
      outboundMessageId: '77',
      intent: { status: 'COMPLETED', replyText: '答案', knowledgeChunkIds: [] },
    });

    const outcome = await sweepWith(real, new DeliveryJournal({ dir }));

    expect(outcome).toMatchObject({ repaired: 1, deliveryUnknown: 0, undelivered: 0 });
    expect(real.messages.get('m-proof')).toMatchObject({
      status: 'COMPLETED',
      outboundMessageId: '77',
      errorType: 'RECORD_REPAIRED',
      failureKind: undefined,
    });
  });

  it('重新开始处理同一条消息：不会擦掉"结果无法核实"的证据', async () => {
    const repository = new InMemoryMessageRepository();
    startOf(repository, 'm-unknown');
    await repository.fail('m-unknown', 'DELIVERY_UNKNOWN', '待核实', false, {
      kind: 'delivery_uncertain',
      retryable: false,
      needsHuman: true,
    });
    expect(await repository.getDeliveryVerdict('m-unknown')).toBe('unverifiable');

    await repository.start(restartInput('m-unknown'));

    const row = repository.messages.get('m-unknown');
    expect(row?.status).toBe('PROCESSING');
    expect(row?.failureKind).toBe('delivery_uncertain');
    expect(await repository.getDeliveryVerdict('m-unknown')).toBe('unverifiable');

    // 普通失败照旧被重置：它不是"无法核实"，该重试还可以重试。
    startOf(repository, 'm-timeout');
    await repository.fail('m-timeout', 'LLM_TIMEOUT', '超时', false, {
      kind: 'timeout',
      retryable: true,
      needsHuman: false,
    });
    await repository.start(restartInput('m-timeout'));
    expect(repository.messages.get('m-timeout')).toMatchObject({
      status: 'PROCESSING',
      failureKind: undefined,
    });
    expect(await repository.getDeliveryVerdict('m-timeout')).toBeUndefined();
  });

  it('只剩错误码也算证据（回滚再升级之后，分类那几列是空的）', async () => {
    const repository = new InMemoryMessageRepository();
    startOf(repository, 'm-rolled');
    await repository.fail('m-rolled', 'JOURNAL_UNAVAILABLE', '待核实', false, {
      kind: 'delivery_uncertain',
      retryable: false,
      needsHuman: true,
    });
    // 模拟回滚再升级：三个分类列被去掉后又加回来，里面是空的。
    const row = repository.messages.get('m-rolled')!;
    repository.messages.set('m-rolled', {
      ...row,
      failureKind: undefined,
      failureRetryable: undefined,
      failureNeedsHuman: undefined,
    });

    expect(await repository.getDeliveryVerdict('m-rolled')).toBe('unverifiable');
    await repository.start(restartInput('m-rolled'));
    expect(repository.messages.get('m-rolled')).toMatchObject({
      status: 'PROCESSING',
      errorType: 'JOURNAL_UNAVAILABLE',
    });
    expect(await repository.getDeliveryVerdict('m-rolled')).toBe('unverifiable');
  });

  it('发送前查数据库这一步自己失败：不发（宁可少发一条）', async () => {
    const sender = new CapturingMessageSender();
    const service = new ReplyService(
      sender,
      undefined,
      undefined,
      new DeliveryLedger(new DeliveryJournal({ dir: tempDir() }), {
        findPreviousVerdict: async () => {
          throw new Error('database is locked');
        },
      }),
    );

    await expect(
      service.reply({ text: '你好', userId: '1', messageId: 'm-db-down' }),
    ).rejects.toThrow('database is locked');
    expect(sender.sent).toHaveLength(0);
  });

  it('台账里查不到、但数据库说这条"结果无法核实"：拒绝发送', async () => {
    const real = new InMemoryMessageRepository();
    startOf(real, 'm-verdict');
    await real.fail('m-verdict', 'DELIVERY_UNKNOWN', '待核实', false, {
      kind: 'delivery_uncertain',
      retryable: false,
      needsHuman: true,
    });
    const sender = new CapturingMessageSender();
    const service = new ReplyService(
      sender,
      undefined,
      undefined,
      ledgerLikeRuntime(real, new DeliveryJournal({ dir: tempDir() })),
    );

    await expect(
      service.reply({ text: '你好', userId: '1', messageId: 'm-verdict' }),
    ).rejects.toBeInstanceOf(DeliverySuppressedError);
    expect(sender.sent).toHaveLength(0);
  });

  it('数据库里没有可疑记录、台账也是好的：照常发送，不多拦', async () => {
    const real = new InMemoryMessageRepository();
    const sender = new CapturingMessageSender();
    const service = new ReplyService(
      sender,
      undefined,
      undefined,
      ledgerLikeRuntime(real, new DeliveryJournal({ dir: tempDir() })),
    );

    await service.reply({ text: '你好', userId: '1', messageId: 'm-fresh' });

    expect(sender.sent).toHaveLength(1);
    expect(await real.getDeliveryVerdict('m-fresh')).toBeUndefined();
  });

  it('维护统计把台账问题报给助教：当前不可用、窗口内写失败笔数都进"需人工"', async () => {
    let health: JournalHealth = {
      degraded: true,
      writeFailures: 3,
      readFailures: 0,
      lastError: 'ENOSPC: no space left on device',
    };
    const maintenance = new RuntimeMaintenance({
      database: { deleteExpiredDeduplicationRows: async () => 0 },
      journal: { purgeExpired: () => 0, health: () => ({ ...health }) },
      logger: silentLogger,
      startTimer: false,
    });

    await maintenance.tick();
    const degraded = maintenance.snapshot();
    expect(degraded).toMatchObject({
      journalDegraded: true,
      journalWriteFailures: 3,
      journalError: 'ENOSPC: no space left on device',
    });
    const report = maintenanceReport(degraded);
    expect(report.recovered).toEqual([]);
    expect(report.needsHuman.join('\n')).toContain('投递台账当前写不进去');
    expect(report.needsHuman.join('\n')).toContain('3 笔投递记录没写进台账');

    // 累计数不会每轮被重复算一遍。
    await maintenance.tick();
    expect(maintenance.snapshot().journalWriteFailures).toBe(3);

    // 恢复之后：不再说"当前写不进去"，但窗口内坏过几笔仍然要报。
    health = { degraded: false, writeFailures: 3, readFailures: 0 };
    await maintenance.tick();
    const recovered = maintenance.snapshot();
    expect(recovered).toMatchObject({ journalDegraded: false, journalWriteFailures: 3 });
    const text = maintenanceReport(recovered).needsHuman.join('\n');
    expect(text).not.toContain('投递台账当前写不进去');
    expect(text).toContain('3 笔投递记录没写进台账');
  });
});

describe('补记保留原始业务状态', () => {
  const intentOf = (status: DeliveryIntent['status'], extra: Partial<DeliveryIntent> = {}) => ({
    status,
    replyText: status === 'HANDOFF' ? '已帮你转给助教' : '这是回复正文',
    knowledgeChunkIds: ['chunk-1'],
    ...extra,
  });

  const repairOf = async (
    intent: DeliveryIntent | undefined,
  ): Promise<InMemoryMessageRepository> => {
    const repository = new InMemoryMessageRepository();
    const messageId = `m-${intent?.status ?? 'legacy'}`;
    startOf(repository, messageId);
    const dir = tempDir();
    new DeliveryJournal({ dir }).record({
      messageId,
      outcome: 'sent',
      outboundMessageId: '9001',
      intent,
    });
    const outcome = await sweepWith(repository, new DeliveryJournal({ dir }));
    expect(outcome).toMatchObject({ repaired: 1, deliveryUnknown: 0, undelivered: 0 });
    return repository;
  };

  it('转人工的回复送达后补记：仍是"转人工"，带原转人工原因，不变成普通已完成', async () => {
    const repository = await repairOf(intentOf('HANDOFF', { handoffReason: 'explicit_request' }));
    expect(repository.messages.get('m-HANDOFF')).toMatchObject({
      status: 'HANDOFF',
      handedOff: true,
      handoffReason: 'explicit_request',
      replyText: '已帮你转给助教',
      knowledgeChunkIds: ['chunk-1'],
      outboundMessageId: '9001',
      errorType: 'RECORD_REPAIRED',
      failureKind: undefined,
    });
  });

  it('被规则拦下的回复送达后补记：仍是"已拦截"', async () => {
    const repository = await repairOf(intentOf('BLOCKED'));
    expect(repository.messages.get('m-BLOCKED')).toMatchObject({
      status: 'BLOCKED',
      handedOff: false,
      replyText: '这是回复正文',
      errorType: 'RECORD_REPAIRED',
    });
  });

  it('普通回复送达后补记："已完成"，回复正文和引用来源都原样写回', async () => {
    const repository = await repairOf(intentOf('COMPLETED'));
    expect(repository.messages.get('m-COMPLETED')).toMatchObject({
      status: 'COMPLETED',
      handedOff: false,
      replyText: '这是回复正文',
      knowledgeChunkIds: ['chunk-1'],
      outboundMessageId: '9001',
      errorType: 'RECORD_REPAIRED',
    });
  });

  it('旧格式台账没有业务意图：按"已完成"补记，并留一条说明', async () => {
    const repository = new InMemoryMessageRepository();
    startOf(repository, 'm-legacy');
    const dir = tempDir();
    new DeliveryJournal({ dir }).record({
      messageId: 'm-legacy',
      outcome: 'sent',
      outboundMessageId: '9002',
    });
    const warnings: string[] = [];
    const outcome = await new DeliveryReconciler({
      repository,
      journal: new DeliveryJournal({ dir }),
      logger: {
        ...quietLogger,
        warn: (_object: unknown, message: string) => warnings.push(message),
      } as never,
    }).sweep(new Date());

    expect(outcome).toMatchObject({ repaired: 1 });
    expect(repository.messages.get('m-legacy')?.status).toBe('COMPLETED');
    expect(warnings.some((message) => message.includes('旧格式'))).toBe(true);
  });

  it('整条链路：转人工回复已送达但没记上，补记后仍是"转人工"', async () => {
    const dir = tempDir();
    const real = new InMemoryMessageRepository();
    const harness = createTextTestHarness({
      deliveryLedger: new DeliveryLedger(new DeliveryJournal({ dir })),
      messageRepository: repositoryFailingComplete(real, 1),
    });

    const result = await harness.processor.process(ask('m-handoff-unrecorded', '我要转人工'));

    expect(result.status).toBe('handed_off');
    expect(harness.sender.sent).toHaveLength(1);
    expect(new DeliveryJournal({ dir }).lookup('m-handoff-unrecorded')?.intent).toMatchObject({
      status: 'HANDOFF',
    });

    const outcome = await sweepWith(real, new DeliveryJournal({ dir }));

    expect(outcome).toMatchObject({ repaired: 1, deliveryUnknown: 0 });
    expect(real.messages.get('m-handoff-unrecorded')).toMatchObject({
      status: 'HANDOFF',
      handedOff: true,
      handoffReason: 'explicit_request',
      errorType: 'RECORD_REPAIRED',
    });
  });

  it('整条链路：被拦下的回复已送达但没记上，补记后仍是"已拦截"', async () => {
    const dir = tempDir();
    const real = new InMemoryMessageRepository();
    const harness = createTextTestHarness({
      deliveryLedger: new DeliveryLedger(new DeliveryJournal({ dir })),
      messageRepository: repositoryFailingComplete(real, 1),
    });

    const result = await harness.processor.process(ask('m-blocked-unrecorded', ''));

    expect(result.status).toBe('blocked');
    expect(harness.sender.sent).toHaveLength(1);
    const outcome = await sweepWith(real, new DeliveryJournal({ dir }));

    expect(outcome).toMatchObject({ repaired: 1, deliveryUnknown: 0 });
    expect(real.messages.get('m-blocked-unrecorded')).toMatchObject({
      status: 'BLOCKED',
      errorType: 'RECORD_REPAIRED',
    });
  });
});

describe('正常关停', () => {
  const slowSender = (ms: number): CapturingMessageSender => {
    const sender = new CapturingMessageSender();
    const original = sender.sendReply.bind(sender);
    sender.sendReply = async (input) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return original(input);
    };
    return sender;
  };

  it('关停会等正在处理的消息做完：回复照常发出、记录写完整，不留半截', async () => {
    const sender = slowSender(80);
    const real = new InMemoryMessageRepository();
    const harness = createTextTestHarness({
      senderOverride: sender,
      messageRepository: real,
    });

    const work = harness.router.handleEvent(privateTextEvent('p-drain'));
    await harness.router.close();

    // close() 返回时这条消息已经处理完，不是"还在路上"。
    expect(real.messages.get('p-drain')?.status).toBe('COMPLETED');
    expect(await work).toBe('handled_text');
    expect(sender.sent).toHaveLength(1);
  });

  it('关停开始后不再接新消息', async () => {
    const harness = createTextTestHarness();
    await harness.router.close();

    expect(await harness.router.handleEvent(privateTextEvent('p-late'))).toBe(
      'ignored_shutting_down',
    );
    expect(harness.llm.callCount).toBe(0);
    expect(harness.sender.sent).toHaveLength(0);
  });

  it('等不到就如实超时退出并留下警告，剩下的交给下次启动按投递台账核对', async () => {
    const warnings: string[] = [];
    const logger = {
      ...quietLogger,
      warn: (_object: unknown, message: string) => warnings.push(message),
    } as never;
    const router = new MessageRouter({
      triggerChecker: new TriggerChecker(new FakeOneBotApi(), '999', logger, false),
      deduplicator: new InMemoryMessageDeduplicator(60_000),
      rateLimiter: new RateLimiter(100, 100),
      textHandler: { handle: () => new Promise<never>(() => undefined) },
      unsupportedHandler: {} as never,
      replyService: {} as never,
      shutdownGraceMs: 30,
      logger,
    });
    void router.handleEvent(privateTextEvent('p-stuck'));

    const startedAt = Date.now();
    await router.close();

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(25);
    expect(warnings.some((message) => message.includes('关停等待超时'))).toBe(true);
    // 关停后不再接新消息。
    expect(await router.handleEvent(privateTextEvent('p-later'))).toBe('ignored_shutting_down');
  });

  it('关停时维护任务正在跑：等它这一轮写完，再往下断开数据库', async () => {
    let release!: () => void;
    let finished = false;
    const maintenance = new RuntimeMaintenance({
      database: { deleteExpiredDeduplicationRows: async () => 0 },
      reconcile: {
        sweep: async () => {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          finished = true;
          return {
            scanned: 0,
            repaired: 0,
            deliveryUnknown: 0,
            undelivered: 0,
            journalUnavailable: 0,
          };
        },
      },
      logger: silentLogger,
      startTimer: false,
    });

    const running = maintenance.tick();
    let idle = false;
    const idleDone = maintenance.idle().then(() => {
      idle = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(idle).toBe(false);

    release();
    await Promise.all([running, idleDone]);
    expect(finished).toBe(true);
    expect(idle).toBe(true);
  });

  it('崩溃退出前先把原因同步落盘，再退出', () => {
    const order: string[] = [];
    let written = '';
    const handlers = createProcessGuardHandlers({
      logger: {
        fatal: () => order.push('fatal'),
        error: () => undefined,
      } as never,
      writeEmergency: (line) => {
        order.push('written');
        written = line;
      },
      exit: () => order.push('exit'),
    });

    handlers.onUncaught(new Error('disk full'));

    expect(order).toEqual(['fatal', 'written', 'exit']);
    const record = JSON.parse(written) as { msg: string; err: { message: string } };
    expect(record.msg).toContain('未捕获异常');
    expect(record.err.message).toBe('disk full');
  });
});

describe('发送并发', () => {
  const slowVerdict = (ms: number) => async (): Promise<undefined> =>
    await new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ms));

  const serviceWith = (
    ledger: DeliveryLedger,
  ): { service: ReplyService; sender: CapturingMessageSender } => {
    const sender = new CapturingMessageSender();
    return { service: new ReplyService(sender, undefined, undefined, ledger), sender };
  };

  it('装配了"发送前查数据库"：同一条消息并发到达，仍只发一条', async () => {
    // 回归：查数据库的等待曾经排在"占位"之前，两条同号消息一起到就会各发一遍。
    const { service, sender } = serviceWith(
      new DeliveryLedger(new DeliveryJournal({ dir: tempDir() }), {
        findPreviousVerdict: slowVerdict(15),
      }),
    );

    const [left, right] = await Promise.all([
      service.reply({ text: '你好', userId: '1', messageId: 'm-race' }),
      service.reply({ text: '你好', userId: '1', messageId: 'm-race' }),
    ]);

    expect(sender.sent).toHaveLength(1);
    expect(left).toBe(right);
  });

  it('三条同时到、查数据库又慢：只有第一条真的发，后两条沿用它的结果', async () => {
    const { service, sender } = serviceWith(
      new DeliveryLedger(new DeliveryJournal({ dir: tempDir() }), {
        findPreviousVerdict: slowVerdict(15),
      }),
    );
    const ask = () => service.reply({ text: '你好', userId: '1', messageId: 'm-race-3' });

    const ids = await Promise.all([ask(), ask(), ask()]);

    expect(sender.sent).toHaveLength(1);
    expect(new Set(ids).size).toBe(1);
  });

  it('查数据库失败：占位会被释放，不会把这条消息永远卡死', async () => {
    let broken = true;
    const { service, sender } = serviceWith(
      new DeliveryLedger(new DeliveryJournal({ dir: tempDir() }), {
        findPreviousVerdict: async () => {
          if (broken) throw new Error('database is locked');
          return undefined;
        },
      }),
    );

    await expect(
      service.reply({ text: '你好', userId: '1', messageId: 'm-unstuck' }),
    ).rejects.toThrow('database is locked');

    broken = false;
    await service.reply({ text: '你好', userId: '1', messageId: 'm-unstuck' });

    expect(sender.sent).toHaveLength(1);
  });
});

describe('运行监测页', () => {
  const prismaStub = {
    messageLog: { groupBy: async () => [], findMany: async () => [] },
  } as never;

  const overview = async (maintenance: MaintenanceStats): Promise<RuntimeOverview> => {
    const app = Fastify();
    registerRuntimeRoutes(app, {
      prisma: prismaStub,
      knowledge: () => ({ files: 0, chunks: 0 }),
      maintenance: () => maintenance,
    });
    const response = await app.inject({ url: '/admin/api/runtime/overview' });
    await app.close();
    expect(response.statusCode).toBe(200);
    return response.json<RuntimeOverview>();
  };

  it('台账写不进去：维护任务本身没失败，服务状态也显示降级，并带上原因', async () => {
    const body = await overview({
      runs: 5,
      failures: 0,
      windowHours: 24,
      repaired: 0,
      deliveryUnknown: 0,
      undelivered: 0,
      dedupRows: 0,
      journalPurged: 0,
      journalDegraded: true,
      journalWriteFailures: 4,
      journalError: 'ENOSPC: no space left on device',
    });

    const maintenance = body.services.find((item) => item.key === 'maintenance');
    expect(maintenance?.state).toBe('degraded');
    expect(maintenance?.detail).toContain('投递台账不可用');
    expect(maintenance?.detail).toContain('ENOSPC');
    expect(body.recovered).toMatchObject({
      journalDegraded: true,
      journalWriteFailures: 4,
      journalError: 'ENOSPC: no space left on device',
    });
  });

  it('台账正常：不显示降级', async () => {
    const body = await overview({
      runs: 5,
      failures: 0,
      windowHours: 24,
      repaired: 0,
      deliveryUnknown: 0,
      undelivered: 0,
      dedupRows: 0,
      journalPurged: 0,
      journalDegraded: false,
      journalWriteFailures: 0,
    });

    expect(body.services.find((item) => item.key === 'maintenance')?.state).toBe('ok');
    expect(body.recovered).toMatchObject({ journalDegraded: false, journalWriteFailures: 0 });
  });
});
