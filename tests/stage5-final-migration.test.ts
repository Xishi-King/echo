import { PrismaClient } from '@prisma/client';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PrismaService } from '../src/database/prisma-service.js';
import { CapturingMessageSender } from '../src/onebot/message-sender.js';
import { DeliveryJournal } from '../src/runtime/delivery-journal.js';
import { DeliveryReconciler } from '../src/runtime/delivery-reconciler.js';
import { DeliveryLedger, DeliverySuppressedError } from '../src/services/delivery-ledger.js';
import { ReplyService } from '../src/services/reply-service.js';

/**
 * 最终一轮：在真实 SQLite 上验证"迁移前后、重启前后、回滚再升级"的状态一致性。
 *
 * 只看 SQL 文本不够——这里每条都真的把库升上去、降回来、再升回去，然后查数据。
 */

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'echo-final-migration-'));
const fixture = path.join(directory, 'milestone.sqlite');
new DatabaseSync(fixture).close();

const client = new PrismaClient({
  datasources: { db: { url: 'file:' + fixture.replace(/\\/gu, '/') } },
});
const service = new PrismaService(60_000, undefined, client);
const sqlDir = path.join(process.cwd(), 'prisma', 'sql');
const upSql = fs.readFileSync(
  path.join(sqlDir, '2026-11-26-failure-classification.up.sql'),
  'utf8',
);
const downSql = fs.readFileSync(
  path.join(sqlDir, '2026-11-26-failure-classification.down.sql'),
  'utf8',
);
const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

const ADDED_COLUMNS = ['failureKind', 'failureRetryable', 'failureNeedsHuman'];
const OLD_COLUMNS = [
  'id',
  'onebotMessageId',
  'userId',
  'groupId',
  'chatKey',
  'sourceType',
  'originalText',
  'transcriptText',
  'replyText',
  'knowledgeChunkIds',
  'outboundMessageId',
  'messageTime',
  'status',
  'errorType',
  'errorMessage',
  'handedOff',
  'handoffReason',
  'createdAt',
  'updatedAt',
];

const runScript = async (sql: string): Promise<void> => {
  for (const statement of sql.split(';').map((item) => item.trim())) {
    const body = statement
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .trim();
    if (body) await client.$executeRawUnsafe(body);
  }
};

const columnsOf = async (): Promise<string[]> => {
  const rows = await client.$queryRaw<Array<{ name: string }>>`PRAGMA table_info('MessageLog')`;
  return rows.map((row) => row.name);
};

const start = (id: string, ageMs = 30 * 60_000): Promise<void> =>
  service.start({
    messageId: id,
    userId: '10001',
    chatKey: 'private:10001',
    sourceType: 'private_text',
    messageTime: new Date(Date.now() - ageMs),
  });

const rowOf = (id: string) =>
  client.messageLog.findUnique({
    where: { onebotMessageId: id },
    include: { handoff: true },
  });

const HANDOFF_COMPLETION = {
  replyText: '已帮你转给助教',
  knowledgeChunkIds: ['chunk-1'],
  outboundMessageId: '9001',
  handedOff: true,
  handoffReason: 'explicit_request',
  status: 'HANDOFF' as const,
};

let journalCounter = 0;
const freshJournalDir = (): string => path.join(directory, `journal-${(journalCounter += 1)}`);

beforeAll(async () => {
  await client.$connect();
  await client.$executeRawUnsafe(
    `CREATE TABLE "User" (qqId TEXT PRIMARY KEY, firstSeenAt DATETIME NOT NULL, lastSeenAt DATETIME NOT NULL)`,
  );
  await client.$executeRawUnsafe(
    `CREATE TABLE "Group" (qqId TEXT PRIMARY KEY, firstSeenAt DATETIME NOT NULL, lastSeenAt DATETIME NOT NULL)`,
  );
  await client.$executeRawUnsafe(`CREATE TABLE MessageLog (
    id TEXT PRIMARY KEY,
    onebotMessageId TEXT NOT NULL UNIQUE,
    userId TEXT NOT NULL,
    groupId TEXT,
    chatKey TEXT NOT NULL,
    sourceType TEXT NOT NULL,
    originalText TEXT,
    transcriptText TEXT,
    replyText TEXT,
    knowledgeChunkIds TEXT,
    outboundMessageId TEXT,
    messageTime DATETIME NOT NULL,
    status TEXT NOT NULL,
    errorType TEXT,
    errorMessage TEXT,
    handedOff BOOLEAN NOT NULL DEFAULT false,
    handoffReason TEXT,
    createdAt DATETIME NOT NULL,
    updatedAt DATETIME NOT NULL
  )`);
  await client.$executeRawUnsafe(
    `CREATE TABLE ProcessedMessage (messageId TEXT PRIMARY KEY, expiresAt DATETIME NOT NULL, createdAt DATETIME NOT NULL)`,
  );
  await client.$executeRawUnsafe(`CREATE TABLE HandoffRecord (
    id TEXT PRIMARY KEY,
    messageLogId TEXT NOT NULL UNIQUE,
    userId TEXT NOT NULL,
    groupId TEXT,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING',
    createdAt DATETIME NOT NULL,
    resolvedAt DATETIME
  )`);
});

