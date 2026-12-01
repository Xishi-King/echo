import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { strToU8, zipSync } from 'fflate';
import type { ClassOpsStore } from './store.js';

export const CLOSURE_CATEGORIES = ['roster', 'app', 'reflections', 'schedule', 'chat'] as const;
export type ClosureCategory = (typeof CLOSURE_CATEGORIES)[number];
export type ClosureState =
  | 'preparing'
  | 'export_ready'
  | 'closing'
  | 'partial'
  | 'completed'
  | 'cancelled'
  | 'expired';
export type ClosureLeaveState = 'not_started' | 'confirmed' | 'uncertain' | 'failed';

export interface ClosureArchive {
  fileName: string;
  sha256: string;
  size: number;
  createdAt: string;
  downloadUrl?: string;
}
export interface ClosureCoverage {
  included: string[];
  missing: string[];
  complete: boolean;
}
export interface ClosureOperation {
  operationId: string;
  groupId: string;
  classCode: string;
  actor: string;
  selections: ClosureCategory[];
  state: ClosureState;
  createdAt: string;
  updatedAt: string;
  expiresAt: number;
  wasPaused: boolean;
  archive: ClosureArchive;
  progress: Record<string, string>;
  error?: string;
  purgeDone: boolean;
  leaveState: ClosureLeaveState;
  saved: boolean;
  downloadedAt?: string;
  coverage?: Record<string, ClosureCoverage>;
}
export interface ClosureServiceOptions {
  store: ClassOpsStore;
  dataRoot: string;
  leaveGroup(groupId: string): Promise<'confirmed' | 'uncertain' | 'failed'>;
  clearExternal(groupId: string): Promise<void>;
  reportFiles?(groupId: string): Promise<string[]>;
  exportExternal?(
    groupId: string,
    categories: readonly ClosureCategory[],
  ): Promise<{ files?: Record<string, string | Uint8Array>; missing?: string[] }>;
  waitForClassIdle?(groupId: string): Promise<void>;
  now?: () => number;
}
const labels: Record<ClosureCategory, string> = {
  roster: '花名册与绑定',
  app: 'APP 报告与历史',
  reflections: '日精进原文与待核对',
  schedule: '任务与考核排期',
  chat: '本班聊天与附件',
};
const key = (operationId: string) => 'closure-operation:' + operationId;
const latestKey = (groupId: string) => 'closure-latest:' + groupId;
const auditKey = (groupId: string) => 'closure-audit:' + groupId;

