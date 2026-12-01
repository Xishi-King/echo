import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { shanghaiDay, type ClassOpsConfig } from './config.js';
import type { TeachingStore } from './teaching-store.js';

const dayMs = 86_400_000;
const zone = '+08:00';
const windowMs = 10 * 60_000;
const campaign = 'english-growth-101';
export const dailyShareDispatchPath = './data/daily-share-dispatch.db';

const id = z.string().regex(/^\d{5,14}$/u);
const configSchema = z.object({
  startDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
  groups: z.array(z.object({ classCode: z.string(), id })).length(4),
  previewGroup: z.object({ id, name: z.literal('机器人测试') }),
});
const issueSchema = z
  .array(
    z.object({
      heading: z.string().min(1),
      paragraphs: z.array(z.string()).min(1),
    }),
  )
  .length(101);
type Issue = z.infer<typeof issueSchema>[number];
export type DailySharePlan = z.infer<typeof configSchema> & { issues: Issue[] };

export function readDailySharePlan(
  classOps: ClassOpsConfig,
  configPath = './data/daily-share-config.json',
  issuePath = './data/daily-share-issues.json',
): DailySharePlan | undefined {
  if (!existsSync(configPath)) return undefined;
  const config = configSchema.parse(JSON.parse(readFileSync(configPath, 'utf8')));
  const issues = issueSchema.parse(JSON.parse(readFileSync(issuePath, 'utf8')));
  const start = Date.parse(config.startDay + 'T00:00:00' + zone);
  if (
    !Number.isFinite(start) ||
    shanghaiDay(new Date(start)) !== config.startDay ||
    new Set(config.groups.map((group) => group.id)).size !== 4 ||
    new Set(config.groups.map((group) => group.classCode)).size !== 4 ||
    classOps.groups.some((group) => group.id === config.previewGroup.id) ||
    !classOps.outboundGroupNotificationsEnabled ||
    config.groups.some(
      (group) =>
        !classOps.groups.some(
          (actual) =>
            actual.id === group.id &&
            actual.classCode === group.classCode &&
            !actual.statisticsOnly,
        ),
    ) ||
    issues.some(
      (issue, i) =>
        !issue.heading.startsWith(`第${i + 1}篇｜`) ||
        !issue.paragraphs.some((p) => p.trim()) ||
        formatDailyShare(config.startDay, i, issue).length > 1500,
    )
  )
    throw new Error('晨间分享的日期、班级或手册篇目校验失败');
  return { ...config, issues };
}

export function formatDailyShare(day: string, index: number, issue: Issue): string {
  const [, month, date] = day.split('-');
  return `${Number(month)}月${Number(date)}日｜第${index + 1}份分享交付报告\n\n${issue.heading}\n\n${issue.paragraphs.join('\n')}`;
}

export function dailyShareOccurrence(plan: DailySharePlan, now: Date) {
  const day = shanghaiDay(now);
  const due = Date.parse(day + 'T08:00:00' + zone);
  const index = (due - Date.parse(plan.startDay + 'T08:00:00' + zone)) / dayMs;
  const issue = plan.issues[index];
  if (!issue || now.getTime() < due || now.getTime() >= due + windowMs) return;
  return { day, due, index, text: formatDailyShare(day, index, issue) };
}

export async function dispatchDailyShare(
  store: Pick<TeachingStore, 'claim' | 'finish'>,
  kind: 'preview' | 'scheduled',
  groupId: string,
  day: string,
  index: number,
  body: string,
  send: (groupId: string, body: string) => Promise<string | undefined>,
): Promise<{ status: 'sent' | 'uncertain' | 'already-claimed'; messageId?: string }> {
  const key = `${campaign}:${kind}:${day}:${groupId}`;
  if (!store.claim(key, campaign, `第${index + 1}篇 ${kind} ${groupId}`))
    return { status: 'already-claimed' };
  try {
    const messageId = await send(groupId, body);
    if (!messageId) throw new Error('No confirmed QQ message ID');
    store.finish(key, 'sent', messageId);
    return { status: 'sent', messageId };
  } catch {
    // The gateway may have sent the message before a timeout. Do not blindly retry.
    store.finish(key, 'uncertain');
    return { status: 'uncertain' };
  }
}

export class DailyShareSchedule {
  private timer?: ReturnType<typeof setInterval>;
  private current?: Promise<void>;
  private closed = false;
  public constructor(
    private readonly plan: DailySharePlan,
    private readonly options: {
      store: TeachingStore;
      online: () => Promise<boolean>;
      allowed: (groupId: string) => boolean;
      send: (groupId: string, body: string) => Promise<string | undefined>;
      result: (value: {
        day: string;
        issue: number;
        groupId: string;
        status: string;
        messageId?: string;
      }) => void;
      onError: () => void;
      now?: () => Date;
      startTimer?: boolean;
    },
  ) {
    if (options.startTimer !== false) {
      this.timer = setInterval(() => {
        void this.tick().catch(() => this.options.onError());
      }, 15_000);
      this.timer.unref();
      void this.tick().catch(() => this.options.onError());
    }
  }
  public tick(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.current) return this.current;
    this.current = this.run()
      .catch(() => this.options.onError())
      .finally(() => {
        this.current = undefined;
      });
    return this.current;
  }
  private async run(): Promise<void> {
    const now = () => this.options.now?.() ?? new Date();
    const occurrence = dailyShareOccurrence(this.plan, now());
    if (!occurrence) return;
    const { day, index, text, due } = occurrence;
    const groups = this.plan.groups.filter(
      ({ id }) =>
        this.options.allowed(id) && !this.options.store.has(`${campaign}:scheduled:${day}:${id}`),
    );
    if (!groups.length || !(await this.options.online())) return;
    for (const group of groups) {
      if (this.closed || now().getTime() >= due + windowMs) return;
      if (!this.options.allowed(group.id)) continue;
      const result = await dispatchDailyShare(
        this.options.store,
        'scheduled',
        group.id,
        day,
        index,
        text,
        this.options.send,
      );
      if (result.status !== 'already-claimed')
        this.options.result({ day, issue: index + 1, groupId: group.id, ...result });
    }
  }
  public async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    await this.current;
    this.options.store.close();
  }
}
