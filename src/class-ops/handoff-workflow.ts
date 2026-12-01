import type { PrismaClient } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import type { ClassOpsStore, OpsEvent } from './store.js';

const WAIT_MS = 60 * 60 * 1000;

export class ClassHandoffWorkflow {
  private readonly enabledAt: Date;
  private readonly privateEnabledAt: Date;
  public constructor(private readonly options: {
    prisma: PrismaClient;
    store: ClassOpsStore;
    logger: FastifyBaseLogger;
    send: (qqId: string, text: string) => Promise<string | undefined>;
    now?: () => number;
  }) {
    const { store } = options;
    store.claimOperationalState('handoff-notifications-start', new Date(this.now()).toISOString());
    this.enabledAt = new Date(store.getOperationalState('handoff-notifications-start')!);
    store.claimOperationalState('private-handoff-notifications-start', new Date(this.now()).toISOString());
    this.privateEnabledAt = new Date(store.getOperationalState('private-handoff-notifications-start')!);
  }
  private now(): number { return this.options.now?.() ?? Date.now(); }

  public async observe(event: OpsEvent): Promise<void> {
    const { store, prisma } = this.options;
    if (!event.replyId || !/^(?:这个问题[，,\s]*)?(?:已处理|已解决|已答复|已回复)(?:好了|完毕)?(?:[，,。！!\s]*(?:谢谢|辛苦了))?[。！!\s]*$/u.test(event.text.trim())) return;
    const group = store.config.groups.find(g => g.id === event.groupId);
    if (!group || (store.config.ownerQq !== event.userId && !group.staff.some(s => s.qqId === event.userId))) return;
    const resolutionTime = new Date(event.sentAt);
    if (resolutionTime < this.enabledAt) return;
    const resolved = await prisma.handoffRecord.findFirst({
      where: { groupId: group.id, status: { in: ['PENDING', 'CLAIMED'] },
        messageLog: { groupId: group.id, onebotMessageId: event.replyId, messageTime: { lte: resolutionTime } } },
      select: { id: true },
    });
    if (!resolved) return;
    if ((await prisma.handoffRecord.updateMany({
      where: { id: resolved.id, groupId: group.id, status: { in: ['PENDING','CLAIMED'] } },
      data: { status: 'RESOLVED', resolvedAt: resolutionTime },
    })).count)
      store.setOperationalState('handoff-resolved:' + resolved.id, JSON.stringify({ groupId: group.id, messageId: event.messageId, at: event.sentAt }));
  }

  public async check(): Promise<void> {
    const { store, prisma, send, logger } = this.options;
    const now = this.now();
    const groups = store.config.groups.filter(g => !g.statisticsOnly && !store.automationPaused(g.id));
    const records = groups.length ? await prisma.handoffRecord.findMany({
      where: { groupId: { in: groups.map(g => g.id) }, status: { in: ['PENDING','CLAIMED'] },
        createdAt: { gte: new Date(Math.max(this.enabledAt.getTime(), now - 86400000)), lte: new Date(now - WAIT_MS) } },
      select: { id: true, groupId: true, userId: true }, orderBy: { createdAt: 'asc' }, take: 200,
    }) : [];
    const stillOpen = async (id: string) => Boolean(await prisma.handoffRecord.findFirst({
      where: { id, status: { in: ['PENDING','CLAIMED'] } }, select: { id: true },
    }));
    const dispatch = async (key: string, qqId: string, text: string) => {
      if (!store.claimOperationalState(key, 'sending')) return;
      try {
        const id = await send(qqId, text);
        store.setOperationalState(key, id ? 'sent:' + id : 'uncertain');
      } catch {
        store.setOperationalState(key, 'uncertain');
        logger.warn('转人工提醒发送结果未确认，未自动重发');
      }
    };
    const privateCutoff = this.privateEnabledAt.getTime();
    if (privateCutoff <= now - WAIT_MS) {
      const overdue = await prisma.handoffRecord.findMany({
        where: { groupId: null, status: { in: ['PENDING','CLAIMED'] },
          createdAt: { gte: new Date(privateCutoff), lte: new Date(now - WAIT_MS) } },
        select: { id: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      let handled = 0;
      for (const item of overdue) {
        const key = 'handoff-reminder:private-owner:' + item.id;
        if (store.getOperationalState(key)) continue;
        const open = await prisma.handoffRecord.findFirst({
          where: { id: item.id, groupId: null, status: { in: ['PENDING','CLAIMED'] } },
          select: { id: true },
        });
        if (!open) continue;
        await dispatch(key, store.config.ownerQq, `有一条私聊转人工待办超过 1 小时尚未结案（编号 ${item.id}）。请在本机班级运营看板的「私聊待办」里跟进。`);
        if (++handled >= 5) break;
      }
    }
    let handled = 0;
    for (const item of records) {
      const group = groups.find(g => g.id === item.groupId)!;
      if (store.automationPaused(group.id) || !(await stillOpen(item.id))) continue;
      const manager = group.managerQq ?? store.config.ownerQq;
      const ownerKey = 'handoff-reminder:staff:' + item.id;
      const studentKey = 'handoff-reminder:student:' + item.id;
      if (store.getOperationalState(ownerKey) && store.getOperationalState(studentKey)) continue;
      await dispatch(ownerKey, manager, `${group.classCode} 有一条转人工待办超过 1 小时还没结案，麻烦在班级运营看板跟进。`);
      if (!store.automationPaused(group.id) && await stillOpen(item.id)) {
        if (item.userId !== manager && store.students(group.id).some(s => s.active && s.qqId === item.userId))
          await dispatch(studentKey, item.userId, '你刚才转给助教的问题还在等处理。我这边还没有收到结案结果。');
        else store.claimOperationalState(studentKey, 'not-applicable');
      }
      if (++handled >= 5) break;
    }
  }
}
