export interface CourseTextUnit {
  number: number;
  title: string;
  body: string;
}

const unitHeading = /^\s*Unit\s*(\d{1,2})\s*(.*?)\s*$/iu;

export function parseM1CourseText(source: string): CourseTextUnit[] {
  const normalized = source.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n');
  const lines = normalized.split('\n');
  const units: CourseTextUnit[] = [];
  let current: { number: number; title: string; lines: string[] } | undefined;

  const finishCurrent = () => {
    if (!current) return;
    const body = current.lines.join('\n').trim();
    if (!body) throw new Error(`Unit ${current.number} 没有课程正文。`);
    units.push({ number: current.number, title: current.title, body });
  };

  for (const line of lines) {
    const match = line.match(unitHeading);
    if (!match) {
      if (current) current.lines.push(line);
      continue;
    }

    finishCurrent();
    const number = Number(match[1]);
    const title = match[2]?.trim();
    if (!title) throw new Error(`Unit ${number} 缺少英文标题。`);
    if (units.some((unit) => unit.number === number)) {
      throw new Error(`发现重复的 Unit ${number}。`);
    }
    current = { number, title, lines: [] };
  }
  finishCurrent();

  if (units.length === 0) {
    throw new Error('没有找到 Unit 标题。标题示例：Unit1 Break The Ice');
  }
  const sorted = [...units].sort((left, right) => left.number - right.number);
  for (let index = 1; index < sorted.length; index += 1) {
    if (sorted[index]!.number === sorted[index - 1]!.number) {
      throw new Error(`发现重复的 Unit ${sorted[index]!.number}。`);
    }
  }
  return units;
}

function slugifyTitle(title: string): string {
  return title
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 80);
}

export function courseTextFileName(unit: CourseTextUnit): string {
  const number = String(unit.number).padStart(2, '0');
  const title = slugifyTitle(unit.title) || 'course-text';
  return `unit-${number}-${title}.md`;
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

export function renderM1CourseTextMarkdown(unit: CourseTextUnit): string {
  const lesson = `Unit ${unit.number} - ${unit.title}`;
  const tags = ['M1', `Unit ${unit.number}`, `Unit${unit.number}`, unit.title];
  return [
    '---',
    'level: M1',
    `lesson: ${yamlString(lesson)}`,
    'section: course-text',
    'type: text',
    'version: 1',
    'active: true',
    'sourceKind: course_text',
    'priority: 0.9',
    'tags:',
    ...tags.map((tag) => `  - ${yamlString(tag)}`),
    '---',
    '',
    `# M1 ${lesson}`,
    '',
    '## Course text / 课程原文',
    '',
    unit.body,
    '',
  ].join('\n');
}
