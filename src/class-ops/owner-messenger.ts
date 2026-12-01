import { createHash } from 'node:crypto';
import { exemptNames, withoutExempt, isExempt } from './exemptions.js';
import { filterRoster } from './visibility.js';
import type { OneBotMessageSegment } from '../onebot/types.js';
import type { AdminIntent } from './model.js';
import type { ClassOpsStore, OpsStudent, ScheduledNotice } from './store.js';
import { OneBotDeliveryRejected } from '../onebot/http-client.js';
import { canManageClass } from './config.js';

export function resolveOpsStudents(
  names: string[],
  roster: OpsStudent[],
): OpsStudent[] | undefined {
  const normalize = (s: string) =>
    s
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]/gu, '');
  const selected: OpsStudent[] = [];
  for (const name of names) {
    const key = normalize(name);
    if (!key) return undefined;
    const exact = roster.filter((s) => normalize(s.name) === key);
    const matches = exact.length
      ? exact
      : roster.filter(
          (s) => normalize(s.displayName) === key || normalize(s.displayName).includes(key),
        );
    if (matches.length !== 1) return undefined;
    if (!selected.some((s) => s.qqId === matches[0]!.qqId)) selected.push(matches[0]!);
  }
  return selected;
}

export function isNoticeConfirmation(text: string): boolean {
  return /^(?:确认(?:发送|发)?|可以发(?:送)?|发吧|就这样(?:发)?)\s*[。！!]*$/u.test(text.trim());
}

interface NoticeDraft {
  id: string;
  groupId: string;
  taskId?: string;
  audience: string;
  ids: string[];
  names: string[];
  text: string;
  until: number;
  channel: 'group' | 'private';
  dueAt?: number;
  practiceReminder?: boolean;
}

