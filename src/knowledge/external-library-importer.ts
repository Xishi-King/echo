import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { unzipSync } from 'fflate';

import { splitKnowledgeBody } from './knowledge-loader.js';
import type { KnowledgeChunk } from './types.js';

export type LibraryImportStatus = 'imported' | 'would_import' | 'duplicate' | 'skipped' | 'error';

export interface LibraryImportEntry {
  relativePath: string;
  extension: string;
  status: LibraryImportStatus;
  reason: string;
  extractedCharacters?: number;
  fingerprint?: string;
  outputFile?: string;
  tags?: string[];
  previewText?: string;
}

export interface LibraryImportResult {
  sourceDirectory: string;
  outputDirectory: string;
  dryRun: boolean;
  scannedFiles: number;
  importedFiles: number;
  wouldImportFiles: number;
  duplicateFiles: number;
  skippedFiles: number;
  errorFiles: number;
  entries: LibraryImportEntry[];
}

export interface LibraryImportOptions {
  sourceDirectory: string;
  outputDirectory: string;
  manifestDirectory: string;
  dryRun?: boolean;
  includePreviewText?: boolean;
  now?: Date;
}

const AUDIO_VIDEO_EXTENSIONS = new Set([
  '.aac',
  '.avi',
  '.flac',
  '.flv',
  '.m4a',
  '.mkv',
  '.mov',
  '.mp3',
  '.mp4',
  '.mpeg',
  '.mpg',
  '.ogg',
  '.opus',
  '.wav',
  '.webm',
  '.wma',
]);

const IMAGE_EXTENSIONS = new Set([
  '.bmp',
  '.gif',
  '.heic',
  '.jpeg',
  '.jpg',
  '.png',
  '.svg',
  '.webp',
]);

const SUPPORTED_TEXT_EXTENSIONS = new Set(['.docx', '.pptx', '.txt', '.xmind']);

const unsafePathPatterns: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern:
      /花名册|问卷|档案|签到|到勤|考勤|名单|信息确认|收集表|反馈表|晨读对接|学员信息|联系方式|手机号|身份证/iu,
    reason: '可能包含学生身份、联系方式、出勤或问卷隐私',
  },
  {
    pattern: /请假|退费|退款|投诉|退课/iu,
    reason: '属于必须由班级助教处理的敏感行政事项',
  },
  {
    pattern: /招生|获客|付费|报名|宣讲|借号|养号|找群加人|销售|成交/iu,
    reason: '属于招生、获客或付费运营资料，不用于学生学习答疑',
  },
  {
    pattern:
      /个人故事|心疼父母|来时路|大学规划|梦想版|面试|个人总结|年度总结|周复盘|月复盘|复盘推演/iu,
    reason: '属于个人经历或内部工作复盘，不适合作为公共学生答案',
  },
  {
    pattern: /家长群|家长.*文案|父母沟通|家庭矛盾|家庭问题/iu,
    reason: '涉及家长沟通、家庭或隐私事项，继续保留人工处理边界',
  },
  {
    pattern: /主持|游戏|猜歌|猜词|结课证书|课堂活跃|主持稿|pre(?:sentation)?/iu,
    reason: '属于主持、游戏或展示材料，与学生个别学习答疑无直接关系',
  },
];

const usefulPathPatterns = [
  /(?:^|\/)观念(?:\/|$)/u,
  /(?:^|\/)问题(?:\/|$)/u,
  /练习方法/iu,
  /助教培训问题解决/iu,
  /特殊问题/iu,
  /数据不达标/iu,
  /期末周/iu,
  /基础弱/iu,
  /进步不是很大/iu,
  /不想学习/iu,
  /周围人|环境受影响/iu,
  /APP数据指导/iu,
  /文本考核逐字稿/iu,
  /过秀.*点评/iu,
  /英语夸夸/iu,
  /音标打卡/iu,
  /逐字稿[：:]?观念/iu,
  /专注|迭代|零碎.*时间|长期性|坚持/iu,
  /B类学生问题解决/iu,
];