afterAll(async () => {
  await client.$disconnect();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('升级', () => {
  it('执行升级 SQL：只多三个可空列，原有列一个不动', async () => {
    expect(await columnsOf()).toEqual(OLD_COLUMNS);
    await runScript(upSql);

    const columns = await columnsOf();
    expect(columns.slice(0, OLD_COLUMNS.length)).toEqual(OLD_COLUMNS);
    expect(columns.slice(OLD_COLUMNS.length)).toEqual(ADDED_COLUMNS);
    await expect(service.verifySchema()).resolves.toBeUndefined();
  });
});

describe('重启前后：结果无法核实的证据不能丢', () => {
  it('打过"台账没记上"的标记后，重新处理同一条消息，标记还在', async () => {
    await start('f-flag');
    await service.flagJournalUnavailable('f-flag');
    expect(await service.getDeliveryVerdict('f-flag')).toBe('unverifiable');

    await start('f-flag');

    expect(await rowOf('f-flag')).toMatchObject({
      status: 'PROCESSING',
      failureKind: 'journal_unavailable',
      failureRetryable: false,
      failureNeedsHuman: true,
    });
    expect(await service.getDeliveryVerdict('f-flag')).toBe('unverifiable');
    // 用完把自己的记录落定，不留给后面的核对当"卡住的旧消息"。
    await service.fail('f-flag', 'JOURNAL_UNAVAILABLE', '待核实', false, {
      kind: 'delivery_uncertain',
      retryable: false,
      needsHuman: true,
    });
  });

  it('普通失败不受影响：重新处理时照旧清空', async () => {
    await start('f-timeout');
    await service.fail('f-timeout', 'LLM_TIMEOUT', '模型超时', false, {
      kind: 'timeout',
      retryable: true,
      needsHuman: false,
    });
    expect(await service.getDeliveryVerdict('f-timeout')).toBeUndefined();

    await start('f-timeout');

    expect(await rowOf('f-timeout')).toMatchObject({
      status: 'PROCESSING',
      errorType: null,
      failureKind: null,
    });
    // 用完把自己的记录落定，不留给后面的核对当"卡住的旧消息"。
    await service.fail('f-timeout', 'LLM_TIMEOUT', '模型超时', false, {
      kind: 'timeout',
      retryable: true,
      needsHuman: false,
    });
  });

  it('完整重启链路：台账写不进 → 核对判待核实 → 新进程里重投，不发', async () => {
    await start('f-redeliver');
    await service.flagJournalUnavailable('f-redeliver');

    // 新进程启动时的核对：台账是好的，但里面没有这条记录，数据库里有标记。
    const outcome = await new DeliveryReconciler({
      repository: service,
      journal: new DeliveryJournal({ dir: freshJournalDir() }),
      logger: silentLogger as never,
    }).sweep(new Date());
    expect(outcome).toEqual({
      scanned: 1,
      repaired: 0,
      deliveryUnknown: 1,
      undelivered: 0,
      journalUnavailable: 1,
    });
    expect(await rowOf('f-redeliver')).toMatchObject({
      status: 'FAILED',
      errorType: 'JOURNAL_UNAVAILABLE',
      failureKind: 'delivery_uncertain',
      failureRetryable: false,
      failureNeedsHuman: true,
    });

    // 网关重投：消息入口先把记录重置成"处理中"，然后才走到发送前查账。
    await start('f-redeliver');
    const sender = new CapturingMessageSender();
    const reply = new ReplyService(
      sender,
      undefined,
      undefined,
      new DeliveryLedger(new DeliveryJournal({ dir: freshJournalDir() }), {
        findPreviousVerdict: (messageId) => service.getDeliveryVerdict(messageId),
      }),
    );

    await expect(
      reply.reply({ text: '你好', userId: '10001', messageId: 'f-redeliver' }),
    ).rejects.toBeInstanceOf(DeliverySuppressedError);
    expect(sender.sent).toHaveLength(0);

    // 正式流程在拒发之后会做的收尾：把记录如实落定成"结果未知、需人工核实"。
    await service.fail('f-redeliver', 'DELIVERY_UNKNOWN', '上一次发送结果未知，已阻止重发', false, {
      kind: 'delivery_uncertain',
      retryable: false,
      needsHuman: true,
    });
    expect(await rowOf('f-redeliver')).toMatchObject({
      status: 'FAILED',
      errorType: 'DELIVERY_UNKNOWN',
      failureKind: 'delivery_uncertain',
    });
  });
});

describe('补记与转人工记录', () => {
  it('补记转人工的回复：消息记录和转人工记录一起写上，状态是"转人工"', async () => {
    await start('f-repair');

    await service.complete('f-repair', { ...HANDOFF_COMPLETION, repaired: true });

    const row = await rowOf('f-repair');
    expect(row).toMatchObject({
      status: 'HANDOFF',
      handedOff: true,
      handoffReason: 'explicit_request',
      replyText: '已帮你转给助教',
      knowledgeChunkIds: JSON.stringify(['chunk-1']),
      outboundMessageId: '9001',
      errorType: 'RECORD_REPAIRED',
      failureKind: null,
    });
    expect(row?.handoff).toMatchObject({ reason: 'explicit_request' });
  });

  it('转人工记录写不进去时整笔撤销：消息仍停在处理中，不会出现"完成了却没有转人工记录"', async () => {
    await start('f-atomic');
    // 让"写转人工记录"这一步真的失败（比如磁盘满），其余照常。
    const broken = client.$extends({
      name: 'breakHandoffWrite',
      query: {
        handoffRecord: {
          async upsert() {
            throw new Error('disk full');
          },
        },
      },
    }) as unknown as PrismaClient;
    const fragile = new PrismaService(60_000, undefined, broken);

    await expect(fragile.complete('f-atomic', HANDOFF_COMPLETION)).rejects.toThrow('disk full');
    await expect(
      fragile.fail('f-atomic', 'ASR_FAILURE', '401', true, {
        kind: 'auth',
        retryable: false,
        needsHuman: true,
      }),
    ).rejects.toThrow('disk full');

    const row = await rowOf('f-atomic');
    expect(row).toMatchObject({ status: 'PROCESSING', handedOff: false });
    expect(row?.handoff).toBeNull();

    // 数据库恢复后，同一条消息照常能写完整。
    await service.complete('f-atomic', HANDOFF_COMPLETION);
    expect((await rowOf('f-atomic'))?.handoff).toMatchObject({ reason: 'explicit_request' });
  });

  it('转人工的失败记录同样整笔撤销，不会留下半截', async () => {
    await start('f-atomic-fail');
    const broken = client.$extends({
      name: 'breakHandoffWriteAgain',
      query: {
        handoffRecord: {
          async upsert() {
            throw new Error('disk full');
          },
        },
      },
    }) as unknown as PrismaClient;
    const fragile = new PrismaService(60_000, undefined, broken);

    await expect(
      fragile.fail('f-atomic-fail', 'ASR_FAILURE', '401', true, {
        kind: 'auth',
        retryable: false,
        needsHuman: true,
      }),
    ).rejects.toThrow('disk full');

    expect(await rowOf('f-atomic-fail')).toMatchObject({
      status: 'PROCESSING',
      errorType: null,
      handedOff: false,
    });
    expect((await rowOf('f-atomic-fail'))?.handoff).toBeNull();
    await service.fail('f-atomic-fail', 'ASR_FAILURE', '401', true, {
      kind: 'auth',
      retryable: false,
      needsHuman: true,
    });
  });
});

describe('回滚与再升级', () => {
  it('回滚后表结构回到升级前，消息记录一条不少', async () => {
    const before = await client.messageLog.count();
    expect(before).toBeGreaterThan(0);

    await runScript(downSql);

    expect(await columnsOf()).toEqual(OLD_COLUMNS);
    expect(await client.messageLog.count()).toBe(before);
    // 旧版本代码读回滚后的库：状态、回复、转人工原因都在，一条没丢。
    // （这里用原生查询模拟旧代码——新代码会去读那三个已经不存在的列。）
    const [kept] = await client.$queryRaw<
      Array<{ status: string; replyText: string | null; handoffReason: string | null }>
    >`SELECT status, "replyText", "handoffReason" FROM MessageLog WHERE onebotMessageId = 'f-repair'`;
    expect(kept).toMatchObject({
      status: 'HANDOFF',
      replyText: '已帮你转给助教',
      handoffReason: 'explicit_request',
    });
    // 新版本代码连回滚后的库：启动自检拦住，不会带着缺字段的库去发消息。
    await expect(service.verifySchema()).rejects.toThrow(
      'MessageLog 缺少字段：failureKind、failureRetryable、failureNeedsHuman',
    );
  });

  it('再升级：结构回来、数据还在；只剩错误码的"待核实"记录仍能被认出来', async () => {
    await runScript(upSql);

    expect(await columnsOf()).toEqual([...OLD_COLUMNS, ...ADDED_COLUMNS]);
    await expect(service.verifySchema()).resolves.toBeUndefined();
    expect(await client.handoffRecord.count()).toBeGreaterThan(0);

    // 回滚抹掉了分类标记，但错误码留着：发送前查账仍然认得出这条不能重发。
    const redelivered = await client.messageLog.findUnique({
      where: { onebotMessageId: 'f-redeliver' },
    });
    expect(redelivered).toMatchObject({
      status: 'FAILED',
      errorType: 'DELIVERY_UNKNOWN',
      failureKind: null,
    });
    expect(await service.getDeliveryVerdict('f-redeliver')).toBe('unverifiable');
    // 普通已送达记录保留真实回执；即使台账滚动清理也不能重发。
    expect(await service.getDeliveryVerdict('f-repair')).toEqual({ outboundMessageId: '9001' });
    const claim = await new DeliveryLedger(new DeliveryJournal(freshJournalDir()), {
      findPreviousVerdict: (id) => service.getDeliveryVerdict(id),
    }).claim('f-repair');
    claim.release();
    expect(claim.decision).toEqual({ kind: 'reuse', outboundMessageId: '9001' });
  });
});