export class OwnerGroupMessenger {
  private pending?: NoticeDraft;
  public constructor(
    private readonly store: ClassOpsStore,
    private readonly send?: (groupId: string, segments: OneBotMessageSegment[]) => Promise<string>,
    private readonly actor = store.config.ownerQq,
    private readonly sendPrivate?: (studentId: string, text: string) => Promise<string>,
    private readonly teamAccess = false,
  ) {}
  private allowed(groupId: string): boolean {
    return (
      this.store.canSendGroup(groupId) &&
      (this.teamAccess || canManageClass(this.store.config, this.actor, groupId))
    );
  }
  public context(): unknown {
    return this.pending && this.pending.until > Date.now()
      ? { type: 'group_send', ...this.pending }
      : undefined;
  }
  public pendingGroup(): string | undefined {
    return this.pending && this.pending.until > Date.now() ? this.pending.groupId : undefined;
  }
  public hasPending(): boolean {
    return Boolean(this.pending);
  }
  public cancel(): void {
    if (this.pending) this.store.finishOwnerSend(this.pending.id, 'cancelled');
    this.pending = undefined;
  }
  public prepare(
    messageId: string,
    groupId: string,
    intent: AdminIntent,
    taskId?: string,
    selection?: string[],
    verified?: { ids: string[]; description: string; practiceReminder?: boolean },
  ): string {
    const id = createHash('sha256')
      .update(JSON.stringify([this.actor, messageId]))
      .digest('hex');
    if (this.store.hasOwnerSend(id)) return '这条通知指令已有处理记录，没有重复发送。';
    const previous = this.pending && this.pending.until > Date.now() ? this.pending : undefined;
    this.cancel(); // A replacement request invalidates the old preview even if a new name cannot be resolved.
    const channel =
      intent.noticeChannel ?? (previous?.groupId === groupId ? previous.channel : 'group');
    const dueAt =
      intent.noticeTime === undefined
        ? previous?.groupId === groupId
          ? previous.dueAt
          : undefined
        : intent.noticeTime === null
          ? undefined
          : Date.parse(intent.noticeTime);
    if (
      dueAt !== undefined &&
      (!Number.isFinite(dueAt) || dueAt <= Date.now() || dueAt > Date.now() + 90 * 86400_000)
    )
      return '请提供未来 90 天内的准确发送时间，再预览。';
    if (!this.allowed(groupId) || !(channel === 'private' ? this.sendPrivate : this.send))
      return '临时群通知还没开放，没有向学生群额外发送消息。';
    const group = this.store.config.groups.find((g) => g.id === groupId);
    if (!group) return '这个班还没有授权，未发群消息。';
    const roster = this.store.students(groupId).filter((s) => s.active);
    const audience =
      intent.audience ??
      (intent.studentNames?.length || intent.studentName
        ? 'named'
        : previous?.groupId === groupId
          ? previous.audience
          : 'named');
    let students: OpsStudent[] | undefined;
    if (verified) {
      const scoped = verified.ids.map((id) => roster.find((student) => student.qqId === id));
      if (scoped.some((student) => !student) || new Set(verified.ids).size !== verified.ids.length)
        return '报表名单与当前在读花名册不一致，请重新查数据；没有发群。';
      students = scoped.filter((student) => student !== undefined);
    } else if (audience === 'plain') students = [];
    else if (audience === 'all') students = roster;
    else if (audience === 'missing' || audience === 'completed') {
      const task = taskId ? this.store.task(taskId) : undefined;
      if (!task || task.groupId !== groupId)
        return '先告诉我要催哪一份任务，免得@错人；目前还没发。';
      students = this.store
        .summary(task.id)
        .rows.filter(
          (r) =>
            r.active &&
            (audience === 'missing'
              ? !r.completed && r.collectionStatus !== 'review'
              : r.completed),
        );
    } else {
      const names =
        intent.studentNames ??
        (intent.studentName
          ? [intent.studentName]
          : (selection ?? (previous?.groupId === groupId ? previous.names : undefined)));
      if (!names?.length) return '你要@哪几位？给我名字就行，我先把名单和内容对好，不会直接发。';
      students = resolveOpsStudents(names, roster);
      if (!students)
        return `这些名字没能唯一对应到${group.classCode}在读花名册：${names.join('、')}。请核对一下，没有发群消息。`;
    }
    if (audience === 'missing' || verified?.practiceReminder)
      students = withoutExempt(students, exemptNames(this.store.file, groupId));
    students = filterRoster(students, this.store.hiddenNames(groupId));
    const unbound = students.filter((student) => !/^[1-9]\d*$/u.test(student.qqId));
    if (channel === 'private' && unbound.length)
      return '选中的学生尚未绑定 QQ，已保留统计；请先核对绑定，本次没有发送私信。';
    students = students.filter((student) => /^[1-9]\d*$/u.test(student.qqId));
    if (unbound.length && !students.length)
      return '选中的学生尚未绑定 QQ，已保留在本班名单和统计中；核对绑定后才能发消息，本次没有发送。';
    if (!students.length && audience !== 'plain')
      return '按当前统计，没有符合这次通知条件的在读学生，因此没有发群消息。';
    if (channel === 'private' && students.length !== 1)
      return '学生私信一次只能选一名已核实的在读学生，请给出姓名。';
    if (students.length > 100) return '名单超出当前授权班级人数，没有发群消息。';
    const task = taskId ? this.store.task(taskId) : undefined;
    const contact = group.coManagerQqs?.length
      ? '班级助教'
      : (group.staff.find((s) => s.qqId === (group.managerQq ?? this.store.config.ownerQq))?.name ??
        '班级助教');
    const text =
      intent.messageText?.trim() ||
      (previous?.groupId === groupId ? previous.text : '') ||
      (task?.groupId === groupId
        ? `大家记得按通知完成《${task.title}》，已交但还没统计到的可以联系${contact}核对。`
        : '');
    if (!text || text.length > 500)
      return '要转达什么内容？告诉我一句话，我会先给你预览，不会擅自编通知。';
    if (/@\s*(?:全体(?:成员)?|所有人|all\b)/iu.test(text))
      return '当前发送器未启用 @全体。可以改成普通文字通知或提醒已核实的在读成员。';
    const ids = students.map((s) => s.qqId),
      names = students.map((s) => s.name);
    if (!this.store.createOwnerSend(id, groupId, ids, text, this.actor))
      return '这条通知指令已有处理记录，没有重复发送。需要新的通知时请重新告诉我。';
    this.pending = {
      id,
      groupId,
      taskId,
      audience,
      ids,
      names,
      text,
      channel,
      dueAt,
      practiceReminder: verified?.practiceReminder,
      until: Date.now() + 300_000,
    };
    const label =
      channel === 'private'
        ? '私信 ' + names[0]
        : names.length
          ? '@' + names.join(' @')
          : '普通群消息';
    const time =
      dueAt === undefined
        ? '确认后立即发送'
        : new Intl.DateTimeFormat('zh-CN', {
            timeZone: 'Asia/Shanghai',
            dateStyle: 'medium',
            timeStyle: 'short',
          }).format(dueAt);
    const queue = this.store.queueInfo(groupId);
    return `准备发到${group.classCode}：\n${verified ? verified.description + '\n' : ''}${label}\n时间：${time}（北京时间）\n${text}\n${unbound.length ? '另有 ' + unbound.map((s) => s.name).join('、') + ' 的 QQ 待核对，未加入本次发送，仍保留统计。\n' : ''}${audience === 'missing' && (queue.pending || queue.failed) ? `目前还有${queue.pending}条待处理、${queue.failed}条待核对，“未记录有效提交”不等于确定没交。\n` : ''}这条还没发，名单和内容对的话，告诉我确认发送就行。`;
  }
  public async confirm(confirmation: string, groupId?: string): Promise<string> {
    const p = this.pending;
    if (!p) return '目前没有待确认的群通知，没有发群消息。';
    if (groupId && groupId !== p.groupId)
      return '这次确认指向另一个班级。请核对当前预览的班级后单独确认。';
    if (p.until < Date.now()) {
      this.store.finishOwnerSend(p.id, 'expired');
      this.pending = undefined;
      return '这条群通知预览已超过5分钟，请重新告诉我要发的内容；没有发送。';
    }
    if (!isNoticeConfirmation(confirmation)) return '名单和内容仍在等你确认，目前没有发群消息。';
    const problem = this.check(p);
    if (problem) {
      this.cancel();
      return problem;
    }
    this.pending = undefined;
    if (p.dueAt !== undefined) {
      if (p.dueAt <= Date.now()) {
        this.store.finishOwnerSend(p.id, 'expired');
        return '预览时间已过，请重新安排发送。';
      }
      return this.store.scheduleOwnerSend(p.id, p.dueAt, JSON.stringify(p))
        ? '已排程，到时会复核班级权限和收件人后尝试一次。'
        : '这条通知已有处理记录，没有重复排程。';
    }
    if (!this.store.claimOwnerSend(p.id)) return '这条通知已有发送处理记录，没有重复发送。';
    return this.deliver(p);
  }
  public async runScheduled(job: ScheduledNotice): Promise<void> {
    if (job.actor !== this.actor || !this.store.claimScheduledNotice(job.id)) return;
    let draft: NoticeDraft;
    try {
      draft = JSON.parse(job.payload) as NoticeDraft;
    } catch {
      this.store.finishOwnerSend(job.id, 'failed');
      return;
    }
    if (
      draft.groupId !== job.groupId ||
      draft.id !== job.id ||
      Date.now() - job.dueAt > 300_000 ||
      this.check(draft)
    ) {
      this.store.finishOwnerSend(job.id, 'failed');
      return;
    }
    await this.deliver(draft);
  }
  private check(p: NoticeDraft): string | undefined {
    if (!this.allowed(p.groupId) || !(p.channel === 'private' ? this.sendPrivate : this.send)) {
      return '班级或发送权限发生变化，请重新核对。';
    }
    const roster = this.store.students(p.groupId).filter((s) => s.active);
    if (
      p.ids.some((id, index) => !roster.some((s) => s.qqId === id && s.name === p.names[index]))
    ) {
      return '名单或权限刚发生变化，这条通知已取消，请重新核对；没有发送。';
    }
    const hidden = this.store.hiddenNames(p.groupId);
    const exempt = exemptNames(this.store.file, p.groupId);
    if (
      p.names.some(
        (name) =>
          isExempt(name, hidden) ||
          ((p.audience === 'missing' || p.practiceReminder) && isExempt(name, exempt)),
      )
    )
      return '催交名单配置已变化，请重新预览。';
    if ((p.audience === 'missing' || p.audience === 'completed') && p.taskId) {
      if (!this.store.task(p.taskId)) return '原任务已不存在，请重新预览。';
      const now = this.store
        .summary(p.taskId)
        .rows.filter(
          (r) =>
            r.active &&
            !isExempt(r.name, hidden) &&
            (p.audience === 'missing'
              ? !r.completed && r.collectionStatus !== 'review' && !isExempt(r.name, exempt)
              : r.completed),
        )
        .map((r) => r.qqId);
      if (JSON.stringify(now) !== JSON.stringify(p.ids)) {
        return '刚刚的提交情况已经变化，原名单已作废。再让我查一下并预览新名单，避免催到已经交过的同学；这条没有发。';
      }
    }
    return undefined;
  }
  private async deliver(p: NoticeDraft): Promise<string> {
    try {
      const segments: OneBotMessageSegment[] = p.ids.flatMap((id) => [
        { type: 'at' as const, data: { qq: id } },
        { type: 'text' as const, data: { text: ' ' } },
      ]);
      segments.push({ type: 'text', data: { text: '\n' + p.text } });
      const messageId =
        p.channel === 'private'
          ? await this.sendPrivate!(p.ids[0]!, p.text)
          : await this.send!(p.groupId, segments);
      if (!messageId) throw Error('No send receipt');
      this.store.finishOwnerSend(p.id, 'sent', messageId);
      if (p.channel === 'private') return '已收到 QQ 私信回执，收件人：' + p.names[0] + '。';
      if (!p.names.length) return '已收到普通群消息的 QQ 回执。';
      return `已发到${this.store.config.groups.find((g) => g.id === p.groupId)!.classCode}，@了${p.names.join('、')}。`;
    } catch (error) {
      if (error instanceof OneBotDeliveryRejected) {
        this.store.finishOwnerSend(p.id, 'failed');
        return 'QQ 网关拒绝本次发送权限。请核对群权限或私聊限制，未自动重试。';
      }
      this.store.finishOwnerSend(p.id, 'uncertain');
      if (p.channel === 'private')
        return '私信回执未确认。请核对网关是否允许私聊及是否已送达，不会自动重发。';
      return '这条群通知的发送结果没确认到，已留记录，不会自动重发。请先看群里有没有收到，避免重复催。';
    }
  }
}
