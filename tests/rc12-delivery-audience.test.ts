import { describe, expect, it } from 'vitest';
import { classStaffAudience } from '../src/class-ops/delivery-audience.js';

describe('rc.12 老师与助教同收的收件范围', () => {
  it('本班老师、教师、主讲、助教都收，同一人多个角色只收一条', () => {
    const audience = classStaffAudience({
      ownerQq: '800',
      managers: ['900'],
      staff: [
        { qqId: '900', name: '陈', role: '助教' },
        { qqId: '900', name: '陈', role: '文本课老师' },
        { qqId: '901', name: '王', role: '教师' },
        { qqId: '902', name: '李', role: '主讲' },
        { qqId: '903', name: '赵', role: '' },
      ],
    });
    // 顺序稳定：负责人 → 管理员 → staff 配置顺序；900 只出现一次。
    expect(audience).toEqual(['800', '900', '901', '902', '903']);
  });

  it('不合并跨班名单，也不把无效 QQ 发给占位符', () => {
    const classA = classStaffAudience({
      ownerQq: '800',
      staff: [
        { qqId: '900', name: '陈', role: '助教' },
        { qqId: 'site:7', name: '未绑定', role: '助教' },
      ],
    });
    const classB = classStaffAudience({
      ownerQq: '800',
      staff: [{ qqId: '950', name: '周', role: '文本课老师' }],
    });
    expect(classA).toEqual(['800', '900']);
    expect(classB).toEqual(['800', '950']);
    // 同一个老师带两个班时，两班各自单独收到自己班的事实，不合并成一条。
    expect(classA).not.toContain('950');
    expect(classB).not.toContain('900');
  });

  it('没有任何工作人员时只留负责人，不会凭空造收件人', () => {
    expect(classStaffAudience({ ownerQq: '800', staff: [] })).toEqual(['800']);
    expect(classStaffAudience({ staff: [] })).toEqual([]);
  });
});
