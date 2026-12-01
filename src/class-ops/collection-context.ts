import type { OpsEvent, OpsStudent, OpsTask } from './store.js';

export interface CollectionMessage {
  messageId: string;
  userId: string;
  role: 'staff' | 'student';
  text: string;
  sentAt: string;
  taskIds: string[];
}
export interface CollectionContext {
  recent: CollectionMessage[];
  authorParts: CollectionMessage[];
  quoted?: CollectionMessage;
}
export type ChainOperation = 'snapshot' | 'add' | 'remove';
export interface ChainInterpretation {
  isChain: boolean;
  taskId: string | null;
  operation: ChainOperation;
  members: Array<{ name: string; evidence: string }>;
  confidence: number;
  evidence?: string;
  reason?: string;
}

export function chainSignal(text: string): boolean {
  return /接龙|报名|参加|补上|补报|补接|算我|加上我|退出|取消报名/u.test(text);
}

/** A short continuation is not a replacement of the whole class list. */
export function chainOperation(
  text: string,
  previousSize: number,
  parsedSize: number,
): ChainOperation {
  if (
    /取消(?:报名|参加|接龙)|退出(?:报名|接龙|活动)|(?:删掉|移除|去掉).{0,24}(?:名字|报名|同学)|我不(?:参加|去了)/u.test(
      text,
    )
  )
    return 'remove';
  if (/更正|修正|完整名单|全量名单|以(?:下|这份|此).{0,12}为准|重新整理/u.test(text))
    return 'snapshot';
  if (/补上|补报|补接|加上|我也|算我|新增|漏了|漏掉/u.test(text)) return 'add';
  return previousSize > 0 && parsedSize <= previousSize ? 'add' : 'snapshot';
}

export function orderedCollectionTasks(
  event: OpsEvent,
  tasks: OpsTask[],
  context: CollectionContext,
): OpsTask[] {
  const quoted = new Set(context.quoted?.taskIds ?? []);
  const words = (text: string) =>
    text
      .normalize('NFKC')
      .toLowerCase()
      .replace(/日精进|接龙|总结|通知|任务|请大家/gu, '')
      .match(/[\p{L}\p{N}]{2,}/gu) ?? [];
  const score = (t: OpsTask) =>
    (quoted.has(t.id) ? 1000 : 0) +
    (event.text.includes(t.title) ? 100 : 0) +
    words(t.title).filter((w) => event.text.includes(w)).length * 10;
  return tasks
    .map((task, i) => ({ task, i, score: score(task) }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map((x) => x.task);
}

/** Resolve only class-local, unique real names/aliases supported by the actual message. */
export function chainMemberIds(
  plan: ChainInterpretation,
  event: OpsEvent,
  roster: OpsStudent[],
): { ids: string[]; unknown: string[] } {
  const normalize = (v: string) => v.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
  const ids: string[] = [],
    unknown: string[] = [];
  for (const member of plan.members) {
    if (!member.evidence || !event.text.includes(member.evidence)) {
      unknown.push(member.name);
      continue;
    }
    const self = /^(?:我|本人|自己)$/u.test(member.name) && /我|本人/u.test(member.evidence);
    const matches = self
      ? roster.filter((s) => s.qqId === event.userId)
      : roster.filter((s) => {
          const aliases = [s.name, ...(s.displayName.match(/[A-Za-z][A-Za-z.'-]{2,24}/gu) ?? [])];
          return aliases.some(
            (name) =>
              normalize(name) === normalize(member.name) &&
              normalize(member.evidence).includes(normalize(name)),
          );
        });
    if (matches.length === 1) ids.push(matches[0]!.qqId);
    else unknown.push(member.name);
  }
  return { ids: [...new Set(ids)], unknown };
}
