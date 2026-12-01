import { LEVEL_ALLOWED, LEVEL_ORDER, type GroupLevel } from '../members/group-level-service.js';

export interface AssessmentHint {
  grade?: string;
  total?: number;
}

export interface LevelProfile {
  /** 学生所在班级允许的最高级别；私聊/未分班时没有。 */
  ceiling?: GroupLevel;
  /** 建议的表达难度。没有班级、也没有自述时为空。 */
  target?: GroupLevel;
  source: 'group' | 'self_report' | 'assessment' | 'unknown';
  note: string;
}

const LEVEL_INDEX = new Map<GroupLevel, number>(LEVEL_ORDER.map((level, index) => [level, index]));

function oneLevelDown(level: GroupLevel): GroupLevel {
  const index = LEVEL_INDEX.get(level) ?? 0;
  return LEVEL_ORDER[Math.max(0, index - 1)] ?? level;
}

function oneLevelUp(level: GroupLevel): GroupLevel {
  const index = LEVEL_INDEX.get(level) ?? 0;
  return LEVEL_ORDER[Math.min(LEVEL_ORDER.length - 1, index + 1)] ?? level;
}

function clampToCeiling(level: GroupLevel, ceiling?: GroupLevel): GroupLevel {
  if (!ceiling) return level;
  return LEVEL_ALLOWED[ceiling].includes(level) ? level : ceiling;
}

/** “我是 M2 / 我在 M3 班 / 我们班 M1”这类自述；不把“M4 第三课讲了什么”误判成自述。 */
export function detectSelfReportedLevel(text: string): GroupLevel | undefined {
  const match = text.match(
    /(?:我|俺|我们|咱们)\s*(?:是|在|属于|读|上)?\s*(?:M|m)\s*([1-5])\s*(?:班|级|的)?/u,
  );
  const digit = match?.[1];
  if (!digit) return undefined;
  return `M${digit}` as GroupLevel;
}

function countByGrade(assessments: AssessmentHint[]): { strong: number; weak: number } {
  let strong = 0;
  let weak = 0;
  for (const item of assessments.slice(0, 5)) {
    const grade = (item.grade ?? '').toUpperCase();
    if (grade === 'A' || grade === 'B' || (item.total !== undefined && item.total >= 85))
      strong += 1;
    if (grade === 'D' || grade === 'E' || (item.total !== undefined && item.total < 60)) weak += 1;
  }
  return { strong, weak };
}

export function buildLevelProfile(input: {
  groupLevel?: GroupLevel;
  selfReport?: GroupLevel;
  assessments?: AssessmentHint[];
}): LevelProfile {
  const ceiling = input.groupLevel;
  const fallback = ceiling ?? input.selfReport;
  if (!fallback) {
    return {
      source: 'unknown',
      note: '没有班级级别，也没有学生自述。用常见词、清楚短句；学生看不懂时再降一档，不要假设他在学哪一级课程。',
    };
  }

  let target = input.selfReport ? clampToCeiling(input.selfReport, ceiling) : fallback;
  let source: LevelProfile['source'] = input.selfReport ? 'self_report' : 'group';

  const { strong, weak } = countByGrade(input.assessments ?? []);
  if (strong >= 3 && strong > weak) {
    const raised = oneLevelUp(target);
    const clamped = clampToCeiling(raised, ceiling);
    if (clamped !== target) {
      target = clamped;
      source = 'assessment';
    }
  } else if (weak >= 3 && weak > strong) {
    const lowered = oneLevelDown(target);
    if (lowered !== target) {
      target = lowered;
      source = 'assessment';
    }
  }

  const note =
    target === 'M1'
      ? '按 M1 难度：短句、常用词；解释用中文，英文例子要短，一次只讲一个点。'
      : target === 'M2'
        ? '按 M2 难度：完整短句和常见搭配；中文解释为主，可以带一两句英文对照。'
        : target === 'M3'
          ? '按 M3 难度：可以用完整英文句子交流，遇到难点再用中文点一下。'
          : `按 ${target} 难度：英文为主，解释简洁；除非学生要求，不要逐句翻译。`;

  return { ceiling, target, source, note };
}

export function describeLevelProfile(profile: LevelProfile): string {
  const ceiling = profile.ceiling ? `班级上限 ${profile.ceiling}` : '未分班';
  const target = profile.target ? `建议难度 ${profile.target}` : '难度未知';
  return `${ceiling}；${target}；${profile.note}`;
}
