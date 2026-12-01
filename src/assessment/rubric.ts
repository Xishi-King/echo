export type RubricDimensionKey =
  'fluency' | 'pronunciation' | 'connectedSpeech' | 'intonation' | 'stress';

export interface RubricBand {
  range: [number, number];
  description: string;
}

export interface RubricDimension {
  key: RubricDimensionKey;
  label: string;
  max: number;
  bands: RubricBand[];
}

export const VOICE_ASSESSMENT_RUBRIC: RubricDimension[] = [
  {
    key: 'fluency',
    label: '流利度',
    max: 30,
    bands: [
      {
        range: [27, 30],
        description: '表达自然流畅，几乎没有卡顿、重复或明显停顿，能够完整连贯地输出。',
      },
      {
        range: [22, 26],
        description: '整体较流畅，偶尔出现停顿或重复，但不影响内容表达。',
      },
      {
        range: [16, 21],
        description: '停顿、重复或自我修正较多，部分句子不够连贯。',
      },
      {
        range: [0, 15],
        description: '卡顿明显，频繁停顿或依赖提示，难以完整表达。',
      },
    ],
  },
  {
    key: 'pronunciation',
    label: '发音准确度',
    max: 20,
    bands: [
      {
        range: [18, 20],
        description: '发音准确清晰，元音、辅音和词尾音处理到位，几乎没有明显错误。',
      },
      {
        range: [15, 17],
        description: '大部分发音准确，存在少量错误，但不影响理解。',
      },
      {
        range: [10, 14],
        description: '发音错误较多，部分单词需要结合上下文才能理解。',
      },
      {
        range: [0, 9],
        description: '发音问题明显，多个单词难以辨认，影响整体理解。',
      },
    ],
  },
  {
    key: 'connectedSpeech',
    label: '连读与语流衔接',
    max: 20,
    bands: [
      {
        range: [18, 20],
        description: '能够熟练运用连读、弱读、失去爆破等技巧，句子衔接自然。',
      },
      {
        range: [15, 17],
        description: '有较明显的连读意识，大部分词组衔接顺畅，偶有断开。',
      },
      {
        range: [10, 14],
        description: '能完成部分连读，但整体仍存在逐词朗读、词与词分离的问题。',
      },
      {
        range: [0, 9],
        description: '基本没有连读意识，语流断裂明显，影响表达的自然度。',
      },
    ],
  },
  {
    key: 'intonation',
    label: '语音语调与节奏',
    max: 15,
    bands: [
      {
        range: [14, 15],
        description: '语调自然，升降调准确，节奏清晰，能够充分表达情绪和语义。',
      },
      {
        range: [11, 13],
        description: '整体语调较自然，有一定节奏和情感变化，偶有处理不准确。',
      },
      {
        range: [7, 10],
        description: '语调变化较少，节奏不够稳定，表达略显平淡或机械。',
      },
      {
        range: [0, 6],
        description: '语调单一，缺少节奏和情感变化，明显逐词朗读。',
      },
    ],
  },
  {
    key: 'stress',
    label: '重音',
    max: 15,
    bands: [
      {
        range: [14, 15],
        description: '单词重音准确，能够自然突出句中关键词和重要信息。',
      },
      {
        range: [11, 13],
        description: '大部分重音准确，基本能够突出重点，偶有位置不当。',
      },
      {
        range: [7, 10],
        description: '部分单词或句子重音不准确，重点信息不够突出。',
      },
      {
        range: [0, 6],
        description: '重音意识较弱，重音位置错误较多，影响理解与表达效果。',
      },
    ],
  },
];

export interface GradeInfo {
  grade: string;
  label: string;
  range: [number, number];
}

export const VOICE_ASSESSMENT_GRADES: GradeInfo[] = [
  { grade: 'A', label: '优秀', range: [90, 100] },
  { grade: 'B', label: '良好', range: [80, 89] },
  { grade: 'C', label: '合格', range: [70, 79] },
  { grade: 'D', label: '待提升', range: [60, 69] },
  { grade: 'E', label: '需重点练习', range: [0, 59] },
];

export function gradeForTotal(total: number): GradeInfo {
  for (const grade of VOICE_ASSESSMENT_GRADES) {
    if (total >= grade.range[0] && total <= grade.range[1]) return grade;
  }
  if (total > 100) {
    const top = VOICE_ASSESSMENT_GRADES[0];
    if (top) return top;
  }
  const fallback = VOICE_ASSESSMENT_GRADES[VOICE_ASSESSMENT_GRADES.length - 1];
  if (!fallback) throw new Error('评分等级表为空');
  return fallback;
}

export function maxForDimension(key: RubricDimensionKey): number {
  return VOICE_ASSESSMENT_RUBRIC.find((dimension) => dimension.key === key)?.max ?? 0;
}