function csv(rows: Array<Record<string, unknown>>): string {
  if (!rows.length) return '';
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const cell = (value: unknown) => {
    const text = (() => {
      if (value === undefined || value === null) return '';
      if (typeof value === 'string') return value;
      if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint')
        return value.toString();
      if (typeof value === 'object') return JSON.stringify(value) ?? '';
      return '';
    })();
    return /[",\n\r]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  return [columns.join(','), ...rows.map((row) => columns.map((c) => cell(row[c])).join(','))].join('\n');
}

export class ClassClosureService {
  private readonly busy = new Set<string>();
  private readonly now: () => number;
  constructor(private readonly options: ClosureServiceOptions) {
    this.now = options.now ?? Date.now;
  }
  private read(operationId: string): ClosureOperation | undefined {
    const raw = this.options.store.getOperationalState(key(operationId));
    return raw ? (JSON.parse(raw) as ClosureOperation) : undefined;
  }
  private save(operation: ClosureOperation): void {
    operation.updatedAt = new Date(this.now()).toISOString();
    this.options.store.setOperationalState(key(operation.operationId), JSON.stringify(operation));
    this.options.store.setOperationalState(latestKey(operation.groupId), operation.operationId);
  }
  private group(groupId: string) {
    const group = this.options.store.config.groups.find((item) => item.id === groupId);
    if (!group) throw Error('班级不在授权范围内');
    return group;
  }
  public preview(groupId: string) {
    const group = this.group(groupId);
    const counts = this.options.store.closureCounts(groupId);
    const categories = CLOSURE_CATEGORIES.map((category) => ({
      key: category,
      label: labels[category],
      count:
        category === 'roster'
          ? counts.roster
          : category === 'app'
            ? counts.ownerSends
            : category === 'reflections'
              ? (counts.submissions ?? 0) + (counts.reviewCases ?? 0)
              : category === 'schedule'
                ? (counts.tasks ?? 0) + (counts.lifecycles ?? 0)
                : counts.events,
    }));
    const activeId = this.options.store.getOperationalState(latestKey(groupId));
    const active = activeId ? this.read(activeId) : undefined;
    if (active && this.now() > active.expiresAt && ['preparing', 'export_ready'].includes(active.state))
      this.expire(active);
    const effective = activeId ? this.read(activeId) : undefined;
    return {
      groupId,
      classCode: group.classCode,
      canClose:
        !this.options.store.isGraduated(groupId) &&
        !this.options.store.isClosureFrozen(groupId) &&
        (!effective || ['cancelled', 'expired', 'completed'].includes(effective.state)),
      categories,
      counts,
      activeOperationId: effective?.operationId,
      activeState: effective?.state,
      warning: group.statisticsOnly
        ? '本班为纯统计班，只导出 Echo 已有资料。'
        : '未选择的数据也会在最终确认后删除；请先下载并勾选已保存。',
    };
  }
  private async buildArchive(operation: ClosureOperation): Promise<void> {
    const data = this.options.store.closureExportData(operation.groupId);
    const files: Record<string, Uint8Array> = {};
    const missing: string[] = [];
    const selected = new Set(operation.selections);
    if (selected.has('roster')) {
      files['roster.csv'] = strToU8(csv(data.students as Array<Record<string, unknown>>));
      files['enrollment.csv'] = strToU8(csv(data.enrollment as Array<Record<string, unknown>>));
    }
    if (selected.has('reflections')) {
      files['reflections.csv'] = strToU8(csv(data.submissions as Array<Record<string, unknown>>));
      files['submission-first.csv'] = strToU8(csv(data.submissionFirst as Array<Record<string, unknown>>));
      files['review-cases.csv'] = strToU8(csv(data.reviewCases as Array<Record<string, unknown>>));
    }
    if (selected.has('schedule')) {
      files['tasks.csv'] = strToU8(csv(data.tasks as Array<Record<string, unknown>>));
      files['lifecycles.csv'] = strToU8(csv(data.lifecycles as Array<Record<string, unknown>>));
    }
    if (selected.has('app')) files['app-sends.csv'] = strToU8(csv(data.ownerSends as Array<Record<string, unknown>>));
    if (selected.has('chat')) {
      files['sources.csv'] = strToU8(csv(data.sources as Array<Record<string, unknown>>));
      files['events.json'] = strToU8(JSON.stringify(data.events, null, 2));
    }
    if (this.options.reportFiles && selected.has('app')) {
      let candidates: string[] = [];
      try {
        candidates = await this.options.reportFiles(operation.groupId);
      } catch (error) {
        missing.push('报告清单读取失败：' + (error instanceof Error ? error.message : '未知错误'));
      }
      if (candidates.length > 200) missing.push(`报告 ${candidates.length - 200} 份超过单包 200 份上限`);
      for (const file of candidates.slice(0, 200)) {
        try {
          files['reports/' + path.basename(file)] = new Uint8Array(await readFile(file));
        } catch {
          missing.push('报告缺失或不可读：' + path.basename(file));
        }
      }
    }
    if (this.options.exportExternal) {
      const external = await this.options
        .exportExternal(operation.groupId, operation.selections)
        .catch(
          (error: unknown): { files?: Record<string, string | Uint8Array>; missing?: string[] } => ({
            missing: ['外部资料导出失败：' + (error instanceof Error ? error.message : '未知错误')],
          }),
        );
      for (const [name, value] of Object.entries(external.files ?? {}))
        files[name] = typeof value === 'string' ? strToU8(value) : value;
      missing.push(...(external.missing ?? []));
    }
    const coverage = Object.fromEntries(
      operation.selections.map((category) => [
        category,
        {
          included: Object.keys(files).filter((name) => {
            if (category === 'roster') return name === 'roster.csv' || name === 'enrollment.csv';
            if (category === 'app') return name === 'app-sends.csv' || name.startsWith('reports/');
            if (category === 'reflections')
              return (
                ['reflections.csv', 'submission-first.csv', 'review-cases.csv'].includes(name) ||
                name.startsWith('teaching/')
              );
            if (category === 'schedule') return name === 'tasks.csv' || name === 'lifecycles.csv';
            return name === 'sources.csv' || name === 'events.json' || name.startsWith('chat/');
          }),
          missing: [] as string[],
          complete: true,
        },
      ]),
    ) as Record<string, ClosureCoverage>;
    for (const detail of missing) {
      const category = detail.startsWith('chat/') || /聊天|附件/u.test(detail)
        ? 'chat'
        : /教学库/u.test(detail)
          ? 'reflections'
          : /报告|app/iu.test(detail)
            ? 'app'
            : operation.selections.length === 1
              ? operation.selections[0]
              : undefined;
      if (category && coverage[category]) coverage[category].missing.push(detail);
      else
        for (const selected of operation.selections)
          coverage[selected]?.missing.push(detail);
    }
    for (const item of Object.values(coverage)) item.complete = item.missing.length === 0;
    operation.coverage = coverage;
    files['manifest.json'] = strToU8(
      JSON.stringify(
        {
          classCode: operation.classCode,
          groupId: operation.groupId,
          generatedAt: new Date(this.now()).toISOString(),
          selected: operation.selections,
          categories: labels,
          note: '仅包含 Echo 实际已有资料；未选择的类别也会在最终确认后清理。',
          missing,
          coverage,
          counts: this.options.store.closureCounts(operation.groupId),
        },
        null,
        2,
      ),
    );
    const bytes = zipSync(files, { level: 6 });
    const dir = path.join(this.options.dataRoot, 'closure-exports');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, operation.operationId + '.zip');
    await writeFile(file, bytes);
    operation.archive = {
      fileName: path.basename(file),
      sha256: createHash('sha256').update(bytes).digest('hex'),
      size: bytes.byteLength,
      createdAt: new Date(this.now()).toISOString(),
    };
  }
  public async prepare(
    actor: string,
    groupId: string,
    selections: readonly ClosureCategory[],
  ): Promise<unknown> {
    const group = this.group(groupId);
    const latest = this.readLatest(groupId);
    if (latest && this.now() > latest.expiresAt && ['preparing', 'export_ready'].includes(latest.state))
      this.expire(latest);
    if (this.options.store.isGraduated(groupId)) throw Error('本班已结课');
    if (this.options.store.isClosureFrozen(groupId)) throw Error('本班正在结课处理');
    const unique = [...new Set(selections)];
    if (!unique.length) throw Error('请至少选择一项导出内容');
    if (unique.some((item) => !CLOSURE_CATEGORIES.includes(item))) throw Error('导出项目无效');
    if (this.busy.has(groupId)) throw Error('本班已在处理结课');
    this.busy.add(groupId);
    let created: ClosureOperation | undefined;
    try {
      const now = this.now();
      const operation: ClosureOperation = {
        operationId: randomBytes(16).toString('hex'),
        groupId,
        classCode: group.classCode,
        actor,
        selections: unique,
        state: 'preparing',
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
        expiresAt: now + 30 * 60_000,
        wasPaused: this.options.store.automationPaused(groupId),
        archive: { fileName: '', sha256: '', size: 0, createdAt: new Date(now).toISOString() },
        progress: {},
        purgeDone: false,
        leaveState: 'not_started',
        saved: false,
      };
      created = operation;
      this.save(operation);
      this.options.store.setClosureFrozen(groupId, true);
      this.options.store.setAutomationPaused(groupId, true);
      operation.progress = Object.fromEntries(unique.map((item) => [item, 'preparing']));
      if (this.options.waitForClassIdle) await this.options.waitForClassIdle(groupId);
      const afterWait = this.read(operation.operationId);
      if (!afterWait || afterWait.state !== 'preparing') {
        if (!afterWait) throw Error('结课操作已不存在');
        return this.public(afterWait, false);
      }
      await this.buildArchive(operation);
      const current = this.read(operation.operationId);
      if (!current || current.state !== 'preparing') {
        if (operation.archive.fileName)
          await rm(
            path.join(this.options.dataRoot, 'closure-exports', operation.archive.fileName),
            { force: true },
          );
        if (!current) throw Error('结课操作已不存在');
        return this.public(current, false);
      }
      operation.state = 'export_ready';
      operation.progress = Object.fromEntries(unique.map((item) => [item, 'exported']));
      this.save(operation);
      return this.public(operation, false);
    } catch (error) {
      if (created) {
        created.state = 'cancelled';
        created.error = error instanceof Error ? error.message : '导出准备失败';
        this.save(created);
      }
      this.options.store.setClosureFrozen(groupId, false);
      this.options.store.setAutomationPaused(groupId, created?.wasPaused ?? false);
      throw error;
    } finally {
      this.busy.delete(groupId);
    }
  }
  private readLatest(groupId: string): ClosureOperation | undefined {
    const id = this.options.store.getOperationalState(latestKey(groupId));
    return id ? this.read(id) : undefined;
  }
  private public(operation: ClosureOperation, includeActor = true) {
    const selectedCounts = this.options.store.closureCounts(operation.groupId);
    const excludedCounts = Object.fromEntries(
      CLOSURE_CATEGORIES.filter((item) => !operation.selections.includes(item)).map((item) => [
        item,
        selectedCounts[
          item === 'roster'
            ? 'roster'
            : item === 'app'
              ? 'ownerSends'
              : item === 'reflections'
                ? 'submissions'
                : item === 'schedule'
                  ? 'tasks'
                  : 'events'
        ] ?? 0,
      ]),
    );
    return {
      operationId: operation.operationId,
      groupId: operation.groupId,
      classCode: operation.classCode,
      ...(includeActor ? { actor: operation.actor } : {}),
      selections: operation.selections,
      state: operation.state,
      expiresAt: operation.expiresAt,
      selectedCounts: Object.fromEntries(
        operation.selections.map((item) => [item, this.options.store.closureCounts(operation.groupId)[
          item === 'roster'
            ? 'roster'
            : item === 'app'
              ? 'ownerSends'
              : item === 'reflections'
                ? 'submissions'
                : item === 'schedule'
                  ? 'tasks'
                  : 'events'
        ] ?? 0]),
      ),
      excludedCounts,
      archive: {
        ...operation.archive,
        downloadUrl: '/admin/api/class-ops/closure/export?operationId=' + operation.operationId,
      },
      progress: operation.progress,
      purgeDone: operation.purgeDone,
      leaveState: operation.leaveState,
      saved: operation.saved,
      coverage: operation.coverage,
      error: operation.state === 'completed' ? undefined : operation.error,
    };
  }
  private expire(operation: ClosureOperation): void {
    if (operation.state === 'preparing' || operation.state === 'export_ready') {
      operation.state = 'expired';
      this.options.store.setClosureFrozen(operation.groupId, false);
      this.options.store.setAutomationPaused(operation.groupId, operation.wasPaused);
      this.save(operation);
      if (operation.archive.fileName)
        void rm(path.join(this.options.dataRoot, 'closure-exports', operation.archive.fileName), {
          force: true,
        });
    }
  }
  private load(operationId: string): ClosureOperation {
    const operation = this.read(operationId);
    if (!operation) throw Error('结课操作不存在或已清理');
    if (this.now() > operation.expiresAt && ['preparing', 'export_ready'].includes(operation.state))
      this.expire(operation);
    return operation;
  }
  public operationGroup(operationId: string): { groupId: string; actor: string; state: ClosureState } | undefined {
    const operation = this.read(operationId);
    return operation
      ? { groupId: operation.groupId, actor: operation.actor, state: operation.state }
      : undefined;
  }
  public status(operationId: string) {
    const operation = this.load(operationId);
    return {
      operationId,
      groupId: operation.groupId,
      classCode: operation.classCode,
      state: operation.state,
      progress: operation.progress,
      error: operation.state === 'completed' ? undefined : operation.error,
      purgeDone: operation.purgeDone,
      leaveState: operation.leaveState,
      expiresAt: operation.expiresAt,
      saved: operation.saved,
      coverage: operation.coverage,
      archive: {
        ...operation.archive,
        downloadUrl: '/admin/api/class-ops/closure/export?operationId=' + operationId,
      },
    };
  }
  public async export(operationId: string): Promise<{ file: string; archive: ClosureArchive }> {
    const operation = this.load(operationId);
    if (operation.state !== 'export_ready' && operation.state !== 'closing' && operation.state !== 'partial')
      throw Error('当前阶段没有可下载的导出包');
    const file = path.join(this.options.dataRoot, 'closure-exports', operation.archive.fileName);
    const bytes = await readFile(file);
    if (createHash('sha256').update(bytes).digest('hex') !== operation.archive.sha256)
      throw Error('导出包校验失败，请重新准备');
    if (!operation.downloadedAt) {
      operation.downloadedAt = new Date(this.now()).toISOString();
      this.save(operation);
    }
    return { file, archive: operation.archive };
  }
  public async cancel(operationId: string, actor: string) {
    const operation = this.load(operationId);
    const cancellable =
      ['preparing', 'export_ready'].includes(operation.state) ||
      (operation.state === 'partial' && !operation.purgeDone);
    if (!cancellable) throw Error('清理已经完成，不能取消或恢复');
    if (operation.actor !== actor) throw Error('结课操作不属于当前账号');
    operation.state = 'cancelled';
    operation.error = undefined;
    this.options.store.setClosureFrozen(operation.groupId, false);
    this.options.store.setAutomationPaused(operation.groupId, operation.wasPaused);
    this.save(operation);
    if (operation.archive.fileName)
      await rm(path.join(this.options.dataRoot, 'closure-exports', operation.archive.fileName), {
        force: true,
      });
    return this.status(operationId);
  }
  public async commit(operationId: string, actor: string, confirmation: string, saved: boolean) {
    const operation = this.load(operationId);
    if (operation.actor !== actor) throw Error('结课操作不属于当前账号');
    if (confirmation !== '结课 ' + operation.classCode) throw Error('最终确认语句不符');
    if (!saved) throw Error('必须先下载并勾选已保存');
    if (!operation.downloadedAt) throw Error('必须先下载导出包，不能只提交 saved=true');
    if (operation.state === 'completed') return this.status(operationId);
    if (operation.purgeDone && operation.leaveState !== 'not_started')
      return this.public(operation);
    if (!['export_ready', 'partial', 'closing'].includes(operation.state))
      throw Error('当前阶段不能最终清空');
    if (operation.archive.fileName) {
      const archive = await readFile(
        path.join(this.options.dataRoot, 'closure-exports', operation.archive.fileName),
      ).catch(() => undefined);
      if (
        !archive ||
        createHash('sha256').update(archive).digest('hex') !== operation.archive.sha256
      )
        throw Error('导出包缺失或校验失败，不能最终清空');
    }
    if (this.busy.has(operation.groupId)) throw Error('本班已在处理结课');
    this.busy.add(operation.groupId);
    try {
      operation.state = 'closing';
      operation.saved = true;
      operation.error = undefined;
      this.save(operation);
      if (this.options.waitForClassIdle) {
        try {
          await this.options.waitForClassIdle(operation.groupId);
        } catch (error) {
          operation.state = 'partial';
          operation.error = error instanceof Error ? error.message : '等待本班在途任务失败';
          this.save(operation);
          return this.public(operation);
        }
      }
      const progress: Record<string, string> = {};
      try {
        await this.options.clearExternal(operation.groupId);
        progress.external = 'done';
      } catch (error) {
        progress.external = 'failed';
        operation.state = 'partial';
        operation.error = error instanceof Error ? error.message : '外部资料清理失败';
        operation.progress = progress;
        this.save(operation);
        return this.public(operation);
      }
      try {
        const deleted = this.options.store.clearClassBusiness(operation.groupId);
        progress.database = 'done';
        operation.purgeDone = true;
        operation.progress = { ...progress, deleted: JSON.stringify(deleted) };
        operation.state = 'partial';
        this.save(operation);
      } catch (error) {
        progress.database = 'failed';
        operation.state = 'partial';
        operation.error = error instanceof Error ? error.message : '在线业务清理失败';
        operation.progress = progress;
        this.save(operation);
        return this.public(operation);
      }
      try {
        operation.leaveState = await this.options.leaveGroup(operation.groupId);
      } catch {
        operation.leaveState = 'uncertain';
      }
      operation.state = operation.leaveState === 'confirmed' ? 'completed' : 'partial';
      if (operation.state === 'completed') operation.error = undefined;
      operation.progress = { ...progress, leave: operation.leaveState };
      this.options.store.setOperationalState(
        auditKey(operation.groupId),
        JSON.stringify({
          groupId: operation.groupId,
          classCode: operation.classCode,
          actor,
          selections: operation.selections,
          exportSha256: operation.archive.sha256,
          completedAt: new Date(this.now()).toISOString(),
          leaveState: operation.leaveState,
          purgeDone: operation.purgeDone,
        }),
      );
      this.save(operation);
      if (operation.archive.fileName)
        await rm(path.join(this.options.dataRoot, 'closure-exports', operation.archive.fileName), {
          force: true,
        });
      return this.public(operation);
    } finally {
      this.busy.delete(operation.groupId);
    }
  }
}
