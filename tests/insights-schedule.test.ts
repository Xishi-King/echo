import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { experimentRoot } from './helpers/operations-fixture.js';
import { TeachingStore } from '../src/class-ops/teaching-store.js';
import {
  ClassInsightsSchedule,
  type InsightsStaffMember,
} from '../src/class-ops/insights-schedule.js';
import type { ClassInsightsService, InsightReport } from '../src/class-ops/class-insights.js';
import type { InsightMatrix } from '../src/class-ops/insights-model.js';

const roots: string[] = [];
const stores: TeachingStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const at = (time: string) => Date.parse(`2026-11-25T${time}+08:00`);

function matrix(): InsightMatrix {
  return {
    classCode: 'M1-9001',
    groupId: '100',
    from: '2026-11-18',
    to: '2026-11-24',
    generatedAt: '2026-11-25T00:05:00.000+08:00',
    students: [{ qqId: '4001', name: '甲同学' }],
    columns: [{ key: 'app:2026-11-24', day: '2026-11-24', metric: 'app', title: '11-24 APP' }],
    cells: {
      '4001': {
        'app:2026-11-24': { state: 'incomplete', label: '未达标', source: 'app_final' },
      },
    },
    thresholds: { minutes: 70, recordings: 260, validRate: 75 },
    sourceNotes: [],
    issues: [],
  };
}

function setup(
  staff: InsightsStaffMember[],
  options: {
    send?: (qqId: string, segments: unknown[]) => Promise<string | undefined>;
    digestFails?: boolean;
  } = {},
) {
  const resultRoot = path.join(experimentRoot, 'results');
  fs.mkdirSync(resultRoot, { recursive: true });
  const root = fs.mkdtempSync(path.join(resultRoot, 'insights-schedule-'));
  roots.push(root);
  const store = new TeachingStore(path.join(root, 'teaching.db'));
  stores.push(store);
  const report: InsightReport = {
    range: { from: '2026-11-18', to: '2026-11-24', days: [], label: '最近7天', live: false },
    query: { period: 'recent_7_days', metric: 'all', format: 'image' },
    matrix: matrix(),
    analysis: ['APP达标：0/1人次达标（0%）'],
  };
  const service = {
    build: vi.fn(async () => report),
    assistantDigest: vi.fn(async () => {
      if (options.digestFails) throw Error('统计服务不可用');
      return {
        day: '2026-11-24',
        lines: ['APP达标：完成0，未完成1'],
        issues: ['APP最终数据待更新：尚未取得'],
        report,
      };
    }),
  } as unknown as ClassInsightsService;
  const send = vi.fn(options.send ?? (async () => '123456789'));
  const onError = vi.fn();
  const render = vi.fn(async () => ['/tmp/synthetic-page.png']);
  const schedule = new ClassInsightsSchedule({
    store,
    service,
    staff: () => staff,
    classCode: 'M1-9001',
    groupId: '100',
    render,
    sendStaff: send,
    now: () => at('00:05:10'),
    startTimer: false,
    onError,
  });
  return { root, store, service, send, onError, render, schedule };
}

const teachers: InsightsStaffMember[] = [
  { qqId: '901', name: '王', role: '文本课老师' },
  { qqId: '902', name: '李', role: '表演课老师' },
  { qqId: '900', name: '陈', role: '助教' },
];

