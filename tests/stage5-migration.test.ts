import { PrismaClient } from '@prisma/client';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PrismaService } from '../src/database/prisma-service.js';
import { DeliveryJournal } from '../src/runtime/delivery-journal.js';
import { DeliveryReconciler } from '../src/runtime/delivery-reconciler.js';

/**
 * 迁移与回滚在真实 SQLite 上验证，而不是只看 SQL 文本。
 * 起点 deliberately 是"旧库"：没有故障分类字段，和线上现在的结构一致。
 */

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'echo-migration-'));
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
    // 以 -- 开头的是注释行；一条语句里也可能夹着注释，去掉后再判断。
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

const stale = (id: string): Promise<void> =>
  service.start({
    messageId: id,
    userId: '10001',
    chatKey: 'private:10001',
    sourceType: 'private_text',
    messageTime: new Date(Date.now() - 30 * 60_000),
  });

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

describe('迁移：旧库 → 新库', () => {
  it('新代码连旧库：启动自检直接说清缺什么字段，而不是上线后才发现', async () => {
    expect(await columnsOf()).toEqual(OLD_COLUMNS);
    await expect(service.verifySchema()).rejects.toThrow(
      'MessageLog 缺少字段：failureKind、failureRetryable、failureNeedsHuman',
    );
  });

  it('执行升级 SQL 后自检通过，故障分类能真的写进记录', async () => {
    await runScript(upSql);

    await expect(service.verifySchema()).resolves.toBeUndefined();
    await stale('m-timeout');
    await service.fail('m-timeout', 'LLM_OR_PROCESSING_FAILURE', '模型超时', false, {
      kind: 'timeout',
      retryable: true,
      needsHuman: false,
    });
    await stale('m-auth');
    await service.fail('m-auth', 'ASR_FAILURE', '401 unauthorized', true, {
      kind: 'auth',
      retryable: false,
      needsHuman: true,
    });

    const rowOf = (id: string) => client.messageLog.findUnique({ where: { onebotMessageId: id } });
    expect(await rowOf('m-timeout')).toMatchObject({
      status: 'FAILED',
      failureKind: 'timeout',
      failureRetryable: true,
      failureNeedsHuman: false,
    });
    // 转人工记录照常写入，没有被新字段影响。
    expect(await rowOf('m-auth')).toMatchObject({
      status: 'FAILED',
      failureKind: 'auth',
      failureNeedsHuman: true,
      handedOff: true,
    });
    expect(await client.handoffRecord.count()).toBe(1);
  });

  it('真实数据库上的重启核对：已送达的补记，没发出去的标未送达', async () => {
    await stale('m-delivered');
    await stale('m-crashed');
    const journal = new DeliveryJournal({ dir: path.join(directory, 'journal') });
    journal.record({ messageId: 'm-delivered', outcome: 'sent', outboundMessageId: '5001' });

    const outcome = await new DeliveryReconciler({
      repository: service,
      journal,
      logger: { info: () => undefined, warn: () => undefined } as never,
    }).sweep(new Date());

    expect(outcome).toEqual({
      scanned: 2,
      repaired: 1,
      deliveryUnknown: 0,
      undelivered: 1,
      journalUnavailable: 0,
    });
    const delivered = await client.messageLog.findUnique({
      where: { onebotMessageId: 'm-delivered' },
    });
    const crashed = await client.messageLog.findUnique({ where: { onebotMessageId: 'm-crashed' } });
    expect(delivered).toMatchObject({
      status: 'COMPLETED',
      outboundMessageId: '5001',
      errorType: 'RECORD_REPAIRED',
    });
    expect(crashed).toMatchObject({
      status: 'FAILED',
      errorType: 'STALE_PROCESSING',
      failureNeedsHuman: true,
    });
    // 补记之后没有残留的处理中记录。
    expect(await service.listUnsettled(new Date(), 50)).toHaveLength(0);
  });
});

describe('回滚：新库 → 旧库', () => {
  it('执行回滚 SQL 后表结构回到升级前，消息记录仍在', async () => {
    await runScript(downSql);

    expect(await columnsOf()).toEqual(OLD_COLUMNS);
    const remaining = await client.messageLog.count();
    expect(remaining).toBe(4);
    // 回滚后新代码应当被自检拦住，提示重新升级。
    await expect(service.verifySchema()).rejects.toThrow('MessageLog 缺少字段');
  });
});
