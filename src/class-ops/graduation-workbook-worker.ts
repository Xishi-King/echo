import { buildGraduationWorkbook, type GraduationReflections } from './graduation-workbook.js';

try {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { data: GraduationReflections; root: string };
  const result = await buildGraduationWorkbook(input.data, input.root);
  process.stdout.write(JSON.stringify(result));
} catch {
  process.exitCode = 1;
}
