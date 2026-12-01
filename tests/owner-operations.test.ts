import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { ClassOpsStore } from '../src/class-ops/store.js';
import { ClassOpsService } from '../src/class-ops/service.js';
import { OwnerGroupMessenger } from '../src/class-ops/owner-messenger.js';
import { DailyHistoryBackfill } from '../src/class-ops/history-backfill.js';
import type { ClassOpsConfig } from '../src/class-ops/config.js';
import type { AdminIntent, OpsInterpreter } from '../src/class-ops/model.js';
import { InMemoryConversationService } from '../src/conversation/conversation-service.js';
import { InMemoryMessageRepository } from '../src/database/message-repository.js';
import type { OneBotMessageEvent, OneBotMessageSegment } from '../src/onebot/types.js';
import { VoiceMessageHandler } from '../src/handlers/voice-message-handler.js';
import { MockAudioPreprocessor } from '../src/audio/audio-preprocessor.js';
import { MockAsrProvider } from '../src/asr/mock-asr-provider.js';
import { createTextTestHarness } from './helpers/test-harness.js';
import { ReplyService } from '../src/services/reply-service.js';
import { buildUserPrompt } from '../src/llm/prompts.js';
import { OneBotDeliveryRejected, OneBotHttpClient } from '../src/onebot/http-client.js';
import type { DatabaseSync } from 'node:sqlite';

const logger = Fastify({ logger: false }).log;
const config: ClassOpsConfig = {
  enabled: true,
  ownerQq: '800',
  groups: [
    {
      id: '100',
      name: '测试班',
      classCode: 'M1-9001',
      staff: [{ qqId: '900', name: '老师', role: '教师' }],
      roster: [
        { name: '测试甲', qqId: '4001', displayName: '测试甲 Alice', active: true },
        { name: '测试乙', qqId: '4002', displayName: '测试乙 Bob', active: true },
        { name: '测试丙', qqId: '4003', displayName: '测试丙 Bob', active: true },
      ],
    },
  ],
  integrations: {
    appPractice: { enabled: false, times: [], timezone: 'Asia/Shanghai', reason: 'test' },
    assessmentReminders: { enabled: false, leadMinutes: 5, reason: 'test' },
  },
  outboundGroupNotificationsEnabled: true,
};
const close: Array<() => void | Promise<void>> = [];
let serial = 0;
afterEach(async () => {
  for (const fn of close.splice(0)) await fn();
  vi.restoreAllMocks();
});
function event(text: string, user = '800', group = false): OneBotMessageEvent {
  return {
    post_type: 'message',
    message_type: group ? 'group' : 'private',
    self_id: '999',
    user_id: user,
    ...(group ? { group_id: '100' } : {}),
    message_id: String(++serial),
    time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text } }],
  };
}
function fixture() {
  const store = new ClassOpsStore(':memory:', structuredClone(config));
  const history = new InMemoryConversationService(),
    repository = new InMemoryMessageRepository();
  const model: OpsInterpreter = {
    notice: vi.fn(async () => ({ tasks: [] })),
    submission: vi.fn(async (_e, tasks) => ({
      isSubmission: true,
      taskId: tasks[0]?.id ?? null,
      confidence: 0.99,
    })),
    admin: vi.fn(async (_t, _c): Promise<AdminIntent> => ({ action: 'none' })),
  };
  const sendGroup = vi.fn(
    async (_group: string, _segments: OneBotMessageSegment[]) => 'group-receipt',
  );
  const sendOwner = vi.fn(async (_text: string) => 'owner-receipt');
  const service = new ClassOpsService({
    store,
    model,
    logger,
    conversationService: history,
    messageRepository: repository,
    sendGroup,
    sendOwner,
  });
  close.push(() => service.close());
  const source = {
    seq: 1,
    groupId: '100',
    messageId: 'notice',
    userId: '900',
    text: '三人秀考核日精进',
    atAll: true,
    attempts: 0,
    sentAt: new Date().toISOString(),
  };
  const taskId = store.upsertTask(source, {
    kind: 'daily',
    title: '三人秀考核日精进',
    day: '2026-11-05',
  });
  const submit = (userId = '4001') =>
    store.submit(
      {
        ...source,
        userId,
        messageId: 'submitted-' + userId,
        text: '三人秀考核日精进\n今天练了互动、表情和语调，需要继续复测。',
      },
      taskId,
    );
  return { store, model, sendGroup, sendOwner, service, history, repository, taskId, submit };
}

