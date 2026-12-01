import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ClassOpsStore } from './store.js';
import { getThresholds, parseThresholds, setThresholds, thresholdsFileFor } from './thresholds.js';
import type { PracticeReport } from './teaching-policy.js';
import { canManageClass, isTeachingStaff } from './config.js';

export function isOperationConfirmation(text: string): boolean {
  return /^(?:(?:行|好|好的)[，,\s]*)?(?:确认(?:修改|变更|停用|执行)?|同意执行|确定修改)吧?[。！!\s]*$/u.test(
    text.trim(),
  );
}

const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/u)
  .refine((v) => {
    const parsed = new Date(v + 'T00:00:00Z');
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === v;
  }, '日期不存在');
export const operationStepSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('correct_collection'),
      messageId: z.string().min(1).max(128),
      taskId: z.string().min(1).max(200),
      operation: z.enum(['submit', 'add', 'remove', 'snapshot']),
    })
    .strict(),
  z
    .object({
      kind: z.literal('set_active'),
      studentNames: z.array(z.string().trim().min(1).max(80)).min(1).max(40),
      active: z.boolean(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('set_thresholds'),
      minutes: z.number().positive().max(1440),
      recordings: z.number().int().min(0).max(20000),
      validRate: z.number().min(0).max(100),
    })
    .strict(),
  z
    .object({
      kind: z.literal('report'),
      day,
      format: z.enum(['text', 'image']),
      status: z.enum(['all', 'fail', 'pass', 'nodata']),
    })
    .strict(),
]);
export const operationPlanSchema = z
  .object({
    groupId: z.string().min(1),
    steps: z.array(operationStepSchema).min(1).max(6),
  })
  .strict();
export type OperationPlan = z.infer<typeof operationPlanSchema>;
export const capabilityCatalog = {
  correct_collection: {
    readOnly: false,
    confirmation: true,
    service: 'ClassOpsStore.correctCollection',
    verification: 'source, decision and current assignment readback',
    retry: 'reconcile actor-bound manual decision before replay',
  },
  set_active: {
    readOnly: false,
    confirmation: true,
    service: 'ClassOpsStore.setActive',
    verification: 'current class roster',
    retry: 'reconcile confirmed target before retry',
  },
  set_thresholds: {
    readOnly: false,
    confirmation: true,
    service: 'setThresholds/getThresholds',
    verification: 'persisted threshold readback',
    retry: 'reconcile confirmed target before retry',
  },
  report: {
    readOnly: true,
    confirmation: false,
    service: 'practiceReport/renderPracticeReport',
    verification: 'current roster revision and artifact checks',
    retry: 'unfinished rendering only',
  },
} as const;
type BoundStep = OperationPlan['steps'][number] & {
  studentIds?: string[];
  collectionFingerprint?: string;
};
type Snapshot = {
  students: Array<{ id: string; name: string; active: number }>;
  thresholds: ReturnType<typeof getThresholds>;
};
export interface OperationRecord {
  id: string;
  actor: string;
  plan: OperationPlan;
  steps: BoundStep[];
  createdAt: number;
  expiresAt: number;
  confirmedAt?: number;
  status:
    | 'needs_confirmation'
    | 'ready'
    | 'running'
    | 'completed'
    | 'partial'
    | 'failed'
    | 'uncertain'
    | 'cancelled';
  retryable?: boolean;
  expected: Snapshot;
  results: Array<{
    index: number;
    state: 'running' | 'verified' | 'failed';
    before?: Snapshot;
    after?: Snapshot;
    output?: unknown;
    recovered?: boolean;
    error?: string;
  }>;
  error?: string;
}
export interface OperationCapabilities {
  practice(groupId: string, day: string): Promise<PracticeReport>;
  render(groupId: string, report: PracticeReport): Promise<{ png: string; xlsx?: string }>;
  audit?(event: {
    operationId: string;
    actor: string;
    groupId: string;
    step?: number;
    status: string;
  }): void;
  now?: () => number;
  /** Fault injection after an effect but before its journal verification, used only by tests. */
  afterEffect?: (index: number) => void;
}
const fingerprint = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const equal = (a: unknown, b: unknown) => fingerprint(a) === fingerprint(b);
const key = (id: string) => 'confirmed-operation:v1:' + id;

