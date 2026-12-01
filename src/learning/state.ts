import type { GroupLevel } from '../members/group-level-service.js';
import { LEVEL_ALLOWED, LEVEL_ORDER } from '../members/group-level-service.js';
import type { StudentMemoryStore } from '../memory/student-memory.js';

export type PracticeGoalKind = 'lesson_sentence' | 'lesson_text' | 'word' | 'free_talk' | 'grammar';

/** 当前这一段练习的目标。只记录“正在练什么”，不承担课程进度或成绩。 */
export interface LearningState {
  goalKind: PracticeGoalKind;
  level?: GroupLevel;
  lesson?: string;
  sentenceIndex?: number;
  topic?: string;
  startedAt: string;
  lastTouchedAt: string;
  /** 距上一次真正围绕练习的轮次；用于判断是否该安静下来。 */
  turnsSincePractice: number;
}

export interface LearningStateStore {
  load(chatKey: string): Promise<LearningState | undefined>;
  save(
    chatKey: string,
    userId: string,
    groupId: string | undefined,
    state: LearningState,
  ): Promise<void>;
  clear(chatKey: string): Promise<void>;
}

const MEMORY_KIND = 'learning_state';

function parseState(content: string | undefined): LearningState | undefined {
  if (!content) return undefined;
  try {
    const parsed: unknown = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object') return undefined;
    const row = parsed as Record<string, unknown>;
    const goalKind = row.goalKind;
    if (
      goalKind !== 'lesson_sentence' &&
      goalKind !== 'lesson_text' &&
      goalKind !== 'word' &&
      goalKind !== 'free_talk' &&
      goalKind !== 'grammar'
    ) {
      return undefined;
    }
    return {
      goalKind,
      level: typeof row.level === 'string' ? (row.level as GroupLevel) : undefined,
      lesson: typeof row.lesson === 'string' ? row.lesson : undefined,
      sentenceIndex: typeof row.sentenceIndex === 'number' ? row.sentenceIndex : undefined,
      topic: typeof row.topic === 'string' ? row.topic : undefined,
      startedAt: typeof row.startedAt === 'string' ? row.startedAt : new Date(0).toISOString(),
      lastTouchedAt:
        typeof row.lastTouchedAt === 'string' ? row.lastTouchedAt : new Date(0).toISOString(),
      turnsSincePractice: typeof row.turnsSincePractice === 'number' ? row.turnsSincePractice : 0,
    };
  } catch {
    return undefined;
  }
}

/** 复用 StudentMemory 存储，不新增表、不做数据库迁移。 */
export class MemoryLearningStateStore implements LearningStateStore {
  public constructor(private readonly memory: StudentMemoryStore) {}

  public async load(chatKey: string): Promise<LearningState | undefined> {
    const entry = this.memory.getLatestByKind
      ? await this.memory.getLatestByKind(chatKey, MEMORY_KIND)
      : (await this.memory.getRecent(chatKey, 500)).find((note) => note.kind === MEMORY_KIND);
    return parseState(entry?.content);
  }

  public async save(
    chatKey: string,
    userId: string,
    groupId: string | undefined,
    state: LearningState,
  ): Promise<void> {
    await this.memory.remember({
      chatKey,
      userId,
      groupId,
      kind: MEMORY_KIND,
      content: JSON.stringify(state),
      sourceType: 'learning_state',
    });
  }

  public async clear(chatKey: string): Promise<void> {
    await this.memory.deleteByKind?.(chatKey, MEMORY_KIND);
  }
}

export class InMemoryLearningStateStore implements LearningStateStore {
  private readonly states = new Map<string, LearningState>();

  public async load(chatKey: string): Promise<LearningState | undefined> {
    const state = this.states.get(chatKey);
    return state ? structuredClone(state) : undefined;
  }

