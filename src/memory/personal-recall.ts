import type { PrismaClient } from '@prisma/client';

export interface PersonalRecallInput {
  userId: string;
  groupId?: string;
  text: string;
  before: Date;
}

export interface PersonalRecall {
  recall(input: PersonalRecallInput): Promise<string[]>;
}

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const ignoredWords = new Set([
  '记得', '记住', '之前', '以前', '什么', '哪个', '哪些', '说过', '告诉', '跟你', '我们',
  '聊天', '群里', '你还', '一下', '事情', 'please', 'remember', 'have', 'what', 'that', 'about',
]);
const stamp = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short',
});
const key = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
const sensitive = /^\[系统主动通知|密码|口令|密钥|验证码|账号[:：]|api.?key|access.?token|bearer\s+|sk-[a-z0-9_-]{8,}/iu;
const sqlText = (text: string) => text.trim().replace(/\s+/gu, ' ');

function keywords(text: string): string[] {
  const words = Array.from(segmenter.segment(text.slice(0, 360)))
    .filter(({ isWordLike, segment }) => isWordLike && segment.length >= 2 && !ignoredWords.has(key(segment)))
    .map(({ segment }) => segment);
  return [...new Set(words)].sort((a, b) => b.length - a.length).slice(0, 10);
}

type Evidence = {
  groupId: string | null;
  at: Date;
  text: string;
  kind: 'turn' | 'group-message' | 'note';
  reply?: string;
};

/** A group message and a conversation turn can represent the same incoming text. */
function chooseEvidence(rows: Evidence[], terms: string[], input: PersonalRecallInput): Evidence[] {
  const score = (row: Evidence) => {
    const text = key(row.text);
    return terms.reduce((n, word) => n + (text.includes(key(word)) ? Math.min(6, word.length) : 0), 0);
  };
  const ranked = rows
    .filter(row => sqlText(row.text) && !sensitive.test(row.text) && row.at < input.before)
    .map(row => ({ row, score: score(row) }))
    .sort((a, b) => b.score - a.score || Number(b.row.at) - Number(a.row.at) ||
      Number(b.row.kind === 'turn') - Number(a.row.kind === 'turn'));
  const picked: Evidence[] = [];
  const used = new Map<string, Evidence>();
  const add = (row: Evidence) => {
    const id = (row.groupId ?? 'private') + '\0' + key(row.text);
    const existing = used.get(id);
    if (existing) {
      if (!existing.reply && row.reply && Math.abs(Number(row.at) - Number(existing.at)) < 300_000)
        existing.reply = row.reply;
      return;
    }
    if (picked.length >= 10) return;
    picked.push(row);
    used.set(id, row);
  };
  // Prefer matches but leave room for more than one chat, even if one class is busy.
  ranked.filter(row => row.score > 0).slice(0, 5).forEach(({ row }) => add(row));
  const sources = new Set(picked.map(row => row.groupId));
  for (const { row } of ranked) {
    if (!sources.has(row.groupId)) {
      add(row);
      sources.add(row.groupId);
    }
  }
  ranked.forEach(({ row }) => add(row));
  return picked;
}

export class PrismaPersonalRecall implements PersonalRecall {
  public constructor(
    private readonly db: PrismaClient,
    private readonly groupLabels: ReadonlyMap<string, string> = new Map(),
  ) {}

  public async recall(input: PersonalRecallInput): Promise<string[]> {
    const { userId, groupId, before } = input;
    const digits = '零一二三四五六七八九';
    const textWithNumbers = input.text.normalize('NFKC').replace(/[零一二三四五六七八九]{2,}(?=\s*班)/gu,
      value => [...value].map(digit => digits.indexOf(digit)).join(''));
    const named = groupId ? [] : [...this.groupLabels].filter(([, label]) => {
      const code = label.match(/M[1-5]-(\d{4})/iu);
      return (label.length >= 3 && key(input.text).includes(key(label))) ||
        Boolean(code && (textWithNumbers.includes(code[1]!) || new RegExp(code[1]!.slice(-2) + '\\s*班', 'u').test(textWithNumbers)));
    }).map(([id]) => id);
    const terms = keywords(input.text);
    const scope = groupId ? { groupId } : named.length ? { groupId: { in: named } } : {};
    // No age cutoff on archive searches. Where clauses always use the verified QQ ID.
    const turnWhere = { userId, ...scope, messageTime: { lt: before } };
    const groupWhere = { userId, ...scope, role: 'student', createdAt: { lt: before } };
    const noteWhere = { userId, ...scope, kind: { in: ['preference', 'pronunciation', 'note'] }, createdAt: { lt: before } };
    const turnSelect = { groupId: true, userText: true, assistantText: true, messageTime: true } as const;
    const groupSelect = { groupId: true, text: true, createdAt: true } as const;
    const noteSelect = { groupId: true, content: true, createdAt: true } as const;
    const turnQuery = (search: boolean) => this.db.conversationTurn.findMany({
      where: { ...turnWhere, ...(search ? { OR: terms.map(contains => ({ userText: { contains } })) } : {}) },
      orderBy: { messageTime: 'desc' }, take: search ? 30 : 12, select: turnSelect,
    });
    const groupQuery = (search: boolean) => this.db.groupMemoryEntry.findMany({
      where: { ...groupWhere, ...(search ? { OR: terms.map(contains => ({ text: { contains } })) } : {}) },
      orderBy: { createdAt: 'desc' }, take: search ? 30 : 12, select: groupSelect,
    });
    const noteQuery = (search: boolean) => this.db.studentMemory.findMany({
      where: { ...noteWhere, ...(search ? { OR: terms.map(contains => ({ content: { contains } })) } : {}) },
      orderBy: { createdAt: 'desc' }, take: search ? 16 : 4, select: noteSelect,
    });
    const loggedQuery = (search: boolean) => this.db.messageLog.findMany({
      where: { ...turnWhere, ...(search ? {
        OR: terms.flatMap(contains => [{ originalText: { contains } }, { transcriptText: { contains } }]),
      } : {}) },
      orderBy: { messageTime: 'desc' }, take: search ? 20 : 8,
      select: { groupId: true, messageTime: true, originalText: true, transcriptText: true },
    });
    const [turns, spoken, notes, logs, oldTurns, oldSpoken, oldNotes, oldLogs] = await Promise.all([
      turnQuery(false), groupQuery(false), noteQuery(false), loggedQuery(false),
      terms.length ? turnQuery(true) : [], terms.length ? groupQuery(true) : [],
      terms.length ? noteQuery(true) : [], terms.length ? loggedQuery(true) : [],
    ]);
    const evidence: Evidence[] = [
      ...[...turns, ...oldTurns].map(row => ({
        groupId: row.groupId, at: row.messageTime, text: row.userText, kind: 'turn' as const,
        // A historical private reply may be a live-admin snapshot, not personal memory.
        // Keep paired Echo replies only in their original public room, or to the same person privately.
        reply: row.groupId && !sensitive.test(row.assistantText) ? row.assistantText : undefined,
      })),
      ...[...spoken, ...oldSpoken].map(row => ({
        groupId: row.groupId, at: row.createdAt, text: row.text, kind: 'group-message' as const,
      })),
      ...[...notes, ...oldNotes].map(row => ({
        groupId: row.groupId, at: row.createdAt, text: row.content, kind: 'note' as const,
      })),
      ...[...logs, ...oldLogs].map(row => ({
        groupId: row.groupId, at: row.messageTime,
        text: row.transcriptText || row.originalText || '', kind: 'group-message' as const,
      })),
    ];
    return chooseEvidence(evidence, terms, input).map(row => JSON.stringify({
      source: row.groupId
        ? this.groupLabels.get(row.groupId) ?? `群聊（群号尾号${row.groupId.slice(-4)}）`
        : '和 Echo 的私聊',
      at: stamp.format(row.at),
      type: row.kind === 'note' ? '个人备忘' : '此人原话',
      text: sqlText(row.text).slice(0, 320),
      ...(row.reply?.trim() ? { echoReplyAtTheTime: sqlText(row.reply).slice(0, 220) } : {}),
    }).replace(/</gu, '\\u003c').replace(/>/gu, '\\u003e'));
  }
}
