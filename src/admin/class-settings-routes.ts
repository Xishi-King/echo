import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ClassOpsStore } from '../class-ops/store.js';
import type { ClassTeachingView } from './class-ops-routes.js';
import { getThresholds, setThresholds, thresholdsFileFor } from '../class-ops/thresholds.js';
import { planWebsiteRoster } from '../class-ops/website-roster.js';
import { CLASSES_PAGE, CLASSES_SCRIPT } from './classes-page.js';
import { shanghaiDay } from '../class-ops/config.js';

export function registerClassSettingsRoutes(
  app: FastifyInstance,
  store: ClassOpsStore,
  scope: (request: FastifyRequest) => readonly string[] | undefined,
  actor: (request: FastifyRequest) => string | undefined,
  view: (id: string) => ClassTeachingView | undefined,
): void {
  const allowed = (q: FastifyRequest, id: string) =>
    store.allowed(id) &&
    !store.isGraduated(id) &&
    (scope(q) === undefined || scope(q)?.includes(id));
  const writable = (q: FastifyRequest) => scope(q) === undefined || Boolean(actor(q));
  const canWrite = (q: FastifyRequest, id: string) => {
    if (store.isClosureFrozen(id)) return false;
    const origin = q.headers.origin;
    let sameOrigin = true;
    if (origin) {
      try {
        const url = new URL(origin);
        sameOrigin = ['http:', 'https:'].includes(url.protocol) && url.host === q.headers.host;
      } catch {
        sameOrigin = false;
      }
    }
    return (
      writable(q) &&
      allowed(q, id) &&
      sameOrigin &&
      q.headers['sec-fetch-site'] !== 'cross-site' &&
      q.headers['content-type']?.startsWith('application/json')
    );
  };
  app.get('/admin/classes', async (_q, r) => r.type('text/html; charset=utf-8').send(CLASSES_PAGE));
  app.get('/admin/classes/app.js', async (_q, r) =>
    r.type('application/javascript; charset=utf-8').send(CLASSES_SCRIPT),
  );
  app.get('/admin/api/class-ops/classes', async (q) => ({
    writable: writable(q),
    groups: store.config.groups
      .filter((g) => allowed(q, g.id))
      .map((g) => ({
        id: g.id,
        name: g.name,
        classCode: g.classCode,
        staffText: g.staff.map((s) => s.name).join('、'),
        thresholds: getThresholds(thresholdsFileFor(store.file), g.id),
        hidden: store.hiddenNames(g.id),
        approvedRoster: store
          .students(g.id)
          .filter((s) => s.active)
          .map((s) => s.name),
        students: store.students(g.id),
        rosterAvailable: Boolean(view(g.id)?.roster),
      })),
  }));
  app.get('/admin/api/class-ops/mst-roster', async (q, r) => {
    const parsed = z
      .object({
        groupId: z.string(),
        day: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/u)
          .optional(),
      })
      .safeParse(q.query);
    if (!parsed.success || !allowed(q, parsed.data.groupId))
      return r.code(403).send({ error: '未授权班级' });
    const { groupId, day = shanghaiDay(new Date()) } = parsed.data;
    const source = view(groupId)?.roster;
    if (!source) return r.code(409).send({ error: '本班没有接入迈斯通花名册' });
    try {
      return { students: await source(day) };
    } catch {
      return r.code(502).send({ error: '迈斯通花名册暂时无法读取，请稍后重试' });
    }
  });
  const shape = z.object({ groupId: z.string() });
  app.post('/admin/api/class-ops/mst-roster/import', async (q, r) => {
    const parsed = shape.strict().safeParse(q.body);
    if (!parsed.success || !canWrite(q, parsed.data.groupId))
      return r.code(403).send({ error: '需要本班具名管理账号' });
    const groupId = parsed.data.groupId,
      source = view(groupId)?.roster;
    if (!source) return r.code(409).send({ error: '本班没有接入迈斯通花名册' });
    try {
      const rows = await source(shanghaiDay(new Date()));
      if (rows.some((s) => !s.uid || !/^\d+$/u.test(s.uid))) throw Error('导入名单缺少学生编号');
      const group = store.config.groups.find((g) => g.id === groupId)!;
      const plan = planWebsiteRoster(
        {
          students: rows.map((s) => ({ id: s.uid, name: s.name, status: 'active', qq: '' })),
        },
        groupId,
        store.students(groupId),
        [],
        new Set(group.staff.map((s) => s.qqId)),
      );
      store.applyWebsiteRoster(groupId, plan.importedRoster);
      return { ok: true, students: store.students(groupId), hidden: store.hiddenNames(groupId) };
    } catch {
      return r
        .code(502)
        .send({ error: '迈斯通名单未完整导入，原有名单和老师设置已保留，请稍后重试' });
    }
  });
  app.get('/admin/api/class-ops/thresholds', async (q, r) => {
    const parsed = shape.safeParse(q.query);
    if (!parsed.success || !allowed(q, parsed.data.groupId))
      return r.code(403).send({ error: '未授权班级' });
    return { thresholds: getThresholds(thresholdsFileFor(store.file), parsed.data.groupId) };
  });
  app.post('/admin/api/class-ops/thresholds', async (q, r) => {
    const parsed = shape
      .extend({ minutes: z.unknown(), recordings: z.unknown(), validRate: z.unknown() })
      .strict()
      .safeParse(q.body);
    if (!parsed.success || !canWrite(q, parsed.data.groupId))
      return r.code(403).send({ error: '需要本班具名管理账号' });
    try {
      return {
        ok: true,
        thresholds: setThresholds(thresholdsFileFor(store.file), parsed.data.groupId, parsed.data),
      };
    } catch {
      return r.code(400).send({ error: '达标线无效或配置暂时无法保存' });
    }
  });
  app.post('/admin/api/class-ops/visibility', async (q, r) => {
    const parsed = shape
      .extend({ hidden: z.array(z.string()).max(500) })
      .strict()
      .safeParse(q.body);
    if (!parsed.success || !canWrite(q, parsed.data.groupId))
      return r.code(403).send({ error: '需要本班具名管理账号' });
    try {
      const hidden = store.setExcludedNames(
        parsed.data.groupId,
        parsed.data.hidden,
        actor(q) ?? 'owner',
      );
      return { ok: true, hidden };
    } catch {
      return r.code(400).send({ error: '出图名单无效或配置暂时无法保存' });
    }
  });
  app.post('/admin/api/class-ops/approved-roster', async (q, r) => {
    const parsed = shape
      .extend({ names: z.array(z.string()).max(500) })
      .strict()
      .safeParse(q.body);
    if (!parsed.success || !canWrite(q, parsed.data.groupId))
      return r.code(403).send({ error: '需要本班具名管理账号' });
    try {
      return {
        ok: true,
        names: store.setIncludedNames(parsed.data.groupId, parsed.data.names, actor(q) ?? 'owner'),
      };
    } catch {
      return r.code(400).send({ error: '正式名单无效或配置暂时无法保存' });
    }
  });
}
