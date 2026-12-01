import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { classOpsConfigSchema } from '../src/class-ops/config.js';
import { ClassOpsStore, type OpsEvent } from '../src/class-ops/store.js';
import { ClassOpsService } from '../src/class-ops/service.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('RC12 independent notification-in-flight closure boundary', () => {
  it('waits for an already-sending review batch of the target class, not only the model process', async () => {
    const config = classOpsConfigSchema.parse({
      enabled: true, ownerQq: '800', outboundGroupNotificationsEnabled: false,
      groups: ['100', '200'].map((id, index) => ({
        id, classCode: `M1-990${index + 1}`, name: `合成验收班${index + 1}`,
        staff: [{ qqId: `90${index}`, name: `合成助教${index + 1}`, role: '助教' }],
        roster: [{ qqId: `40${index}`, name: `合成学生${index + 1}`, active: true }],
      })),
      integrations: {
        appPractice: { enabled: false, times: [], timezone: 'Asia/Shanghai', reason: 'isolated' },
        assessmentReminders: { enabled: false, leadMinutes: 5, reason: 'isolated' },
      },
    });
    const store = new ClassOpsStore(':memory:', config);
    const event: OpsEvent = {
      seq: 0, attempts: 0, groupId: '100', userId: '400', messageId: 'synthetic-review-source',
      text: '日精进：练习了重音与连读。', sentAt: new Date().toISOString(), atAll: false,
    };
    store.capture(event);
    const saved = store.collectionEvent('100', event.messageId)!;
    store.markReview(saved.seq, '合成任务归属待核对');
    store.recordReviewCase(saved, '合成任务归属待核对', []);
    const entered = deferred(), gate = deferred();
    const service = new ClassOpsService({
      store, quietHours: false, logger: Fastify({ logger: false }).log,
      sendOwner: async () => undefined,
      sendAssistant: async () => { entered.resolve(); await gate.promise; return 'synthetic-receipt'; },
      model: {
        notice: async () => ({ tasks: [] }),
        submission: async () => ({ isSubmission: false, taskId: null, confidence: 1 }),
        admin: async () => ({ action: 'none' }),
      },
    });
    try {
      await entered.promise;
      await service.waitForClassIdle('200');
      let settled = false;
      const waited = service.waitForClassIdle('100').then(() => { settled = true; });
      for (let index = 0; index < 6; index++) await Promise.resolve();
      expect(settled).toBe(false);
      gate.resolve();
      await waited;
      expect(settled).toBe(true);
    } finally { gate.resolve(); await service.close(); }
  });
});