describe('00:05 学情日报', () => {
  it('老师与助教收到同一份昨日汇总，一人一条，不再单独发7天图', async () => {
    const f = setup(teachers);
    await f.schedule.tick();
    expect(f.send).toHaveBeenCalledTimes(3);
    const [first, second, third] = f.send.mock.calls.map((call) => call[0]);
    expect([first, second, third]).toEqual(['901', '902', '900']);
    // 每人只有一段文字汇总，没有图片附件。
    for (const call of f.send.mock.calls) expect(call[1]).toHaveLength(1);
    const body = (index: number) =>
      (f.send.mock.calls[index]![1] as Array<{ type: string; data: { text?: string } }>)[0]!.data
        .text ?? '';
    // 三种身份拿到的是同一份事实，只有称呼不同。
    expect(body(0).replace('王老师，', '')).toBe(body(1).replace('李老师，', ''));
    expect(body(0).replace('王老师，', '')).toBe(body(2).replace('陈助教，', ''));
    expect(body(2)).toContain('2026-11-24');
    const recent = f.store.recent() as Array<{ kind: string; state: string; outboundId?: string }>;
    expect(recent.filter((entry) => entry.state === 'sent')).toHaveLength(3);
    expect(recent.every((entry) => entry.kind === 'class-insights-daily')).toBe(true);
    expect(recent.every((entry) => entry.outboundId === '123456789')).toBe(true);
  });

  it('配置写“教师”“主讲”或角色留空，也算本班教职，不因后缀被漏发', async () => {
    const f = setup([
      { qqId: '901', name: '王', role: '教师' },
      { qqId: '902', name: '李', role: '主讲' },
      { qqId: '903', name: '赵', role: '' },
      { qqId: '900', name: '陈', role: '助教' },
    ]);
    await f.schedule.tick();
    expect(f.send.mock.calls.map((call) => call[0])).toEqual(['901', '902', '903', '900']);
    const body = (index: number) =>
      (f.send.mock.calls[index]![1] as Array<{ data: { text?: string } }>)[0]!.data.text ?? '';
    expect(body(0).startsWith('王老师，')).toBe(true);
    expect(body(1).startsWith('李老师，')).toBe(true);
    // 角色写不出来时也要发，只是称呼退化成中性。
    expect(body(2).startsWith('赵，')).toBe(true);
    expect(body(3).startsWith('陈助教，')).toBe(true);
    // 四份正文都基于同一份汇总事实。
    for (const index of [0, 1, 2, 3])
      expect(body(index)).toContain('M1-9001班 2026-11-24 教学简报');
  });

  it('同一人在同班兼任老师与助教，只收一条；称呼按老师', async () => {
    const f = setup([
      { qqId: '900', name: '陈', role: '助教' },
      { qqId: '900', name: '陈', role: '文本课老师' },
      { qqId: '901', name: '王', role: '表演课老师' },
    ]);
    await f.schedule.tick();
    expect(f.send.mock.calls.map((call) => call[0])).toEqual(['900', '901']);
    const text =
      (f.send.mock.calls[0]![1] as Array<{ data: { text?: string } }>)[0]!.data.text ?? '';
    expect(text.startsWith('陈老师，')).toBe(true);
    expect(text).not.toContain('陈助教，');
    const rows = f.store.recent() as Array<{ state: string }>;
    expect(rows.filter((row) => row.state === 'sent')).toHaveLength(2);
  });

  it('升级当天已按旧口径发过的人不再补发一条', async () => {
    const f = setup(teachers);
    // rc.10 及更早按老师/助教两条记录发送，升级后换了 key 也不能重发。
    for (const [key, kind] of [
      ['insights:teacher:100:2026-11-24:901', 'class-insights-teacher'],
      ['insights:assistant:100:2026-11-24:900', 'class-insights-assistant'],
    ] as const) {
      f.store.claim(key, kind, '旧口径已发送');
      f.store.finish(key, 'sent');
    }
    await f.schedule.tick();
    expect(f.send.mock.calls.map((call) => call[0])).toEqual(['902']);
  });

  it('负责多个班各收各的，不跨班合并成一条', async () => {
    const a = setup(teachers);
    await a.schedule.tick();
    const b = new ClassInsightsSchedule({
      store: a.store,
      service: a.service,
      staff: () => [{ qqId: '901', name: '王', role: '文本课老师' }],
      classCode: 'M1-9002',
      groupId: '200',
      sendStaff: a.send,
      now: () => at('00:05:10'),
      startTimer: false,
    });
    await b.tick();
    await b.close();
    expect(a.send).toHaveBeenCalledTimes(4);
    const texts = a.send.mock.calls.map(
      (call) => (call[1] as Array<{ data: { text?: string } }>)[0]!.data.text ?? '',
    );
    expect(texts.filter((text) => text.includes('M1-9001')).length).toBe(3);
    expect(texts.filter((text) => text.includes('M1-9002')).length).toBe(1);
  });

  it('同一次窗口内重复 tick、进程重启后重建调度器，都不会重复发送', async () => {
    const f = setup(teachers);
    await f.schedule.tick();
    await f.schedule.tick();
    expect(f.send).toHaveBeenCalledTimes(3);
    const again = new ClassInsightsSchedule({
      store: f.store,
      service: f.service,
      staff: () => teachers,
      classCode: 'M1-9001',
      groupId: '100',
      render: f.render,
      sendStaff: f.send,
      now: () => at('00:05:40'),
      startTimer: false,
    });
    await again.tick();
    expect(f.send).toHaveBeenCalledTimes(3);
    await again.close();
  });

  it('过了窗口就不再补发，也不把昨天的日报当成今天发', async () => {
    const f = setup(teachers);
    const late = new ClassInsightsSchedule({
      store: f.store,
      service: f.service,
      staff: () => teachers,
      classCode: 'M1-9001',
      groupId: '100',
      render: f.render,
      sendStaff: f.send,
      now: () => at('00:16:00'),
      startTimer: false,
    });
    await late.tick();
    expect(f.send).not.toHaveBeenCalled();
    await late.close();
  });

  it('发送结果未知只记不确定不重发，明确拒绝记失败', async () => {
    let attempt = 0;
    const f = setup(teachers, {
      send: async () => {
        attempt += 1;
        if (attempt === 1) return undefined;
        throw Object.assign(Error('权限不足'), { name: 'OneBotDeliveryRejected' });
      },
    });
    await f.schedule.tick();
    await f.schedule.tick();
    const recent = f.store.recent() as Array<{ state: string; error?: string }>;
    expect(recent.map((entry) => entry.state).sort()).toEqual(['failed', 'failed', 'uncertain']);
    const uncertain = recent.find((entry) => entry.state === 'uncertain')!;
    expect(uncertain.error).toContain('未自动重发');
    const failed = recent.filter((entry) => entry.state === 'failed');
    expect(failed.every((entry) => String(entry.error).includes('拒绝'))).toBe(true);
    expect(attempt).toBe(3);
  });

  it('只有助教时照常发给他，不再记一条"老师未配置"的失败', async () => {
    const f = setup([{ qqId: '900', name: '陈', role: '助教' }]);
    await f.schedule.tick();
    const recent = f.store.recent() as Array<{ kind: string; state: string }>;
    expect(recent.every((entry) => entry.kind === 'class-insights-daily')).toBe(true);
    expect(recent.filter((entry) => entry.state === 'sent')).toHaveLength(1);
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('一个班谁都没配置时留明确异常，不假定别人代收', async () => {
    const f = setup([]);
    await f.schedule.tick();
    const recent = f.store.recent() as Array<{
      kind: string;
      state: string;
      summary: string;
      error?: string;
    }>;
    const row = recent.find((entry) => entry.kind === 'class-insights-daily')!;
    expect(row.state).toBe('failed');
    expect(row.summary).toContain('未配置');
    expect(String(row.error)).toContain('未安排代收');
    expect(f.send).not.toHaveBeenCalled();
  });

  it('QQ未绑定或不是有效号码时记录未发送，不猜账号也不代收', async () => {
    const f = setup([
      { qqId: '', name: '陈', role: '助教' },
      { qqId: '901', name: '王', role: '文本课老师' },
    ]);
    await f.schedule.tick();
    expect(f.send.mock.calls.map((call) => call[0])).toEqual(['901']);
    const recent = f.store.recent() as Array<{ state: string; error?: string; summary: string }>;
    const failed = recent.find((entry) => entry.state === 'failed')!;
    expect(failed.summary).toContain('陈');
    expect(String(failed.error)).toContain('未安排代收');
  });

  it('暂停中的班级不发送；汇总生成失败只告警，不占用当天的发送名额', async () => {
    const paused = setup(teachers);
    const schedule = new ClassInsightsSchedule({
      store: paused.store,
      service: paused.service,
      staff: () => teachers,
      classCode: 'M1-9001',
      groupId: '100',
      render: paused.render,
      sendStaff: paused.send,
      now: () => at('00:05:10'),
      startTimer: false,
      paused: () => true,
    });
    await schedule.tick();
    expect(paused.send).not.toHaveBeenCalled();
    await schedule.close();

    const failing = setup(teachers, { digestFails: true });
    await failing.schedule.tick();
    expect(failing.onError).toHaveBeenCalled();
    // 生成阶段失败时一次都不发；窗口内后续 tick 仍可重试，不会被占位。
    expect(failing.send).not.toHaveBeenCalled();
    const recent = failing.store.recent() as Array<{ kind: string }>;
    expect(recent).toHaveLength(0);
  });

  it('汇总日期与应发日期不一致时当天不发，不把前天数据当昨天', async () => {
    const f = setup(teachers);
    (f.service.assistantDigest as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      day: '2026-11-23',
      lines: ['APP达标：完成0，未完成1'],
      issues: [],
      report: {
        range: { from: '2026-11-17', to: '2026-11-23', days: [], label: '最近7天', live: false },
        query: { period: 'recent_7_days', metric: 'all', format: 'text' },
        matrix: matrix(),
        analysis: [],
      },
    });
    await f.schedule.tick();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.onError).toHaveBeenCalledWith(expect.stringContaining('不一致'));
  });
});