const sensitiveContentPatterns = [
  /\b1[3-9]\d{9}\b/u,
  /\b\d{17}[\dXx]\b/u,
  /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/iu,
  /(?:姓名|手机号|联系电话|身份证号|家庭住址|微信号|QQ号)\s*[:：]/iu,
];

const canonicalGuidanceRules: Array<{ pattern: RegExp; guidance: string }> = [
  {
    pattern: /精听|听懂每个句子/iu,
    guidance:
      '精听：先理解句子大意，再定位单词发音、连读和语调；连续听不清时记录具体句子并提问，不要无目的地重复播放。',
  },
  {
    pattern: /滚雪球|分意群|chunktraining|snowballtraining/iu,
    guidance:
      '意群滚雪球：先按意思切分长句；分别练熟每个意群，再按“第一段→第一加第二段→整句”的顺序连接，最后练上下句衔接。',
  },
  {
    pattern: /跟读|影子跟读|shadowing|模仿/iu,
    guidance:
      '跟读模仿：先听一遍再说一遍，关注节奏、连读和语调；长句先降速或分意群，熟练后再接近原音频速度。',
  },
  {
    pattern: /录音|原音频|对比/iu,
    guidance:
      '录音复盘：保留自己的短录音并与原音频比较，每一轮只选择流畅度、停顿、连读或语调中的一个重点修改。',
  },
  {
    pattern: /查单词|词典|记单词/iu,
    guidance:
      '词汇处理：遇到影响理解的词先查意思和音标，再放回原句中听读；把不会的词和所在原句一起记录，避免只背孤立词义。',
  },
  {
    pattern: /中英互译|中文框架|中文捋思路/iu,
    guidance:
      '脱稿准备：先用中文关键词梳理表达顺序，再尝试用英语复述；卡住时只看关键词，不要立刻从头照读全文。',
  },
  {
    pattern: /复盘|迭代|有效反馈/iu,
    guidance:
      '迭代练习：每次练习后记录一个做得好的点和一个需要调整的点；下一轮只验证这一个调整是否有效。',
  },
  {
    pattern: /固定时间|拆分时间|零碎.*时间|碎片时间/iu,
    guidance:
      '时间安排：把练习拆成多个短任务并绑定固定时间点；先完成最小任务，再根据当天精力决定是否增加练习量。',
  },
  {
    pattern: /基础(?:差|弱)|跟不上|背不下来|记不住/iu,
    guidance:
      '基础薄弱：先判断困难来自听不懂、记不住还是无法流畅输出，然后只针对一个问题练一个短句，避免一次同时纠正所有细节。',
  },
  {
    pattern: /进步不大|进步不明显|看不到.*进步/iu,
    guidance:
      '进步复核：使用同一段材料的前后录音比较流畅度、停顿和脱稿程度，用可观察变化代替当天的主观感觉。',
  },
  {
    pattern: /APP|练习数据|有效录音/iu,
    guidance:
      'APP 练习：先确认当前训练目标，再关注练习质量和完成过程；具体达标数字、补做要求和截止时间必须以班级通知为准。',
  },
  {
    pattern: /发音提示|舌尖|双唇|声带振动/iu,
    guidance:
      '通用发音资料只能用于解释某个音的示范要点；没有口语评测数据时，不能据此判断学生录音中存在具体音素或口型错误。',
  },
];

async function listFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) return listFiles(fullPath);
      return entry.isFile() ? [fullPath] : [];
    }),
  );
  return nested.flat().sort((left, right) => left.localeCompare(right, 'zh-CN'));
}

function decodeXmlEntities(value: string): string {
  const named: Record<string, string> = {
    amp: '&',
    apos: "'",
    gt: '>',
    lt: '<',
    quot: '"',
  };
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (entity, token: string) => {
    if (token.startsWith('#x')) return String.fromCodePoint(Number.parseInt(token.slice(2), 16));
    if (token.startsWith('#')) return String.fromCodePoint(Number.parseInt(token.slice(1), 10));
    return named[token.toLowerCase()] ?? entity;
  });
}