describe('owner statistics and voice share a grounded conversation', () => {
  it('reuses the same explicit text assessment across days, but not another theme', () => {
    const h = fixture();
    const e = {
      seq: 0,
      messageId: 'text-template',
      groupId: '100',
      userId: '900',
      text: '点餐&我的一天文本考核日精进',
      atAll: false,
      attempts: 0,
      sentAt: new Date().toISOString(),
    };
    const first = h.store.upsertTask(e, { kind: 'daily', title: e.text, day: '2026-11-03' });
    expect(h.store.upsertTask(e, { kind: 'daily', title: e.text, day: '2026-11-05' })).toBe(first);
    expect(
      h.store.upsertTask(e, { kind: 'daily', title: '交友文本考核日精进', day: '2026-11-05' }),
    ).not.toBe(first);
  });
  it('audits and aliases legacy duplicate assessment tasks, preserving raw events and the latest per-person submission', () => {
    const h = fixture(),
      db = (h.store as unknown as { db: DatabaseSync }).db;
    const e = {
      seq: 1,
      messageId: 'text-old',
      groupId: '100',
      userId: '4001',
      text: '点餐&我的一天文本考核日精进\n旧版收获',
      atAll: false,
      attempts: 0,
      sentAt: '2026-11-03T10:00:00.000Z',
    };
    const first = h.store.upsertTask(e, {
      kind: 'daily',
      title: '点餐&我的一天文本考核日精进',
      day: '2026-11-03',
    });
    db.prepare(
      "INSERT INTO ops_tasks SELECT 'legacy-copy',group_id,kind,title,'2026-11-05',instruction,slogan,source_id,status,updated_at FROM ops_tasks WHERE id=?",
    ).run(first);
    h.store.capture(e);
    h.store.submit(e, first);
    const newer = {
      ...e,
      seq: 2,
      messageId: 'text-new',
      text: '点餐&我的一天文本考核日精进\n最新版收获',
      sentAt: '2026-11-05T10:00:00.000Z',
    };
    h.store.capture(newer);
    h.store.submit(newer, 'legacy-copy');
    const second = { ...newer, seq: 3, messageId: 'text-other', userId: '4002' };
    h.store.capture(second);
    h.store.submit(second, 'legacy-copy');
    expect(h.store.mergeDuplicateAssessmentTasks('100')).toEqual([
      { oldId: 'legacy-copy', canonicalId: first, title: '点餐&我的一天文本考核日精进' },
    ]);
    expect(h.store.summary(first).completed).toBe(2);
    expect(h.store.summary(first).rows.find((r) => r.qqId === '4001')?.content).toContain('最新版');
    expect(h.store.summary('legacy-copy').completed).toBe(2);
    expect(h.store.tasks('100')).toHaveLength(2);
    expect(
      h.store
        .exportDaily('100')
        .split('\n')
        .filter((line) => line.startsWith('==========')),
    ).toHaveLength(2);
    expect(db.prepare('SELECT count(*) AS n FROM ops_events').get()?.n).toBe(3);
    expect(
      db.prepare("SELECT count(*) AS n FROM ops_submissions WHERE task_id='legacy-copy'").get()?.n,
    ).toBe(2);
    expect(db.prepare('SELECT count(*) AS n FROM ops_task_merges').get()?.n).toBe(1);
    expect(h.store.summary(h.taskId).completed).toBe(0);
    expect(h.store.mergeDuplicateAssessmentTasks('100')).toEqual([]);
  });
  it('keeps an explicitly numbered active show task across teacher template reposts on different dates', () => {
    const h = fixture();
    const notice = {
      seq: 0,
      messageId: 'repost',
      groupId: '100',
      userId: '900',
      text: '第二次三人秀考核日精进',
      atAll: false,
      attempts: 0,
      sentAt: new Date().toISOString(),
    };
    const first = h.store.upsertTask(notice, {
      kind: 'daily',
      title: '第二次 三人秀考核日精进',
      day: '2026-11-04',
    });
    const second = h.store.upsertTask(notice, {
      kind: 'daily',
      title: '第2次三人秀考核日精进',
      day: '2026-11-05',
    });
    expect(second).toBe(first);
    expect(
      h.store.upsertTask(notice, {
        kind: 'daily',
        title: '第三次三人秀考核日精进',
        day: '2026-11-05',
      }),
    ).not.toBe(first);
    const generic = h.store.upsertTask(notice, {
      kind: 'daily',
      title: '课后日精进',
      day: '2026-11-04',
    });
    expect(
      h.store.upsertTask(notice, { kind: 'daily', title: '课后日精进', day: '2026-11-05' }),
    ).not.toBe(generic);
  });
  it('records real management answers and exposes history to the next name-list query', async () => {
    const h = fixture();
    h.submit();
    vi.mocked(h.model.admin)
      .mockResolvedValueOnce({ action: 'query', taskId: h.taskId, view: 'completed' })
      .mockResolvedValueOnce({
        action: 'query',
        taskId: h.taskId,
        studentNames: ['测试甲', '测试乙'],
      });
    await h.service.handleAdmin(event('秀日精进谁交了'));
    await h.service.handleAdminVoice(event(''), '测试甲、测试乙呢');
    expect(h.sendOwner).toHaveBeenLastCalledWith(expect.stringContaining('测试甲：已完成'));
    expect(h.sendOwner).toHaveBeenLastCalledWith(
      expect.stringContaining('测试乙：未记录到有效提交'),
    );
    const context = vi.mocked(h.model.admin).mock.calls[1]?.[1] as {
      history: Array<{ echo: string }>;
    };
    expect(context.history[0]?.echo).toContain('已完成：测试甲');
    const turns = await h.history.getRecentTurns('private:800', 10, new Date(0));
    expect(turns.at(-1)?.sourceType).toBe('private_voice');
    expect(turns.at(-1)?.userText).toBe('测试甲、测试乙呢');
    expect(h.repository.messages.size).toBe(2);
  });
  it('only supplies live statistics and tool facts in the verified owner private conversation', () => {
    const h = fixture();
    h.submit();
    expect(h.service.ownerContext('800')).toContain('"completed":1');
    expect(h.service.ownerContext('800')).toContain('"groupMention":true');
    // 只有一个可管理班时，名单照旧带上，老师能直接看到谁交了。
    expect(h.service.ownerContext('800')).toContain('completedNames');
    expect(h.service.ownerContext('4001')).toBeUndefined();
    expect(h.service.ownerContext('800', '100')).toBeUndefined();
    const prompt = buildUserPrompt({
      studentQuestion: '你刚才不是看到了吗',
      sourceType: 'private_text',
      knowledgeChunks: [],
      hasHighRelevance: false,
      conversationHistory: [],
      operationsContext: h.service.ownerContext('800'),
    });
    expect(prompt).toContain('<class_operations>');
    expect(prompt).toContain('没有真实发送成功回执');
    expect(prompt).toContain('测试甲');
  });
  it('routes transcribed owner voice through management before assessment or normal chat', async () => {
    const h = fixture();
    vi.mocked(h.model.admin).mockResolvedValue({ action: 'query', taskId: h.taskId });
    const normal = createTextTestHarness();
    const assess = { evaluate: vi.fn() };
    const voice = new VoiceMessageHandler({
      audioPreprocessor: new MockAudioPreprocessor(),
      asrProvider: new MockAsrProvider('三人秀的日精进谁没交'),
      processor: normal.processor,
      replyService: new ReplyService(normal.sender),
      messageRepository: h.repository,
      logger,
      classOps: h.service,
      voiceAssessor: assess as never,
    });
    const e = event('');
    e.message = [{ type: 'record', data: { file: 'mock.wav' } }];
    const result = await voice.handle(e, e.message as OneBotMessageSegment[], '999');
    expect(result.reply).toContain('在读3人');
    expect(h.model.admin).toHaveBeenCalledWith('三人秀的日精进谁没交', expect.anything());
    expect(normal.llm.inputs).toHaveLength(0);
    expect(assess.evaluate).not.toHaveBeenCalled();
  });
  it('does not grant management rights to another private user or an owner group message', async () => {
    const h = fixture();
    expect(await h.service.handleAdminVoice(event('', '4001'), '去群里@测试甲')).toBeUndefined();
    expect(await h.service.handleAdmin(event('去群里@测试甲', '800', true))).toBe(false);
    expect(h.model.admin).not.toHaveBeenCalled();
    expect(h.sendGroup).not.toHaveBeenCalled();
  });
  it('accepts an authorised teacher daily template without requiring a real at-all segment', async () => {
    const h = fixture();
    vi.mocked(h.model.notice).mockResolvedValue({
      tasks: [{ kind: 'daily', title: '点餐文本考核日精进', confidence: 0.99 }],
    });
    h.service.capture(
      event('@全体成员 点餐文本考核日精进模板\n我是本班的XXX\n考核分数：\n收获：', '900', true),
    );
    await h.service.drain();
    expect(h.store.tasks('100').some((t) => t.title === '点餐文本考核日精进')).toBe(true);
    expect(h.store.summary(h.taskId).completed).toBe(0);
  });
});

