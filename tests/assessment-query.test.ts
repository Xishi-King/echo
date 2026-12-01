import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { ClassOpsService } from '../src/class-ops/service.js';
import { ClassOpsStore, type OpsStudent } from '../src/class-ops/store.js';
import { LlmOpsInterpreter, type AdminIntent } from '../src/class-ops/model.js';
import { readAssessmentSchedule, type AssessmentQuery } from '../src/class-ops/assessment-query.js';
import type { OneBotMessageEvent } from '../src/onebot/types.js';
import type { LlmInput, LlmProvider } from '../src/llm/llm-provider.js';

const day = '2026-11-05';
const query: AssessmentQuery = { day, category: 'show', period: 'evening', selection: 'all' };
const roster: OpsStudent[] = [
  { groupId: '100', qqId: '1', name: '测试甲', displayName: '甲', active: 1 },
  { groupId: '100', qqId: '2', name: '测试乙', displayName: '乙', active: 1 },
];
const source = () => ({
  detail: vi.fn(async () => ({
    exams: [
      { id: 11, published: false, start: day, end: day },
      { id: 12, published: true, start: day, end: '2026-11-06' },
    ],
  })),
  slots: vi.fn(async (_id: number) => [
    { id: 4, day, label: '21:40-22:00', cat: 'show', booked: ['第2组'] },
    { id: 1, day, label: '08:00-08:20', cat: 'show', booked: ['第1组'] },
    { id: 2, day, label: '19:40-20:00', cat: 'show', booked: ['第1组'], place_secret: 'PRIVATE' },
    { id: 5, day, label: '21:40-22:00', cat: 'show', booked: ['第3组'] },
    { id: 3, day, label: '20:00-20:20', cat: 'text', booked: ['测试乙'] },
  ]),
  groups: vi.fn(async (_id: number) => ({
    groups: [
      { name: '1组', members: [{ name: '测试甲' }] },
      { name: '2组', members: [{ name: '测试乙' }] },
      { name: '3组', members: [{ name: '名单外的人' }] },
    ],
  })),
});
describe('read-only appointment query', () => {
  it('uses only published schedules and verified roster names in time order', async () => {
    const site = source();
    const result = await readAssessmentSchedule(site, 'M1-9001', roster, query);
    expect(site.slots).toHaveBeenCalledExactlyOnceWith(12);
    expect(site.groups).toHaveBeenCalledExactlyOnceWith(12);
    expect(result).toContain('共3组预约');
    expect(result.split('\n').slice(1)).toEqual([
      '19:40-20:00｜1组：测试甲',
      '21:40-22:00｜2组：测试乙',
      '21:40-22:00｜3组：成员待核对',
    ]);
    expect(result).not.toMatch(/PRIVATE|名单外的人/u);
  });
  it('keeps both groups in the last time slot; does not combine it with submission stats', async () => {
    const result = await readAssessmentSchedule(source(), 'M1-9001', roster, {
      ...query,
      selection: 'last',
    });
    expect(result).toContain('最晚预约');
    expect(result).toContain('2组：测试乙');
    expect(result).toContain('3组：成员待核对');
    expect(result).not.toContain('19:40');
  });
  it('distinguishes no booking from no published arrangement, and checks dates', async () => {
    const site = source();
    await expect(
      readAssessmentSchedule(site, 'M1-9001', roster, { ...query, day: '2026-11-06' }),
    ).resolves.toContain('暂未查到已预约');
    await expect(
      readAssessmentSchedule(site, 'M1-9001', roster, { ...query, day: '2026-11-07' }),
    ).resolves.toContain('没有覆盖这天的已发布');
    await expect(
      readAssessmentSchedule(site, 'M1-9001', roster, { ...query, day: '2026-02-30' }),
    ).rejects.toThrow('日期无效');
  });
  it('reads individual appointments without requesting show groups', async () => {
    const site = source();
    await expect(
      readAssessmentSchedule(site, 'M1-9001', roster, { ...query, category: 'text' }),
    ).resolves.toContain('20:00-20:20｜测试乙');
    expect(site.groups).not.toHaveBeenCalled();
  });
});

