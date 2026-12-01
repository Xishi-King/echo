import type { OpsStudent } from './store.js';
const compact = (s: string) => s.replace(/[\p{P}\p{Z}\s]/gu, '').toLowerCase();
export function validSlogan(slogan: string, notice: string): boolean {
  return Boolean(slogan.trim()) && compact(notice).includes(compact(slogan));
}
export function sloganMatches(text: string, slogan: string, student: OpsStudent): boolean {
  const trimName = (s: string) => {
    let v = s;
    for (const name of [
      student.name,
      ...(student.displayName.match(/[A-Za-z][A-Za-z.'-]{1,24}/gu) ?? []),
    ])
      v = v.replaceAll(name, '');
    return compact(v.replace(/某某某?|姓名|名字|昵称|英文名|\bX{2,}\b|\{[^}]{1,12}\}/giu, ''));
  };
  const expected = trimName(slogan);
  return Boolean(expected) && trimName(text) === expected;
}
export function parseChain(
  text: string,
  students: OpsStudent[],
  staffNames: string[] = [],
): { ids: string[]; unknown: string[] } {
  if (/(?:这是|以下是|比如|例如).{0,8}(?:示例|范例)|仅供参考/iu.test(text))
    return { ids: [], unknown: [] };
  const lines = text
    .split(/\r?\n/u)
    .map((l) => l.match(/^\s*(?:\d{1,3}(?:\s*[.．、)）:：]|\s+)|[①②③④⑤⑥⑦⑧⑨⑩])\s*(.+)$/u)?.[1])
    .filter((v): v is string => Boolean(v));
  const ids: string[] = [];
  const unknown: string[] = [];
  const normalize = (name: string) => name.normalize('NFKC').trim().toLowerCase();
  const aliases = (name: string) => normalize(name).match(/[a-z][a-z.'-]{1,24}/gu) ?? [];
  const startsWithName = (line: string, name: string) =>
    Boolean(name) &&
    line.startsWith(name) &&
    (!/[a-z]$/u.test(name) || !/^[a-z]/u.test(line.slice(name.length)));
  const roster = students.map((student) => ({
    student,
    fullName: normalize(student.name),
    aliases: aliases(student.displayName),
  }));
  for (const line of lines) {
    const content = normalize(line)
      .replace(/^(?:已完成|已报名|参加|报名|完成|接上)\s*[:：｜|]\s*/u, '')
      .replace(/^@\s*/u, '');
    const fullMatches = roster.filter(({ fullName }) => startsWithName(content, fullName));
    const longest = Math.max(0, ...fullMatches.map(({ fullName }) => fullName.length));
    const exact = fullMatches.filter(({ fullName }) => fullName.length === longest);
    if (exact.length === 1) {
      ids.push(exact[0]!.student.qqId);
      continue;
    }
    if (!exact.length) {
      // Staff often start the chain with their real name followed by their usual alias.
      if (
        staffNames.some((name) => {
          const staff = normalize(name);
          return (
            startsWithName(content, staff) ||
            (/^[a-z]+$/u.test(staff) &&
              /^[\p{Script=Han}·\s]+/u.test(content) &&
              aliases(content)[0] === staff)
          );
        })
      )
        continue;
      const found = roster.filter(({ aliases }) =>
        aliases.some((alias) => alias.length >= 3 && startsWithName(content, alias)),
      );
      if (found.length === 1) {
        ids.push(found[0]!.student.qqId);
        continue;
      }
    }
    unknown.push(line.slice(0, 100));
  }
  return { ids: [...new Set(ids)], unknown };
}
