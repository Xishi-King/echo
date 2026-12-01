import { describe, expect, it } from 'vitest';
import { planOpsFactsScope, scopeGroupFacts } from '../src/class-ops/ops-facts-scope.js';

const authorized = [
  { id: '100', classCode: 'M1-9001', name: '一班' },
  { id: '200', classCode: 'M1-9002', name: '二班' },
  { id: '300', classCode: 'M1-9003', name: '三班' },
];

describe('管理输入的事实范围', () => {
  it('点到一个班：只给这个班明细，其余班只留摘要', () => {
    const plan = planOpsFactsScope({ authorized, named: ['200'] });
    expect(plan.detailGroupIds).toEqual(['200']);
    expect(plan.summaryOnlyGroupIds).toEqual(['100', '300']);
    expect(plan.needsClarification).toBe(false);
    expect(plan.reason).toBe('named_single');
  });

  it('点到多个班：这几个班都给明细，但不算含糊', () => {
    const plan = planOpsFactsScope({ authorized, named: ['100', '300'] });
    expect(plan.detailGroupIds).toEqual(['100', '300']);
    expect(plan.summaryOnlyGroupIds).toEqual(['200']);
    expect(plan.needsClarification).toBe(false);
    expect(plan.reason).toBe('named_multiple');
  });

  it('点名的班不在授权范围时，不拿它当目标', () => {
    const plan = planOpsFactsScope({ authorized, named: ['999'], home: '100' });
    expect(plan.detailGroupIds).toEqual(['100']);
    expect(plan.reason).toBe('home');
  });

  it('没点名时按 待确认班 → 近 30 分钟班 → 本人负责班 的顺序定目标', () => {
    expect(
      planOpsFactsScope({ authorized, pending: '200', recent: '300', home: '100' }),
    ).toMatchObject({ detailGroupIds: ['200'], reason: 'pending' });
    expect(planOpsFactsScope({ authorized, recent: '300', home: '100' })).toMatchObject({
      detailGroupIds: ['300'],
      reason: 'recent',
    });
    expect(planOpsFactsScope({ authorized, home: '100' })).toMatchObject({
      detailGroupIds: ['100'],
      reason: 'home',
    });
  });

  it('只管一个班时就是它，不需要澄清', () => {
    const plan = planOpsFactsScope({ authorized: [authorized[0]!] });
    expect(plan).toMatchObject({
      detailGroupIds: ['100'],
      summaryOnlyGroupIds: [],
      needsClarification: false,
      reason: 'only_class',
    });
  });

  it('管多个班又看不出目标：不给任何班明细，只留摘要并要求澄清一次', () => {
    const plan = planOpsFactsScope({ authorized });
    expect(plan.detailGroupIds).toEqual([]);
    expect(plan.summaryOnlyGroupIds).toEqual(['100', '200', '300']);
    expect(plan.needsClarification).toBe(true);
    expect(plan.reason).toBe('no_target_multi');
  });

  it('没有可管理班时什么都不给，也不要求澄清', () => {
    expect(planOpsFactsScope({ authorized: [] })).toMatchObject({
      detailGroupIds: [],
      summaryOnlyGroupIds: [],
      needsClarification: false,
      reason: 'none',
    });
  });

  it('范围外的班连明细对象都不留下，只剩 groupId 摘要', () => {
    const entries = [
      { groupId: '100', tasks: ['任务A'], queue: { pending: 3 } },
      { groupId: '200', tasks: ['任务B'], queue: { pending: 1 } },
    ];
    const scoped = scopeGroupFacts(entries, ['100']);
    expect(scoped.detail).toEqual([{ groupId: '100', tasks: ['任务A'], queue: { pending: 3 } }]);
    expect(scoped.summaries).toEqual([{ groupId: '200' }]);
  });
});
