import { createHash } from 'node:crypto';

export interface M1DialogueLine {
  number: number;
  speaker: string;
  english: string;
  chinese: string;
}

export interface M1Dialogue {
  number: number;
  title: string;
  englishTitle: string;
  review: boolean;
  lines: M1DialogueLine[];
}

const TOPIC_ALIASES: Record<number, string[]> = {
  1: ['咖啡店搭话', '咖啡店'],
  2: ['柜台点单', '柜台点餐', '点单'],
  3: ['日常作息'],
  4: ['周末计划'],
  5: ['租房', '看房'],
  6: ['通勤'],
  7: ['超市', '超市买东西'],
  9: ['天气穿衣', '天气与穿衣'],
  11: ['加好友', '交换联系方式'],
  12: ['爱好', '兴趣爱好'],
  13: ['健身', '早睡'],
  14: ['就医'],
  16: ['退换货', '网购退换货', '网购客服'],
  17: ['机场', '值机', '安检', '登机'],
  18: ['问路', '打车还是坐地铁'],
  19: ['酒店入住', '前台与房间问题'],
};

/** 只读取实际出现的正文，不用目录或音频文件名补造缺失课程。 */
export function parseM1Dialogues(source: string): M1Dialogue[] {
  const normalized = source.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n');
  const blocks = [
    ...normalized.matchAll(
      /^##\s+L(\d{1,2})[\s\u3000]+([^\n]+)\n([\s\S]*?)(?=^##\s+L\d|$(?![\s\S]))/gmu,
    ),
  ];
  if (blocks.length === 0) throw new Error('没有找到 M1 对话正文标题（例如 ## L1 咖啡店里搭话）。');
  const seen = new Set<number>();
  return blocks.map((block) => {
    const number = Number(block[1]);
    if (seen.has(number)) throw new Error(`正文重复：L${number}`);
    seen.add(number);
    const title = block[2]!.trim();
    const body = block[3]!;
    const englishTitle = body.match(/^\*\*([^*\n]+)\*\*/mu)?.[1]?.trim();
    if (!englishTitle) throw new Error(`L${number} 缺少英文标题。`);
    const entries = [
      ...body.matchAll(
        /^(\d+)\.\s+\*\*([^*\n]+)\*\*[\s\u3000]+([^\n]+)\n([\s\S]*?)(?=^\d+\.\s+\*\*|$(?![\s\S]))/gmu,
      ),
    ];
    const lines = entries.map((entry, index) => {
      if (Number(entry[1]) !== index + 1) throw new Error(`L${number} 句子编号不连续或重复。`);
      const chinese = entry[4]!
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line && line !== '---')
        .join('\n');
      if (!/\p{Script=Han}/u.test(chinese))
        throw new Error(`L${number} 第${index + 1}句缺少中文翻译。`);
      return { number: index + 1, speaker: entry[2]!.trim(), english: entry[3]!.trim(), chinese };
    });
    const review = /阶段复盘/u.test(title);
    if (lines.length !== (review ? 8 : 16))
      throw new Error(`L${number} 实际 ${lines.length} 句，与预期不符。`);
    return { number, title, englishTitle, review, lines };
  });
}

export function missingRegularM1Dialogues(dialogues: M1Dialogue[]): number[] {
  const present = new Set(dialogues.filter((item) => !item.review).map((item) => item.number));
  return Array.from({ length: 19 }, (_, index) => index + 1).filter(
    (number) => number !== 10 && !present.has(number),
  );
}

function chineseNumber(number: number): string {
  const digits = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  return number < 10 ? digits[number]! : number === 10 ? '十' : `十${digits[number - 10]}`;
}

export function m1DialogueFileName(dialogue: M1Dialogue): string {
  return `M1_L${String(dialogue.number).padStart(2, '0')}_${dialogue.title.replace(/[<>:"/\\|?*]/gu, '_')}.md`;
}

export function renderM1Dialogue(dialogue: M1Dialogue, source: string): string {
  if (dialogue.review) throw new Error('当前仅导入常规文本，阶段复盘另行确认。');
  const aliases = [
    ...new Set([dialogue.title, dialogue.englishTitle, ...(TOPIC_ALIASES[dialogue.number] ?? [])]),
  ];
  return [
    '---',
    'level: M1',
    `lesson: ${JSON.stringify(dialogue.title)}`,
    'section: dialogue_sentence',
    'type: dialogue',
    'version: 2',
    'active: true',
    'sourceKind: course_text',
    'priority: 1',
    'audience: student',
    'answerMode: quote',
    `sourceTitle: ${JSON.stringify(`M1_对话文稿.md｜L${dialogue.number} ${dialogue.englishTitle}`)}`,
    `sourceFingerprint: ${createHash('sha256').update(source).digest('hex')}`,
    'aliases:',
    ...aliases.map((alias) => `  - ${JSON.stringify(alias)}`),
    'tags:',
    ...['M1', dialogue.title, dialogue.englishTitle, ...aliases]
      .filter((tag, index, array) => array.indexOf(tag) === index)
      .map((tag) => `  - ${JSON.stringify(tag)}`),
    '---',
    '',
    `# M1：${dialogue.title}`,
    '',
    ...dialogue.lines.flatMap((line) => [
      `## 第${chineseNumber(line.number)}句`,
      '',
      `${line.speaker}: ${line.english}`,
      `中文翻译：${line.chinese}`,
      '',
    ]),
  ].join('\n');
}
