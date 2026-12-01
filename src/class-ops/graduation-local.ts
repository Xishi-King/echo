import { readdir, readFile, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';

const normalized = (p: string) => p.toLowerCase();
export async function checkedClassDataPath(dataRoot: string, input: string, missingOk = false) {
  const expected = path.resolve(input);
  const relative = path.relative(dataRoot, expected);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
    throw Error('教学数据范围未核实：路径超出本项目数据目录');
  const actual = await realpath(expected).catch(error => {
    if (missingOk && error?.code === 'ENOENT') return undefined;
    throw error;
  });
  if (actual && normalized(actual) !== normalized(expected))
    throw Error('教学数据范围未核实：归档路径指向其他位置');
  return actual;
}

export async function classGeneratedReports(dataRoot: string, reportDir: string, classCode: string): Promise<string[]> {
  if (!/^M[1-5]-\d{4}$/u.test(classCode)) throw Error('教学数据范围未核实：班号无效');
  const root = await checkedClassDataPath(dataRoot, reportDir, true);
  if (!root) return [];
  const files: string[] = [];
  const reportName = new RegExp(`^(?:${classCode}|${classCode.slice(-4)})_APP_\\d{4}-\\d{2}-\\d{2}_(?:\\d{4}|最终|手动查询)\\.(?:png|xlsx)$`, 'u');
  for (const item of await readdir(root, { withFileTypes: true })) {
    if (!item.isDirectory() || !/^\d{4}-\d{2}-\d{2}_(?:\d{4}|final|手动查询)_\d{13}$/u.test(item.name)) continue;
    const dir = (await checkedClassDataPath(dataRoot, path.join(root, item.name)))!;
    const entries = await readdir(dir, { withFileTypes: true });
    const reports = entries.filter(entry => entry.isFile() && reportName.test(entry.name));
    const input = entries.find(entry => entry.name === 'input.json' && entry.isFile());
    if (input) {
      const file = (await checkedClassDataPath(dataRoot, path.join(dir, input.name)))!;
      const parsed = JSON.parse(await readFile(file, 'utf8')) as { classCode?: unknown };
      if (parsed?.classCode === classCode) files.push(file);
      else if (parsed?.classCode !== undefined) continue;
    }
    for (const entry of reports)
      files.push((await checkedClassDataPath(dataRoot, path.join(dir, entry.name)))!);
  }
  return files;
}

export async function removeClassGeneratedReports(dataRoot: string, reportDir: string, classCode: string) {
  for (const file of await classGeneratedReports(dataRoot, reportDir, classCode)) {
    const checked = await checkedClassDataPath(dataRoot, file, true);
    if (checked) await unlink(checked);
  }
}
