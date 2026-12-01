import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { TeachingSiteConfig } from './teaching-site-client.js';
import type { InsightMatrix } from './insights-model.js';

const exec = promisify(execFile);

export interface InsightPages {
  pages: string[];
  rows: number;
  columns: number;
  cells: number;
}

export function insightsInput(matrix: InsightMatrix, analysis: readonly string[]): unknown {
  return {
    schemaVersion: 1,
    classCode: matrix.classCode,
    range: { from: matrix.from, to: matrix.to },
    generatedAt: matrix.generatedAt,
    analysis: [...analysis],
    students: matrix.students,
    columns: matrix.columns,
    cells: Object.entries(matrix.cells).flatMap(([studentQqId, row]) =>
      Object.entries(row).map(([columnKey, cell]) => ({ studentQqId, columnKey, ...cell })),
    ),
    thresholds: matrix.thresholds,
    sourceNotes: matrix.sourceNotes,
  };
}

/** Same bridge contract as renderPracticeReport: a JSON file in, one JSON line
 *  out, and every claimed page is checked for path containment and size. */
export async function renderInsightMatrix(
  config: TeachingSiteConfig,
  matrix: InsightMatrix,
  analysis: readonly string[],
  renderer = config.renderer.replace(/render\.py$/u, 'render-insights.py'),
): Promise<InsightPages> {
  if (!matrix.students.length) throw Error('本班当前没有在读学生，不生成空学情图');
  if (!matrix.columns.length) throw Error('该区间没有任何实际任务，不生成空学情图');
  const directory = path.join(
    config.reportDirectory,
    `insights_${matrix.from}_${matrix.to}_${Date.now()}_${randomUUID()}`,
  );
  await fs.mkdir(directory, { recursive: true });
  const input = path.join(directory, 'input.json');
  await fs.writeFile(input, JSON.stringify(insightsInput(matrix, analysis)), 'utf8');
  const result = await exec(config.pythonPath, [renderer, input, directory], {
    windowsHide: true,
    timeout: 120000,
    maxBuffer: 2_000_000,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  });
  const last = result.stdout.trim().split(/\r?\n/u).at(-1) ?? '';
  const out = JSON.parse(last) as Record<string, unknown>;
  if (out.cellsVerified !== true) throw Error('学情图片未完成独立校验');
  if (out.rows !== matrix.students.length || out.columns !== matrix.columns.length)
    throw Error('学情图片行列数量与统计结果不一致');
  const expectedCells = Object.values(matrix.cells).reduce(
    (sum, row) => sum + Object.keys(row).length,
    0,
  );
  if (out.cells !== expectedCells) throw Error('学情图片单元格数量与统计结果不一致');
  const pages = Array.isArray(out.pages) ? out.pages.map(String) : [];
  if (!pages.length) throw Error('学情图片没有生成任何页面');
  for (const page of pages) {
    if (path.dirname(path.resolve(page)) !== path.resolve(directory))
      throw Error('学情图片路径越界');
    if (path.extname(page).toLowerCase() !== '.png') throw Error('学情图片扩展名不正确');
    if ((await fs.stat(page)).size < 100) throw Error('学情图片文件为空');
  }
  return {
    pages,
    rows: matrix.students.length,
    columns: matrix.columns.length,
    cells: expectedCells,
  };
}