function normalizeExtractedText(value: string): string {
  return value
    .replace(/\r\n?/gu, '\n')
    .replace(/[\t\u00a0]+/gu, ' ')
    .split('\n')
    .map((line) => line.replace(/\s+/gu, ' ').trim())
    .filter((line, index, lines) => Boolean(line) && line !== lines[index - 1])
    .join('\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

function officeXmlToText(xml: string, textTag: 'w:t' | 'a:t'): string {
  const paragraphTag = textTag === 'w:t' ? 'w:p' : 'a:p';
  const tokenPattern = new RegExp(
    `<${textTag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${textTag}>|<\\/${paragraphTag}>|<\\/w:tc>|<(?:w:br|w:cr|a:br|w:tab)\\b[^>]*\\/?\\s*>`,
    'giu',
  );
  const pieces: string[] = [];
  for (const match of xml.matchAll(tokenPattern)) {
    const token = match[0];
    if (token.startsWith(`</${paragraphTag}`)) pieces.push('\n');
    else if (token.startsWith('</w:tc')) pieces.push('\t');
    else if (/^<w:tab/iu.test(token)) pieces.push('\t');
    else if (/^<(?:w:br|w:cr|a:br)/iu.test(token)) pieces.push('\n');
    else pieces.push(decodeXmlEntities(match[1] ?? ''));
  }
  return normalizeExtractedText(pieces.join(''));
}

function archiveEntryText(archive: Record<string, Uint8Array>, entryName: string): string {
  const data = archive[entryName];
  if (!data) return '';
  return new TextDecoder('utf-8').decode(data);
}

function extractDocx(buffer: Buffer): string {
  const archive = unzipSync(new Uint8Array(buffer));
  return officeXmlToText(archiveEntryText(archive, 'word/document.xml'), 'w:t');
}

function extractPptx(buffer: Buffer): string {
  const archive = unzipSync(new Uint8Array(buffer));
  const slideNames = Object.keys(archive)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/u.test(name))
    .sort((left, right) => {
      const leftNumber = Number(left.match(/slide(\d+)\.xml$/u)?.[1] ?? 0);
      const rightNumber = Number(right.match(/slide(\d+)\.xml$/u)?.[1] ?? 0);
      return leftNumber - rightNumber;
    });
  return normalizeExtractedText(
    slideNames
      .map((name, index) => {
        const text = officeXmlToText(archiveEntryText(archive, name), 'a:t');
        return text ? `第 ${index + 1} 页\n${text}` : '';
      })
      .filter(Boolean)
      .join('\n\n'),
  );
}

function collectXmindStrings(value: unknown, output: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((item) => collectXmindStrings(item, output));
    return;
  }
  if (!value || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  for (const key of ['title', 'plain', 'html']) {
    const candidate = record[key];
    if (typeof candidate === 'string' && candidate.trim()) output.push(candidate);
  }
  for (const [key, child] of Object.entries(record)) {
    if (!['title', 'plain', 'html', 'id', 'class'].includes(key))
      collectXmindStrings(child, output);
  }
}

function extractXmind(buffer: Buffer): string {
  const archive = unzipSync(new Uint8Array(buffer));
  const contentJson = archiveEntryText(archive, 'content.json');
  if (contentJson) {
    const values: string[] = [];
    collectXmindStrings(JSON.parse(contentJson), values);
    return normalizeExtractedText(values.join('\n'));
  }
  const contentXml = archiveEntryText(archive, 'content.xml');
  if (!contentXml) return '';
  const titles = [...contentXml.matchAll(/<title[^>]*>([\s\S]*?)<\/title>/giu)].map((match) =>
    decodeXmlEntities((match[1] ?? '').replace(/<[^>]+>/gu, ' ')),
  );
  return normalizeExtractedText(titles.join('\n'));
}

function extractTextFile(buffer: Buffer): string {
  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
  const replacementRatio = (utf8.match(/\uFFFD/gu)?.length ?? 0) / Math.max(1, utf8.length);
  const decoded = replacementRatio > 0.01 ? new TextDecoder('gb18030').decode(buffer) : utf8;
  return normalizeExtractedText(decoded);
}

function extractText(extension: string, buffer: Buffer): string {
  if (extension === '.docx') return extractDocx(buffer);
  if (extension === '.pptx') return extractPptx(buffer);
  if (extension === '.xmind') return extractXmind(buffer);
  return extractTextFile(buffer);
}

function sourceTags(relativePath: string): string[] {
  const tags = new Set(['M1', '学习支持', '学习方法']);
  const mappings: Array<[RegExp, string[]]> = [
    [/基础弱|基础薄弱/iu, ['基础薄弱', '跟不上', '从零开始']],
    [/进步不是很大|进步不明显|数据不达标/iu, ['进步不明显', '学习反馈', '练习数据']],
    [/期末|考试忙/iu, ['期末周', '时间管理', '复习']],
    [/不想学习|坚持|长期性/iu, ['坚持', '学习动力', '想放弃']],
    [/环境受影响|周围人/iu, ['环境影响', '专注']],
    [/练习方法|APP数据|一轮练习/iu, ['练习方法', 'APP练习', '重复练习']],
    [/音标|发音/iu, ['音标', '发音练习']],
    [/文本考核|过秀|表演课/iu, ['课文练习', '展示准备']],
    [/零碎.*时间/iu, ['碎片时间', '时间管理']],
    [/专注/iu, ['专注']],
    [/迭代/iu, ['复盘', '迭代']],
    [/夸夸|鼓励/iu, ['鼓励', '自信']],
    [/B类学生问题/iu, ['常见问题', '个别问题']],
  ];
  for (const [pattern, values] of mappings) {
    if (pattern.test(relativePath)) values.forEach((value) => tags.add(value));
  }
  return [...tags];
}

function classifyPath(relativePath: string, extension: string): string | undefined {
  if (AUDIO_VIDEO_EXTENSIONS.has(extension)) return '按用户要求跳过音频或视频';
  if (IMAGE_EXTENSIONS.has(extension)) return '图片不做人物识别或 OCR，避免导入学生照片和截图隐私';
  if (['.exe', '.zip', '.7z', '.rar'].includes(extension)) return '程序或压缩包不执行、不展开';
  if (['.xlsx', '.xls', '.csv'].includes(extension)) {
    return '表格多为花名册、问卷、考勤和档案，默认不导入学生隐私数据';
  }
  if (extension === '.pdf') return '现有 PDF 属签到、个人或运营资料，默认不进入学生问答';
  if (extension === '.wps') return 'WPS 专有格式无法可靠提取，需另存为 DOCX 后人工复核';
  if (!SUPPORTED_TEXT_EXTENSIONS.has(extension)) return '不支持或与学生学习答疑无关的文件类型';

  const normalizedPath = relativePath.replaceAll('\\', '/');
  for (const { pattern, reason } of unsafePathPatterns) {
    if (pattern.test(normalizedPath)) return reason;
  }
  if (/M1文本/iu.test(normalizedPath)) return 'M1 课程原文已通过人工确认版本导入，避免重复索引';
  if (!usefulPathPatterns.some((pattern) => pattern.test(normalizedPath))) {
    return '未识别为可复用的学生学习支持资料';
  }
  return undefined;
}

function sanitizeInternalText(text: string): string {
  return normalizeExtractedText(
    text
      .replace(/\b1[3-9]\d{9}\b/gu, '[手机号已隐藏]')
      .replace(/\b\d{17}[\dXx]\b/gu, '[证件号已隐藏]')
      .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu, '[邮箱已隐藏]')
      .replace(/\b(?:班主任|Sia|Lily|Noah|Jasper|Nora|Mia|Alex|Lynn|Joy|助教甲)\b/giu, '助教')
      .replace(/(微信号|QQ号|手机号|联系电话)\s*[:：]\s*\S+/giu, '$1：[已隐藏]'),
  );
}

