import { createHash, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { classOpsConfigSchema, type ClassOpsConfig } from './config.js';
import { writeJsonAtomic } from './settings-file.js';
import { DEFAULT_THRESHOLDS, parseThresholds } from './thresholds.js';
import { planWebsiteRoster } from './website-roster.js';
import { studentNameKey, studentNames } from './student-name.js';
import { readTeachingConfigs } from './teaching-automation.js';
import {
  enrollmentCancellation,
  enrollmentConfirmation,
  enrollmentInputSchema,
  enrollmentSignal,
  type EnrollmentInput,
  type EnrollmentParser,
} from './enrollment-input.js';
import type { EnrollmentDiscovery, EnrollmentFacts } from './enrollment-source.js';
import type { ClassOpsStore, OpsStudent } from './store.js';

type Group = ClassOpsConfig['groups'][number];
type Staff = Group['staff'][number];
export interface EnrollmentPreview {
  id: string;
  classCode?: string;
  name?: string;
  groupId?: string;
  schedule?: string;
  staff: Array<{ name: string; role: string; matched: boolean; qqId?: string }>;
  active: number;
  matched: number;
  unmatched: string[];
  inactive: string[];
  thresholds: typeof DEFAULT_THRESHOLDS;
  appConnected: boolean;
  missing: string[];
  warnings: string[];
  ready: boolean;
  defaults: string[];
}
export interface EnrollmentResult {
  id: string;
  classCode: string;
  groupId: string;
  name: string;
  active: number;
  unmatched: string[];
  appConnected: boolean;
  runtimeApplied: boolean;
  account: { username: string; created: boolean; initialPassword?: string };
  message: string;
}
interface Plan {
  binding?: boolean;
  preview: EnrollmentPreview;
  input: EnrollmentInput;
  group?: Group;
  imported: OpsStudent[];
  mstClassId?: number;
  revision: string;
}
export interface MstBindingPreview {
  id: string;
  groupId: string;
  classCode: string;
  sourceName: string;
  mstClassId: number;
  total: number;
  matched: number;
  unmatched: string[];
  warnings: string[];
}
interface BindingPlan {
  binding: true;
  preview: MstBindingPreview;
  group: Group;
  imported: OpsStudent[];
  revision: string;
  rosterRevision: string;
}
interface DraftRow {
  id: string;
  actor: string;
  status: string;
  input: string;
  plan: string | null;
  result: string | null;
  until_at: number;
}
type FileState = { file: string; before: string; after: string };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const clean = (s: string) => s.toLowerCase().replace(/老师|姐姐|助教|[姐哥]|\s/gu, '');
function identifies(value: string, needle: string): boolean {
  const n = clean(needle),
    v = clean(value);
  return /^[a-z]+$/u.test(n)
    ? new RegExp(`(?:^|[^a-z])${n}(?:$|[^a-z])`, 'u').test(v)
    : v.includes(n);
}
function resolvePerson(
  person: EnrollmentInput['assistant'],
  role: string,
  facts: EnrollmentFacts,
  config: ClassOpsConfig,
  students: string[],
): Staff | undefined {
  if (!person) return;
  if (person.qqId)
    return facts.members.some((m) => m.userId === person.qqId)
      ? { qqId: person.qqId, name: person.name, role }
      : undefined;
  const known = new Set(
    config.groups
      .flatMap((g) => g.staff)
      .filter((s) => identifies(s.name, person.name))
      .map((s) => s.qqId),
  );
  let candidates = facts.members.filter((m) => known.has(m.userId));
  if (!candidates.length)
    candidates = facts.members.filter(
      (m) =>
        [m.card, m.nickname].some((v) => v && identifies(v, person.name)) &&
        (!students.some((n) => studentNameKey(m.card ?? '').includes(studentNameKey(n))) ||
          /助教|班主任|老师/u.test(m.card ?? '')),
    );
  if (candidates.length > 1) {
    const preferred = candidates.filter((m) =>
      (role === '班级助教' ? /助教|班主任/u : /老师/u).test(m.card ?? ''),
    );
    if (preferred.length === 1) candidates = preferred;
  }
  if (candidates.length === 1) return { qqId: candidates[0]!.userId, name: person.name, role };
}

/** One shared service owns preview/confirm for both the website and private QQ. */
export class ClassEnrollmentService {
  private readonly db: DatabaseSync;
  private readonly listeners = new Set<() => Promise<void> | void>();
  private readonly files: string[];
  private readonly now: () => number;
  public constructor(
    private readonly options: {
      configFile: string;
      teachingFile: string;
      thresholdsFile: string;
      accountsFile: string;
      databaseFile: string;
      store: ClassOpsStore;
      discover: EnrollmentDiscovery;
      parse: EnrollmentParser;
      now?: () => number;
    },
  ) {
    this.now = options.now ?? Date.now;
    mkdirSync(path.dirname(options.databaseFile), { recursive: true });
    this.db = new DatabaseSync(options.databaseFile);
    this.db.exec(`PRAGMA journal_mode=WAL;PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS enrollment_drafts(id TEXT PRIMARY KEY,actor TEXT NOT NULL,status TEXT NOT NULL,input TEXT NOT NULL,plan TEXT,result TEXT,until_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS enrollment_journal(id TEXT PRIMARY KEY,files TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS enrollment_actor ON enrollment_drafts(actor,until_at);`);
    this.files = [
      options.configFile,
      options.teachingFile,
      options.thresholdsFile,
      options.accountsFile,
    ];
    this.recover();
  }
  public close(): void {
    this.db.close();
  }
  public onApplied(fn: () => Promise<void> | void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private read(file: string): string {
    return existsSync(file) ? readFileSync(file, 'utf8') : '{}';
  }
  private revision(): string {
    return hash(JSON.stringify(this.files.map((f) => this.read(f))));
  }
  private config(): ClassOpsConfig {
    return classOpsConfigSchema.parse(JSON.parse(this.read(this.options.configFile)));
  }
  private row(actor: string, id: string): DraftRow {
    const row = this.db
      .prepare('SELECT * FROM enrollment_drafts WHERE actor=? AND id=?')
      .get(actor, id) as unknown as DraftRow | undefined;
    if (!row) throw Error('找不到这份开班草稿，请重新粘贴资料。');
    return row;
  }
  private latest(actor: string): DraftRow | undefined {
    return this.db
      .prepare(
        "SELECT * FROM enrollment_drafts WHERE actor=? AND status IN ('collecting','preview') AND until_at>? ORDER BY rowid DESC LIMIT 1",
      )
      .get(actor, this.now()) as unknown as DraftRow | undefined;
  }
  private recover(): void {
    const lockFile = this.options.databaseFile + '.lock';
    if (existsSync(lockFile)) {
      const pid = Number(readFileSync(lockFile, 'utf8'));
      if (Number.isSafeInteger(pid) && pid > 0) {
        let alive = true;
        try {
          process.kill(pid, 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') alive = false;
        }
        if (!alive) unlinkSync(lockFile);
      }
    }
    const rows = this.db
      .prepare(
        "SELECT d.*,j.files FROM enrollment_drafts d JOIN enrollment_journal j ON d.id=j.id WHERE status='applying'",
      )
      .all() as unknown as Array<DraftRow & { files: string }>;
    for (const row of rows) {
      const files = JSON.parse(row.files) as FileState[];
      // Never overwrite an unrelated operator's change after a crash.
      if (files.some((f) => ![f.before, f.after].includes(this.read(f.file)))) {
        this.db
          .prepare("UPDATE enrollment_drafts SET status='needs_review' WHERE id=?")
          .run(row.id);
        continue;
      }
      if (files.every((f) => this.read(f.file) === f.after)) {
        const plan = JSON.parse(row.plan!) as Plan;
        if (plan.group) {
          if (plan.binding) this.options.store.applyWebsiteRoster(plan.group.id, plan.imported);
          else this.options.store.initializeAddedClass(plan.group, plan.imported, row.actor);
        }
        this.db.prepare("UPDATE enrollment_drafts SET status='applied' WHERE id=?").run(row.id);
        continue;
      }
      for (const file of files) writeJsonAtomic(file.file, JSON.parse(file.before));
      this.db
        .prepare("UPDATE enrollment_drafts SET status='collecting',plan=NULL WHERE id=?")
        .run(row.id);
    }
    if (rows.length)
      this.options.store.config.groups.splice(
        0,
        this.options.store.config.groups.length,
        ...this.config().groups,
      );
  }
  public async preview(actor: string, text: string, id?: string): Promise<EnrollmentPreview> {
    if (!text.trim() || text.length > 30000) throw Error('请粘贴班级资料，最多30000字。');
    const old = id ? this.row(actor, id) : undefined;
    if (old && !['collecting', 'preview'].includes(old.status))
      throw Error('这份草稿已处理，请重新创建预览。');
    const previous = old ? enrollmentInputSchema.parse(JSON.parse(old.input)) : {};
    // Editing revokes the old consent token before any asynchronous model or website call.
    if (old)
      this.db
        .prepare("UPDATE enrollment_drafts SET status='collecting',plan=NULL WHERE id=?")
        .run(old.id);
    const input = enrollmentInputSchema.parse(await this.options.parse(text, previous));
    if (input.roster) input.roster = studentNames(input.roster);
    const token = randomUUID();
    const empty: EnrollmentPreview = {
      id: token,
      classCode: input.classCode,
      name: input.name,
      groupId: input.groupId,
      schedule: input.schedule,
      staff: [],
      active: 0,
      matched: 0,
      unmatched: [],
      inactive: [],
      thresholds: parseThresholds(input.thresholds ?? DEFAULT_THRESHOLDS),
      appConnected: false,
      missing: [],
      warnings: [],
      ready: false,
      defaults: ['APP定时统计（接通数据后）', '日精进收集', '接龙收集'],
    };
    if (!input.classCode) empty.missing.push('班号，例如 M1-2655');
    if (!input.groupId) empty.missing.push('QQ群号');
    if (!input.assistant) empty.missing.push('负责助教的名字');
    const config = this.config();
    const duplicate = config.groups.find(
      (g) => input.groupId === g.id || input.classCode === g.classCode,
    );
    if (duplicate)
      empty.missing.push(`${duplicate.classCode} 已存在，请到“班级设置”修改，不能重复新增。`);
    const revision = this.revision();
    let plan: Plan = { preview: empty, input, imported: [], revision };
    if (input.classCode && input.groupId && !duplicate) {
      try {
        plan = this.plan(
          input,
          token,
          revision,
          await this.options.discover(input, config),
          config,
        );
      } catch (error) {
        empty.missing.push(
          error instanceof Error ? error.message : '群资料暂时读取失败，请重试预览。',
        );
      }
    }
    // Always revoke the previous preview immediately, even when an edit needs more information.
    this.db
      .prepare(
        'INSERT INTO enrollment_drafts VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,input=excluded.input,plan=excluded.plan,result=NULL,until_at=excluded.until_at',
      )
      .run(
        token,
        actor,
        plan.preview.ready ? 'preview' : 'collecting',
        JSON.stringify(input),
        JSON.stringify(plan),
        null,
        this.now() + 30 * 60000,
      );
    if (old)
      this.db.prepare("UPDATE enrollment_drafts SET status='superseded' WHERE id=?").run(old.id);
    return plan.preview;
  }
  private plan(
    input: EnrollmentInput,
    id: string,
    revision: string,
    facts: EnrollmentFacts,
    config: ClassOpsConfig,
  ): Plan {
    if (facts.group.id !== input.groupId) throw Error('返回的QQ群与提供的群号不一致，请重试。');
    const missing: string[] = [],
      warnings = [...facts.warnings],
      staff: Staff[] = [],
      display: EnrollmentPreview['staff'] = [];
    let manager: Staff | undefined;
    for (const [key, role] of [
      ['textTeacher', '文本课老师'],
      ['performanceTeacher', '表演课老师'],
      ['assistant', '班级助教'],
    ] as const) {
      const person = input[key],
        resolved = resolvePerson(person, role, facts, config, [
          ...(input.roster ?? []),
          ...(facts.mst?.students.map((s) => s.name) ?? []),
        ]);
      if (!person) {
        if (key === 'assistant') missing.push('负责助教的名字');
        continue;
      }
      display.push({
        name: person.name,
        role,
        matched: Boolean(resolved),
        ...(resolved ? { qqId: resolved.qqId } : {}),
      });
      if (!resolved) {
        if (key === 'assistant')
          missing.push(
            `请补充助教 ${person.name} 的QQ号，或核对他是否已进群（同名学生不会被当成助教）。`,
          );
        else warnings.push(`${person.name} 的QQ暂未确认，老师姓名已保留，不影响先开班。`);
      } else if (key === 'assistant') {
        manager = resolved;
        staff.push(resolved);
      } else {
        const existing = staff.find((s) => s.qqId === resolved.qqId);
        if (existing) existing.role = '文本课老师兼表演课老师';
        else staff.push(resolved);
      }
    }
    if (manager && staff.some((s) => s.qqId === manager.qqId && s !== manager))
      missing.push('老师与助教指向同一个QQ，请核对负责助教。');
    const selected = new Set((input.roster ?? []).map(studentNameKey));
    const sourceRows = facts.mst?.students ?? [];
    const allNames = [
      ...sourceRows.map((s) => s.name),
      ...(input.roster ?? []).filter(
        (n) => !sourceRows.some((s) => studentNameKey(s.name) === studentNameKey(n)),
      ),
    ];
    if (new Set(sourceRows.map((s) => studentNameKey(s.name))).size !== sourceRows.length)
      missing.push('后台有同名学生，请核对同名学生的编号后再开通。');
    const detail = {
      students: allNames.map((name, i) => ({
        id:
          sourceRows.find((s) => studentNameKey(s.name) === studentNameKey(name))?.uid ??
          String(9000000000000 + i),
        name,
        status: 'active',
        qq: '',
      })),
    };
    let imported: OpsStudent[] = [];
    if (allNames.length)
      imported = planWebsiteRoster(
        detail,
        facts.group.id,
        [],
        facts.members,
        new Set([...staff.map((s) => s.qqId), config.ownerQq]),
      ).importedRoster.map((s) => ({ ...s, active: selected.has(studentNameKey(s.name)) ? 1 : 0 }));
    if (!input.roster)
      warnings.push(
        '还没提供本班在读名单：先导入后台名单，开通后由助教勾选，在确认在读前不计入提醒。',
      );
    const active = imported.filter((s) => s.active),
      unmatched = active.filter((s) => s.qqId.startsWith('site:')).map((s) => s.name);
    if (unmatched.length)
      warnings.push('QQ待核对的学生保留在名单中；已匹配的学生正常使用，不会乱艾特。');
    if (
      input.roster?.some(
        (n) => !sourceRows.some((s) => studentNameKey(s.name) === studentNameKey(n)),
      ) &&
      facts.mst
    )
      warnings.push('部分在读学生尚未出现在迈斯通中，已保留在本班名单，APP数据待同步。');
    const thresholds = parseThresholds(input.thresholds ?? DEFAULT_THRESHOLDS);
    if (!input.thresholds)
      warnings.push(
        `APP达标线暂用默认 ${thresholds.minutes}分钟／${thresholds.recordings}次／${thresholds.validRate}%，可在确认前修改。`,
      );
    warnings.push('考核预约自动提醒需接入具体排期；每周上课时间不会被当作考核预约。');
    const group: Group | undefined = manager
      ? {
          id: facts.group.id,
          name: input.name || facts.group.name,
          classCode: input.classCode!,
          managerQq: manager.qqId,
          statisticsOnly: false,
          classSchedule: input.schedule,
          teacherNotes: display.filter((s) => !s.matched).map((s) => s.role + '：' + s.name),
          staff,
          roster: imported
            .filter((s) => /^\d+$/u.test(s.qqId))
            .map((s) => ({
              name: s.name,
              qqId: s.qqId,
              displayName: s.displayName,
              active: Boolean(s.active),
            })),
        }
      : undefined;
    if (group) classOpsConfigSchema.parse({ ...config, groups: [...config.groups, group] });
    return {
      input,
      group,
      imported,
      mstClassId: facts.mst?.id,
      revision,
      preview: {
        id,
        classCode: input.classCode,
        name: group?.name ?? input.name ?? facts.group.name,
        groupId: facts.group.id,
        schedule: input.schedule,
        staff: display,
        active: active.length,
        matched: active.length - unmatched.length,
        unmatched,
        inactive: imported.filter((s) => !s.active).map((s) => s.name),
        thresholds,
        appConnected: Boolean(facts.mst),
        missing,
        warnings,
        ready: missing.length === 0 && Boolean(group),
        defaults: ['APP定时统计（接通数据后）', '日精进收集', '接龙收集'],
      },
    };
  }
  public cancel(actor: string, id: string): void {
    const row = this.row(actor, id);
    if (['applying', 'applied'].includes(row.status))
      throw Error('该班已开始开通，不能把取消当作撤销已生效的班级。');
    this.db.prepare("UPDATE enrollment_drafts SET status='cancelled' WHERE id=?").run(id);
  }
  public async confirm(actor: string, id: string): Promise<EnrollmentResult> {
    const row = this.row(actor, id);
    if ((JSON.parse(row.input) as { operation?: string }).operation === 'mst-binding')
      throw Error('请在班级设置中确认迈斯通接入。');
    if (row.status === 'applied' && row.result) {
      const result = JSON.parse(row.result) as EnrollmentResult;
      return result.runtimeApplied ? result : this.activate(result);
    }
    if (row.status !== 'preview' || row.until_at < this.now() || !row.plan)
      throw Error('预览已失效或资料还没补全，请重新预览；没有新增班级。');
    const plan = JSON.parse(row.plan) as Plan;
    if (!plan.group || !plan.preview.ready) throw Error('请先补全预览中的必要信息。');
    const lockFile = this.options.databaseFile + '.lock';
    let lock: number;
    try {
      lock = openSync(lockFile, 'wx', 0o600);
      writeSync(lock, String(process.pid));
    } catch {
      throw Error('另一份开班申请正在保存，请稍后再确认；不要重复新增。');
    }
    let result: EnrollmentResult;
    try {
      if (plan.revision !== this.revision())
        throw Error('班级或账号刚刚发生变化，请重新预览，原有设置不会被覆盖。');
      const raw = JSON.parse(this.read(this.options.configFile)) as ClassOpsConfig;
      if (raw.groups.some((g) => g.id === plan.group!.id || g.classCode === plan.group!.classCode))
        throw Error('这个班已经开通，请直接查看班级设置。');
      raw.groups.push(plan.group);
      classOpsConfigSchema.parse(raw);
      const teaching = JSON.parse(this.read(this.options.teachingFile)) as {
        enabled?: boolean;
        additionalClasses?: unknown[];
      };
      if (plan.mstClassId) {
        if (teaching.enabled !== true) throw Error('APP数据接入配置发生变化，请重新预览。');
        teaching.additionalClasses ??= [];
        teaching.additionalClasses.push({
          groupId: plan.group.id,
          classCode: plan.group.classCode,
          classId: 0,
          dataSource: 'mst',
          mstClassId: plan.mstClassId,
        });
      }
      const thresholds = JSON.parse(this.read(this.options.thresholdsFile)) as Record<
        string,
        unknown
      >;
      thresholds[plan.group.id] = plan.preview.thresholds;
      const savedAccounts = JSON.parse(this.read(this.options.accountsFile)) as
        | {
            individual?: Array<{
              username: string;
              qqId: string;
              salt: string;
              hash: string;
              groupId?: string;
              groupIds?: string[];
            }>;
            shared?: unknown;
          }
        | unknown[];
      const accounts = Array.isArray(savedAccounts)
        ? {
            individual: savedAccounts as Array<{
              username: string;
              qqId: string;
              salt: string;
              hash: string;
              groupId?: string;
              groupIds?: string[];
            }>,
          }
        : savedAccounts;
      accounts.individual ??= [];
      const existing = accounts.individual.find((a) => a.qqId === plan.group!.managerQq);
      if (!existing && accounts.individual.some((a) => a.username === plan.group!.managerQq))
        throw Error('助教账号名称冲突，请先核对现有账号。');
      const password = existing ? undefined : randomBytes(9).toString('base64url');
      const salt = existing?.salt ?? randomBytes(16).toString('hex');
      const account = existing ?? {
        username: plan.group.managerQq!,
        qqId: plan.group.managerQq!,
        salt,
        hash: scryptSync(password!, salt, 32).toString('hex'),
        groupIds: [],
      };
      account.groupIds = [
        ...new Set([
          ...(account.groupIds ?? (account.groupId ? [account.groupId] : [])),
          plan.group.id,
        ]),
      ];
      if (!existing) accounts.individual.push(account);
      result = {
        id,
        classCode: plan.group.classCode,
        groupId: plan.group.id,
        name: plan.group.name,
        active: plan.preview.active,
        unmatched: plan.preview.unmatched,
        appConnected: Boolean(plan.mstClassId),
        runtimeApplied: false,
        account: {
          username: account.username,
          created: !existing,
          ...(password ? { initialPassword: password } : {}),
        },
        message: '',
      };
      const next = [raw, teaching, thresholds, accounts];
      const files = this.files.map((file, i) => ({
        file,
        before: this.read(file),
        after: JSON.stringify(next[i], null, 2) + '\n',
      }));
      this.db.prepare('INSERT INTO enrollment_journal VALUES (?,?)').run(id, JSON.stringify(files));
      this.db
        .prepare("UPDATE enrollment_drafts SET status='applying',result=? WHERE id=?")
        .run(JSON.stringify(result), id);
      let initialized = false;
      try {
        for (const [i, file] of files.entries()) writeJsonAtomic(file.file, next[i]);
        if (plan.mstClassId) readTeachingConfigs(this.options.teachingFile, raw);
        this.options.store.initializeAddedClass(plan.group, plan.imported, actor);
        initialized = true;
        this.db.prepare("UPDATE enrollment_drafts SET status='applied' WHERE id=?").run(id);
      } catch (error) {
        if (!initialized) {
          for (const file of files)
            if (this.read(file.file) === file.after)
              writeJsonAtomic(file.file, JSON.parse(file.before));
          this.db
            .prepare("UPDATE enrollment_drafts SET status='collecting',plan=NULL WHERE id=?")
            .run(id);
        }
        throw error;
      }
    } finally {
      closeSync(lock);
      unlinkSync(lockFile);
    }
    return this.activate(result);
  }
  private async notifyApplied(): Promise<boolean> {
    let applied = true;
    for (const notify of this.listeners) {
      try {
        await notify();
      } catch {
        applied = false;
      }
    }
    return applied;
  }
  public async previewMstBinding(actor: string, groupId: string): Promise<MstBindingPreview> {
    const revision = this.revision(),
      config = this.config();
    const group = config.groups.find((g) => g.id === groupId);
    if (!group || this.options.store.isGraduated(groupId) || group.statisticsOnly)
      throw Error('请从正在使用的班级设置发起接入。');
    const facts = await this.options.discover({ groupId, classCode: group.classCode }, config);
    if (facts.group.id !== groupId) throw Error('QQ群资料不一致，请重新核对。');
    if (!facts.mst)
      throw Error(facts.warnings.join('；') || '未找到本班迈斯通资料，请确认已建班后重试。');
    if (revision !== this.revision()) throw Error('班级资料刚刚发生变化，请重新查找。');
    const local = this.options.store.students(groupId);
    const planned = planWebsiteRoster(
      {
        students: facts.mst.students.map((s) => ({
          id: s.uid,
          name: s.name,
          status: 'active',
          qq: '',
        })),
      },
      groupId,
      local,
      facts.members,
      new Set(group.staff.map((s) => s.qqId)),
    );
    const unmatched = planned.importedRoster
      .filter((s) => !/^\d{5,12}$/u.test(s.qqId))
      .map((s) => s.name);
    const preview: MstBindingPreview = {
      id: randomUUID(),
      groupId,
      classCode: group.classCode,
      sourceName: facts.mst.name,
      mstClassId: facts.mst.id,
      total: planned.importedRoster.length,
      matched: planned.importedRoster.length - unmatched.length,
      unmatched,
      warnings: facts.warnings,
    };
    const plan: BindingPlan = {
      binding: true,
      preview,
      group,
      imported: planned.importedRoster,
      revision,
      rosterRevision: hash(JSON.stringify(local)),
    };
    this.db
      .prepare('INSERT INTO enrollment_drafts VALUES (?,?,?,?,?,?,?)')
      .run(
        preview.id,
        actor,
        'binding_preview',
        JSON.stringify({ operation: 'mst-binding' }),
        JSON.stringify(plan),
        null,
        this.now() + 15 * 60_000,
      );
    return preview;
  }
  public async confirmMstBinding(actor: string, id: string) {
    let row = this.row(actor, id);
    if ((JSON.parse(row.input) as { operation?: string }).operation !== 'mst-binding')
      throw Error('请重新查找本班迈斯通班级。');
    if (row.status === 'applying') {
      if (existsSync(this.options.databaseFile + '.lock'))
        throw Error('另一项班级操作正在保存，请稍后重试。');
      this.recover();
      row = this.row(actor, id);
    }
    const plan = JSON.parse(row.plan!) as BindingPlan;
    if (row.status === 'applied') {
      const saved = JSON.parse(row.result!) as MstBindingPreview & {
        runtimeApplied: boolean;
        message: string;
      };
      if (!saved.runtimeApplied) {
        saved.runtimeApplied = await this.notifyApplied();
        this.db
          .prepare('UPDATE enrollment_drafts SET result=? WHERE id=?')
          .run(JSON.stringify(saved), id);
      }
      return saved;
    }
    if (row.status !== 'binding_preview' || row.until_at <= this.now())
      throw Error('预览已失效，请重新查找；原有班级不变。');
    const lockFile = this.options.databaseFile + '.lock';
    let lock: number;
    try {
      lock = openSync(lockFile, 'wx', 0o600);
      writeSync(lock, String(process.pid));
    } catch {
      throw Error('另一项班级操作正在保存，请稍后重试。');
    }
    let result: MstBindingPreview & { runtimeApplied: boolean; message: string };
    try {
      if (
        plan.revision !== this.revision() ||
        plan.rosterRevision !== hash(JSON.stringify(this.options.store.students(plan.group.id)))
      )
        throw Error('班级资料或在读设置已有变化，请重新预览，原设置不会被覆盖。');
      if (this.options.store.isGraduated(plan.group.id)) throw Error('本班已结班，未修改接入。');
      const before = this.read(this.options.teachingFile);
      const teaching = JSON.parse(before) as {
        enabled?: boolean;
        groupId?: string;
        dataSource?: string;
        mstClassId?: number;
        classId?: number;
        additionalClasses?: Array<Record<string, unknown>>;
      };
      if (teaching.enabled !== true) throw Error('APP数据源尚未启用，原有班级不变。');
      teaching.additionalClasses ??= [];
      const current =
        teaching.groupId === plan.group.id
          ? teaching
          : teaching.additionalClasses.find((c) => c.groupId === plan.group.id);
      if (current?.mstClassId && current.mstClassId !== plan.preview.mstClassId)
        throw Error('本班已绑定另一个迈斯通班级，请核对后再操作。');
      const entry = {
        ...(current ?? {}),
        groupId: plan.group.id,
        classCode: plan.group.classCode,
        classId: current?.classId ?? 0,
        dataSource: 'mst',
        mstClassId: plan.preview.mstClassId,
      };
      if (teaching.groupId === plan.group.id) Object.assign(teaching, entry);
      else if (current) Object.assign(current, entry);
      else teaching.additionalClasses.push(entry);
      const after = JSON.stringify(teaching, null, 2) + '\n';
      result = { ...plan.preview, runtimeApplied: false, message: '名单与绑定已保存。' };
      this.db
        .prepare('INSERT INTO enrollment_journal VALUES (?,?)')
        .run(id, JSON.stringify([{ file: this.options.teachingFile, before, after }]));
      this.db
        .prepare("UPDATE enrollment_drafts SET status='applying',result=? WHERE id=?")
        .run(JSON.stringify(result), id);
      let initialized = false;
      try {
        writeJsonAtomic(this.options.teachingFile, teaching);
        readTeachingConfigs(this.options.teachingFile, this.config());
        this.options.store.applyWebsiteRoster(plan.group.id, plan.imported);
        initialized = true;
        this.db.prepare("UPDATE enrollment_drafts SET status='applied' WHERE id=?").run(id);
      } catch (error) {
        if (initialized)
          throw Error('名单与绑定已保存，接入确认暂未完成，请稍后点击原确认按钮重试。', {
            cause: error,
          });
        if (this.read(this.options.teachingFile) === after)
          writeJsonAtomic(this.options.teachingFile, JSON.parse(before));
        this.db.prepare("UPDATE enrollment_drafts SET status='binding_preview' WHERE id=?").run(id);
        this.db.prepare('DELETE FROM enrollment_journal WHERE id=?').run(id);
        throw error;
      }
    } finally {
      closeSync(lock);
      unlinkSync(lockFile);
    }
    result.runtimeApplied = await this.notifyApplied();
    result.message = result.runtimeApplied
      ? `${result.classCode} 已绑定迈斯通并同步${result.total}人，QQ待核对${result.unmatched.length}人。`
      : '资料已保存，实时接入尚未完成，请点击重新检查接入；不要重复建班。';
    this.db
      .prepare('UPDATE enrollment_drafts SET result=? WHERE id=?')
      .run(JSON.stringify(result), id);
    return result;
  }
  public mstBindingGroup(actor: string, id: string): string {
    const row = this.row(actor, id);
    if ((JSON.parse(row.input) as { operation?: string }).operation !== 'mst-binding' || !row.plan)
      throw Error('请重新查找本班迈斯通班级。');
    return (JSON.parse(row.plan) as BindingPlan).group.id;
  }
  private async activate(result: EnrollmentResult): Promise<EnrollmentResult> {
    result.runtimeApplied = await this.notifyApplied();
    result.message = result.runtimeApplied
      ? `${result.classCode} 已开通，${result.active}人本班在读，QQ待核对${result.unmatched.length}人。`
      : `${result.classCode} 的资料已保存，但实时接入未完成；请勿重复新增，联系King查看开通结果。`;
    this.db
      .prepare('UPDATE enrollment_drafts SET result=? WHERE id=?')
      .run(JSON.stringify(result), result.id);
    return result;
  }
  public async handlePrivate(qqId: string, text: string): Promise<string | undefined> {
    const config = this.config();
    if (qqId !== config.ownerQq && !config.groups.some((g) => g.staff.some((s) => s.qqId === qqId)))
      return;
    const actor = 'qq:' + qqId,
      current = this.latest(actor);
    if (!current && !enrollmentSignal(text)) return;
    if (current && enrollmentCancellation(text)) {
      this.cancel(actor, current.id);
      return '已取消这次开班，原有班级没有变化。';
    }
    if (current && enrollmentConfirmation(text)) {
      const result = await this.confirm(actor, current.id);
      return (
        result.message +
        '\n' +
        (result.unmatched.length
          ? 'QQ待核对：' + result.unmatched.join('、') + '。已匹配的学生正常使用。\n'
          : '') +
        (result.account.created
          ? `助教看板账号：${result.account.username}\n初始密码：${result.account.initialPassword}\n请转交给本班助教，首次登录后修改密码。`
          : '助教沿用原账号密码，已追加本班。') +
        '\n看板：https://10-2-0-10.tailf431df.ts.net/admin/ops'
      );
    }
    const preview = await this.preview(actor, text, current?.id);
    return formatEnrollmentPreview(preview);
  }
}
export function formatEnrollmentPreview(p: EnrollmentPreview): string {
  return [
    `${p.classCode ?? '新班'} 开班预览`,
    p.name,
    p.groupId ? 'QQ群：' + p.groupId : '',
    p.schedule ? '上课时间：' + p.schedule : '',
    ...p.staff.map(
      (s) => `${s.role}：${s.name}${s.qqId ? '（QQ ' + s.qqId + '）' : '（QQ待核对）'}`,
    ),
    `本班在读${p.active}人，QQ已匹配${p.matched}人。`,
    p.unmatched.length ? '待核对：' + p.unmatched.join('、') : '',
    p.inactive.length ? '将设为非本班在读：' + p.inactive.join('、') : '',
    `APP标准：${p.thresholds.minutes}分钟／${p.thresholds.recordings}次／${p.thresholds.validRate}%`,
    ...p.warnings,
    ...p.missing.map((s) => '还需要：' + s),
    p.ready
      ? '核对无误后回复“确认开通”；要改哪里直接告诉我，或回复“取消”。'
      : '只需补充上面缺少的信息，已有资料我会保留。',
  ]
    .filter(Boolean)
    .join('\n');
}
export function enrollmentErrorMessage(error: unknown): string {
  if (
    error instanceof Error &&
    !('code' in error) &&
    !['ZodError', 'SyntaxError'].includes(error.name) &&
    /[\u4e00-\u9fff]/u.test(error.message) &&
    error.message.length < 500
  )
    return error.message;
  return '开班暂未完成，请保留当前页面并重试；仍有问题时联系King查看开通记录。';
}
