import { afterEach, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { makeFixture } from './helpers/operations-fixture.js';
import { ClassOpsService } from '../src/class-ops/service.js';
import type { AdminIntent, OpsInterpreter } from '../src/class-ops/model.js';
import type { InsightQuery } from '../src/class-ops/insights-model.js';
import type { OneBotMessageEvent } from '../src/onebot/types.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
let serial = 0;

function setup(options: { teaching?: boolean; fail?: boolean } = {}) {
  const f = makeFixture();
  const admin = vi.fn(async (_text: string, _context: unknown): Promise<AdminIntent> => ({
    action: 'none',
  }));
  const model: OpsInterpreter = {
    notice: vi.fn(async () => ({ tasks: [] })),
    submission: vi.fn(async () => ({ isSubmission: false, taskId: null, confidence: 1 })),
    admin,
  };
  const queries: InsightQuery[] = [];
  const insights = vi.fn(async (_groupId: string, query: InsightQuery) => {
    queries.push(query);
    if (options.fail) throw Error('APP快照未同步');
    return {
      text: `M1-9001班学情（${query.period}）\nAPP达标：2/3人次达标（67%）`,
      pngs: query.format === 'image' ? ['page-1.png', 'page-2.png'] : [],
    };
  });
  const sendManager = vi.fn(async (_id: string, _text: string) => 'receipt-1');
  const sendOwner = vi.fn(async (_text: string) => 'receipt-1');
  const sendImages = vi.fn(async (_id: string, _text: string, _pngs: string[]) => 'receipt-2');
  const svc = new ClassOpsService({
    store: f.store,
    model,
    logger: Fastify({ logger: false }).log,
    sendOwner,
    sendManager,
    sendGroup: vi.fn(async () => 'group-receipt'),
    insights,
    sendInsightsPrivate: sendImages,
    hasTeachingGroup: () => options.teaching ?? true,
  });
  let closed = false;
  const stop = async () => {
    if (!closed) {
      closed = true;
      await svc.close();
    }
  };
  cleanups.push(stop);
  const event = (text: string, actor = '900'): OneBotMessageEvent => ({
    post_type: 'message',
    message_type: 'private',
    self_id: '999',
    user_id: actor,
    message_id: String(++serial),
    time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text } }],
  });
  const dm = (text: string, actor = '900') => svc.handleAdmin(event(text, actor));
  return {
    ...f,
    svc,
    model,
    admin,
    insights,
    queries,
    sendManager,
    sendOwner,
    sendImages,
    dm,
    stop,
  };
}

it('“生成9001班最近7天的学情表格”进入学情统计并发真实表格图，不会被当成单日APP查询', async () => {
  const f = setup();
  f.admin.mockResolvedValue({
    action: 'insights',
    insightPeriod: 'recent_7_days',
    insightMetric: 'all',
    insightFormat: 'image',
  });
  await f.dm('生成9001班最近7天的学情表格');
  expect(f.insights).toHaveBeenCalledTimes(1);
  expect(f.insights.mock.calls[0]![0]).toBe('100');
  expect(f.queries[0]).toEqual({ period: 'recent_7_days', metric: 'all', format: 'image' });
  expect(f.sendImages).toHaveBeenCalledTimes(1);
  expect(f.sendImages.mock.calls[0]![2]).toEqual(['page-1.png', 'page-2.png']);
  expect(f.sendManager).not.toHaveBeenCalled();
});

it('模型把多日学情误判成单日APP时，按明确措辞纠正回学情入口', async () => {
  const f = setup();
  f.admin.mockResolvedValue({ action: 'app_data' });
  await f.dm('看看9001班最近7天的学情');
  expect(f.insights).toHaveBeenCalledTimes(1);
  expect(f.queries[0]).toMatchObject({ period: 'recent_7_days' });
});

it('“只看APP”这类追问沿用上一轮的班级与日期范围，只改限定条件', async () => {
  const f = setup();
  f.admin.mockResolvedValueOnce({ action: 'insights', insightPeriod: 'yesterday' });
  await f.dm('看看昨天的学情');
  expect(f.queries[0]).toEqual({ period: 'yesterday', metric: 'all', format: 'text' });
  f.admin.mockResolvedValueOnce({ action: 'insights', insightMetric: 'app' });
  await f.dm('只看APP达标情况');
  expect(f.queries[1]).toEqual({ period: 'yesterday', metric: 'app', format: 'text' });
  expect(f.sendManager).toHaveBeenCalledTimes(2);
  expect(f.sendImages).not.toHaveBeenCalled();
  expect(f.sendManager.mock.lastCall?.[1]).toContain('APP达标');
});

it('统计失败时如实说没生成，不拿旧数据顶上，也不发图', async () => {
  const f = setup({ fail: true });
  f.admin.mockResolvedValue({
    action: 'insights',
    insightPeriod: 'recent_7_days',
    insightFormat: 'image',
  });
  await f.dm('给我看上周的班级执行情况');
  expect(f.sendImages).not.toHaveBeenCalled();
  const reply = f.sendManager.mock.lastCall?.[1] ?? '';
  expect(reply).toContain('没有生成成功');
  expect(reply).toContain('没有用旧数据替代');
});

it('未接入学情的班级只说明情况，不读取任何数据', async () => {
  const f = setup({ teaching: false });
  f.admin.mockResolvedValue({ action: 'insights', insightPeriod: 'recent_7_days' });
  await f.dm('生成9001班最近7天的学情表格');
  expect(f.insights).not.toHaveBeenCalled();
  expect(f.sendManager.mock.lastCall?.[1]).toContain('没有接入学情统计');
});
