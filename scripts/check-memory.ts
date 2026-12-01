import 'dotenv/config';

import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const limit = Number(process.env.MEMORY_CHECK_LIMIT ?? 10);

async function main(): Promise<void> {
  await prisma.$connect();
  const rows = await prisma.studentMemory.findMany({
    orderBy: { createdAt: 'desc' },
    take: Number.isFinite(limit) && limit > 0 ? limit : 10,
  });
  if (rows.length === 0) {
    console.log('学生记忆表目前是空的（还没有触发过记忆记录）。');
  } else {
    console.log(`最近 ${rows.length} 条学生记忆：`);
    for (const row of rows) {
      console.log(`[${row.createdAt.toISOString()}] ${row.chatKey} | ${row.kind} | ${row.content}`);
    }
  }
  await prisma.$disconnect();
}

main().catch((error: unknown) => {
  console.error('读取记忆失败：', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
