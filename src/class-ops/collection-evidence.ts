import { z } from 'zod';

const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/u)
  .refine((value) => {
    const day = new Date(value + 'T00:00:00Z');
    return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value;
  }, '日期不存在');
export const collectionSearchSchema = z
  .object({
    groupId: z.string().min(1).max(80),
    query: z
      .string()
      .trim()
      .max(200)
      .optional()
      .describe('用户要求在原文正文中检索的关键词；不添加未要求的其它过滤条件'),
    student: z.string().trim().max(80).optional(),
    qqId: z.string().regex(/^\d+$/u).max(80).optional(),
    taskId: z.string().max(200).optional(),
    from: date.optional(),
    to: date.optional(),
    reason: z
      .string()
      .trim()
      .max(200)
      .optional()
      .describe(
        '仅用户明确要按后台错误/待核对原因过滤时填写；这是数据库过滤条件，不是你的推理理由，不得填写整句用户请求；普通原文检索必须省略',
      ),
    messageId: z.string().min(1).max(128).optional(),
    state: z.enum(['all', 'unresolved', 'pending', 'failed', 'review', 'processed']).default('all'),
    nearTask: z.enum(['0', '1']).default('0'),
    offset: z.coerce.number().int().min(0).max(1000000).default(0),
    limit: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict()
  .refine(
    (value) => !value.from || !value.to || value.from <= value.to,
    '开始日期不能晚于结束日期',
  );
export type CollectionSearch = z.input<typeof collectionSearchSchema>;
export interface CollectionEvidenceRow {
  seq: number;
  groupId: string;
  messageId: string;
  userId: string;
  text: string;
  state: string;
  sentAt: string;
  error: string | null;
  attempts: number;
  name: string | null;
  decisionTaskId: string | null;
  decisionStatus: string | null;
  decisionReason: string | null;
  processedAt: string | null;
}

export function isTransientCollectionError(reason: string): boolean {
  return (
    !/401|403|凭据|认证|登录|身份|名单|花名册|不唯一|格式|schema|参数|任务|主题|证据/iu.test(
      reason,
    ) &&
    /timeout|timed out|超时|ECONN|ENOTFOUND|EAI_AGAIN|429|502|503|504|暂时不可用|模型.*失败|服务.*熔断|temporar.*(?:fail|unavailable)|model.*fail/iu.test(
      reason,
    )
  );
}
