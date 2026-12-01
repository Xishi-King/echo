import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import matter from 'gray-matter';
import { z } from 'zod';

import { AppError } from '../utils/errors.js';
import type { KnowledgeChunk, KnowledgeMetadata } from './types.js';

export const knowledgeMetadataSchema = z.object({
  level: z.string().min(1),
  lesson: z.string().min(1),
  section: z.string().min(1),
  type: z.string().min(1),
  version: z.coerce.number().int().min(1).default(1),
  active: z.boolean().default(true),
  tags: z.array(z.string().min(1)).default([]),
  aliases: z.array(z.string().min(2).max(100)).optional(),
  sourceKind: z
    .enum(['curated', 'course_text', 'class_transcript', 'support_playbook'])
    .default('curated'),
  priority: z.coerce.number().min(0.1).max(1).default(1),
  audience: z.enum(['student', 'assistant_internal']).default('student'),
  answerMode: z.enum(['quote', 'summarize']).default('quote'),
  sourceTitle: z.string().min(1).optional(),
  sourceFingerprint: z.string().min(8).optional(),
});

export interface KnowledgeLoadResult {
  chunks: KnowledgeChunk[];
  files: string[];
  skippedFiles: string[];
}

interface ParsedKnowledgeDocument {
  relativePath: string;
  metadata: KnowledgeMetadata;
  content: string;
}

async function listMarkdownFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) return listMarkdownFiles(fullPath);
      return entry.isFile() && entry.name.toLowerCase().endsWith('.md') ? [fullPath] : [];
    }),
  );
  return nested.flat().sort((left, right) => left.localeCompare(right));
}

function hardSplitText(text: string, maxCharacters: number): string[] {
  const characters = [...text];
  const chunks: string[] = [];
  for (let index = 0; index < characters.length; index += maxCharacters) {
    chunks.push(
      characters
        .slice(index, index + maxCharacters)
        .join('')
        .trim(),
    );
  }
  return chunks.filter(Boolean);
}

function splitLongText(text: string, maxCharacters: number): string[] {
  if ([...text].length <= maxCharacters) return [text.trim()].filter(Boolean);

  const chunks: string[] = [];
  let current = '';
  const flush = () => {
    const value = current.trim();
    if (value) chunks.push(value);
    current = '';
  };

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trimEnd();
    if ([...line].length > maxCharacters) {
      flush();
      chunks.push(...hardSplitText(line, maxCharacters));
      continue;
    }

    const candidate = current ? `${current}\n${line}` : line;
    if ([...candidate].length > maxCharacters) flush();
    current = current ? `${current}\n${line}` : line;
  }
  flush();
  return chunks;
}

function splitSemanticBlock(block: string, headingPrefix: string, maxCharacters: number): string[] {
  if (!headingPrefix) return splitLongText(block, maxCharacters);
  const prefixLength = [...headingPrefix].length + 2;
  const contentLimit = Math.max(100, maxCharacters - prefixLength);
  return splitLongText(block, contentLimit).map((part) => `${headingPrefix}\n\n${part}`);
}

export function splitKnowledgeBody(body: string, maxCharacters = 800): string[] {
  const blocks = body
    .replace(/\r\n?/gu, '\n')
    .split(/\n{2,}/u)
    .map((block) => block.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  let documentHeading = '';
  let currentSectionHeading = '';

  for (const block of blocks) {
    const headingOnly = /^#{1,6}\s+[^\n]+$/u.test(block);
    if (headingOnly) {
      if (/^#\s+/u.test(block)) {
        documentHeading = block;
        currentSectionHeading = '';
      } else {
        currentSectionHeading = block;
      }
      continue;
    }

    const headingPrefix = currentSectionHeading || (chunks.length === 0 ? documentHeading : '');
    chunks.push(...splitSemanticBlock(block, headingPrefix, maxCharacters));
  }

  if (currentSectionHeading && chunks.length === 0) chunks.push(currentSectionHeading);
  if (chunks.length === 0 && documentHeading) chunks.push(documentHeading);
  return chunks;
}

function chunkId(sourcePath: string, section: string, index: number, content: string): string {
  const digest = createHash('sha256')
    .update(`${sourcePath}\n${section}\n${index}\n${content}`)
    .digest('hex')
    .slice(0, 16);
  return `${section}-${index + 1}-${digest}`;
}

export class KnowledgeLoader {
  public constructor(private readonly knowledgeDirectory: string) {}

  public async load(): Promise<KnowledgeLoadResult> {
    const root = path.resolve(this.knowledgeDirectory);
    let files: string[];
    try {
      files = await listMarkdownFiles(root);
    } catch (error) {
      throw new AppError('KNOWLEDGE_ERROR', `无法扫描知识库目录：${root}`, { cause: error });
    }

    const chunks: KnowledgeChunk[] = [];
    const skippedFiles: string[] = [];
    const documents: ParsedKnowledgeDocument[] = [];

    for (const filePath of files) {
      const relativePath = path.relative(process.cwd(), filePath).replaceAll('\\', '/');
      const raw = await readFile(filePath, 'utf8');
      const parsedMatter = matter(raw);
      const parsedMetadata = knowledgeMetadataSchema.safeParse(parsedMatter.data);
      if (!parsedMetadata.success) {
        throw new AppError(
          'KNOWLEDGE_ERROR',
          `知识文件元数据无效：${relativePath}；${parsedMetadata.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
        );
      }
      if (!parsedMetadata.data.active) {
        skippedFiles.push(relativePath);
        continue;
      }

      const metadata: KnowledgeMetadata = {
        ...parsedMetadata.data,
        sourcePath: relativePath,
      };
      documents.push({ relativePath, metadata, content: parsedMatter.content });
    }

    const selectedDocuments = new Map<string, ParsedKnowledgeDocument>();
    for (const document of documents) {
      const key = [
        document.metadata.level.toLowerCase(),
        document.metadata.lesson.toLowerCase(),
        document.metadata.section.toLowerCase(),
        document.metadata.type.toLowerCase(),
      ].join('\u0000');
      const existing = selectedDocuments.get(key);
      if (!existing) {
        selectedDocuments.set(key, document);
        continue;
      }
      if (document.metadata.version === existing.metadata.version) {
        throw new AppError(
          'KNOWLEDGE_ERROR',
          `发现相同版本的重复知识条目：${existing.relativePath} 与 ${document.relativePath}。请让 section 唯一，或提高新文件的 version。`,
        );
      }
      if (document.metadata.version > existing.metadata.version) {
        skippedFiles.push(existing.relativePath);
        selectedDocuments.set(key, document);
      } else {
        skippedFiles.push(document.relativePath);
      }
    }

    const selected = [...selectedDocuments.values()].sort((left, right) =>
      left.relativePath.localeCompare(right.relativePath),
    );
    const loadedFiles: string[] = [];
    for (const document of selected) {
      const bodyChunks = splitKnowledgeBody(document.content);
      bodyChunks.forEach((content, index) => {
        chunks.push({
          id: chunkId(document.relativePath, document.metadata.section, index, content),
          content,
          metadata: {
            ...document.metadata,
            section:
              bodyChunks.length === 1
                ? document.metadata.section
                : `${document.metadata.section}-chunk-${index + 1}`,
          },
          score: 0,
        });
      });
      loadedFiles.push(document.relativePath);
    }

    return { chunks, files: loadedFiles, skippedFiles };
  }
}
