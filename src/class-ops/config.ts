import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';

const id = z.string().regex(/^\d+$/u);
export const classOpsConfigSchema = z
  .object({
    enabled: z.boolean(),
    ownerQq: id,
    groups: z.array(
      z.object({
        id,
        name: z.string(),
        classCode: z.string(),
        managerQq: id.optional(),
        coManagerQqs: z.array(id).optional(),
        statisticsOnly: z.boolean().optional(),
        classSchedule: z.string().max(300).optional(),
        teacherNotes: z.array(z.string().max(160)).max(4).optional(),
        approvedRosterNames: z.array(z.string().trim().min(1).max(80)).max(500).optional(),
        staff: z.array(z.object({ qqId: id, name: z.string(), role: z.string() })),
        roster: z.array(
          z.object({
            name: z.string().trim().min(1),
            qqId: id,
            displayName: z.string().optional(),
            active: z.boolean().default(true),
          }),
        ),
      }),
    ),
    integrations: z.object({
      appPractice: z.object({
        enabled: z.literal(false),
        times: z.array(z.string()),
        timezone: z.string(),
        reason: z.string(),
      }),
      assessmentReminders: z.object({
        enabled: z.literal(false),
        leadMinutes: z.number(),
        reason: z.string(),
      }),
    }),
    outboundGroupNotificationsEnabled: z.boolean().default(false),
  })
  .superRefine((c, ctx) => {
    if (
      new Set(c.groups.map((g) => g.id)).size !== c.groups.length ||
      new Set(c.groups.map((g) => g.classCode.toUpperCase())).size !== c.groups.length
    )
      ctx.addIssue({ code: 'custom', message: '群号或班级编号重复' });
    for (const g of c.groups) {
      if (new Set(g.roster.map((s) => s.qqId)).size !== g.roster.length)
        ctx.addIssue({ code: 'custom', message: '同班QQ绑定重复' });
      if (g.staff.some((s) => g.roster.some((r) => r.qqId === s.qqId)))
        ctx.addIssue({ code: 'custom', message: '老师不能同时计入学生名单' });
      const managers = [g.managerQq, ...(g.coManagerQqs ?? [])].filter((qq) => qq !== undefined);
      if (new Set(managers).size !== managers.length || (g.coManagerQqs?.length && !g.managerQq))
        ctx.addIssue({ code: 'custom', message: '班级管理员配置重复或缺少主联系人' });
      if (managers.some((qq) => !g.staff.some((s) => s.qqId === qq)))
        ctx.addIssue({ code: 'custom', message: '班级管理员必须是本班已核实的工作人员' });
    }
  });
export type ClassOpsConfig = z.infer<typeof classOpsConfigSchema>;
type ClassGroup = ClassOpsConfig['groups'][number];
export function classManagerIds(group: ClassGroup): string[] {
  return group.managerQq ? [group.managerQq, ...(group.coManagerQqs ?? [])] : [];
}
export function isClassManager(group: ClassGroup, userId: string): boolean {
  return classManagerIds(group).includes(userId);
}
/** Business collaboration only; this does not grant credentials or system administration. */
export function isTeachingStaff(config: ClassOpsConfig, userId: string): boolean {
  return (
    userId === config.ownerQq || config.groups.some((g) => g.staff.some((s) => s.qqId === userId))
  );
}
export function canManageClass(config: ClassOpsConfig, userId: string, groupId: string): boolean {
  return isTeachingStaff(config, userId) && config.groups.some((g) => g.id === groupId);
}
export function readClassOpsConfig(file: string): ClassOpsConfig | undefined {
  if (!existsSync(file)) return undefined;
  const config = classOpsConfigSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  return config.enabled ? config : undefined;
}
export function shanghaiDay(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}