  public async save(
    chatKey: string,
    _userId: string,
    _groupId: string | undefined,
    state: LearningState,
  ): Promise<void> {
    this.states.set(chatKey, structuredClone(state));
  }

  public async clear(chatKey: string): Promise<void> {
    this.states.delete(chatKey);
  }
}

const CHINESE_INDEX: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

export function parseSentenceIndex(text: string): number | undefined {
  const match = text.match(/第\s*([一二两三四五六七八九十\d]{1,3})\s*[句行条]/u);
  const raw = match?.[1];
  if (!raw) return undefined;
  if (/^\d+$/u.test(raw)) {
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }
  const value = CHINESE_INDEX[raw];
  return value && value > 0 ? value : undefined;
}

export interface LessonHint {
  level: GroupLevel;
  lesson: string;
}

export interface PracticeSignal {
  goalKind: PracticeGoalKind;
  level?: GroupLevel;
  lesson?: string;
  sentenceIndex?: number;
  topic?: string;
}

const END_PATTERN =
  /不聊了|先这样|就到这|先到这|换个话题|聊点别的|说点别的|不练了|不想练了|改天再|下次再|拜拜|再见|晚安/u;
const CONTINUE_PATTERN =
  /^(?:那|那么)?\s*(?:继续|下一句|再下一句|再来(?:一)?句|接着来|接着读|往下|然后呢|再读一遍)|^(?:continue|next one|next sentence)\b/iu;

export function shouldEndPractice(text: string): boolean {
  return END_PATTERN.test(text.trim());
}

export function isContinueRequest(text: string): boolean {
  return CONTINUE_PATTERN.test(text.trim());
}

/** 从学生这句话里认出“开始/指定一个练习”的信号。 */
export function detectPracticeSignal(
  text: string,
  lesson?: LessonHint,
): PracticeSignal | undefined {
  const normalized = text.trim();
  if (!normalized) return undefined;
  const sentenceIndex = parseSentenceIndex(normalized);
  if (/free\s*talk|自由表达|口语练习|随便说一段|用英语说一段/iu.test(normalized)) {
    const topic = normalized
      .replace(/^.*?(?:free\s*talk|自由表达|口语练习|随便说一段|用英语说一段)/iu, '')
      .replace(/^[，,。:：\s]*(?:关于|聊聊|说说|谈谈)?/u, '')
      .replace(/[。！？!?].*$/u, '')
      .trim();
    return {
      goalKind: 'free_talk',
      topic: topic || undefined,
      level: lesson?.level,
      lesson: lesson?.lesson,
    };
  }
  if (sentenceIndex && lesson) {
    return {
      goalKind: 'lesson_sentence',
      level: lesson.level,
      lesson: lesson.lesson,
      sentenceIndex,
    };
  }
  if (sentenceIndex) {
    return { goalKind: 'lesson_sentence', sentenceIndex };
  }
  if (/第\s*[一二两三四五六七八九十\d]{1,3}\s*课/u.test(normalized) && lesson) {
    return { goalKind: 'lesson_text', level: lesson.level, lesson: lesson.lesson };
  }
  if (/(?:练|学|读)\s*(?:一下)?\s*(?:单词|发音|音标)/u.test(normalized)) {
    return { goalKind: 'word', level: lesson?.level, lesson: lesson?.lesson };
  }
  if (/(?:练|学|讲)\s*(?:一下)?\s*(?:语法|句型)/u.test(normalized)) {
    return { goalKind: 'grammar', level: lesson?.level, lesson: lesson?.lesson };
  }
  if (lesson && /(?:练|读|读一下|读一遍|开始练)/u.test(normalized)) {
    return { goalKind: 'lesson_text', level: lesson.level, lesson: lesson.lesson };
  }
  return undefined;
}

function sameGoal(left: LearningState, right: PracticeSignal): boolean {
  return (
    left.goalKind === right.goalKind &&
    (left.level ?? '') === (right.level ?? '') &&
    (left.lesson ?? '') === (right.lesson ?? '')
  );
}

