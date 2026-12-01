import { afterEach, expect, it, vi } from 'vitest';
import { OperationPlanner } from '../src/class-ops/operation-planner.js';
import { makeFixture } from './helpers/operations-fixture.js';
import type { LlmProvider } from '../src/llm/llm-provider.js';

const fixtures: ReturnType<typeof makeFixture>[] = [];
afterEach(() => fixtures.splice(0).forEach((f) => f.store.close()));
function setup(replies: unknown[]) {
  const f = makeFixture();
  fixtures.push(f);
  const generateReply = vi.fn(async () => ({
    provider: 'fake',
    text: JSON.stringify(replies.shift()),
  }));
  const planner = new OperationPlanner(
    { generateReply } satisfies LlmProvider,
    f.operations,
    '900',
    'request',
    { today: '2026-11-25', yesterday: '2026-11-24', homeGroup: '100' },
  );
  return { ...f, planner, generateReply };
}
it('retains real inspected names in the next model context, while only creating a preview', async () => {
  const f = setup([
    { mode: 'inspect', groupId: '100' },
    {
      mode: 'plan',
      plan: {
        groupId: '100',
        steps: [{ kind: 'set_active', studentNames: ['甲同学', '乙同学'], active: false }],
      },
    },
  ]);
  expect(await f.planner.submit('查两人的状态')).toBeUndefined();
  const record = await f.planner.submit('这两人停用');
  expect(record!.status).toBe('needs_confirmation');
  const call = f.generateReply.mock.calls[1] as unknown as [{ userPromptOverride: string }];
  const context = JSON.parse(call[0].userPromptOverride) as {
    messages: Array<{ content: string }>;
  };
  expect(context.messages).toHaveLength(3);
  expect(context.messages[1]!.content).toContain('甲同学');
  expect(f.store.students('100').every((s) => s.active)).toBe(true);
});
it('does not turn model claims of completion or arbitrary tools into real mutations', async () => {
  const f = setup([{ mode: 'done', message: '已经改好了' }]);
  await expect(f.planner.submit('停用两人')).rejects.toThrow();
  expect(f.store.students('100').every((s) => s.active)).toBe(true);
});
it('validates class-local students even when the model proposes a fabricated identity', async () => {
  const f = setup([
    {
      mode: 'plan',
      plan: {
        groupId: '100',
        steps: [{ kind: 'set_active', studentNames: ['不存在'], active: false }],
      },
    },
  ]);
  await expect(f.planner.submit('停用')).rejects.toThrow('不存在');
});
it('retains action order and prepares multiple writes under a single confirmation', async () => {
  const f = setup([
    {
      mode: 'plan',
      plan: {
        groupId: '100',
        steps: [
          { kind: 'set_active', studentNames: ['甲同学', '乙同学'], active: false },
          { kind: 'set_thresholds', minutes: 70, recordings: 260, validRate: 80 },
          { kind: 'report', day: '2026-11-24', format: 'text', status: 'all' },
        ],
      },
    },
  ]);
  const preview = await f.planner.submit('停用这两人，改标准，再查询');
  const result = await f.operations.confirm(preview!.id, '900', '确认');
  expect(result.status).toBe('completed');
  expect(result.results).toHaveLength(3);
  const report = (
    result.results[2]!.output as { report: { rows: unknown[]; thresholds: { validRate: number } } }
  ).report;
  expect(report.rows).toHaveLength(1);
  expect(report.thresholds.validRate).toBe(80);
});
