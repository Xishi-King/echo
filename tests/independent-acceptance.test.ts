import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { DeliveryJournal } from '../src/runtime/delivery-journal.js';
import { DeliveryReconciler } from '../src/runtime/delivery-reconciler.js';
import { DeliveryLedger } from '../src/services/delivery-ledger.js';
import { ReplyService } from '../src/services/reply-service.js';
import { InMemoryMessageRepository } from '../src/database/message-repository.js';
import { ClassInsightsService } from '../src/class-ops/class-insights.js';
import { setThresholds, thresholdsFileFor } from '../src/class-ops/thresholds.js';
import { makeFixture, experimentRoot } from './helpers/operations-fixture.js';
import type { TeachingSiteConfig, TeachingSource } from '../src/class-ops/teaching-site-client.js';
import { renderInsightMatrix } from '../src/class-ops/insights-render.js';
import { MessageRouter } from '../src/router/message-router.js';
import { TriggerChecker } from '../src/router/trigger-checker.js';
import { InMemoryMessageDeduplicator } from '../src/router/message-deduplicator.js';
import { RateLimiter } from '../src/safety/rate-limiter.js';
import { FakeOneBotApi } from './helpers/test-harness.js';
import { LlmOpsInterpreter } from '../src/class-ops/model.js';

