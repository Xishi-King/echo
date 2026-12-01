import { PrismaClient } from '@prisma/client';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaPersonalRecall } from '../src/memory/personal-recall.js';
import { PrismaService } from '../src/database/prisma-service.js';

const directory = mkdtempSync(path.join(tmpdir(), 'echo-recall-'));
const fixture = path.join(directory, 'recall.sqlite');
new DatabaseSync(fixture).close();
const client = new PrismaClient({
  datasources: { db: { url: 'file:' + fixture.replace(/\\/gu, '/') } },
});
const groups = new Map([
  ['1', 'M1-9002'],
  ['2', 'M1-9001'],
]);
const recall = new PrismaPersonalRecall(client, groups);
const old = new Date('2026-06-21T13:12:00+08:00');
const current = new Date('2026-11-07T12:00:00+08:00');
const recent = new Date('2026-11-06T12:00:00+08:00');

beforeAll(async () => {
  for (const [table, columns] of [
    [
      'ConversationTurn',
      'userId TEXT, groupId TEXT, userText TEXT, assistantText TEXT, messageTime DATETIME',
    ],
    ['GroupMemoryEntry', 'userId TEXT, groupId TEXT, role TEXT, text TEXT, createdAt DATETIME'],
    ['StudentMemory', 'userId TEXT, groupId TEXT, kind TEXT, content TEXT, createdAt DATETIME'],
    [
      'MessageLog',
      'userId TEXT, groupId TEXT, originalText TEXT, transcriptText TEXT, messageTime DATETIME',
    ],
  ])
    await client.$executeRawUnsafe(`CREATE TABLE ${table} (${columns}, id TEXT PRIMARY KEY)`);
  await client.$executeRaw`INSERT INTO ConversationTurn VALUES ('10001','1','雨伞计划改到周六','收到，那周六再聊',${old},'turn1')`;
  await client.$executeRaw`INSERT INTO GroupMemoryEntry VALUES ('10001','1','student','雨伞计划改到周六',${old},'group1')`;
  await client.$executeRaw`INSERT INTO GroupMemoryEntry VALUES ('10001','2','student','这个班在聊植物',${recent},'group2')`;
  await client.$executeRaw`INSERT INTO GroupMemoryEntry VALUES ('10002','1','student','雨伞计划不是这个人的内容',${recent},'group3')`;
  await client.$executeRaw`INSERT INTO ConversationTurn VALUES ('10001',NULL,'这是我单独跟你说的事','知道了',${recent},'turn2')`;
  await client.$executeRaw`INSERT INTO GroupMemoryEntry VALUES ('10001','1','student','雨伞群口令是特殊口令',${recent},'group4')`;
  await client.$executeRaw`INSERT INTO MessageLog VALUES ('10001','1',NULL,'旧语音里说彩虹很漂亮',${old},'log1')`;
  await client.$executeRaw`INSERT INTO StudentMemory VALUES ('10001','2','preference','叫我小风',${recent},'note1')`;
  for (let i = 0; i < 32; i++) {
    await client.$executeRaw`INSERT INTO GroupMemoryEntry VALUES ('10001','2','student',${'最近讨论' + i},${recent},${'many' + i})`;
  }
  await client.$executeRaw`ALTER TABLE ConversationTurn ADD COLUMN chatKey TEXT`;
  await client.$executeRaw`ALTER TABLE ConversationTurn ADD COLUMN sourceType TEXT DEFAULT 'private_text'`;
  const fixtureDb = new DatabaseSync(fixture);
  try {
    const insert = fixtureDb.prepare('INSERT INTO ConversationTurn VALUES (?,NULL,?,?,?, ?, ?, ?)');
    for (let i = 0; i < 140; i++)
      insert.run(
        'test-user',
        '历史' + i,
        '好',
        old.valueOf(),
        'context-' + String(i).padStart(3, '0'),
        'private:test-user',
        'private_text',
      );
    insert.run(
      'test-user',
      '访问令牌: skip-me',
      '好',
      recent.valueOf(),
      'secret-test',
      'private:test-user',
      'private_text',
    );
    insert.run(
      'other-user',
      '不能跨到别人的聊天',
      '好',
      recent.valueOf(),
      'other-test',
      'private:other-user',
      'private_text',
    );
  } finally {
    fixtureDb.close();
  }
});
afterAll(async () => {
  await client.$disconnect();
  for (const suffix of ['', '-journal', '-wal', '-shm']) rmSync(fixture + suffix, { force: true });
  rmdirSync(directory);
});

describe('personal recall', () => {
  it('loads older scoped turns across database pages, skipping known secrets', async () => {
    const data = new PrismaService(60_000, undefined, client);
    const turns = await data.getContextTurns('private:test-user', current, 30_000);
    expect(turns).toHaveLength(140);
    expect(turns[0]?.userText).toBe('历史0');
    expect(turns.at(-1)?.userText).toBe('历史139');
    expect(turns.every((row) => row.userText.startsWith('历史'))).toBe(true);
    const tight = await data.getContextTurns('private:test-user', current, 70);
    expect(tight.map((row) => row.userText)).toEqual(['历史138', '历史139']);
  });
  it('finds old group evidence without a date cutoff, labels its group, and keeps the paired reply', async () => {
    const rows = (
      await recall.recall({ userId: '10001', text: '你还记得零二班的雨伞计划吗', before: current })
    ).map((text) => JSON.parse(text));
    expect(rows.filter((row) => row.text === '雨伞计划改到周六')).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source: 'M1-9002',
      at: '2026-06-21 13:12',
      echoReplyAtTheTime: '收到，那周六再聊',
    });
    expect(rows.every((row) => row.source === 'M1-9002')).toBe(true);
    expect(JSON.stringify(rows)).not.toMatch(/不是这个人|口令|单独跟你/);
  });

  it('connects different group sources and private history only for the same account', async () => {
    const rows = await recall.recall({ userId: '10001', text: '雨伞计划是什么', before: current });
    expect(rows.join(' ')).toContain('M1-9002');
    expect(rows.join(' ')).toContain('M1-9001');
    expect(rows.join(' ')).toContain('和 Echo 的私聊');
    expect(rows.join(' ')).not.toContain('不是这个人的内容');
  });

  it('a public group reply cannot retrieve another group or a private chat, and can recall old ASR text', async () => {
    const rows = await recall.recall({
      userId: '10001',
      groupId: '1',
      text: '语音里说彩虹的事',
      before: current,
    });
    const output = rows.join(' ');
    expect(output).toContain('旧语音里说彩虹很漂亮');
    expect(output).not.toMatch(/和 Echo 的私聊|M1-9001|叫我小风|不是这个人/);
  });
});