export interface AdvanceResult {
  state?: LearningState;
  cleared: boolean;
}

/**
 * 根据这一轮学生的话更新练习目标。
 * - 明确结束/换话题 → 清空
 * - 明确指定练习 → 新建或替换
 * - “继续/下一句” → 游标前进
 * - 其他 → 只累计轮次，不改变目标
 */
export function advanceLearningState(
  previous: LearningState | undefined,
  text: string,
  lesson: LessonHint | undefined,
  now = new Date(),
): AdvanceResult {
  if (shouldEndPractice(text)) return { cleared: true };
  const signal = detectPracticeSignal(text, lesson);
  const timestamp = now.toISOString();

  if (signal) {
    const base: LearningState = {
      goalKind: signal.goalKind,
      level: signal.level,
      lesson: signal.lesson,
      sentenceIndex: signal.sentenceIndex,
      topic: signal.topic,
      startedAt: previous && sameGoal(previous, signal) ? previous.startedAt : timestamp,
      lastTouchedAt: timestamp,
      turnsSincePractice: 0,
    };
    return { state: base, cleared: false };
  }

  if (!previous) return { cleared: false };

  if (isContinueRequest(text)) {
    const nextIndex =
      previous.goalKind === 'lesson_sentence' && previous.sentenceIndex
        ? previous.sentenceIndex + 1
        : previous.sentenceIndex;
    return {
      state: {
        ...previous,
        sentenceIndex: nextIndex,
        lastTouchedAt: timestamp,
        turnsSincePractice: 0,
      },
      cleared: false,
    };
  }

  return {
    state: {
      ...previous,
      turnsSincePractice: previous.turnsSincePractice + 1,
    },
    cleared: false,
  };
}

const STALE_TURNS = 8;
const STALE_MS = 45 * 60_000;

function describeGoal(state: LearningState): string {
  const level = state.level ? `${state.level} ` : '';
  switch (state.goalKind) {
    case 'lesson_sentence': {
      const lesson = state.lesson ? `《${state.lesson}》` : '';
      const index = state.sentenceIndex ? `第${state.sentenceIndex}句` : '某一句';
      return `${level}${lesson}${index}`;
    }
    case 'lesson_text':
      return `${level}${state.lesson ? `《${state.lesson}》` : '某篇课文'}`;
    case 'word':
      return `单词/发音练习${state.lesson ? `（${state.lesson}）` : ''}`;
    case 'free_talk':
      return state.topic ? `Free Talk：${state.topic}` : 'Free Talk';
    case 'grammar':
      return '语法/句型练习';
  }
}

/** 给模型的当前状态说明；没有目标时返回 undefined。 */
export function renderLearningState(
  state: LearningState | undefined,
  now = new Date(),
): string | undefined {
  if (!state) return undefined;
  const touched = new Date(state.lastTouchedAt).getTime();
  const stale =
    state.turnsSincePractice >= STALE_TURNS ||
    (Number.isFinite(touched) && now.getTime() - touched > STALE_MS);
  const head = `当前练习目标：${describeGoal(state)}（已进行 ${state.turnsSincePractice + 1} 轮）`;
  const guidance = stale
    ? '这段练习已经停了一会儿。学生没主动提就不要再推；他如果说“继续/下一句”，从这里接上。'
    : '学生说“继续/下一句/再来”时按这个目标推进；如果他换了话题，跟着新话题走，不要硬拉回来，也不要每轮都安排练习。';
  return `${head}。${guidance}`;
}

export function isLevelAllowed(level: GroupLevel, ceiling: GroupLevel): boolean {
  return LEVEL_ALLOWED[ceiling].includes(level);
}

export function higherLevels(ceiling: GroupLevel): GroupLevel[] {
  return LEVEL_ORDER.filter((level) => !isLevelAllowed(level, ceiling));
}