const roots: string[] = [];
const closes: Array<() => void> = [];
function temp() {
  fs.mkdirSync(path.join(experimentRoot, 'results'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(experimentRoot, 'results', 'independent-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  closes
    .splice(0)
    .reverse()
    .forEach((close) => close());
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const input = { text: '合成回复', userId: '4001', messageId: 'audit-receipt' };

describe('独立验收：真实投递证据而非成功话术', () => {
  it('旧版本写下 sent 但没有真实回执的台账，升级后仍按未知处理', () => {
    const journal = new DeliveryJournal(temp());
    journal.record({ messageId: 'legacy-without-receipt', outcome: 'sent' });
    expect(journal.lookup('legacy-without-receipt')?.outcome).toBe('uncertain');
  });
  it('关停期限同时覆盖处理器收尾，不能在 drain 超时后再次无限等待', async () => {
    const router = new MessageRouter({
      triggerChecker: new TriggerChecker(
        new FakeOneBotApi(),
        '999',
        Fastify({ logger: false }).log,
        false,
      ),
      deduplicator: new InMemoryMessageDeduplicator(60000),
      rateLimiter: new RateLimiter(100, 100),
      textHandler: {
        handle: () => new Promise<never>(() => undefined),
        close: () => new Promise<void>(() => undefined),
      },
      unsupportedHandler: {} as never,
      replyService: {} as never,
      shutdownGraceMs: 20,
      logger: Fastify({ logger: false }).log,
    });
    void router.handleEvent({
      post_type: 'message',
      message_type: 'private',
      self_id: '999',
      user_id: '4001',
      message_id: 'shutdown-audit',
      time: Date.now() / 1000,
      message: [{ type: 'text', data: { text: '合成消息' } }],
    });
    const completed = await Promise.race([
      router.close().then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 300)),
    ]);
    expect(completed).toBe(true);
  });
  it('文字发送没有消息 ID 时应标为未知，不得记作已送达或再次发送', async () => {
    const journal = new DeliveryJournal(temp());
    const ledger = new DeliveryLedger(journal);
    let calls = 0;
    const replies = new ReplyService(
      {
        sendReply: async () => {
          calls++;
          return {};
        },
      },
      undefined,
      undefined,
      ledger,
    );
    await expect(replies.reply(input)).rejects.toThrow(/未知/u);
    expect(journal.lookup(input.messageId)?.outcome).toBe('uncertain');
    await expect(replies.reply(input)).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it('纯语音无回执不能冒充成功，也不能补文字造成潜在双发', async () => {
    const journal = new DeliveryJournal(temp());
    let textCalls = 0;
    const replies = new ReplyService(
      {
        sendReply: async () => {
          textCalls++;
          return { messageId: 'unexpected' };
        },
        sendVoiceReply: async () => ({}),
      },
      {
        render: async () => ({ filePath: 'synthetic.wav', dispose: async () => undefined }),
      },
      undefined,
      new DeliveryLedger(journal),
    );
    await expect(replies.reply({ ...input, delivery: 'voice' })).rejects.toThrow(/未知/u);
    expect(textCalls).toBe(0);
    expect(journal.lookup(input.messageId)?.outcome).toBe('uncertain');
  });

  it('三天前仍在保留期内的未知发送，重启后重投仍须拦住', async () => {
    const dir = temp();
    const now = Date.now();
    const journal = new DeliveryJournal({ dir, now: () => now });
    journal.record({ messageId: 'old-unknown', outcome: 'uncertain', at: now - 3 * 86400_000 });
    const { decision, release } = await new DeliveryLedger(journal).claim('old-unknown');
    release();
    expect(decision.kind).toBe('blocked');
  });

  it('台账已经过保留期，数据库里的真实送达回执仍然阻止重投', async () => {
    const repository = new InMemoryMessageRepository();
    const start = {
      messageId: 'old-sent',
      userId: '4001',
      chatKey: 'private:4001',
      sourceType: 'private_text' as const,
      messageTime: new Date(),
    };
    await repository.start(start);
    await repository.complete(start.messageId, {
      replyText: '原始已送达回复',
      knowledgeChunkIds: [],
      outboundMessageId: 'receipt-old',
    });
    await repository.start(start);
    const ledger = new DeliveryLedger(new DeliveryJournal(temp()), {
      findPreviousVerdict: (id) => repository.getDeliveryVerdict(id),
    });
    const claimed = await ledger.claim(start.messageId);
    claimed.release();
    expect(claimed.decision).toEqual({ kind: 'reuse', outboundMessageId: 'receipt-old' });
  });

  it('超过台账覆盖期的处理中记录不能因查不到记录判定未发送', async () => {
    const repository = new InMemoryMessageRepository();
    await repository.start({
      messageId: 'expired',
      userId: '4001',
      chatKey: 'private:4001',
      sourceType: 'private_text',
      messageTime: new Date(Date.now() - 9 * 86400_000),
    });
    const result = await new DeliveryReconciler({
      repository,
      journal: new DeliveryJournal(temp()),
      logger: Fastify({ logger: false }).log,
    }).sweep(new Date());
    expect(result.deliveryUnknown).toBe(1);
    expect(result.undelivered).toBe(0);
  });

  it('台账半行损坏不能被当成可信的“没有发送记录”', async () => {
    const dir = temp();
    fs.writeFileSync(
      path.join(dir, `delivery-${new Date().toISOString().slice(0, 10)}.jsonl`),
      '{"messageId":"broken",',
    );
    const journal = new DeliveryJournal(dir);
    const repository = new InMemoryMessageRepository();
    await repository.start({
      messageId: 'broken',
      userId: '4001',
      chatKey: 'private:4001',
      sourceType: 'private_text',
      messageTime: new Date(Date.now() - 3600_000),
    });
    const reconciler = new DeliveryReconciler({
      repository,
      journal,
      logger: Fastify({ logger: false }).log,
    });
    const result = await reconciler.sweep(new Date());
    expect(result.deliveryUnknown).toBe(1);
    expect(result.undelivered).toBe(0);
    expect(journal.health().degraded).toBe(true);
    // 写入成功不能掩盖仍然损坏的历史证据。
    journal.record({ messageId: 'new', outcome: 'sent' });
    expect(journal.health().degraded).toBe(true);
  });
});

describe('独立验收：跨阶段统计口径', () => {
  it('正式模型入口收到与校验器相同的操作 schema，而不是靠猜 kind/type 字段', async () => {
    let system = '';
    const model = new LlmOpsInterpreter({
      generateReply: async (input) => {
        system = input.systemPromptOverride ?? '';
        return { text: '{"action":"none"}', provider: 'synthetic' };
      },
    });
    await model.admin('改APP标准', {});
    expect(system).toContain(
      JSON.stringify('required') +
        ':' +
        JSON.stringify(['kind', 'minutes', 'recordings', 'validRate']),
    );
  });
  it('合法的 0 次/0% 标准能用真实渲染器出图，不因 Python 契约不同而失败', async () => {
    const f = makeFixture({ directory: temp(), image: true });
    closes.push(() => f.store.close());
    setThresholds(thresholdsFileFor(f.store.file), '200', {
      minutes: 70,
      recordings: 0,
      validRate: 0,
    });
    const report = await f.capabilities.practice('200', '2026-11-24');
    const artifact = await f.capabilities.render('200', report);
    expect(path.basename(artifact.png)).toMatch(/^M1-9002/u);
    expect(fs.statSync(artifact.png).size).toBeGreaterThan(100);
  });
  it('只查询 APP 时不应调用未接入的考核接口或混入到勤故障', async () => {
    const f = makeFixture({ directory: temp() });
    closes.push(() => f.store.close());
    let attendanceReads = 0;
    const service = new ClassInsightsService({
      config: {
        groupId: '100',
        classCode: 'M1-9001',
        databasePath: f.store.file,
      } as TeachingSiteConfig,
      source: {
        detail: async () => {
          attendanceReads++;
          throw Error('考核端不应访问');
        },
      } as unknown as TeachingSource,
      ops: f.store,
      roster: () => f.store.students('100'),
      readConfirmedFinal: async () => undefined,
      readSnapshot: async ({ day }) => f.capabilities.practice('100', day),
    });
    const report = await service.build({ period: 'yesterday', metric: 'app', format: 'text' });
    expect(attendanceReads).toBe(0);
    expect(report.matrix.issues).toEqual([]);
  });
  it('修改今日标准后，历史已确认快照必须保留其标准供图片独立复算', async () => {
    const directory = temp();
    const f = makeFixture({ directory });
    closes.push(() => f.store.close());
    const snapshot = await f.capabilities.practice('100', '2026-11-24');
    setThresholds(thresholdsFileFor(f.store.file), '100', {
      minutes: 120,
      recordings: 500,
      validRate: 95,
    });
    const config = {
      groupId: '100',
      classCode: 'M1-9001',
      databasePath: f.store.file,
    } as TeachingSiteConfig;
    const source = { detail: async () => ({ exams: [] }) } as unknown as TeachingSource;
    const service = new ClassInsightsService({
      config,
      source,
      ops: f.store,
      roster: () => f.store.students('100'),
      now: () => Date.parse('2026-11-25T00:05:00+08:00'),
      readConfirmedFinal: async () => ({ report: snapshot, sentAt: Date.now() }),
      readSnapshot: async () => {
        throw Error('不应刷新');
      },
    });
    const report = await service.build({ period: 'yesterday', metric: 'app', format: 'image' });
    const column = report.matrix.columns[0]!;
    expect(column).toMatchObject({ thresholds: snapshot.thresholds });
    expect(report.matrix.cells['4001']?.[column.key]?.state).toBe('completed');
    const pages = await renderInsightMatrix(
      {
        ...config,
        pythonPath:
          process.env.ECHO_TEST_PYTHON ??
          'python',
        renderer: path.resolve('scripts/teaching-report/render.py'),
        reportDirectory: directory,
      },
      report.matrix,
      report.analysis,
    );
    expect(pages.pages.length).toBeGreaterThan(0);
    expect(fs.statSync(pages.pages[0]!).size).toBeGreaterThan(100);
  });
});