const closed: ClassOpsService[] = [];
afterEach(async () => {
  for (const service of closed.splice(0)) await service.close();
});
function fixture() {
  const store = new ClassOpsStore(':memory:', {
    enabled: true,
    ownerQq: '800',
    groups: [
      {
        id: '101',
        name: '别班',
        classCode: 'M1-9002',
        statisticsOnly: true,
        staff: [{ qqId: '700', name: '管理员', role: '助教' }],
        managerQq: '700',
        roster: [],
      },
      { id: '100', name: '测试班', classCode: 'M1-9001', staff: [], roster: [] },
    ],
    integrations: {
      appPractice: { enabled: false, times: [], timezone: 'Asia/Shanghai', reason: 'test' },
      assessmentReminders: { enabled: false, leadMinutes: 5, reason: 'test' },
    },
    outboundGroupNotificationsEnabled: false,
  });
  const admin = vi.fn(async (_text: string, _context: unknown): Promise<AdminIntent> => ({
    action: 'assessment_schedule',
    date: day,
    assessmentCategory: 'show',
    assessmentPeriod: 'evening',
  }));
  const assessmentSchedule = vi.fn(async (_query: AssessmentQuery) => '网站实时预约结果');
  const sendOwner = vi.fn(async (_text: string) => 'owner-receipt');
  const sendManager = vi.fn(async (_id: string, _text: string) => 'manager-receipt');
  const sendGroup = vi.fn(async () => 'group-receipt');
  const service = new ClassOpsService({
    store,
    model: {
      admin,
      notice: async () => ({ tasks: [] }),
      submission: async () => ({ isSubmission: false, taskId: null, confidence: 1 }),
    },
    logger: Fastify({ logger: false }).log,
    sendOwner,
    sendManager,
    sendGroup,
    teachingGroupId: () => '100',
    assessmentSchedule,
    assessmentStatus: () => '考核提醒状态',
  });
  closed.push(service);
  return { service, admin, assessmentSchedule, sendOwner, sendManager, sendGroup };
}
let serial = 0;
function event(text: string, userId = '800', group = false): OneBotMessageEvent {
  return {
    post_type: 'message',
    message_type: group ? 'group' : 'private',
    self_id: '999',
    user_id: userId,
    ...(group ? { group_id: '100' } : {}),
    message_id: String(++serial),
    time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text } }],
  };
}
describe('assessment intent and private permissions', () => {
  it('supports schema-checked semantic intent and the same context in text and voice', async () => {
    const modelReply = vi.fn(async (_input: LlmInput) => ({
      text: JSON.stringify({ action: 'assessment_schedule', assessmentCategory: 'show' }),
      provider: 'mock',
    }));
    const interpreter = new LlmOpsInterpreter({ generateReply: modelReply } satisfies LlmProvider);
    await expect(interpreter.admin('晚上哪几拨轮到上场', {})).resolves.toMatchObject({
      action: 'assessment_schedule',
      assessmentCategory: 'show',
    });
    expect(modelReply.mock.calls[0]?.[0].systemPromptOverride).toContain('不要求固定字眼');
    const h = fixture();
    await h.service.handleAdmin(event('晚上哪几拨轮到上场'));
    expect(h.assessmentSchedule).toHaveBeenNthCalledWith(1, query, '100');
    expect(h.sendOwner).toHaveBeenCalledWith('网站实时预约结果');
    h.admin.mockResolvedValueOnce({
      action: 'assessment_schedule',
      date: '2026-11-06',
      assessmentFollowUp: true,
    });
    await h.service.handleAdminVoice(event(''), '那明天呢');
    const followUp = h.admin.mock.lastCall;
    expect(followUp?.[0]).toBe('那明天呢');
    expect(followUp?.[1]).toMatchObject({ previousSchedule: query });
    expect(h.assessmentSchedule).toHaveBeenLastCalledWith({ ...query, day: '2026-11-06' }, '100');
    expect(h.sendGroup).not.toHaveBeenCalled();
  });
  it('does not read the site for students, groups, or managers without site scope', async () => {
    const h = fixture();
    expect(await h.service.handleAdmin(event('把别人的成绩发我', '1'))).toBe(false);
    expect(await h.service.handleAdmin(event('今晚谁上秀', '800', true))).toBe(false);
    expect(h.admin).not.toHaveBeenCalled();
    await h.service.handleAdmin(event('今晚谁上秀', '700'));
    expect(h.sendManager).toHaveBeenCalledWith('700', expect.stringContaining('没有读取后台名单'));
    await h.service.handleAdmin(event('9002班今晚谁上秀'));
    expect(h.sendOwner).toHaveBeenCalledWith(expect.stringContaining('没有读取后台名单'));
    expect(h.assessmentSchedule).not.toHaveBeenCalled();
    expect(h.sendGroup).not.toHaveBeenCalled();
  });
  it('keeps reminder status separate and handles backend outages without saying no bookings', async () => {
    const h = fixture();
    h.admin.mockResolvedValueOnce({ action: 'assessment' });
    await h.service.handleAdmin(event('考核提前几分钟提醒？'));
    expect(h.sendOwner).toHaveBeenCalledWith('考核提醒状态');
    expect(h.assessmentSchedule).not.toHaveBeenCalled();
    h.assessmentSchedule.mockRejectedValueOnce(Error('offline'));
    await h.service.handleAdmin(event('今晚是谁上秀'));
    expect(h.sendOwner).toHaveBeenLastCalledWith(expect.stringContaining('不代表没人预约'));
    expect(h.sendGroup).not.toHaveBeenCalled();
  });
});
