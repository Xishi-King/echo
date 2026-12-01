import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { classOpsConfigSchema } from '../class-ops/config.js';
import type { ClassOpsStore } from '../class-ops/store.js';
import { OwnerGroupMessenger } from '../class-ops/owner-messenger.js';
import type { OneBotMessageSegment } from '../onebot/types.js';
import { teamPage } from './team-page.js';

const qq = z.string().regex(/^[1-9]\d{2,19}$/u);
const person = z.object({ name: z.string().trim().min(1).max(80), qqId: qq });
const change = z
  .object({
    revision: z.string().regex(/^[a-f0-9]{64}$/u),
    home: z.string().max(30).optional(),
    confirmation: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    classCode: z.string().regex(/^[A-Z0-9]+-\d{2,10}$/u),
    name: z.string().trim().min(1).max(80),
    groupId: qq,
    teacher: person.optional(),
    assistant: person.optional(),
  })
  .strict();

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

export function registerTeamRoutes(
  app: FastifyInstance,
  file: string,
  store: ClassOpsStore,
  key: string,
  delivery?: {
    group(groupId: string, segments: OneBotMessageSegment[]): Promise<string>;
    private(studentId: string, text: string): Promise<string>;
  },
  issueSummary?: (groupId: string) => unknown,
): void {
  const expected = digest(key);
  const actor = 'team:' + expected.toString('hex').slice(0, 24);
  const messenger = () =>
    new OwnerGroupMessenger(store, delivery?.group, actor, delivery?.private, true);
  const drafts = new Map<string, OwnerGroupMessenger>();
  store.revokeTeamNotices(actor);
  let working: Promise<void> | undefined;
  const worker = setInterval(() => {
    if (working || !delivery) return;
    working = (async () => {
      for (const job of store.dueOwnerNotices(Date.now(), actor)) {
        if (active !== JSON.stringify(load().config)) continue;
        await messenger().runScheduled(job);
      }
    })()
      .catch(() => {
        app.log.error('团队定时通知处理异常');
      })
      .finally(() => {
        working = undefined;
      });
  }, 1000);
  worker.unref();
  app.addHook('onClose', async () => {
    clearInterval(worker);
    await working;
  });
  const load = () => {
    const raw = readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    const config = classOpsConfigSchema.parse(parsed);
    const audit = z
      .array(
        z.object({
          at: z.string(),
          classCode: z.string(),
          oldGroup: z.string().optional(),
          newGroup: z.string(),
        }),
      )
      .parse(parsed.teamAudit ?? []);
    return { config, audit, revision: digest(raw).toString('hex') };
  };
  const active = JSON.stringify(store.config);
  app.get('/team', async (_request, reply) => {
    return reply
      .header('Cache-Control', 'no-store')
      .header('Referrer-Policy', 'no-referrer')
      .header('X-Frame-Options', 'DENY')
      .type('text/html; charset=utf-8')
      .send(teamPage);
  });
  void app.register(async (api) => {
    api.addHook('onRequest', async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const token = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43,128})$/u)?.[1];
      if (!token || !timingSafeEqual(expected, digest(token))) {
        return reply.code(401).send({ error: '团队链接缺失或已更换。' });
      }
    });
    api.get('/api/team/classes', async () => {
      const { config, audit, revision } = load();
      return {
        revision,
        pendingRestart: active !== JSON.stringify(config),
        classes: config.groups.map(({ id, name, classCode, staff }) => ({
          id,
          name,
          classCode,
          staff,
        })),
        recent: audit.slice(-20).reverse(),
      };
    });
    api.get('/api/team/class/:code', async (request, reply) => {
      const { code } = request.params as { code: string };
      const group = store.config.groups.find((item) => item.classCode === code);
      if (!group) return reply.code(404).send({ error: '班级未应用。保存后需重启 Echo。' });
      return {
        tasks: store.tasks(group.id).slice(0, 30),
        receipts: store.ownerSendReceipts(group.id),
        issues: issueSummary?.(group.id),
      };
    });
    api.post('/api/team/preview', async (request, reply) => {
      const draft = z
        .object({
          classCode: z.string().max(30),
          channel: z.enum(['group', 'private']),
          student: z.string().trim().max(80).optional(),
          text: z.string().trim().min(1).max(500),
          time: z.iso.datetime({ offset: true }).optional(),
          previous: z.uuid().optional(),
        })
        .strict()
        .safeParse(request.body);
      if (!draft.success)
        return reply.code(400).send({ error: '请核对通知内容、收件人和发送时间。' });
      const input = draft.data;
      if (input.previous) {
        drafts.get(input.previous)?.cancel();
        drafts.delete(input.previous);
      }
      for (const [id, session] of drafts)
        if (!session.pendingGroup()) {
          session.cancel();
          drafts.delete(id);
        }
      if (drafts.size >= 500)
        return reply.code(429).send({ error: '待确认草稿过多，请稍后再试。' });
      const current = load().config.groups.find((group) => group.classCode === input.classCode);
      const group = store.config.groups.find(
        (group) => group.classCode === input.classCode && group.id === current?.id,
      );
      if (!group) return reply.code(409).send({ error: '班级未应用，请先重启 Echo。' });
      const token = randomUUID();
      const session = messenger();
      const preview = session.prepare(token, group.id, {
        action: 'group_send',
        noticeChannel: input.channel,
        noticeTime: input.time,
        messageText: input.text,
        studentName: input.student,
        audience: input.channel === 'group' ? 'plain' : 'named',
      });
      if (!session.hasPending()) return reply.code(409).send({ error: preview });
      drafts.set(token, session);
      return { token, preview };
    });
    api.post('/api/team/confirm', async (request, reply) => {
      const body = z.object({ token: z.uuid() }).strict().safeParse(request.body);
      const session = body.success ? drafts.get(body.data.token) : undefined;
      const groupId = session?.pendingGroup();
      if (!body.success || !session || !groupId)
        return reply.code(409).send({ error: '草稿已失效，请重新预览。' });
      drafts.delete(body.data.token);
      const { config } = load();
      if (JSON.stringify(config) !== active) {
        session.cancel();
        return reply.code(409).send({ error: '班级配置已变化，请重启 Echo 后重新预览。' });
      }
      const message = await session.confirm('确认发送', groupId);
      return {
        message,
        id: createHash('sha256')
          .update(JSON.stringify([actor, body.data.token]))
          .digest('hex'),
      };
    });
    api.post('/api/team/cancel', async (request, reply) => {
      const body = z
        .object({ id: z.string().regex(/^[a-f0-9]{64}$/u) })
        .strict()
        .safeParse(request.body);
      if (!body.success || !store.cancelTeamNotice(body.data.id, actor))
        return reply.code(409).send({ error: '排程不存在、已取消或已开始执行。' });
      return { message: '已取消排程。' };
    });
    api.post('/api/team/classes', async (request, reply) => {
      const input = change.safeParse(request.body);
      if (!input.success)
        return reply.code(400).send({ error: '请核对班级编号、群号及人员字段。' });
      const item = input.data;
      const { config, audit, revision } = load();
      if (revision !== item.revision)
        return reply.code(409).send({ error: '配置已经变化。请刷新后重新核对。' });
      const previous = config.groups.find((group) => group.classCode === item.classCode);
      if (previous && store.isGraduated(previous.id))
        return reply.code(409).send({ error: '结班班级不可修改。' });
      if (
        config.groups.some((group) => group.id === item.groupId && group !== previous) ||
        (item.groupId !== previous?.id &&
          audit.some(
            (event) =>
              event.classCode !== item.classCode &&
              [event.oldGroup, event.newGroup].includes(item.groupId),
          ))
      ) {
        return reply.code(409).send({ error: '该 QQ 群已绑定或保留给其他班级。' });
      }
      if (previous?.id !== item.groupId && store.hasClassHistory(item.groupId)) {
        return reply.code(409).send({ error: '该群号有关联历史花名册，请由运维核对。' });
      }
      const staff = (previous?.staff ?? []).filter(
        (person) =>
          !(item.teacher && /老师/u.test(person.role)) &&
          !(item.assistant && /助教/u.test(person.role)),
      );
      if (item.teacher) staff.push({ ...item.teacher, role: '老师' });
      if (item.assistant) staff.push({ ...item.assistant, role: '助教' });
      const group = {
        ...previous,
        id: item.groupId,
        name: item.name,
        classCode: item.classCode,
        staff,
        managerQq: item.assistant?.qqId ?? previous?.managerQq,
        coManagerQqs: item.assistant ? [] : previous?.coManagerQqs,
        roster: previous?.roster ?? [],
      };
      if (
        previous &&
        store.allowed(previous.id) &&
        store.students(previous.id).some((row) => staff.some((member) => member.qqId === row.qqId))
      )
        return reply.code(400).send({ error: '工作人员 QQ 已出现在学生花名册，请先核对。' });
      const checked = classOpsConfigSchema.safeParse({
        ...config,
        groups: [...config.groups.filter((entry) => entry !== previous), group],
      });
      if (!checked.success || new Set(staff.map((person) => person.qqId)).size !== staff.length)
        return reply.code(400).send({ error: '人员绑定无效或重复，请核对 QQ 和花名册。' });
      const { confirmation, ...proposal } = item;
      const proof = createHmac('sha256', expected).update(JSON.stringify(proposal)).digest('hex');
      if (item.home !== item.classCode && confirmation !== proof) {
        return reply.code(428).send({
          error: '这是 ' + item.classCode + ' 班，请确认变更。',
          confirmation: proof,
          previous: previous
            ? { name: previous.name, groupId: previous.id, staff: previous.staff }
            : null,
          next: { name: group.name, groupId: group.id, staff: group.staff },
        });
      }
      audit.push({
        at: new Date().toISOString(),
        classCode: item.classCode,
        oldGroup: previous?.id,
        newGroup: group.id,
      });
      const tmp = file + '.team-' + randomUUID() + '.tmp';
      try {
        writeFileSync(tmp, JSON.stringify({ ...checked.data, teamAudit: audit }, null, 2) + '\n', {
          flag: 'wx',
        });
        renameSync(tmp, file);
      } catch {
        return reply.code(500).send({ error: '配置保存失败。原有配置继续生效。' });
      }
      return {
        saved: true,
        pendingRestart: true,
        message: '已保存。管理员需重启 Echo 服务以应用。',
      };
    });
  });
}
