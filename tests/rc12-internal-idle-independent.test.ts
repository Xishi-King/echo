import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { classOpsConfigSchema } from '../src/class-ops/config.js';
import { ClassOpsStore } from '../src/class-ops/store.js';
import { ClassOpsService } from '../src/class-ops/service.js';
import { ClassIdleTracker, waitClassIdle } from '../src/runtime/bot-runtime.js';
import type { OneBotMessageEvent } from '../src/onebot/types.js';
import { TeachingAutomation } from '../src/class-ops/teaching-automation.js';
import { TeachingStore } from '../src/class-ops/teaching-store.js';
import type { TeachingSource, TeachingSiteConfig } from '../src/class-ops/teaching-site-client.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function collector(groupId: string) {
  const config = classOpsConfigSchema.parse({
    enabled: true, ownerQq: '800', outboundGroupNotificationsEnabled: false,
    groups: ['100', '200'].map((id, index) => ({
      id, name: `合成班${index + 1}`, classCode: `M1-990${index + 1}`,
      staff: [{ qqId: `90${index}`, name: `合成助教${index + 1}`, role: '助教' }],
      roster: [{ qqId: `40${index}`, name: `合成学员${index + 1}`, active: true }],
    })),
    integrations: {
      appPractice: { enabled: false, times: [], timezone: 'Asia/Shanghai', reason: 'test' },
      assessmentReminders: { enabled: false, leadMinutes: 5, reason: 'test' },
    },
  });
  const gate = deferred(), entered = deferred();
  const store = new ClassOpsStore(':memory:', config);
  const svc = new ClassOpsService({
    store, logger: Fastify({ logger: false }).log, quietHours: false,
    sendOwner: async () => undefined,
    model: {
      notice: async () => { entered.resolve(); await gate.promise; return { tasks: [] }; },
      submission: async () => ({ isSubmission: false, taskId: null, confidence: 1 }),
      admin: async () => ({ action: 'none' }),
    },
  });
  await svc.drain();
  const event: OneBotMessageEvent = {
    time: Math.floor(Date.now() / 1000), self_id: '999', post_type: 'message',
    message_type: 'group', group_id: groupId, user_id: groupId === '100' ? '900' : '901',
    message_id: `independent-${groupId}`,
    message: [{ type: 'text', data: { text: '本节文本课日精进，请同学们完成学习总结。' } }],
  };
  svc.capture(event);
  await entered.promise;
  return { svc, gate };
}

