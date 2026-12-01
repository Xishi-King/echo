import 'dotenv/config';

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { loadConfig } from '../src/config/env.js';
import { KnowledgeIndex } from '../src/knowledge/knowledge-index.js';
import { KnowledgeLoader } from '../src/knowledge/knowledge-loader.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const loader = new KnowledgeLoader(config.KNOWLEDGE_DIR);
  const loaded = await loader.load();
  const index = new KnowledgeIndex(config.KNOWLEDGE_MIN_SCORE);
  index.replaceAll(loaded.chunks);
  const lessons = index.listLessons();

  const dataDirectory = path.resolve('data');
  await mkdir(dataDirectory, { recursive: true });
  const snapshotPath = path.join(dataDirectory, 'knowledge-index.json');
  await writeFile(
    snapshotPath,
    `${JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        fileCount: loaded.files.length,
        chunkCount: index.size,
        lessons,
        skippedFiles: loaded.skippedFiles,
        chunks: index.snapshot(),
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  process.stdout.write(
    [
      `知识库索引完成：${loaded.files.length} 个文件，${index.size} 个语义片段。`,
      `已启用课程：${lessons.length > 0 ? lessons.map((lesson) => `${lesson.level}「${lesson.lesson}」`).join('、') : '无'}`,
      `快照：${snapshotPath}`,
      '',
    ].join('\n'),
  );
}

main().catch((error: unknown) => {
  process.stderr.write(
    `知识库索引失败：${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
