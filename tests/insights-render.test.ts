import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { experimentRoot } from './helpers/operations-fixture.js';
import { insightsInput, renderInsightMatrix } from '../src/class-ops/insights-render.js';
import type { InsightMatrix } from '../src/class-ops/insights-model.js';
import type { TeachingSiteConfig } from '../src/class-ops/teaching-site-client.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  delete process.env.FAKE_INSIGHT_MODE;
});

const fakeRenderer = `const fs = require('node:fs');
const path = require('node:path');
const input = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const dir = process.argv[3];
const mode = process.env.FAKE_INSIGHT_MODE || 'ok';
const png = path.join(dir, 'page-01.png');
fs.writeFileSync(png, Buffer.alloc(2048, 7));
const cells = input.cells.length;
const answer = {
  ok: { pages: [png], rows: input.students.length, columns: input.columns.length, cells, cellsVerified: true },
  unverified: { pages: [png], rows: input.students.length, columns: input.columns.length, cells },
  rows: { pages: [png], rows: input.students.length + 1, columns: input.columns.length, cells, cellsVerified: true },
  escape: { pages: [path.join(dir, '..', 'escape.png')], rows: input.students.length, columns: input.columns.length, cells, cellsVerified: true },
  ext: { pages: [path.join(dir, 'page-01.jpg')], rows: input.students.length, columns: input.columns.length, cells, cellsVerified: true },
  empty: { pages: [path.join(dir, 'tiny.png')], rows: input.students.length, columns: input.columns.length, cells, cellsVerified: true }
};
if (mode === 'empty') fs.writeFileSync(path.join(dir, 'tiny.png'), Buffer.alloc(10));
console.log('渲染进度：合成数据');
console.log(JSON.stringify(answer[mode]));
`;

function setup() {
  const resultRoot = path.join(experimentRoot, 'results');
  fs.mkdirSync(resultRoot, { recursive: true });
  const root = fs.mkdtempSync(path.join(resultRoot, 'render-'));
  roots.push(root);
  const renderer = path.join(root, 'fake-renderer.cjs');
  fs.writeFileSync(renderer, fakeRenderer, 'utf8');
  const config: TeachingSiteConfig = {
    enabled: true,
    baseUrl: 'https://synthetic.invalid',
    classId: 1,
    classCode: 'M1-9001',
    groupId: '100',
    ownerQq: '800',
    pythonPath: process.execPath,
    credentialScript: '',
    artifactNode: process.execPath,
    renderer,
    reportDirectory: root,
    databasePath: path.join(root, 'class-ops.db'),
  };
  const matrix: InsightMatrix = {
    classCode: 'M1-9001',
    groupId: '100',
    from: '2026-11-18',
    to: '2026-11-24',
    generatedAt: '2026-11-25T00:05:00.000Z',
    students: [
      { qqId: '4001', name: '甲同学' },
      { qqId: '4002', name: '乙同学' },
    ],
    columns: [
      { key: 'app:2026-11-24', day: '2026-11-24', metric: 'app', title: '11-24 APP' },
      { key: 'daily:1', day: '2026-11-24', metric: 'daily', title: '11-24 日精进' },
    ],
    cells: {
      '4001': {
        'app:2026-11-24': {
          state: 'completed',
          label: '达标',
          source: 'app_final',
          metrics: { minutes: 90, recordings: 300, validRate: 90 },
        },
      },
    },
    thresholds: { minutes: 70, recordings: 260, validRate: 75 },
    sourceNotes: [],
    issues: [],
  };
  return { root, renderer, config, matrix };
}

describe('学情图片桥接', () => {
  it('输入契约只带统计结果，不带名单原文以外的字段', () => {
    const f = setup();
    const input = insightsInput(f.matrix, ['APP达标：1/1']) as Record<string, unknown>;
    expect(input.schemaVersion).toBe(1);
    expect((input.cells as unknown[]).length).toBe(1);
    expect(JSON.stringify(input)).not.toContain('password');
    expect(JSON.stringify(input)).not.toContain('cookie');
  });

  it('正常返回页数、行列与单元格数量都对得上', async () => {
    const f = setup();
    const pages = await renderInsightMatrix(f.config, f.matrix, ['分析'], f.renderer);
    expect(pages.rows).toBe(2);
    expect(pages.columns).toBe(2);
    expect(pages.cells).toBe(1);
    expect(pages.pages).toHaveLength(1);
    expect(fs.existsSync(pages.pages[0]!)).toBe(true);
  });

  it('渲染器没做独立校验、行列不一致、扩展名不对、文件过小都拒绝采用', async () => {
    const f = setup();
    process.env.FAKE_INSIGHT_MODE = 'unverified';
    await expect(renderInsightMatrix(f.config, f.matrix, [], f.renderer)).rejects.toThrow(
      /独立校验/u,
    );
    process.env.FAKE_INSIGHT_MODE = 'rows';
    await expect(renderInsightMatrix(f.config, f.matrix, [], f.renderer)).rejects.toThrow(/行列/u);
    process.env.FAKE_INSIGHT_MODE = 'ext';
    await expect(renderInsightMatrix(f.config, f.matrix, [], f.renderer)).rejects.toThrow(
      /扩展名/u,
    );
    process.env.FAKE_INSIGHT_MODE = 'empty';
    await expect(renderInsightMatrix(f.config, f.matrix, [], f.renderer)).rejects.toThrow(/为空/u);
  });

  it('图片路径越出本次目录一律作废', async () => {
    const f = setup();
    process.env.FAKE_INSIGHT_MODE = 'escape';
    await expect(renderInsightMatrix(f.config, f.matrix, [], f.renderer)).rejects.toThrow(/越界/u);
  });

  it('没有学生或没有任何实际任务时不出空图', async () => {
    const f = setup();
    await expect(
      renderInsightMatrix(f.config, { ...f.matrix, students: [] }, [], f.renderer),
    ).rejects.toThrow(/在读学生/u);
    await expect(
      renderInsightMatrix(f.config, { ...f.matrix, columns: [], cells: {} }, [], f.renderer),
    ).rejects.toThrow(/实际任务/u);
  });
});
