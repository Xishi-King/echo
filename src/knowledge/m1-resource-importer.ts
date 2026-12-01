import { constants as fsConstants } from 'node:fs';
import { access, copyFile, mkdir, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

import matter from 'gray-matter';

import { knowledgeMetadataSchema } from './knowledge-loader.js';

const MAX_MARKDOWN_BYTES = 512 * 1024;
const MAX_MARKDOWN_FILES = 1000;
const unfinishedPlaceholder = /请填写|请粘贴|没有时删除|请按原有段落/gu;

export type M1ImportStatus =
  | 'ready'
  | 'unchanged'
  | 'conflict'
  | 'skipped-class-transcript'
  | 'skipped-readme'
  | 'skipped-no-front-matter'
  | 'skipped-other-level'
  | 'invalid';

export interface M1ImportItem {
  relativePath: string;
  sourcePath: string;
  targetPath?: string;
  status: M1ImportStatus;
  reason?: string;
}

export interface M1ImportPlan {
  sourceDirectory: string;
  outputDirectory: string;
  items: M1ImportItem[];
}

async function listMarkdownFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await listMarkdownFiles(fullPath)));
    if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) files.push(fullPath);
  }
  return files.sort((left, right) => left.localeCompare(right));
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function isClassTranscriptPath(relativePath: string): boolean {
  return relativePath
    .split(/[\\/]/u)
    .some((segment) => /^\d{4}班$/u.test(segment) || segment === '课堂转写');
}

export async function planM1ResourceImport(
  sourceDirectory: string,
  outputDirectory: string,
): Promise<M1ImportPlan> {
  const sourceRoot = path.resolve(sourceDirectory);
  const outputRoot = path.resolve(outputDirectory);
  const files = await listMarkdownFiles(sourceRoot);
  if (files.length > MAX_MARKDOWN_FILES) {
    throw new Error(`Markdown 文件超过 ${MAX_MARKDOWN_FILES} 个，已拒绝批量导入。`);
  }

  const items: M1ImportItem[] = [];
  for (const sourcePath of files) {
    const relativePath = path.relative(sourceRoot, sourcePath).replaceAll('\\', '/');
    if (isClassTranscriptPath(relativePath)) {
      items.push({ relativePath, sourcePath, status: 'skipped-class-transcript' });
      continue;
    }
    if (/^readme(?:[_.-]|$)/iu.test(path.basename(sourcePath))) {
      items.push({ relativePath, sourcePath, status: 'skipped-readme' });
      continue;
    }

    const bytes = await readFile(sourcePath);
    if (bytes.byteLength > MAX_MARKDOWN_BYTES) {
      items.push({
        relativePath,
        sourcePath,
        status: 'invalid',
        reason: `文件超过 ${MAX_MARKDOWN_BYTES / 1024} KB`,
      });
      continue;
    }
    const raw = bytes.toString('utf8');
    if (!raw.replace(/^\uFEFF/u, '').startsWith('---')) {
      items.push({ relativePath, sourcePath, status: 'skipped-no-front-matter' });
      continue;
    }

    let parsed: matter.GrayMatterFile<string>;
    try {
      parsed = matter(raw);
    } catch (error) {
      items.push({
        relativePath,
        sourcePath,
        status: 'invalid',
        reason: `YAML 无法解析：${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }
    const metadata = knowledgeMetadataSchema.safeParse(parsed.data);
    if (!metadata.success) {
      items.push({
        relativePath,
        sourcePath,
        status: 'invalid',
        reason: metadata.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; '),
      });
      continue;
    }
    if (metadata.data.level.toUpperCase() !== 'M1') {
      items.push({ relativePath, sourcePath, status: 'skipped-other-level' });
      continue;
    }
    if (metadata.data.sourceKind === 'class_transcript') {
      items.push({ relativePath, sourcePath, status: 'skipped-class-transcript' });
      continue;
    }
    if (metadata.data.active && unfinishedPlaceholder.test(parsed.content)) {
      unfinishedPlaceholder.lastIndex = 0;
      items.push({
        relativePath,
        sourcePath,
        status: 'invalid',
        reason: 'active: true 的文件中仍有“请填写/请粘贴”等模板占位文字',
      });
      continue;
    }
    unfinishedPlaceholder.lastIndex = 0;

    const targetPath = path.join(outputRoot, ...relativePath.split('/'));
    if (!(await fileExists(targetPath))) {
      items.push({ relativePath, sourcePath, targetPath, status: 'ready' });
      continue;
    }
    const existing = await readFile(targetPath);
    items.push({
      relativePath,
      sourcePath,
      targetPath,
      status: existing.equals(bytes) ? 'unchanged' : 'conflict',
      reason: existing.equals(bytes) ? undefined : '目标位置已有同名但内容不同的文件',
    });
  }

  return { sourceDirectory: sourceRoot, outputDirectory: outputRoot, items };
}

export async function applyM1ResourceImport(plan: M1ImportPlan): Promise<void> {
  const invalid = plan.items.filter(
    (item) => item.status === 'invalid' || item.status === 'conflict',
  );
  if (invalid.length > 0) {
    throw new Error(`存在 ${invalid.length} 个无效或冲突文件，未写入任何资料。`);
  }

  for (const item of plan.items.filter((entry) => entry.status === 'ready')) {
    if (!item.targetPath) throw new Error(`导入计划缺少目标路径：${item.relativePath}`);
    await mkdir(path.dirname(item.targetPath), { recursive: true });
    await copyFile(item.sourcePath, item.targetPath, fsConstants.COPYFILE_EXCL);
  }
}