describe('RC12 independent real collector and internal-idle barriers', () => {
  /** 真实 TeachingAutomation（实数嵌套的 ReflectionAutomation），内部 tick 卡在可控 Promise 上。 */
  function gatedReflection(gate: ReturnType<typeof deferred>) {
    const ops = new ClassOpsStore(':memory:', classOpsConfigSchema.parse({
      enabled: true, ownerQq: '800',
      groups: [{ id: '100', classCode: 'M1-9901', name: '合成班', staff: [], roster: [] }],
      integrations: {
        appPractice: { enabled: false, times: [], timezone: 'Asia/Shanghai', reason: 'test' },
        assessmentReminders: { enabled: false, leadMinutes: 5, reason: 'test' },
      },
    }));
    const store = new TeachingStore(':memory:');
    const send = vi.fn(async () => undefined);
    const source: TeachingSource = {
      detail: async () => { await gate.promise; return { exams: [] }; },
      slots: async () => [], groups: async () => [],
      practice: async () => ({}), syncState: async () => ({}), pull: async () => undefined,
    };
    const config: TeachingSiteConfig = {
      enabled: true, groupId: '100', classCode: 'M1-9901', classId: 1, ownerQq: '800',
      baseUrl: 'http://127.0.0.1:1', pythonPath: 'unused', credentialScript: 'unused',
      artifactNode: 'unused', renderer: 'unused', reportDirectory: 'unused',
      databasePath: ':memory:', reflectionRemindersEnabled: true,
    };
    const automation = new TeachingAutomation(config, {
      store, opsStore: ops, source, roster: () => [], logger: Fastify({ logger: false }).log,
      online: async () => false, sendGroup: send, sendOwner: send,
      now: () => Date.parse('2026-11-30T10:17:00+08:00'),
    });
    return { automation, ops, send };
  }

  it('waits for the real nested ReflectionAutomation rather than only its outer teaching tick', async () => {
    const gate = deferred();
    const { automation, ops, send } = gatedReflection(gate);
    try {
      expect(automation.isInternalBusy()).toBe(true);
      let settled = false;
      const waited = automation.waitForInternalWork().then(() => { settled = true; });
      for (let index = 0; index < 6; index++) await Promise.resolve();
      expect(settled).toBe(false);
      gate.resolve();
      await waited;
      expect(automation.isInternalBusy()).toBe(false);
      expect(send).not.toHaveBeenCalled();
    } finally { gate.resolve(); await automation.close(); ops.close(); }
  });

  /**
   * 结课真正调用的是 runtime 的 waitForClassIdle。这里不掺替身：
   * 真实 ReflectionAutomation 的内部 tick + 真实采集队列，两个可控 Promise，
   * 顺序证明“谁没完就不返回”，也就是 DS 说的组合循环。
   */
  it('composes router, reflection and ops-queue waits the way the runtime wires them', async () => {
    const reflectionGate = deferred();
    const { automation, ops, send } = gatedReflection(reflectionGate);
    const collected = await collector('100');
    try {
      expect(automation.isInternalBusy()).toBe(true);
      let settled = false;
      const waited = waitClassIdle(new ClassIdleTracker(), '100', {
        internalWork: async (groupId) => {
          if (groupId === '100') await automation.waitForInternalWork();
        },
        opsQueue: async (groupId) => { await collected.svc.waitForClassIdle(groupId); },
        stillBusy: () => automation.isInternalBusy() || collected.svc.isWorking(),
      }, 5_000).then(() => { settled = true; });

      for (let index = 0; index < 8; index++) await Promise.resolve();
      expect(settled).toBe(false);

      reflectionGate.resolve();
      for (let index = 0; index < 8; index++) await Promise.resolve();
      expect(settled).toBe(false);

      collected.gate.resolve();
      await waited;
      expect(settled).toBe(true);
      expect(send).not.toHaveBeenCalled();
    } finally {
      reflectionGate.resolve(); collected.gate.resolve();
      await automation.close(); ops.close(); await collected.svc.close();
    }
  });

  it('waits for the target class collector even after capture has already returned', async () => {
    const { svc, gate } = await collector('100');
    try {
      let settled = false;
      const waited = svc.waitForClassIdle('100').then(() => { settled = true; });
      for (let index = 0; index < 6; index++) await Promise.resolve();
      expect(settled).toBe(false);
      gate.resolve();
      await waited;
      expect(settled).toBe(true);
    } finally { gate.resolve(); await svc.close(); }
  });

  it('does not wait for another class model merely because both classes share one drain loop', async () => {
    const { svc, gate } = await collector('200');
    try {
      let settled = false;
      void svc.waitForClassIdle('100').then(() => { settled = true; });
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 250, interval: 5 });
      expect(svc.isWorking()).toBe(true);
    } finally { gate.resolve(); await svc.close(); }
  });

  it('applies its timeout to an unresolved internal task, not only to router promises', async () => {
    vi.useFakeTimers();
    const gate = deferred();
    let error: unknown;
    let completed = false;
    const waiting = waitClassIdle(new ClassIdleTracker(), '100', () => gate.promise, 25)
      .then(() => { completed = true; }, (reason: unknown) => { error = reason; });
    try {
      await vi.advanceTimersByTimeAsync(40);
      expect(completed).toBe(false);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/超时/u);
    } finally { gate.resolve(); await waiting; vi.useRealTimers(); }
  });
});
