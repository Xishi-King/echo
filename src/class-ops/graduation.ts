import { createHash } from 'node:crypto';
import path from 'node:path';
import type { ClassOpsStore } from './store.js';
import type { GraduationFile, GraduationReflections } from './graduation-workbook.js';

type Phase = 'prepared' | 'sending' | 'delivered' | 'done';
type State = {
  phase: Phase;
  archive: GraduationFile;
  snapshot: string;
  at: string;
  receipts: Record<string, string>;
  handoffs?: string[];
};
const publicState = (state?: State) => state ? {
  phase: state.phase, fileName: path.basename(state.archive.file),
  delivered: Object.keys(state.receipts).length, at: state.at,
} : undefined;

export class ClassGraduationService {
  private readonly busy = new Set<string>();
  constructor(private readonly opts: {
    store: ClassOpsStore;
    checkDetached(groupId: string): Promise<void>;
    build(data: GraduationReflections): Promise<GraduationFile>;
    hash(file: string): Promise<string>;
    friends(): Promise<string[]>;
    sendFile(recipient: string, file: string): Promise<string>;
    handoffIds(groupId: string): Promise<string[]>;
    clearChatAndTeaching(groupId: string): Promise<void>;
  }) {}
  private teachers(groupId: string) {
    const group = this.opts.store.config.groups.find(g => g.id === groupId);
    if (!group) throw Error('班级不在授权范围内');
    const teachers = group.staff.filter(s => /老师|教师|主讲/u.test(s.role));
    return [...new Map(teachers.map(s => [s.qqId, s])).values()];
  }
  private key(groupId: string) { return 'graduation-flow:' + groupId; }
  private read(groupId: string): State | undefined {
    const raw = this.opts.store.getOperationalState(this.key(groupId));
    return raw ? JSON.parse(raw) as State : undefined;
  }
  private save(groupId: string, state: State) {
    this.opts.store.setOperationalState(this.key(groupId), JSON.stringify(state));
  }
  public preview(groupId: string) {
    const data = this.opts.store.graduationReflections(groupId);
    const state = this.read(groupId);
    return {
      classCode: data.classCode, confirmed: data.confirmed.length, review: data.review.length,
      teachers: this.teachers(groupId).map(s => s.name), state: publicState(state),
      pending: this.opts.store.queueInfo(groupId).pending, done: this.opts.store.isGraduated(groupId),
    };
  }
  public async run(groupId: string, confirmation: string) {
    const { store } = this.opts, teachers = this.teachers(groupId);
    const code = store.config.groups.find(g => g.id === groupId)!.classCode;
    if (confirmation !== '结班 ' + code) throw Error('班级确认语句不符');
    if (this.busy.has(groupId)) throw Error('本班已在处理结班，请不要重复提交');
    this.busy.add(groupId);
    try {
      let state = this.read(groupId);
      if (store.isGraduated(groupId)) return { ...publicState(state), phase: 'done' };
      if (!teachers.length) throw Error('本班没有已登记的老师，未清理任何数据');
      if (state?.phase === 'sending')
        throw Error('上次发文件的结果未确认，请先核对老师 QQ；不会自动重发或清理');
      await this.opts.checkDetached(groupId);
      if (store.queueInfo(groupId).pending) throw Error('还有消息待处理，请等统计完成后再结班');
      const data = store.graduationReflections(groupId);
      const digest = createHash('sha256').update(JSON.stringify(data)).digest('hex');
      if (!state) {
        const archive = await this.opts.build(data);
        state = { phase: 'prepared', archive, snapshot: digest, at: new Date().toISOString(), receipts: {} };
        this.save(groupId, state);
      }
      const sameSnapshot = () => store.queueInfo(groupId).pending === 0 &&
        createHash('sha256').update(JSON.stringify(store.graduationReflections(groupId))).digest('hex') === state!.snapshot;
      if (!sameSnapshot() || state.snapshot !== digest)
        throw Error('归档后有新数据，旧表不会触发清理；请先核对归档');
      if (await this.opts.hash(state.archive.file) !== state.archive.sha256)
        throw Error('已保存的表格校验不符，未清理原档案');
      if (state.phase === 'prepared') {
        const friendIds = new Set(await this.opts.friends());
        if (teachers.some(s => !friendIds.has(s.qqId)))
          throw Error('有本班老师尚未成为 Echo 好友，表已保存，原档案未清理');
        await this.opts.checkDetached(groupId);
        for (const teacher of teachers) {
          state.phase = 'sending';
          this.save(groupId, state); // durable before contacting QQ; do not replay after an uncertain outcome
          const receipt = await this.opts.sendFile(teacher.qqId, state.archive.file);
          if (!receipt) throw Error('QQ 没有确认文件发送，原档案未清理');
          state.receipts[teacher.qqId] = receipt;
          this.save(groupId, state);
        }
        state.phase = 'delivered';
        this.save(groupId, state);
      }
      if (state.phase !== 'delivered' || teachers.some(s => !state!.receipts[s.qqId]))
        throw Error('尚未确认所有本班老师的发送结果，不清理');
      await this.opts.checkDetached(groupId);
      if (!sameSnapshot() || await this.opts.hash(state.archive.file) !== state.archive.sha256)
        throw Error('数据或归档在发送后发生变化，暂停清理');
      if (!state.handoffs) {
        state.handoffs = await this.opts.handoffIds(groupId);
        this.save(groupId, state);
      }
      await this.opts.clearChatAndTeaching(groupId);
      if (!sameSnapshot()) throw Error('清理教学统计前发现有新数据，停止后续清理');
      store.clearGraduatedClass(groupId, state.handoffs);
      state.phase = 'done';
      state.handoffs = undefined;
      this.save(groupId, state);
      return publicState(state)!;
    } finally {
      this.busy.delete(groupId);
    }
  }
}
