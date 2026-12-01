import type { FastifyInstance, FastifyRequest } from 'fastify';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { ClassOpsStore } from '../class-ops/store.js';
import {
  CLOSURE_CATEGORIES,
  type ClassClosureService,
} from '../class-ops/class-closure.js';

function mutationAllowed(request: FastifyRequest): boolean {
  const origin = request.headers.origin;
  let sameOrigin = true;
  if (origin) {
    try {
      const url = new URL(origin);
      sameOrigin = ['http:', 'https:'].includes(url.protocol) && url.host === request.headers.host;
    } catch {
      sameOrigin = false;
    }
  }
  return (
    sameOrigin &&
    request.headers['content-type']?.startsWith('application/json') === true &&
    request.headers['sec-fetch-site'] !== 'cross-site'
  );
}

export function registerClassClosureRoutes(
  app: FastifyInstance,
  store: ClassOpsStore,
  closure: ClassClosureService | undefined,
  scope: (request: FastifyRequest) => readonly string[] | undefined,
  actorOf: (request: FastifyRequest) => string | undefined,
  staffAllowed?: (request: FastifyRequest, groupId: string) => boolean,
): void {
  if (!closure) return;
  const actor = (q: FastifyRequest) => {
    const owner = scope(q) === undefined;
    const id = owner ? 'owner' : actorOf(q);
    return id;
  };
  const targetStaff = (q: FastifyRequest, groupId: string) => {
    if (scope(q) === undefined) return true;
    if (staffAllowed) return staffAllowed(q, groupId);
    const id = actorOf(q) ?? '';
    if (!id.startsWith('staff:qq:')) return false;
    const qqId = id.slice('staff:qq:'.length);
    return store.config.groups.some(
      (group) => group.id === groupId && group.staff.some((member) => member.qqId === qqId),
    );
  };
  const allowed = (q: FastifyRequest, groupId: string) => {
    if (!store.allowed(groupId)) return false;
    const ids = scope(q);
    return ids === undefined || (ids.includes(groupId) && Boolean(actorOf(q)));
  };
  const operationAllowed = (q: FastifyRequest, operationId: string) => {
    const state = closure.operationGroup(operationId);
    if (!state) return false;
    if (scope(q) === undefined) return true;
    const actorId = actorOf(q);
    if (actorId && state.actor === actorId) return true;
    return allowed(q, state.groupId) && state.actor === actorId;
  };
  app.get('/admin/api/class-ops/closure/preview', async (q, r) => {
    const groupId = String((q.query as { groupId?: string }).groupId ?? '');
    if (!groupId || !allowed(q, groupId)) return r.code(403).send({ error: '未授权班级' });
    try {
      return closure.preview(groupId);
    } catch (error) {
      return r.code(409).send({ error: error instanceof Error ? error.message : '预览失败' });
    }
  });
  const prepareBody = z.object({
    groupId: z.string().min(1),
    selections: z.array(z.enum(CLOSURE_CATEGORIES)).max(5),
  });
  app.post('/admin/api/class-ops/closure/prepare', async (q, r) => {
    if (!mutationAllowed(q)) return r.code(403).send({ error: '请求未授权' });
    const parsed = prepareBody.safeParse(q.body);
    if (!parsed.success) return r.code(400).send({ error: '导出项目无效' });
    if (!parsed.data.selections.length)
      return r.code(400).send({ error: '请至少选择一项导出内容' });
    if (!allowed(q, parsed.data.groupId))
      return r.code(403).send({ error: '未授权班级或需要已核验教职身份' });
    if (!targetStaff(q, parsed.data.groupId))
      return r.code(403).send({ error: '结课人不是目标班已核验教职' });
    const id = actor(q);
    if (!id) return r.code(403).send({ error: '需要已核验身份' });
    try {
      return await closure.prepare(id, parsed.data.groupId, parsed.data.selections);
    } catch (error) {
      return r.code(409).send({ error: error instanceof Error ? error.message : '准备失败' });
    }
  });
  app.get('/admin/api/class-ops/closure/status', async (q, r) => {
    const id = String((q.query as { operationId?: string }).operationId ?? '');
    if (!id || !operationAllowed(q, id)) return r.code(403).send({ error: '未授权操作' });
    try {
      return closure.status(id);
    } catch (error) {
      return r.code(404).send({ error: error instanceof Error ? error.message : '操作不存在' });
    }
  });
  app.get('/admin/api/class-ops/closure/export', async (q, r) => {
    const id = String((q.query as { operationId?: string }).operationId ?? '');
    if (!id || !operationAllowed(q, id)) return r.code(403).send({ error: '未授权操作' });
    try {
      const result = await closure.export(id);
      const bytes = await readFile(result.file);
      return r
        .type('application/zip')
        .header('content-disposition', `attachment; filename="${result.archive.fileName}"`)
        .header('x-archive-sha256', result.archive.sha256)
        .send(bytes);
    } catch (error) {
      return r.code(409).send({ error: error instanceof Error ? error.message : '导出失败' });
    }
  });
  const commitBody = z.object({
    operationId: z.string().min(1),
    confirmation: z.string(),
    saved: z.literal(true),
  });
  app.post('/admin/api/class-ops/closure/commit', async (q, r) => {
    if (!mutationAllowed(q)) return r.code(403).send({ error: '请求未授权' });
    const parsed = commitBody.safeParse(q.body);
    if (!parsed.success) return r.code(400).send({ error: '最终确认内容不完整' });
    if (!operationAllowed(q, parsed.data.operationId))
      return r.code(403).send({ error: '未授权操作' });
    const id = actor(q);
    if (!id) return r.code(403).send({ error: '需要已核验身份' });
    try {
      return await closure.commit(
        parsed.data.operationId,
        scope(q) === undefined ? 'owner' : id,
        parsed.data.confirmation,
        parsed.data.saved,
      );
    } catch (error) {
      return r.code(409).send({ error: error instanceof Error ? error.message : '最终清理失败' });
    }
  });
  const cancelBody = z.object({ operationId: z.string().min(1) });
  app.post('/admin/api/class-ops/closure/cancel', async (q, r) => {
    if (!mutationAllowed(q)) return r.code(403).send({ error: '请求未授权' });
    const parsed = cancelBody.safeParse(q.body);
    if (!parsed.success) return r.code(400).send({ error: '操作 ID 无效' });
    if (!operationAllowed(q, parsed.data.operationId))
      return r.code(403).send({ error: '未授权操作' });
    const id = actor(q);
    if (!id) return r.code(403).send({ error: '需要已核验身份' });
    try {
      return closure.cancel(
        parsed.data.operationId,
        scope(q) === undefined ? 'owner' : id,
      );
    } catch (error) {
      return r.code(409).send({ error: error instanceof Error ? error.message : '取消失败' });
    }
  });
}
