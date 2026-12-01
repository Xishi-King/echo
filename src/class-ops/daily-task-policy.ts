import type { OpsTask } from './store.js';

export class DailyReviewError extends Error {
  public readonly code = 'DAILY_TASK_REVIEW';
}

export type ReflectionScene = 'course' | 'text' | 'show' | 'meeting';

/** Only a fallback for explicit titles; ambiguous daily titles must not be guessed. */
export function reflectionScene(title: string): ReflectionScene | undefined {
  if (/考核/u.test(title)) {
    if (/文本|朗读/u.test(title) && !/秀|表演/u.test(title)) return 'text';
    if (/秀|表演/u.test(title) && !/文本|朗读/u.test(title)) return 'show';
    return;
  }
  if (/见面|面谈|秀总结|老师总结|教师总结|指导总结|大学规划总结/u.test(title)) return 'meeting';
  if (/课后|课堂|课程|文本课|表演课|本节课|这节课/u.test(title)) return 'course';
  return;
}

export function assessmentHeadingScene(text: string): ReflectionScene | undefined {
  const heading = dailyHeading(text) ?? text;
  return (
    reflectionScene(heading) ??
    (/(?:三人|双人|多人)?秀(?:的)?日精进/u.test(heading) ? 'show' : undefined)
  );
}

/** Only use an actual heading, never a type mentioned in the student's reflection body. */
export function dailyHeading(text: string): string | undefined {
  for (const raw of text.split(/\r?\n/u).slice(0, 6)) {
    const line = raw.trim().replace(/^(?:标题|主题|任务)\s*[:：]\s*/u, '');
    if (/[?？]|怎么写|如何写|帮我写|示例|范例|例如|模板/u.test(line)) continue;
    const match = line.match(/日精进|课后总结|考核总结|见面总结|大学规划总结/u);
    if (match && match.index! <= 120) return line.slice(0, match.index! + match[0].length);
  }
  return undefined;
}

export function onboardingHeading(text: string): string | undefined {
  const heading = dailyHeading(text);
  return heading && /开班前[^\n]{0,18}(?:见面|面谈)/u.test(heading)
    ? heading.replace(/^\s*@全体成员\s*/u, '').trim()
    : undefined;
}

export function onboardingNoticeHeading(text: string): string | undefined {
  return (
    onboardingHeading(text) ??
    onboardingHeading(
      text.replace(/((?:日精进|见面总结)[ \t]*)(?:模板|通知)[ \t]*([：:]?)[ \t]*$/gmu, '$1$2'),
    )
  );
}

/** A staff notice can be a blank form without an imperative sentence. Filled examples are not assignments. */
export function isOnboardingAssignment(text: string, atAll: boolean): boolean {
  if (!onboardingNoticeHeading(text)) return false;
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.slice(0, 3).some((line) => /范例|示例|不用提交|取消|无需提交/u.test(line)))
    return false;
  const nameLine = lines.find((line) =>
    /^(?:[\s📌📝]*)(?:姓名|名字|学员姓名|学生姓名)[：:]/u.test(line),
  );
  const nameValue = nameLine?.split(/[：:]/u).slice(1).join(':').normalize('NFKC').trim();
  if (
    nameValue &&
    !/^(?:[_—-]+|[【(]?\s*(?:(?:请)?填写(?:你的|本人)?(?:姓名|名字)?|姓名|名字|xxx|某某)\s*[】)]?)$/iu.test(
      nameValue,
    )
  )
    return false;
  if (
    /(?:请|记得|别忘了|需要|麻烦大家)[^\n]{0,24}(?:提交|完成|填写|写|发)|(?:提交|发送|发)到(?:群|成长后台)/u.test(
      text,
    )
  )
    return true;
  const blankPrompts = lines.filter((line) =>
    /^(?:[①②③④⑤⑥⑦⑧⑨⑩]|[1-9]\d?[.、．）)])\s*[^：:\n]{2,48}(?:[：:]\s*)?$/u.test(line),
  ).length;
  return (Boolean(nameLine) && blankPrompts >= 2) || (atAll && blankPrompts >= 2);
}