/** Both planners use this coordinator; models never get direct mutation functions. */
export class ConfirmedOperations {
  public constructor(
    public readonly store: ClassOpsStore,
    private readonly capabilities: OperationCapabilities,
  ) {}
  private now(): number {
    return this.capabilities.now?.() ?? Date.now();
  }
  private authorize(actor: string, groupId: string): void {
    const config = this.store.config;
    if (!isTeachingStaff(config, actor)) throw Error('身份未核实为内部教学人员');
    if (!canManageClass(config, actor, groupId) || this.store.isGraduated(groupId))
      throw Error('班级不存在或已经结班');
  }
  private snapshot(groupId: string): Snapshot {
    return {
      students: this.store
        .students(groupId)
        .map((s) => ({ id: s.qqId, name: s.name, active: s.active }))
        .sort((a, b) => a.id.localeCompare(b.id)),
      thresholds: getThresholds(thresholdsFileFor(this.store.file), groupId),
    };
  }
  public context(actor: string): unknown {
    // This method deliberately uses the same authorization as actual execution.
    return this.store.config.groups
      .filter((g) => !this.store.isGraduated(g.id))
      .map((g) => {
        this.authorize(actor, g.id);
        return {
          groupId: g.id,
          classCode: g.classCode,
          students: this.store.students(g.id).map(({ name, active }) => ({ name, active })),
          thresholds: this.snapshot(g.id).thresholds,
        };
      });
  }
  public load(id: string, actor: string): OperationRecord {
    const raw = this.store.getOperationalState(key(id));
    if (!raw) throw Error('操作不存在');
    const record = JSON.parse(raw) as OperationRecord;
    if (record.actor !== actor) throw Error('不能确认其他人员的操作');
    this.authorize(actor, record.plan.groupId);
    return record;
  }
  public pending(actor: string): OperationRecord | undefined {
    const id = this.store.getOperationalState('confirmed-operation-pending:' + actor);
    if (!id) return;
    const record = this.load(id, actor);
    return ['needs_confirmation', 'ready', 'running', 'partial', 'uncertain'].includes(
      record.status,
    ) ||
      (record.status === 'failed' && record.retryable)
      ? record
      : undefined;
  }
  private save(record: OperationRecord, step?: number): OperationRecord {
    this.store.setOperationalState(key(record.id), JSON.stringify(record));
    this.capabilities.audit?.({
      operationId: record.id,
      actor: record.actor,
      groupId: record.plan.groupId,
      ...(step === undefined ? {} : { step }),
      status: record.status,
    });
    return structuredClone(record);
  }
  public prepare(value: unknown, actor: string, requestId: string): OperationRecord {
    const plan = operationPlanSchema.parse(value);
    this.authorize(actor, plan.groupId);
    const id = fingerprint([actor, requestId]);
    if (this.store.getOperationalState(key(id))) {
      const existing = this.load(id, actor);
      if (!equal(existing.plan, plan)) throw Error('同一请求的操作内容已改变，请重新预览');
      return existing;
    }
    const roster = this.store.students(plan.groupId);
    const steps: BoundStep[] = plan.steps.map((s) => {
      if (s.kind === 'correct_collection')
        return {
          ...s,
          collectionFingerprint: this.store.correctionFingerprint(
            plan.groupId,
            s.messageId,
            s.taskId,
            s.operation,
          ),
        };
      if (s.kind === 'set_thresholds') parseThresholds(s);
      if (s.kind !== 'set_active') return s;
      // Only canonical, unique class-local names. No fuzzy mutation target matching.
      const studentIds = [
        ...new Set(
          s.studentNames.map((name) => {
            const matches = roster.filter(
              (r) => r.name.normalize('NFKC').trim() === name.normalize('NFKC').trim(),
            );
            if (matches.length !== 1) throw Error('学生姓名不存在或不唯一，请核对：' + name);
            return matches[0]!.qqId;
          }),
        ),
      ];
      return { ...s, studentIds };
    });
    const pendingKey = 'confirmed-operation-pending:' + actor;
    const previousId = this.store.getOperationalState(pendingKey);
    if (previousId && previousId !== id) {
      const previousRaw = this.store.getOperationalState(key(previousId));
      if (previousRaw) {
        const previous = JSON.parse(previousRaw) as OperationRecord;
        if (previous.actor === actor && ['needs_confirmation', 'ready'].includes(previous.status)) {
          previous.status = 'cancelled';
          previous.error = '新的预览已替换旧操作';
          this.save(previous);
        }
      }
    }
    this.store.setOperationalState(pendingKey, id);
    const mutates = steps.some((s) => !capabilityCatalog[s.kind].readOnly);
    return this.save({
      id,
      actor,
      plan,
      steps,
      createdAt: this.now(),
      expiresAt: this.now() + 300_000,
      status: mutates ? 'needs_confirmation' : 'ready',
      expected: this.snapshot(plan.groupId),
      results: [],
    });
  }
  public cancel(id: string, actor: string): OperationRecord {
    const record = this.load(id, actor);
    if (!['needs_confirmation', 'ready'].includes(record.status))
      throw Error('操作已经执行，不能当作尚未执行取消');
    record.status = 'cancelled';
    return this.save(record);
  }
  public async confirm(id: string, actor: string, text: string): Promise<OperationRecord> {
    if (!isOperationConfirmation(text)) throw Error('尚未取得明确确认');
    return this.run(id, actor, true);
  }
  public async resume(id: string, actor: string): Promise<OperationRecord> {
    return this.run(id, actor, false);
  }
  private target(before: Snapshot, step: BoundStep): Snapshot {
    const after = structuredClone(before);
    if (step.kind === 'set_active')
      for (const student of after.students) {
        if (step.studentIds?.includes(student.id)) student.active = Number(step.active);
      }
    if (step.kind === 'set_thresholds') after.thresholds = parseThresholds(step);
    return after;
  }
  private async run(id: string, actor: string, confirmation: boolean): Promise<OperationRecord> {
    const loaded = this.load(id, actor),
      groupId = loaded.plan.groupId;
    const leaseKey = 'confirmed-operation-lease:' + groupId,
      leaseOwner = randomUUID();
    if (!this.store.claimOperationLease(leaseKey, leaseOwner, this.now() + 120_000, this.now()))
      throw Error('本班正在处理另一项操作，请稍后核对结果');
    try {
      const record = this.load(id, actor);
      if (record.status === 'completed') return record;
      if (record.status === 'cancelled') throw Error('操作已取消');
      if (record.confirmedAt === undefined && this.now() > record.expiresAt)
        throw Error('预览已过期，请重新核对');
      if (record.confirmedAt !== undefined && this.now() - record.confirmedAt > 86400_000)
        throw Error('已确认操作超过恢复期限，请重新核对');
      if (record.status === 'needs_confirmation' && !confirmation)
        throw Error('修改需要一次明确确认');
      if (record.status === 'failed' && !record.retryable) throw Error('操作已失效，请重新预览');
      // A write interrupted between effect and verification may already meet its confirmed target.
      const interrupted = record.results.find((r) => r.state === 'running');
      if (interrupted?.before) {
        const step = record.steps[interrupted.index]!;
        if (step.kind === 'set_active') {
          // A crash can occur after any single setActive commit, before its journal update.
          const current = this.snapshot(groupId);
          const reconciled = structuredClone(record.expected);
          for (const student of reconciled.students) {
            if (step.studentIds?.includes(student.id)) {
              const actual = current.students.find((s) => s.id === student.id);
              if (actual?.active === Number(step.active)) student.active = actual.active;
            }
          }
          if (equal(current, reconciled)) record.expected = current;
        }
        if (
          step.kind === 'correct_collection'
            ? this.store.correctionApplied(
                groupId,
                step.messageId,
                step.taskId,
                step.operation,
                actor,
              )
            : step.kind !== 'report' &&
              equal(this.snapshot(groupId), this.target(interrupted.before, step))
        ) {
          interrupted.state = 'verified';
          interrupted.recovered = true;
          if (step.kind === 'correct_collection')
            interrupted.output = this.store.correctionOutcome(groupId, step.messageId);
          interrupted.after = this.snapshot(groupId);
          record.expected = interrupted.after;
          this.save(record, interrupted.index);
        }
      }
      if (!equal(record.expected, this.snapshot(groupId))) {
        record.status = record.results.some((r) => r.state === 'verified') ? 'partial' : 'failed';
        record.error = '名单或达标线已变化，需要新的预览确认';
        return this.save(record);
      }
      if (confirmation) record.confirmedAt ??= this.now();
      if (record.steps.some((s) => s.kind !== 'report') && record.confirmedAt === undefined)
        throw Error('缺少确认记录');
      record.status = 'running';
      delete record.retryable;
      delete record.error;
      this.save(record);
      for (let index = 0; index < record.steps.length; index++) {
        if (record.results.some((r) => r.index === index && r.state === 'verified')) continue;
        this.authorize(actor, groupId);
        if (!this.store.claimOperationLease(leaseKey, leaseOwner, this.now() + 120_000, this.now()))
          throw Error('操作锁已丢失');
        if (!equal(record.expected, this.snapshot(groupId)))
          throw Error('执行期间名单或达标线发生变化');
        const step = record.steps[index]!,
          before = this.snapshot(groupId);
        const entry: OperationRecord['results'][number] = { index, state: 'running', before };
        record.results = record.results.filter((r) => r.index !== index);
        record.results.push(entry);
        this.save(record, index);
        try {
          if (step.kind === 'set_active') {
            for (const studentId of step.studentIds!) {
              // Journal each committed student independently: a later failure must not replay it.
              const current = this.snapshot(groupId);
              if (!equal(current, record.expected)) throw Error('执行期间名单或达标线发生变化');
              if (current.students.find((s) => s.id === studentId)?.active === Number(step.active))
                continue;
              this.store.setActive(groupId, studentId, step.active, actor);
              const after = this.snapshot(groupId);
              const expected = structuredClone(current);
              expected.students.find((s) => s.id === studentId)!.active = Number(step.active);
              if (!equal(after, expected)) throw Error('学生写入后校验失败');
              record.expected = after;
              this.save(record, index);
            }
            entry.output = { changed: step.studentIds!.length };
          } else if (step.kind === 'set_thresholds') {
            if (this.store.isClosureFrozen(groupId))
              throw Error('结课准备中，不能修改本班APP达标线');
            entry.output = setThresholds(thresholdsFileFor(this.store.file), groupId, step);
          } else if (step.kind === 'correct_collection') {
            if (
              !this.store.correctionApplied(
                groupId,
                step.messageId,
                step.taskId,
                step.operation,
                actor,
              )
            ) {
              if (
                this.store.correctionFingerprint(
                  groupId,
                  step.messageId,
                  step.taskId,
                  step.operation,
                ) !== step.collectionFingerprint
              )
                throw Error('原文或任务已变化，请重新预览');
              entry.output = this.store.correctCollection(
                groupId,
                step.messageId,
                step.taskId,
                step.operation,
                actor,
              );
            }
            if (
              !this.store.correctionApplied(
                groupId,
                step.messageId,
                step.taskId,
                step.operation,
                actor,
              )
            )
              throw Error('收集修正写入后校验失败');
          } else {
            const report = await this.capabilities.practice(groupId, step.day);
            const { selectPracticeRows } = await import('./visibility.js');
            const selected = selectPracticeRows(
              report,
              (row) => step.status === 'all' || row.status === step.status,
            );
            entry.output = {
              report: selected,
              ...(step.format === 'image' ? await this.capabilities.render(groupId, selected) : {}),
            };
          }
          this.capabilities.afterEffect?.(index);
          const after = this.snapshot(groupId);
          if (step.kind !== 'report' && !equal(after, this.target(before, step)))
            throw Error('写入后校验失败');
          if (step.kind === 'report' && !equal(after, before))
            throw Error('生成期间名单或达标线改变，请重新生成');
          entry.state = 'verified';
          entry.after = after;
          record.expected = after;
          this.save(record, index);
        } catch (error) {
          // Preserve a running mutation to reconcile a possible committed effect on resume.
          if (step.kind === 'report') entry.state = 'failed';
          entry.error = error instanceof Error ? error.message : '执行失败';
          record.retryable = !/重新预览/u.test(entry.error);
          try {
            const current = this.snapshot(groupId);
            const hasVerified = record.results.some((r) => r.state === 'verified');
            record.status = (
              step.kind === 'correct_collection'
                ? this.store.correctionApplied(
                    groupId,
                    step.messageId,
                    step.taskId,
                    step.operation,
                    actor,
                  )
                : step.kind !== 'report' && equal(current, this.target(before, step))
            )
              ? 'uncertain'
              : hasVerified || !equal(current, before)
                ? 'partial'
                : 'failed';
          } catch {
            record.status = 'uncertain';
          }
          record.error = entry.error;
          return this.save(record, index);
        }
      }
      record.status = 'completed';
      return this.save(record);
    } finally {
      this.store.releaseOperationLease(leaseKey, leaseOwner);
    }
  }
}
