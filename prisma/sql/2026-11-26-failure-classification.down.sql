-- 回滚：去掉故障分类字段。
-- 注意：回滚会丢掉已经写入的分类信息（消息记录本身、状态、错误原因都保留）。
-- 回滚前请先备份 milestone.db。
-- 需要 SQLite 3.35.0 及以上（Prisma 自带的版本满足）。

ALTER TABLE "MessageLog" DROP COLUMN "failureKind";
ALTER TABLE "MessageLog" DROP COLUMN "failureRetryable";
ALTER TABLE "MessageLog" DROP COLUMN "failureNeedsHuman";
