import { describe, expect, it } from 'vitest';
import { planWebsiteRoster } from '../src/class-ops/website-roster.js';

const local = (name: string, qqId: string, active = 1) =>
  ({ groupId: 'test', name, qqId, active, displayName: name });
const row = (id: number, name: string, status: string, qq = '') => ({ id, name, status, qq });

describe('website enrollment roster', () => {
  it('excludes refunds and delayed students, and restores verified active students', () => {
    const plan = planWebsiteRoster({ students: [
      row(1, '在读学生', 'active', '99999'),
      row(2, '已退学生', 'refund'),
      row(3, '延期学生', 'delayed'),
      row(4, '复课学生', 'active'),
    ] }, 'test', [
      local('在读学生', '10001'), local('已退学生', '10002'),
      local('延期学生', '10003'), local('复课学生', '10004', 0),
      local('未返回学生', '10005'),
    ]);
    expect(plan.roster.map(({ qqId }) => qqId)).toEqual(['10001', '10004']);
    expect(plan.changes.map(({ qqId, active }) => [qqId, active]))
      .toEqual([['10002', 0], ['10003', 0], ['10004', 1]]);
  });

  it('includes new students in reports but binds QQ only if the group identity corroborates', () => {
    const plan = planWebsiteRoster({ students: [
      row(1, '新同学', 'active', '10001'), row(2, '另一位', 'active', '10002'),
      row(3, '管理员', 'active', '10003'),
    ] }, 'test', [], [
      { userId: '10001', card: '新同学Alice' }, { userId: '10002', card: '不是另一人' },
      { userId: '10003', card: '管理员' },
    ], new Set(['10003']));
    expect(plan.roster.map(({ qqId }) => qqId)).toEqual(['10001', 'site:2', 'site:3']);
    expect(plan.changes.map(({ qqId }) => qqId)).toEqual(['10001']);
  });

  it('does not bind a QQ number reused in the backend', () => {
    const plan = planWebsiteRoster({ students: [
      row(1, '新同学', 'active', '10001'), row(2, '另一位', 'active', '10001'),
    ] }, 'test', [], [{ userId: '10001', card: '新同学Alice' }]);
    expect(plan.roster.map(({ qqId }) => qqId)).toEqual(['site:1', 'site:2']);
    expect(plan.changes).toEqual([]);
  });

  it('rejects empty or ambiguous data instead of treating it as a roster update', () => {
    expect(() => planWebsiteRoster({ students: [] }, 'test', [])).toThrow();
    expect(() => planWebsiteRoster({ students: [row(1, '某人', 'unknown')] }, 'test', [])).toThrow();
    expect(() => planWebsiteRoster({ students: [
      row(1, '某人', 'active'), row(2, '某人', 'active'),
    ] }, 'test', [])).toThrow();
  });
});
