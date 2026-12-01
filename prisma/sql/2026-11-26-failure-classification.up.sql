-- 第五阶段收尾：MessageLog 增加故障分类字段。
-- 全部是可空列，不改动已有数据，旧版本代码读写不受影响。
--
-- 首选做法（项目一直在用的方式）：
--   npm run db:push
-- 这个文件是给不方便跑 prisma 的环境手工执行的等价 SQL。

ALTER TABLE "MessageLog" ADD COLUMN "failureKind" TEXT;
ALTER TABLE "MessageLog" ADD COLUMN "failureRetryable" BOOLEAN;
ALTER TABLE "MessageLog" ADD COLUMN "failureNeedsHuman" BOOLEAN;
