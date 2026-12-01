import fs from 'node:fs/promises';
import path from 'node:path';
import { Workbook, SpreadsheetFile } from '@oai/artifact-tool';
const input = process.argv[2],
  directory = process.argv[3];
if (!input || !directory) throw Error('Report input and output directory required');
const data = JSON.parse(await fs.readFile(input, 'utf8'));
const classCode = data.classCode;
const { minutes, recordings, validRate } = data.thresholds ?? {};
if (
  !/^M[1-5]-[0-9]{4}$/u.test(classCode) ||
  ![minutes, recordings, validRate].every(
    (value) => typeof value === 'number' && Number.isFinite(value),
  ) ||
  minutes <= 0 ||
  minutes > 1440 ||
  !Number.isInteger(recordings) ||
  recordings < 0 ||
  recordings > 20000 ||
  validRate < 0 ||
  validRate > 100
)
  throw Error('Invalid class or report thresholds');
if (!Array.isArray(data.rows) || !data.rows.length || data.rows.length > 100)
  throw Error('Invalid report rows');
await fs.mkdir(directory, { recursive: true });
const book = Workbook.create(),
  sheet = book.worksheets.add('练习达标');
sheet.showGridLines = false;
const first = 6,
  last = first + data.rows.length - 1,
  range = sheet.getRange(`A1:E${last}`);
range.format.font = { name: 'Microsoft YaHei', size: 12 };
range.format.verticalAlignment = 'center';
range.format.horizontalAlignment = 'center';
range.format.rowHeight = 25;
for (const [column, width] of [
  ['A', 120],
  ['B', 178],
  ['C', 170],
  ['D', 160],
  ['E', 135],
])
  sheet.getRange(`${column}1:${column}${last}`).format.columnWidthPx = width;
for (const r of [1, 2, 3, 4]) sheet.mergeCells(`A${r}:E${r}`);
sheet.getRange('A1').values = [
  [`${classCode} ${data.day} APP练习${data.final ? '最终结果' : data.slot + '进度'}`],
];
sheet.getRange('A1:E1').format.font = { bold: true, size: 17 };
sheet.getRange('A1:E1').format.rowHeight = 34;
sheet.getRange('A2').values = [[`数据更新：${data.asOf}${data.final ? '（前一天整日）' : ''}`]];
sheet.getRange('A2:E3').format.font = { size: 10, color: '#475569' };
sheet.getRange('A3').values = [
  [`达标标准：${minutes}分钟、${recordings}次、${validRate}%须同时达到；空白数值表示未取到数据`],
];
sheet.getRange('A4').formulas = [
  [
    `="达标 "&COUNTIFS(E${first}:E${last},"达标")&" 人，未达标 "&COUNTIFS(E${first}:E${last},"未达标")&" 人，没数据 "&COUNTIFS(E${first}:E${last},"没数据")&" 人"`,
  ],
];
sheet.getRange('A5:E5').values = [
  ['学员', '练习时长（分钟）', '录音次数（次）', '有效率', '是否达标'],
];
sheet.getRange('A5:E5').format = {
  fill: '#26354A',
  font: { bold: true, color: '#FFFFFF' },
  rowHeight: 32,
  horizontalAlignment: 'center',
  verticalAlignment: 'center',
};
sheet.getRange(`A${first}:E${last}`).values = data.rows.map((r) => [
  r.name,
  r.minutes,
  r.recordings,
  r.validRate,
  null,
]);
sheet.getRange(`B${first}:B${last}`).setNumberFormat('0.00');
sheet.getRange(`C${first}:C${last}`).setNumberFormat('0');
sheet.getRange(`D${first}:D${last}`).setNumberFormat('0.00"%"');
sheet.getRange(`E${first}:E${last}`).formulas = data.rows.map((_, i) => {
  const r = first + i;
  return [
    `=IF(OR(ISBLANK(B${r}),ISBLANK(C${r}),ISBLANK(D${r})),"没数据",IF(AND(B${r}>=${minutes},C${r}>=${recordings},D${r}>=${validRate}),"达标","未达标"))`,
  ];
});
const green = { fill: '#C6EFCE', font: { color: '#18502E' } },
  red = { fill: '#FCE1E1', font: { color: '#9B1C1C' } },
  orange = { fill: '#FFD78C', font: { color: '#6B3900', bold: true } },
  gray = { fill: '#E7EAF0', font: { color: '#64748B' } };
for (const [column, threshold] of [
  ['B', minutes],
  ['C', recordings],
  ['D', validRate],
]) {
  const cells = sheet.getRange(`${column}${first}:${column}${last}`),
    ref = `${column}${first}`;
  const top = `AND($E${first}="达标",COUNTIFS($E$${first}:$E$${last},"达标",${column}$${first}:${column}$${last},">"&${ref})+COUNTIFS($E$${first}:$E${first},"达标",${column}$${first}:${column}${first},${ref})<=3)`;
  cells.conditionalFormats.addCustom(
    `AND(ISNUMBER(${ref}),${ref}>=${threshold}${data.final ? ',NOT(' + top + ')' : ''})`,
    green,
  );
  if (data.final) {
    cells.conditionalFormats.addCustom(`AND(ISNUMBER(${ref}),${ref}<${threshold})`, red);
    cells.conditionalFormats.addCustom(top, orange);
  }
}
const statuses = sheet.getRange(`E${first}:E${last}`);
statuses.conditionalFormats.add('containsText', { text: '达标', format: green });
// Exact custom rules avoid the word "未达标" accidentally matching a green text rule.
statuses.conditionalFormats.deleteAll();
statuses.conditionalFormats.addCustom(`E${first}="达标"`, green);
statuses.conditionalFormats.addCustom(`E${first}="没数据"`, gray);
if (data.final) statuses.conditionalFormats.addCustom(`E${first}="未达标"`, red);
sheet.freezePanes.freezeRows(5);
sheet.mergeCells(`A${last + 2}:E${last + 2}`);
sheet.getRange(`A${last + 2}`).values = [
  ['来源：http://43.135.24.116/；并列按本表顺序，最终前三仅含三项全部达标者。'],
];
sheet.getRange(`A${last + 2}:E${last + 2}`).format.font = { size: 9, color: '#64748B' };
book.recalculate();
const actual = sheet.getRange(`E${first}:E${last}`).values.map((r) => r[0]);
for (let i = 0; i < data.rows.length; i++) {
  const expected = { pass: '达标', fail: '未达标', nodata: '没数据' }[data.rows[i].status];
  if (actual[i] !== expected) throw Error('Report formula reconciliation failed');
}
const base = `${classCode}_APP_${data.day}_${data.final ? '最终' : data.slot.replace(':', '')}`;
const png = path.join(directory, base + '.png'),
  xlsx = path.join(directory, base + '.xlsx');
const preview = await book.render({
  sheetName: sheet.name,
  range: `A1:E${last}`,
  scale: 2,
  format: 'png',
});
await fs.writeFile(png, new Uint8Array(await preview.arrayBuffer()));
await (await SpreadsheetFile.exportXlsx(book)).save(xlsx);
// This is an owned worker: finish only after both files and reconciliation are complete.
process.stdout.write(
  JSON.stringify({ png, xlsx, rows: data.rows.length, formulasVerified: true }) + '\n',
  () => process.exit(0),
);