function safeGuidanceText(text: string): string {
  const guidance = canonicalGuidanceRules
    .filter((rule) => rule.pattern.test(text))
    .map((rule) => rule.guidance);
  return normalizeExtractedText([...new Set(guidance)].join('\n'));
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function safeSourceTitle(tags: string[]): string {
  const topic = tags.find((tag) => !['M1', '学习支持', '学习方法'].includes(tag));
  return topic ? `${topic}学习支持参考` : 'Milestone 学习支持参考';
}

function buildKnowledgeMarkdown(
  text: string,
  relativePath: string,
  tags: string[],
  fingerprint: string,
  version: number,
): string {
  const sourceKey = createHash('sha256').update(relativePath).digest('hex').slice(0, 12);
  const title = safeSourceTitle(tags);
  return `---
level: M1
lesson: Student Support Library
section: library-${sourceKey}
type: student_support
version: ${version}
active: true
sourceKind: support_playbook
priority: 0.65
audience: assistant_internal
answerMode: summarize
sourceTitle: ${yamlString(title)}
sourceFingerprint: ${yamlString(fingerprint)}
tags:
${tags.map((tag) => `  - ${yamlString(tag)}`).join('\n')}
---

# ${title}

## 使用规则

以下内容只用于帮助学习助手提炼自然、可执行的学习建议。不得向学生泄露原文件名、文件路径、内部逐字稿、人员信息或运营流程；不得逐字照搬施压性、营销性或涉及个人经历的内容。

## 内部参考内容

${text}
`;
}

function isoFileTimestamp(value: Date): string {
  return value.toISOString().replace(/[:.]/gu, '-');
}

async function existingFingerprints(outputDirectory: string): Promise<Set<string>> {
  const result = new Set<string>();
  try {
    const files = await listFiles(outputDirectory);
    for (const filePath of files.filter((candidate) => candidate.endsWith('.md'))) {
      const raw = await readFile(filePath, 'utf8');
      const match = raw.match(/^sourceFingerprint:\s*["']?([a-f0-9]{8,64})["']?\s*$/imu);
      if (match?.[1]) result.add(match[1]);
    }
  } catch {
    return result;
  }
  return result;
}

export async function importMilestoneLibrary(
  options: LibraryImportOptions,
): Promise<LibraryImportResult> {
  const sourceDirectory = path.resolve(options.sourceDirectory);
  const outputDirectory = path.resolve(options.outputDirectory);
  const manifestDirectory = path.resolve(options.manifestDirectory);
  const dryRun = options.dryRun ?? false;
  const now = options.now ?? new Date();
  const files = await listFiles(sourceDirectory);
  const knownFingerprints = await existingFingerprints(outputDirectory);
  const runFingerprints = new Set<string>();
  const entries: LibraryImportEntry[] = [];

  if (!dryRun) {
    await mkdir(outputDirectory, { recursive: true });
    await mkdir(manifestDirectory, { recursive: true });
  }

  for (const filePath of files) {
    const relativePath = path.relative(sourceDirectory, filePath).replaceAll('\\', '/');
    const extension = path.extname(filePath).toLowerCase();
    const skipReason = classifyPath(relativePath, extension);
    if (skipReason) {
      entries.push({ relativePath, extension, status: 'skipped', reason: skipReason });
      continue;
    }

    try {
      const fileStat = await stat(filePath);
      if (fileStat.size > 25 * 1024 * 1024) {
        entries.push({
          relativePath,
          extension,
          status: 'skipped',
          reason: '文件超过 25MB，不进入自动文字提取',
        });
        continue;
      }
      const buffer = await readFile(filePath);
      const extracted = extractText(extension, buffer);
      if (extracted.length < 40) {
        entries.push({
          relativePath,
          extension,
          status: 'skipped',
          reason: '没有提取到足够的可用文字',
          extractedCharacters: extracted.length,
        });
        continue;
      }
      if (sensitiveContentPatterns.some((pattern) => pattern.test(extracted))) {
        entries.push({
          relativePath,
          extension,
          status: 'skipped',
          reason: '正文检测到联系方式、身份字段或个人档案特征',
          extractedCharacters: extracted.length,
        });
        continue;
      }

      const sanitized = sanitizeInternalText(extracted);
      const safeGuidance = safeGuidanceText(sanitized).slice(0, 30_000);
      if (safeGuidance.length < 80) {
        entries.push({
          relativePath,
          extension,
          status: 'skipped',
          reason: '正文已读取，但没有足够内容通过学习用途和安全措辞过滤',
          extractedCharacters: extracted.length,
        });
        continue;
      }
      const fingerprint = createHash('sha256').update(safeGuidance).digest('hex');
      const tags = sourceTags(relativePath);
      if (knownFingerprints.has(fingerprint) || runFingerprints.has(fingerprint)) {
        entries.push({
          relativePath,
          extension,
          status: 'duplicate',
          reason: '与已导入或本次扫描的其他资料内容重复',
          extractedCharacters: safeGuidance.length,
          fingerprint,
          tags,
        });
        continue;
      }
      runFingerprints.add(fingerprint);

      const sourceKey = createHash('sha256').update(relativePath).digest('hex').slice(0, 12);
      const version = Math.max(1, Math.floor(fileStat.mtimeMs / 1000));
      const outputFile = path.join(outputDirectory, `${sourceKey}-v${version}.md`);
      const entry: LibraryImportEntry = {
        relativePath,
        extension,
        status: dryRun ? 'would_import' : 'imported',
        reason: '通过文件类型、用途和隐私筛选',
        extractedCharacters: safeGuidance.length,
        fingerprint,
        outputFile: path.relative(process.cwd(), outputFile).replaceAll('\\', '/'),
        tags,
        previewText: dryRun && options.includePreviewText ? safeGuidance : undefined,
      };
      if (!dryRun) {
        const markdown = buildKnowledgeMarkdown(
          safeGuidance,
          relativePath,
          tags,
          fingerprint,
          version,
        );
        await writeFile(outputFile, markdown, { encoding: 'utf8', flag: 'wx' });
        knownFingerprints.add(fingerprint);
      }
      entries.push(entry);
    } catch (error) {
      entries.push({
        relativePath,
        extension,
        status: 'error',
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const result: LibraryImportResult = {
    sourceDirectory,
    outputDirectory,
    dryRun,
    scannedFiles: entries.length,
    importedFiles: entries.filter((entry) => entry.status === 'imported').length,
    wouldImportFiles: entries.filter((entry) => entry.status === 'would_import').length,
    duplicateFiles: entries.filter((entry) => entry.status === 'duplicate').length,
    skippedFiles: entries.filter((entry) => entry.status === 'skipped').length,
    errorFiles: entries.filter((entry) => entry.status === 'error').length,
    entries,
  };

  if (!dryRun) {
    const manifestPath = path.join(
      manifestDirectory,
      `milestone-library-${isoFileTimestamp(now)}.json`,
    );
    await writeFile(manifestPath, `${JSON.stringify(result, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
    });
  }
  return result;
}

export interface LoadedExternalLibrary {
  chunks: KnowledgeChunk[];
  sourceFiles: number;
  scan: LibraryImportResult;
}

export async function loadMilestoneLibraryKnowledge(
  sourceDirectory: string,
): Promise<LoadedExternalLibrary> {
  const scan = await importMilestoneLibrary({
    sourceDirectory,
    outputDirectory: path.resolve('knowledge/M1/student-support/imported'),
    manifestDirectory: path.resolve('data/library-manifests'),
    dryRun: true,
    includePreviewText: true,
  });
  const chunks: KnowledgeChunk[] = [];
  const selected = scan.entries.filter(
    (entry) => entry.status === 'would_import' && entry.previewText && entry.fingerprint,
  );
  for (const entry of selected) {
    const sourceKey = createHash('sha256').update(entry.relativePath).digest('hex').slice(0, 12);
    const bodyChunks = splitKnowledgeBody(entry.previewText!, 800);
    bodyChunks.forEach((content, index) => {
      const id = `external-${sourceKey}-${index + 1}-${entry.fingerprint!.slice(0, 12)}`;
      chunks.push({
        id,
        content,
        metadata: {
          level: 'M1',
          lesson: 'Student Support Library',
          section: `library-${sourceKey}-chunk-${index + 1}`,
          type: 'student_support',
          version: 1,
          active: true,
          tags: entry.tags ?? ['M1', '学习支持'],
          sourceKind: 'support_playbook',
          priority: 0.65,
          audience: 'assistant_internal',
          answerMode: 'summarize',
          sourceTitle: safeSourceTitle(entry.tags ?? []),
          sourceFingerprint: entry.fingerprint,
          sourcePath: `external-library/${sourceKey}`,
        },
        score: 0,
      });
    });
  }
  return { chunks, sourceFiles: selected.length, scan };
}
