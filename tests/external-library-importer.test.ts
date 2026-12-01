import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';

import {
  importMilestoneLibrary,
  loadMilestoneLibraryKnowledge,
} from '../src/knowledge/external-library-importer.js';

function docxWithText(text: string): Uint8Array {
  const escaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const documentXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p><w:r><w:t>${escaped}</w:t></w:r></w:p></w:body>
</w:document>`;
  return zipSync({ 'word/document.xml': strToU8(documentXml) });
}

describe('Milestone external library safety scanner', () => {
  it('extracts reusable concepts but never exposes raw internal wording', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'milestone-library-'));
    const source = path.join(root, 'source');
    const useful = path.join(source, '助教系统', '观念');
    await mkdir(useful, { recursive: true });
    await writeFile(
      path.join(useful, '练习方法.docx'),
      docxWithText(
        '宝子必须完成内部指标。练习时先精听，再分意群滚雪球，听一遍说一遍，并把录音和原音频对比。',
      ),
    );

    const result = await importMilestoneLibrary({
      sourceDirectory: source,
      outputDirectory: path.join(root, 'unused-output'),
      manifestDirectory: path.join(root, 'unused-manifests'),
      dryRun: true,
      includePreviewText: true,
    });

    expect(result).toMatchObject({ scannedFiles: 1, wouldImportFiles: 1, errorFiles: 0 });
    const preview = result.entries[0]?.previewText ?? '';
    expect(preview).toContain('精听');
    expect(preview).toContain('意群滚雪球');
    expect(preview).toContain('录音复盘');
    expect(preview).not.toContain('宝子');
    expect(preview).not.toContain('内部指标');
  });

  it('skips media, student records, and files containing direct identifiers', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'milestone-library-'));
    const source = path.join(root, 'source');
    await mkdir(path.join(source, '班级档案'), { recursive: true });
    await mkdir(path.join(source, '助教系统', '观念'), { recursive: true });
    await writeFile(path.join(source, '讲课.mp4'), new Uint8Array([0, 1, 2]));
    await writeFile(path.join(source, '班级档案', '花名册.xlsx'), new Uint8Array([0, 1]));
    await writeFile(
      path.join(source, '助教系统', '观念', '联系方式练习方法.docx'),
      docxWithText('手机号：13800138000。练习时先精听，再跟读。'),
    );

    const result = await importMilestoneLibrary({
      sourceDirectory: source,
      outputDirectory: path.join(root, 'unused-output'),
      manifestDirectory: path.join(root, 'unused-manifests'),
      dryRun: true,
    });

    expect(result).toMatchObject({ scannedFiles: 3, wouldImportFiles: 0, skippedFiles: 3 });
    expect(result.entries.map((entry) => entry.reason).join('\n')).toContain('隐私');
  });

  it('creates in-memory knowledge chunks with anonymous source identifiers', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'milestone-library-'));
    const source = path.join(root, 'source');
    const useful = path.join(source, '逐字稿');
    await mkdir(useful, { recursive: true });
    await writeFile(
      path.join(useful, '一轮练习方法指导.docx'),
      docxWithText(
        '练习方法包括先精听理解句子，再进行分意群滚雪球；完成后保留自己的录音，并与原音频对比流畅度和语调。',
      ),
    );

    const loaded = await loadMilestoneLibraryKnowledge(source);

    expect(loaded.sourceFiles, JSON.stringify(loaded.scan.entries)).toBe(1);
    expect(loaded.chunks.length).toBeGreaterThan(0);
    expect(loaded.chunks[0]?.metadata).toMatchObject({
      sourceKind: 'support_playbook',
      audience: 'assistant_internal',
      answerMode: 'summarize',
    });
    expect(loaded.chunks[0]?.metadata.sourcePath).toMatch(/^external-library\/[a-f0-9]+$/u);
    expect(loaded.chunks[0]?.metadata.sourcePath).not.toContain('逐字稿');
  });
});
