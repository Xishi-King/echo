import type { FastifyBaseLogger } from 'fastify';
import type { OneBotMessageEvent } from '../onebot/types.js';
import { parseOneBotEvent, normalizeMessageSegments } from '../onebot/event-parser.js';
import type { ClassOpsStore } from './store.js';
function paragraphText(event: OneBotMessageEvent): string {
  return normalizeMessageSegments(event.message)
    .filter((s) => s.type === 'text')
    .map((s) => (typeof s.data.text === 'string' ? s.data.text : ''))
    .join('')
    .trim();
}

/** Bounded, owner-authorized daily-reflection recovery, not a replay into the chat responder. */
export class DailyHistoryBackfill {
  private busy?: Promise<void>;
  private closed = false;
  private readonly timer?: ReturnType<typeof setInterval>;
  public constructor(
    private readonly options: {
      store: ClassOpsStore;
      botId: string;
      logger: FastifyBaseLogger;
      fetch: (groupId: string, cursor: number, count: number) => Promise<unknown[]>;
      ingest: (events: OneBotMessageEvent[]) => number;
      online: () => Promise<boolean>;
      now?: () => number;
      startTimer?: boolean;
    },
  ) {
    if (options.startTimer !== false) {
      this.timer = setInterval(() => {
        void this.sync();
      }, 60_000);
      this.timer.unref();
      void this.sync();
    }
  }
  public status(groupIds?: readonly string[]): unknown {
    return this.options.store.config.groups
      .filter((group) => !groupIds || groupIds.includes(group.id))
      .map((g) => {
        if (g.statisticsOnly) return { groupId: g.id, state: 'disabled' };
        const stored = this.options.store.getOperationalState('history:' + g.id);
        try {
          const value: unknown = stored ? JSON.parse(stored) : undefined;
          return value && typeof value === 'object' && !Array.isArray(value)
            ? { groupId: g.id, ...value }
            : { groupId: g.id, state: 'waiting' };
        } catch {
          return { groupId: g.id, state: 'unavailable' };
        }
      });
  }
  /** Bounded read-only history fetch for on-demand chain lookup; never stores text. */
  public async fetchRecent(
    groupId: string,
    since: number,
    maxPages = 10,
  ): Promise<{
    events: OneBotMessageEvent[];
    complete: boolean;
    pages: number;
    coverageStart?: number;
    coverageEnd?: number;
  }> {
    if (!(await this.options.online())) return { events: [], complete: false, pages: 0 };
    const seen = new Map<string, OneBotMessageEvent>();
    let cursor = 0,
      complete = false,
      pages = 0;
    for (; pages < maxPages;) {
      const raw = await this.options.fetch(groupId, cursor, 100);
      pages++;
      const page: OneBotMessageEvent[] = [];
      for (const value of raw) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
        const item = value as Record<string, unknown>;
        if (
          item.group_id !== undefined &&
          ((typeof item.group_id !== 'string' && typeof item.group_id !== 'number') ||
            String(item.group_id) !== groupId)
        )
          continue;
        const event = parseOneBotEvent({
          ...item,
          post_type: 'message',
          message_type: 'group',
          self_id: this.options.botId,
          group_id: groupId,
        });
        if (
          !event ||
          !Number.isFinite(event.time) ||
          event.time <= 0 ||
          event.time * 1000 > Date.now() + 60_000
        )
          continue;
        page.push(event);
      }
      const fresh = page.filter((event) => !seen.has(String(event.message_id)));
      for (const event of fresh) seen.set(String(event.message_id), event);
      if (!raw.length) {
        complete = true;
        break;
      }
      const oldest = page.sort((a, b) => a.time - b.time)[0];
      if (oldest && oldest.time * 1000 < since) {
        complete = true;
        break;
      }
      if (!oldest || !fresh.length) break;
      const next = Number(oldest.message_id);
      if (!Number.isSafeInteger(next) || !next || next === cursor) break;
      cursor = next;
    }
    const events = [...seen.values()].sort((a, b) => a.time - b.time);
    return {
      events,
      complete,
      pages,
      coverageStart: events[0] ? events[0].time * 1000 : undefined,
      coverageEnd: events.at(-1) ? events.at(-1)!.time * 1000 : undefined,
    };
  }
  public sync(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.busy) return this.busy;
    this.busy = this.run()
      .catch(() =>
        this.options.logger.warn('日精进历史补录暂未完成，保留实时统计，不向群里补发消息'),
      )
      .finally(() => {
        this.busy = undefined;
      });
    return this.busy;
  }
  private async run(): Promise<void> {
    if (!(await this.options.online())) return;
    const now = this.options.now?.() ?? Date.now();
    for (const group of this.options.store.config.groups) {
      if (this.closed) break;
      if (
        group.statisticsOnly ||
        this.options.store.isGraduated(group.id) ||
        this.options.store.classDetachedAt(group.id)
      )
        continue;
      const key = 'history:' + group.id;
      let previous: { lastSuccess?: number; retryAfter?: number; coveredSince?: number } = {};
      try {
        const value: unknown = JSON.parse(this.options.store.getOperationalState(key) ?? '{}');
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          const parsed = value as Record<string, unknown>;
          previous = {
            lastSuccess:
              typeof parsed.lastSuccess === 'number' && Number.isFinite(parsed.lastSuccess)
                ? parsed.lastSuccess
                : undefined,
            retryAfter:
              typeof parsed.retryAfter === 'number' && Number.isFinite(parsed.retryAfter)
                ? parsed.retryAfter
                : undefined,
            coveredSince:
              typeof parsed.coveredSince === 'number' && Number.isFinite(parsed.coveredSince)
                ? parsed.coveredSince
                : typeof parsed.cutoff === 'string' && Number.isFinite(Date.parse(parsed.cutoff))
                  ? Date.parse(parsed.cutoff)
                  : undefined,
          };
        }
      } catch {
        /* no prior watermark */
      }
      if (previous.retryAfter && previous.retryAfter > now) continue;
      const cutoff = Math.max(now - 72 * 3600000, (previous.lastSuccess ?? 0) - 300000);
      const seen = new Map<string, OneBotMessageEvent>();
      let cursor = 0,
        complete = false,
        pages = 0;
      try {
        for (; pages < 10 && !this.closed;) {
          const raw = await this.options.fetch(group.id, cursor, 100);
          pages++;
          const page: OneBotMessageEvent[] = [];
          for (const value of raw) {
            if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
            const item = value as Record<string, unknown>;
            if (
              item.group_id !== undefined &&
              ((typeof item.group_id !== 'string' && typeof item.group_id !== 'number') ||
                String(item.group_id) !== group.id)
            )
              continue;
            const event = parseOneBotEvent({
              ...item,
              post_type: 'message',
              message_type: 'group',
              self_id: this.options.botId,
              group_id: group.id,
            });
            if (
              !event ||
              !Number.isFinite(event.time) ||
              event.time <= 0 ||
              event.time * 1000 > now + 60000
            )
              continue;
            page.push(event);
          }
          const fresh = page.filter((e) => !seen.has(String(e.message_id)));
          for (const event of fresh) seen.set(String(event.message_id), event);
          if (!raw.length) {
            complete = true;
            break;
          }
          const oldest = page.sort((a, b) => a.time - b.time)[0];
          if (oldest && oldest.time * 1000 < cutoff) {
            complete = true;
            break;
          }
          if (!oldest || !fresh.length) break; // Repeated cursor/incomplete payload is not proof of full coverage.
          const next = Number(oldest.message_id);
          if (!Number.isSafeInteger(next) || !next || next === cursor) break;
          cursor = next;
        }
        if (this.closed) return;
        const allowed = new Set([
          ...this.options.store
            .students(group.id)
            .filter((s) => s.active)
            .map((s) => s.qqId),
          ...group.staff.map((s) => s.qqId),
          this.options.store.config.ownerQq,
        ]);
        const staff = new Set(group.staff.map((s) => s.qqId));
        const candidates = [...seen.values()].filter(
          (e) =>
            e.time * 1000 >= cutoff && allowed.has(String(e.user_id)) && Boolean(paragraphText(e)),
        );
        // Restore the real teacher templates before student submissions, avoiding false mismatch alarms.
        candidates.sort(
          (a, b) =>
            Number(staff.has(String(b.user_id))) - Number(staff.has(String(a.user_id))) ||
            a.time - b.time,
        );
        const imported = this.options.ingest(candidates);
        this.options.store.setOperationalState(
          key,
          JSON.stringify({
            state: complete ? 'complete' : 'partial',
            checkedAt: new Date(now).toISOString(),
            lastSuccess: complete ? now : previous.lastSuccess,
            coveredSince: complete
              ? previous.lastSuccess !== undefined && previous.lastSuccess >= cutoff
                ? Math.min(cutoff, previous.coveredSince ?? cutoff)
                : cutoff
              : previous.coveredSince,
            retryAfter: complete ? undefined : now + 3600000,
            cutoff: new Date(cutoff).toISOString(),
            pages,
            examined: seen.size,
            candidates: candidates.length,
            imported,
            note: complete
              ? '仅补录授权班级日精进与老师模板，按消息ID去重，不发送群回复'
              : '达到分页边界或历史返回不连续，只恢复实际读到的记录，不宣称全部已补齐',
          }),
        );
      } catch {
        this.options.store.setOperationalState(
          key,
          JSON.stringify({
            ...previous,
            state: 'failed',
            checkedAt: new Date(now).toISOString(),
            retryAfter: now + 60000,
            note: '历史接口未完成，不把没读到误记成没提交',
          }),
        );
      }
    }
  }
  public async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    await this.busy;
  }
}
