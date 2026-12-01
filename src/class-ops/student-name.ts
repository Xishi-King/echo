export function studentNameKey(value: string): string {
  let name = value.normalize('NFKC');
  while (/\([^()]*\)/u.test(name)) name = name.replace(/\([^()]*\)/gu, '');
  return name.replace(/\s+/gu, '').toLowerCase();
}

export function studentNames(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 500) throw Error('班级名单必须是最多500人的姓名数组');
  const names: string[] = [];
  const seen = new Set<string>();
  for (const item of value as unknown[]) {
    if (typeof item !== 'string' || !item.trim() || item.trim().length > 80)
      throw Error('班级名单包含无效姓名');
    const name = item.trim();
    const key = studentNameKey(name);
    if (!key) throw Error('班级名单包含空姓名');
    if (!seen.has(key)) names.push(name);
    seen.add(key);
  }
  return names;
}