describe('owner group notification execution is previewed, scoped, and audited', () => {
  it('previews named QQ mentions, then sends exactly once only after confirmation', async () => {
    const h = fixture();
    vi.mocked(h.model.admin)
      .mockResolvedValueOnce({
        action: 'group_send',
        studentNames: ['Alice', '测试乙'],
        messageText: '记得交秀考核日精进。',
      })
      .mockResolvedValue({ action: 'confirm' });
    await h.service.handleAdmin(event('去9001群@Alice和测试乙，提醒交日精进'));
    expect(h.sendGroup).not.toHaveBeenCalled();
    expect(h.sendOwner).toHaveBeenLastCalledWith(expect.stringContaining('@测试甲 @测试乙'));
    await h.service.handleAdminVoice(event(''), '可以发');
    expect(h.sendGroup).toHaveBeenCalledExactlyOnceWith('100', [
      { type: 'at', data: { qq: '4001' } },
      { type: 'text', data: { text: ' ' } },
      { type: 'at', data: { qq: '4002' } },
      { type: 'text', data: { text: ' ' } },
      { type: 'text', data: { text: '\n记得交秀考核日精进。' } },
    ]);
    expect(h.store.latestOwnerSend()).toMatchObject({ state: 'sent', outboundId: 'group-receipt' });
    await h.service.handleAdmin(event('再确认一次'));
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
  });
  it('rejects an unapproved destination even on confirmation', async () => {
    const h = fixture();
    vi.mocked(h.model.admin)
      .mockResolvedValueOnce({
        action: 'group_send',
        studentNames: ['测试甲'],
        messageText: '提醒',
      })
      .mockResolvedValueOnce({ action: 'confirm', groupId: '9002' });
    await h.service.handleAdmin(event('去群里提醒测试甲'));
    await h.service.handleAdmin(event('确认发到9002'));
    expect(h.sendGroup).not.toHaveBeenCalled();
    expect(h.store.latestOwnerSend()).toMatchObject({ state: 'cancelled' });
  });
  it('never sends to an unresolved or ambiguous nickname, and cancels the old preview on a bad correction', async () => {
    const h = fixture(),
      messenger = new OwnerGroupMessenger(h.store, h.sendGroup);
    messenger.prepare('a', '100', {
      action: 'group_send',
      studentNames: ['测试甲'],
      messageText: '提醒',
    });
    expect(
      messenger.prepare('b', '100', {
        action: 'group_send',
        studentNames: ['Bob'],
        messageText: '提醒',
      }),
    ).toContain('没能唯一对应');
    await messenger.confirm('确认发送');
    expect(h.sendGroup).not.toHaveBeenCalled();
  });
  it('freshly rechecks missing students and does not chase someone who submitted after preview', async () => {
    const h = fixture(),
      messenger = new OwnerGroupMessenger(h.store, h.sendGroup);
    messenger.prepare('a', '100', { action: 'group_send', audience: 'missing' }, h.taskId);
    h.submit();
    expect(await messenger.confirm('确认发')).toContain('提交情况已经变化');
    expect(h.sendGroup).not.toHaveBeenCalled();
  });
  it('rechecks active membership at confirmation', async () => {
    const h = fixture(),
      messenger = new OwnerGroupMessenger(h.store, h.sendGroup);
    messenger.prepare('a', '100', {
      action: 'group_send',
      studentNames: ['测试甲'],
      messageText: '提醒',
    });
    h.store.setActive('100', '4001', false);
    expect(await messenger.confirm('可以发送')).toContain('名单或权限刚发生变化');
    expect(h.sendGroup).not.toHaveBeenCalled();
  });
  it('does not accept a name or a question as send confirmation', async () => {
    const h = fixture(),
      messenger = new OwnerGroupMessenger(h.store, h.sendGroup);
    messenger.prepare('a', '100', {
      action: 'group_send',
      studentNames: ['测试甲'],
      messageText: '提醒',
    });
    await messenger.confirm('测试乙');
    await messenger.confirm('可以发吗？');
    expect(h.sendGroup).not.toHaveBeenCalled();
  });
  it('expires a preview instead of sending stale instructions', async () => {
    const h = fixture(),
      messenger = new OwnerGroupMessenger(h.store, h.sendGroup),
      before = Date.now();
    messenger.prepare('a', '100', {
      action: 'group_send',
      studentNames: ['测试甲'],
      messageText: '提醒',
    });
    vi.spyOn(Date, 'now').mockReturnValue(before + 301000);
    expect(await messenger.confirm('发吧')).toContain('超过5分钟');
    expect(h.store.latestOwnerSend()).toMatchObject({ state: 'expired' });
    expect(h.sendGroup).not.toHaveBeenCalled();
  });

  it('revises a scheduled preview, binds it to class, and sends exactly once', async () => {
    const h = fixture();
    const messenger = new OwnerGroupMessenger(h.store, h.sendGroup);
    const now = Date.now();
    const first = new Date(now + 90_000).toISOString();
    const second = new Date(now + 120_000).toISOString();
    expect(
      messenger.prepare('unique-a', '100', {
        action: 'group_send',
        audience: 'plain',
        messageText: '原文',
        noticeTime: first,
      }),
    ).toContain('北京时间');
    expect(
      messenger.prepare('unique-b', '100', {
        action: 'group_send',
        messageText: '更新正文',
        noticeTime: second,
      }),
    ).toContain('更新正文');
    expect(
      messenger.prepare('unique-a', '100', {
        action: 'group_send',
        audience: 'plain',
        messageText: '旧事件',
      }),
    ).toContain('已有处理记录');
    expect(await messenger.confirm('确认发送', '999')).toContain('另一个班级');
    expect(await messenger.confirm('就这样')).toContain('已排程');
    expect(h.sendGroup).toHaveBeenCalledTimes(0);
    expect(h.store.dueOwnerNotices(now + 90_000)).toHaveLength(0);
    vi.spyOn(Date, 'now').mockReturnValue(now + 120_000);
    const [due] = h.store.dueOwnerNotices(Date.now());
    expect(due).toBeDefined();
    const resumed = new OwnerGroupMessenger(h.store, h.sendGroup);
    await Promise.all([resumed.runScheduled(due!), resumed.runScheduled(due!)]);
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
    expect(h.sendGroup).toHaveBeenCalledWith('100', [
      { type: 'text', data: { text: '\n更新正文' } },
    ]);
  });
  it('reports an explicit private-message refusal without a retry', async () => {
    const h = fixture();
    const send = vi.fn(async () => {
      throw new OneBotDeliveryRejected();
    });
    const messenger = new OwnerGroupMessenger(h.store, h.sendGroup, '800', send);
    expect(
      messenger.prepare('private-rejection', '100', {
        action: 'group_send',
        noticeChannel: 'private',
        studentName: '测试甲',
        messageText: '请检查预约',
      }),
    ).toContain('私信 测试甲');
    expect(await messenger.confirm('确认发送')).toContain('网关拒绝');
    await messenger.confirm('确认发送');
    expect(send).toHaveBeenCalledExactlyOnceWith('4001', '请检查预约');
    expect(h.store.latestOwnerSend()).toMatchObject({ state: 'failed' });
  });
  it('marks an uncertain send durably and never retries it or claims success', async () => {
    const h = fixture(),
      messenger = new OwnerGroupMessenger(h.store, h.sendGroup);
    h.sendGroup.mockRejectedValue(new Error('timeout'));
    messenger.prepare('a', '100', {
      action: 'group_send',
      studentNames: ['测试甲'],
      messageText: '提醒',
    });
    expect(await messenger.confirm('发吧')).toContain('不会自动重发');
    await messenger.confirm('发吧');
    expect(h.sendGroup).toHaveBeenCalledTimes(1);
    expect(h.store.latestOwnerSend()).toMatchObject({ state: 'uncertain', outboundId: null });
  });
});