function identity(title: string) {
  const text = title.normalize('NFKC').toLowerCase();
  const families = [
    /文本(?:文本)?(?:课|考核)?|朗读考核/u.test(text) ? 'text' : undefined,
    /(?:三人|双人|多人)?秀(?:考核|课|日精进)|表演(?:考核|课)/u.test(text) ? 'show' : undefined,
    /见面|面谈|老师总结|教师总结|指导总结|大学规划总结/u.test(text) ? 'meeting' : undefined,
  ].filter((v): v is string => Boolean(v));
  const family = families.length === 1 ? families[0] : undefined;
  const purpose = /考核/u.test(text)
    ? 'assessment'
    : /课堂|文本课|表演课/u.test(text)
      ? 'lesson'
      : undefined;
  const occurrence = text.match(/第\s*([一二三四五六七八九十\d]+)\s*次/u)?.[1];
  const numbers: Record<string, string> = {
    一: '1',
    二: '2',
    三: '3',
    四: '4',
    五: '5',
    六: '6',
    七: '7',
    八: '8',
    九: '9',
    十: '10',
  };
  const topics = text
    .replace(/@全体成员|@all|\[cq:[^\]]+\]|\bm[1-5][－—-]?\d*\b/giu, '')
    .replace(/第\s*[一二三四五六七八九十\d]+\s*(?:次|节课?|课)|[一二三四五六七八九十\d]+人/u, '')
    .replace(
      /大学规划总结|老师总结|教师总结|指导总结|日精进|课后总结|考核总结|见面总结|文本|朗读|表演|考核|三人秀|双人秀|多人秀|秀|见面|面谈|课堂|课后|课程|英语|通知|总结|任务|补充要求|今天的?|今日的?|当晚|今晚|本次|这次|本周|另一次|提交|请大家|大家|完成|班级/gu,
      '',
    )
    .split(/[&＆、/＋+和与｜|:：·\s]+/u)
    .map((v) => v.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter((v) => v.length >= 2 && !/^\d+$/u.test(v));
  return {
    family,
    purpose,
    occurrence: occurrence ? (numbers[occurrence] ?? occurrence) : undefined,
    topics,
  };
}

/** Same explicit round, or same named text-assessment topic, can span multiple days while active. */
export function sameExplicitAssessmentTask(a: string, b: string): boolean {
  const first = identity(a),
    second = identity(b);
  const compatible =
    first.family &&
    first.family === second.family &&
    !dailyTaskConflict(a, { kind: 'daily', title: b }) &&
    !dailyTaskConflict(b, { kind: 'daily', title: a });
  if (!compatible) return false;
  if (first.occurrence || second.occurrence)
    return Boolean(first.occurrence && first.occurrence === second.occurrence);
  // A named text assessment can span several days. Generic unnumbered daily summaries cannot.
  return (
    first.family === 'text' &&
    first.purpose === 'assessment' &&
    second.purpose === 'assessment' &&
    first.topics.length > 0 &&
    JSON.stringify([...first.topics].sort()) === JSON.stringify([...second.topics].sort())
  );
}

export function dailyTaskConflict(
  text: string,
  task: Pick<OpsTask, 'kind' | 'title'>,
): string | undefined {
  if (task.kind !== 'daily') return undefined;
  const heading = dailyHeading(text);
  if (!heading) return undefined;
  const student = identity(heading),
    target = identity(task.title);
  if (student.family && target.family && student.family !== target.family)
    return `日精进类型不符：「${heading}」不能归入「${task.title}」`;
  if (student.purpose && target.purpose && student.purpose !== target.purpose)
    return `日精进场景不符：「${heading}」不能归入「${task.title}」`;
  if (student.occurrence && target.occurrence && student.occurrence !== target.occurrence)
    return `日精进考核轮次不符：「${heading}」不能归入「${task.title}」`;
  if (
    student.topics.length &&
    target.topics.length &&
    !student.topics.some((a) => target.topics.some((b) => a.includes(b) || b.includes(a)))
  )
    return `日精进主题不符：「${heading}」与「${task.title}」需要核对，不能强行合并`;
  return undefined;
}
