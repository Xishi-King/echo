import { Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { CLASSES_PAGE, CLASSES_SCRIPT } from '../src/admin/classes-page.js';
import {
  CLOSURE_LEAVE_LABELS,
  CLOSURE_PROGRESS_LABELS,
  CLOSURE_STATE_LABELS,
} from '../src/admin/closure-labels.js';
import type { ClosureLeaveState, ClosureState } from '../src/class-ops/class-closure.js';

describe('rc.12 班级结课界面', () => {
  it('脚本可以解析，且只走结课六接口，不回到旧结班入口', () => {
    expect(() => new Script(CLASSES_SCRIPT)).not.toThrow();
    for (const path of [
      '/closure/preview',
      '/closure/prepare',
      '/closure/status',
      '/closure/export',
      '/closure/commit',
      '/closure/cancel',
    ])
      expect(CLASSES_SCRIPT).toContain(path);
    expect(CLASSES_SCRIPT).not.toContain('/graduation');
    expect(CLASSES_SCRIPT).not.toContain('innerHTML');
    // 结课卡由页面脚本按班插入，入口仍然挂在现有的班级设置页上。
    expect(CLASSES_SCRIPT).toContain('班级结课');
    expect(CLASSES_PAGE).toContain('/admin/classes/app.js');
  });

  it('导出类别默认全部不选，未选任何类别不能准备导出', () => {
    // 服务端也会拒绝空选择，界面这一层只负责不让人误以为默认已勾。
    expect(CLASSES_SCRIPT).toContain('box.checked=false');
    expect(CLASSES_SCRIPT).toMatch(/prepare\.disabled=true/u);
    // 类别由后端 preview 返回，界面不写死清单
    expect(CLASSES_SCRIPT).toContain('preview.categories');
  });

  it('必须先下载、再勾选已保存、再输入准确班号，才允许最终清空', () => {
    expect(CLASSES_SCRIPT).toContain('先下载导出包，才能勾选这一步');
    // 没下载过就勾不动；服务端已经记过「已保存」时是已勾选且锁住，不会要求重复下载。
    expect(CLASSES_SCRIPT).toMatch(/savedBox\.disabled=alreadySaved\|\|!downloaded/u);
    expect(CLASSES_SCRIPT).toMatch(/savedBox\.checked=alreadySaved/u);
    expect(CLASSES_SCRIPT).toContain('上次的「已保存」已经记在服务端');
    expect(CLASSES_SCRIPT).toContain("confirmBox.value.trim()!=='结课 '+g.classCode");
    expect(CLASSES_SCRIPT).toContain('saved:true');
  });

  it('界面上明确说清未勾选的类别也会删除，并会自动退群', () => {
    expect(CLASSES_SCRIPT).toContain('未勾选的类别同样会删除');
    expect(CLASSES_SCRIPT).toContain('自动退出本班 QQ 群');
    expect(CLASSES_SCRIPT).toContain('未勾选的导出类别也会删除');
  });

  it('只有 confirmed 才能说已退群，其余状态如实说明', () => {
    expect(CLOSURE_LEAVE_LABELS.confirmed).toBe('已退群');
    for (const state of ['not_started', 'uncertain', 'failed'] as const)
      expect(CLOSURE_LEAVE_LABELS[state]).not.toContain('已退群');
    expect(CLOSURE_LEAVE_LABELS.uncertain).toContain('确认');
    expect(CLASSES_SCRIPT).toContain('不会自动重试');
    expect(CLASSES_SCRIPT).toContain('不能当作已完成');
  });

  it('上次只清了一半时可以直接重试，退群未知才只读核对', () => {
    // 后端 commit 允许 state=partial 且 purgeDone=false 时重跑（导出包与「已保存」都还在），
    // 界面不能把用户卡在只读状态。
    expect(CLASSES_SCRIPT).toContain('if(!op.purgeDone)');
    expect(CLASSES_SCRIPT).toContain('重新尝试清空并退群');
    expect(CLASSES_SCRIPT).toContain('重试最终清空');
    // 已经清完、只剩退群没确认时不给重试按钮，只说清这一步要人工核对。
    expect(CLASSES_SCRIPT).toContain('只剩退群没确认');
    // 重试复用同一份 commit 调用与确认语句，不另开一条删除路径。
    expect(CLASSES_SCRIPT.match(/\/closure\/commit/gu) ?? []).toHaveLength(1);
    expect(CLASSES_SCRIPT).toContain("confirmBox.value.trim()!=='结课 '+g.classCode");
  });

  it('重试反复失败时能取消并恢复本班，退群未知则不给这条路', () => {
    // 后端现在允许 partial && !purgeDone 取消（恢复原 freeze/pause、删归档）；
    // purgeDone=true 仍拒绝，所以界面只在 !purgeDone 分支给取消。
    // 用库里独有的文案当右边界，别按 '}else{' 切：分支里可能还有嵌套 if/else。
    const branch = CLASSES_SCRIPT.split('if(!op.purgeDone){')[1]?.split('本班在线业务数据已经清空')[0] ?? '';
    expect(branch).toContain('取消并恢复本班');
    expect(branch).toContain('外部资料可能已经被部分清理');
    // 取消走的是同一个 /closure/cancel，不新开删除通道。
    expect(CLASSES_SCRIPT.match(/\/closure\/cancel/gu) ?? []).toHaveLength(1);
    // 「只剩退群没确认」那句在 else 分支里，排在取消按钮之后：
    // 说明取消只在 !purgeDone 这一支，退群未知时没有这条路。
    const cancelAt = CLASSES_SCRIPT.indexOf('取消并恢复本班');
    const purgeDoneAt = CLASSES_SCRIPT.indexOf('只剩退群没确认');
    expect(cancelAt).toBeGreaterThan(-1);
    expect(purgeDoneAt).toBeGreaterThan(cancelAt);
  });

  it('导出覆盖与缺口在最终确认前就看得见，不只看 ZIP 里的 manifest', () => {
    // 服务端 prepare 后给出 coverage:{[类别]:{included,missing,complete}}，界面必须直接展示。
    expect(CLASSES_SCRIPT).toContain('op.coverage');
    expect(CLASSES_SCRIPT).toContain('已完整导出');
    expect(CLASSES_SCRIPT).toContain('没进包的原因：');
    // 缺口不能静默：要明确说这些资料同样会被删除，需要就自己先留存。
    expect(CLASSES_SCRIPT).toContain('没能完整进包');
    expect(CLASSES_SCRIPT).toContain('最终确认后删除');
    // 类别中文名用服务端 preview 给的，不在界面另写一套。
    expect(CLASSES_SCRIPT).toContain('categoryLabels[item.key]=item.label');
    expect(CLASSES_SCRIPT).toContain('categoryLabels[key]||key');
    // 没有 coverage 时不能编造一个“完整”，直接不显示这块。
    expect(CLASSES_SCRIPT).toContain('if(!cov)return null');
  });

  it('状态与进度说法覆盖后端全部枚举，不把失败写成完成', () => {    const states: ClosureState[] = [
      'preparing',
      'export_ready',
      'closing',
      'partial',
      'completed',
      'cancelled',
      'expired',
    ];
    for (const state of states) expect(CLOSURE_STATE_LABELS[state]).toBeTruthy();
    const leaves: ClosureLeaveState[] = ['not_started', 'confirmed', 'uncertain', 'failed'];
    for (const leave of leaves) expect(CLOSURE_LEAVE_LABELS[leave]).toBeTruthy();
    expect(CLOSURE_PROGRESS_LABELS.external).toContain('外部资料');
    expect(CLOSURE_PROGRESS_LABELS.database).toContain('在线业务数据');
    expect(CLOSURE_PROGRESS_LABELS.leave).toContain('退出本班');
    expect(CLASSES_SCRIPT).toContain('结课没有全部完成');
  });
});