describe('SnowLuma daily history recovery is bounded and never replays chat replies', () => {
  it('only an explicit bounded historical capture admits an older submission, and duplicate recovery keeps one result', async () => {
    const h = fixture();
    const old = event(
      '三人秀考核日精进\n今天知道了互动的重要性，下一次练习加上动作和重音。',
      '4002',
      true,
    );
    old.time -= 7200;
    old.sender = { card: '过时的旧群名片' };
    h.service.capture(old);
    await h.service.drain();
    expect(h.store.hasEvent('100', String(old.message_id))).toBe(false);
    h.service.capture(old, { historical: true });
    await h.service.drain();
    h.service.capture(old, { historical: true });
    await h.service.drain();
    expect(h.store.summary(h.taskId).completed).toBe(1);
    expect(h.store.students('100').find((s) => s.qqId === '4002')?.displayName).toBe('测试乙 Bob');
    expect(h.model.submission).toHaveBeenCalledTimes(1);
    const ancient = {
      ...old,
      message_id: 'ancient',
      time: Math.floor(Date.now() / 1000) - 73 * 3600,
    };
    h.service.capture(ancient, { historical: true });
    expect(h.store.hasEvent('100', 'ancient')).toBe(false);
    expect(h.sendGroup).not.toHaveBeenCalled();
  });
  it('uses the documented SnowLuma message_id anchor instead of inventing a message_seq cursor', async () => {
    const fetchImpl = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ status: 'ok', retcode: 0, data: { messages: [] } })),
    );
    const api = new OneBotHttpClient({
      baseUrl: 'http://127.0.0.1:3000',
      timeoutMs: 2000,
      retries: 0,
      fetchImpl,
    });
    await api.getGroupMessageHistory('100', -42, 100);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('http://127.0.0.1:3000/get_group_msg_history');
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toEqual({
      group_id: 100,
      message_id: -42,
      count: 100,
      reverse_order: true,
    });
  });
  it('uses real message-id cursors, restores teacher templates before submissions, excludes other groups and deduplicates', async () => {
    const h = fixture(),
      now = Date.now();
    const older = (text: string, user: string, seconds: number) => ({
      ...event(text, user, true),
      time: Math.floor(now / 1000) - seconds,
    });
    const student = older(
      '三人秀考核日精进\n今天练了重音和语调。\n今天什么时候达标呀？晚上十点前。',
      '4002',
      500,
    );
    const teacher = older('@全体成员 三人秀考核日精进\nXXX\n收获：', '900', 400);
    const wrongGroup = { ...student, message_id: '555', group_id: '200' };
    const ancient = older('三人秀考核日精进', '4003', 73 * 3600);
    const fetch = vi.fn(async (_g: string, cursor: number) =>
      cursor === 0 ? [student, teacher, wrongGroup] : [student, ancient],
    );
    const ingest = vi.fn((_events: OneBotMessageEvent[]) => 2);
    const backfill = new DailyHistoryBackfill({
      store: h.store,
      botId: '999',
      logger,
      online: async () => true,
      fetch,
      ingest,
      now: () => now,
      startTimer: false,
    });
    close.unshift(() => backfill.close());
    await backfill.sync();
    expect(fetch).toHaveBeenNthCalledWith(2, '100', Number(student.message_id), 100);
    expect(ingest.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({ user_id: '900' }),
      expect.objectContaining({ user_id: '4002' }),
    ]);
    expect(backfill.status()).toEqual([
      expect.objectContaining({ state: 'complete', imported: 2 }),
    ]);
    expect(h.sendGroup).not.toHaveBeenCalled();
  });
  it('does not interpret repeated pagination as complete history', async () => {
    const h = fixture(),
      item = { ...event('三人秀考核日精进\n我的收获是学会互动。', '4001', true) };
    const fetch = vi.fn(async () => [item]),
      ingest = vi.fn(() => 1);
    const b = new DailyHistoryBackfill({
      store: h.store,
      botId: '999',
      logger,
      online: async () => true,
      fetch,
      ingest,
      startTimer: false,
    });
    close.unshift(() => b.close());
    await b.sync();
    expect(b.status()).toEqual([expect.objectContaining({ state: 'partial' })]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('does not fetch when the gateway is offline', async () => {
    const h = fixture(),
      fetch = vi.fn(async () => []),
      ingest = vi.fn(() => 0);
    const b = new DailyHistoryBackfill({
      store: h.store,
      botId: '999',
      logger,
      online: async () => false,
      fetch,
      ingest,
      startTimer: false,
    });
    close.unshift(() => b.close());
    await b.sync();
    expect(fetch).not.toHaveBeenCalled();
    expect(ingest).not.toHaveBeenCalled();
  });
});
