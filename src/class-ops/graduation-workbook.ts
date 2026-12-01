import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ClassOpsStore } from './store.js';

export type GraduationReflections = ReturnType<ClassOpsStore['graduationReflections']>;
export type GraduationFile = { file: string; sha256: string };
type Cell = string | number;
export const graduationRoot = './data/demo-local-path';
const spreadsheetRuntime = './data/demo-local-path';

function safeText(value: string): string {
  if (value.length > 32000 || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(value))
    throw Error('记录不能安全写入 Excel，已保留原档案');
  return /^\s*[=+\-@]/u.test(value) ? "'" + value : value;
}
function daySerial(day: string): number {
  const timestamp = Date.parse(day + 'T00:00:00Z');
  if (!Number.isFinite(timestamp)) throw Error('日精进日期格式无效');
  return timestamp / 86400000 + 25569;
}
function timeSerial(at: string): number {
  const timestamp = Date.parse(at);
  if (!Number.isFinite(timestamp)) throw Error('日精进提交时间格式无效');
  return (timestamp + 8 * 3600000) / 86400000 + 25569;
}
export async function graduationFileHash(file: string): Promise<string> {
  return createHash('sha256')
    .update(await readFile(file))
    .digest('hex');
}
/** A fault in the native spreadsheet renderer must not stop the bot or expose student text in logs. */
export function exportGraduationWorkbook(
  data: GraduationReflections,
  root = graduationRoot,
): Promise<GraduationFile> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL('./graduation-workbook-worker.js', import.meta.url))],
      {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    );
    let output = '';
    const fail = () => reject(Error('归档表格未能生成或校验，已保留原档案'));
    const timer = setTimeout(() => {
      child.kill();
      fail();
    }, 120_000);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk;
      if (output.length > 16384) {
        child.kill();
        fail();
      }
    });
    child.on('error', () => {
      clearTimeout(timer);
      fail();
    });
    child.stdin.on('error', fail);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return fail();
      try {
        const result = JSON.parse(output) as GraduationFile;
        if (
          path.dirname(result.file).toLowerCase() !== path.resolve(root).toLowerCase() ||
          path.extname(result.file) !== '.xlsx' ||
          !/^[a-f0-9]{64}$/u.test(result.sha256)
        )
          return fail();
        resolve(result);
      } catch {
        fail();
      }
    });
    child.stdin.end(JSON.stringify({ data, root }));
  });
}
export async function buildGraduationWorkbook(
  data: GraduationReflections,
  root = graduationRoot,
  options: { now?: number; preview?: string } = {},
): Promise<GraduationFile> {
  if (!/^[A-Za-z0-9-]{2,32}$/u.test(data.classCode)) throw Error('班级代码不安全');
  const req = createRequire(path.resolve(spreadsheetRuntime, 'entry.cjs'));
  const { Workbook, SpreadsheetFile, FileBlob } = await import(
    pathToFileURL(req.resolve('@oai/artifact-tool')).href
  );
  await mkdir(root, { recursive: true });
  const destination = await realpath(root);
  if (destination.toLowerCase() !== path.resolve(root).toLowerCase()) throw Error('归档位置不符');
  const wb = Workbook.create();
  const name = '日精进';
  const sheet = wb.worksheets.add(name);
  sheet.showGridLines = false;
  const confirmedRows = data.confirmed.map((entry) => ({ ...entry, status: '已确认' }));
  const reviewRows = data.review.map((entry) => ({ ...entry, status: '待核对' }));
  const entries = [...confirmedRows, ...reviewRows];
  const header = [
    '任务日期',
    '任务名称',
    '学生姓名',
    '状态',
    '提交时间（北京时间）',
    '日精进原文',
    '来源消息 ID',
  ];
  const values: Cell[][] = entries.map((entry) => [
    daySerial(entry.day),
    safeText(entry.title),
    safeText(entry.student),
    entry.status,
    timeSerial(entry.at),
    safeText(entry.text),
    safeText(entry.sourceId),
  ]);
  sheet.getRange('A2').values = [[data.classCode + ' 结班日精进']];
  sheet.getRange('A3').values = [
    [`已确认 ${confirmedRows.length} 份，待核对 ${reviewRows.length} 份。待核对不计入完成。`],
  ];
  sheet.getRange('A5:G5').values = [header];
  sheet.getRange('A2').format.font = { name: 'Arial', size: 14, bold: true, color: '#1F2937' };
  sheet.getRange('A5:G5').format = {
    fill: '#243750',
    font: { name: 'Arial', size: 10, bold: true, color: '#FFFFFF' },
    horizontalAlignment: 'center',
    verticalAlignment: 'center',
    rowHeight: 24,
  };
  for (const [i, width] of [13, 26, 16, 12, 26, 58, 19].entries())
    sheet.getRangeByIndexes(4, i, Math.max(1, values.length + 1), 1).format.columnWidth = width;
  if (values.length) {
    const last = 5 + values.length;
    const grid = sheet.getRange(`A6:G${last}`);
    grid.values = values;
    grid.format.font = { name: 'Arial', size: 10, color: '#1F2937' };
    grid.format.verticalAlignment = 'top';
    sheet.getRange(`A6:A${last}`).setNumberFormat('yyyy-mm-dd');
    sheet.getRange(`E6:E${last}`).setNumberFormat('yyyy-mm-dd hh:mm');
    sheet.getRange(`F6:F${last}`).format.wrapText = true;
    sheet.getRange(`B6:B${last}`).format.wrapText = true;
    for (let i = 0; i < entries.length; i++) {
      const text = entries[i]!.text;
      const lines = text
        .split(/\r?\n/u)
        .reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 27)), 0);
      sheet.getRange(`A${i + 6}:G${i + 6}`).format.rowHeight = Math.min(
        132,
        Math.max(22, 15 * lines + 7),
      );
    }
    sheet.freezePanes.freezeRows(5);
  }
  wb.recalculate();
  if (options.preview) {
    const png = await wb.render({
      sheetName: name,
      range: 'A1:G' + Math.max(5, Math.min(9, 5 + entries.length)),
      scale: 1,
      format: 'png',
    });
    await writeFile(options.preview, new Uint8Array(await png.arrayBuffer()), { flag: 'wx' });
  }
  const stamp = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(options.now ?? Date.now()));
  const file = path.join(
    destination,
    `${data.classCode}-日精进-${stamp}-${randomBytes(6).toString('hex')}.xlsx`,
  );
  const xlsx = await SpreadsheetFile.exportXlsx(wb);
  await writeFile(file, xlsx.data, { flag: 'wx', mode: 0o600 });
  const saved = await SpreadsheetFile.importXlsx(await FileBlob.load(file));
  const actual = saved.worksheets.getItem(name);
  if (JSON.stringify(actual.getRange('A5:G5').values[0]) !== JSON.stringify(header))
    throw Error('归档重开校验未通过：表头不符');
  if (values.length) {
    const savedGrid = actual.getRange(`A6:G${5 + values.length}`);
    const checked = savedGrid.values as unknown[][];
    if ((savedGrid.formulas as unknown[][]).some((row) => row.some((cell) => Boolean(cell))))
      throw Error('归档重开校验未通过：表格含公式，已保留原档案');
    for (let row = 0; row < values.length; row++)
      for (let col = 0; col < header.length; col++) {
        const expected = values[row]![col]!,
          cell = checked[row]?.[col];
        const match =
          typeof expected === 'number'
            ? typeof cell === 'number' && Math.abs(cell - expected) < 1e-7
            : (cell ?? '') === expected ||
              (expected.startsWith("'") &&
                /^\s*[=+\-@]/u.test(expected.slice(1)) &&
                cell === expected.slice(1));
        if (!match) throw Error(`归档重开校验未通过：第 ${row + 6} 行第 ${col + 1} 列不符`);
      }
  }
  return { file, sha256: await graduationFileHash(file) };
}
