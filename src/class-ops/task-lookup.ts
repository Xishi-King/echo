import { shanghaiDay } from './config.js';
import type { AdminIntent } from './model.js';
import type { OpsTask } from './store.js';

const classLabel =
  /(?<!\d)(?:M\d[-–—]?\s*)?(?:\d{4}|\d{2})\s*班|M\d[-–—]\d{4}(?!\d)|(?<![零〇一二两三四五六七八九])(?:[零〇一二两三四五六七八九]{4}|[零〇一二两三四五六七八九]{2})\s*班/giu;
const dateLabel =
  /(?<!\d)\d{4}[-/]\d{1,2}[-/]\d{1,2}(?!\d)|(?<!\d)(?:\d{4}年)?\d{1,2}月\d{1,2}[日号]|(?<!\d)\d{1,2}[-/]\d{1,2}(?!\d)|今天|今日|昨天|昨日/gu;
const normalize = (value: string) =>
  value
    .normalize('NFKC')
    .toLowerCase()
    .replace(
      /第([1-9])(?=[节课次])/gu,
      (_, n: string) => '第' + '一二三四五六七八九'[Number(n) - 1]!,
    )
    .replace(/[\p{P}\p{Z}\s]/gu, '')
    .replace(/(?:接龙){2,}/gu, '接龙');
const queryWords =
  '请 麻烦 帮我 给我 我想 我们班 咱们班 本班 的 这条 那条 这次 那次 查查 查一下 查询 查 看一下 看看 看 统计 问一下 汇报 告诉我 情况 进度 完成率 完成情况 接龙 目前 现在 已经 还剩 还有 还 一下 怎么样 怎样 如何 名单 有 了 吗 呀 呢 多少人 多少 几个人 几人 几个 人数 谁 哪些同学 哪些人 哪些 未接 没接 接了 接了龙 没完成 未完成 已完成 完成了 已接 没交 未交 交了 已交'.split(
    ' ',
  );
function isQueryTail(text: string): boolean {
  const reachable = new Set([0]);
  for (let i = 0; i < text.length; i++) {
    if (!reachable.has(i)) continue;
    for (const word of queryWords) if (text.startsWith(word, i)) reachable.add(i + word.length);
  }
  return reachable.has(text.length);
}

function explicitDay(value: string, now: Date): string | undefined {
  const today = shanghaiDay(now);
  if (/^(?:今天|今日)$/u.test(value)) return today;
  if (/^(?:昨天|昨日)$/u.test(value)) return shanghaiDay(new Date(now.getTime() - 86400000));
  const parts = value.match(/\d+/gu);
  if (!parts || (parts.length !== 2 && parts.length !== 3)) return;
  const [year, month, day] = parts.length === 3 ? parts : [today.slice(0, 4), ...parts];
  const iso = `${year}-${month!.padStart(2, '0')}-${day!.padStart(2, '0')}`;
  const parsed = new Date(iso + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === iso
    ? iso
    : undefined;
}

export function resolveTaskLookup(
  text: string,
  tasks: OpsTask[],
  now: Date,
  previousTaskId?: string,
): { tasks: OpsTask[]; view: NonNullable<AdminIntent['view']> } | undefined {
  const scopedText = text.normalize('NFKC').replace(classLabel, '');
  const dates = [...scopedText.matchAll(dateLabel)].map((m) => explicitDay(m[0], now));
  if (dates.includes(undefined) || new Set(dates).size > 1) return;
  const plain = normalize(scopedText.replace(dateLabel, ''));
  if (!plain || plain.length > 160) return;
  const candidates = tasks.filter((t) => !dates.length || t.day === dates[0]);
  const view = /未接|没接|没完成|未完成|没交|未交/u.test(plain)
    ? 'missing'
    : /(?:谁|哪些同学|哪些人).*(?:接了|已接|完成了|已完成|交了|已交)|(?:已接|已完成|已交)(?:名单|有哪些)/u.test(
          plain,
        )
      ? 'completed'
      : 'summary';
  const matches = candidates.filter((t) => {
    const title = normalize(t.title);
    const index = plain.indexOf(title);
    return (
      title.length >= 4 &&
      index >= 0 &&
      isQueryTail(plain.slice(0, index)) &&
      isQueryTail(plain.slice(index + title.length))
    );
  });
  if (matches.length) {
    // A longer explicit title is stronger than a generic suffix such as “文本课接龙”.
    const maxLength = Math.max(...matches.map((t) => normalize(t.title).length));
    return { tasks: matches.filter((t) => normalize(t.title).length === maxLength), view };
  }

  const previous = candidates.find((t) => t.id === previousTaskId && t.kind === 'chain');
  if (
    previous &&
    /接龙|没接|未接|接了|已接/u.test(plain) &&
    /谁|哪些|名单|人数|多少|几人|情况|进度/u.test(plain) &&
    isQueryTail(plain)
  )
    return { tasks: [previous], view };

  const latest = plain.replace(/最新|最近/u, '');
  if (latest === plain || !latest.includes('接龙') || !isQueryTail(latest)) return;
  const latestByGroup = new Map<string, OpsTask>();
  for (const task of candidates) {
    if (task.kind !== 'chain' || task.status !== 'active') continue;
    const old = latestByGroup.get(task.groupId);
    if (!old || task.day > old.day || (task.day === old.day && task.updatedAt > old.updatedAt))
      latestByGroup.set(task.groupId, task);
  }
  return { tasks: [...latestByGroup.values()], view };
}
