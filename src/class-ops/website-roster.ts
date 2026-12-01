import type { OpsStudent } from './store.js';
import { studentNameKey } from './student-name.js';

export interface RosterGroupMember {
  userId: string;
  card?: string;
  nickname?: string;
}

export const isRosterQq = (id: string): boolean => /^\d{5,12}$/u.test(id);
const key = studentNameKey;
const scalar = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
function identifies(value: string | undefined, name: string): boolean {
  const normalized = key(value ?? ''),
    expected = key(name);
  if (normalized === expected) return true;
  // English aliases may surround a complete Chinese name. A longer Chinese name
  // is never evidence for its shorter substring (张三丰 must not bind 张三).
  return (
    /^\p{Script=Han}{2,}$/u.test(expected) &&
    (normalized.match(/\p{Script=Han}+/gu) ?? []).length === 1 &&
    normalized.match(/\p{Script=Han}+/u)?.[0] === expected
  );
}

/** Import source identities; the caller applies the class teacher's enrollment decisions. */
export function planWebsiteRoster(
  detail: Record<string, unknown>,
  groupId: string,
  local: OpsStudent[],
  members: readonly RosterGroupMember[] = [],
  excluded: ReadonlySet<string> = new Set(),
  approvedNames?: readonly string[],
) {
  if (!Array.isArray(detail.students) || !detail.students.length)
    throw Error('教学后台未返回有效花名册');
  const seen = new Set<string>();
  const activeNames = new Set<string>();
  const rows = detail.students.map((value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw Error('教学后台花名册格式异常');
    const row = value as Record<string, unknown>;
    const id = scalar(row.id),
      name = scalar(row.name),
      status = scalar(row.status);
    if (
      !/^\d+$/u.test(id) ||
      !name ||
      !['active', 'refund', 'delayed'].includes(status) ||
      seen.has(id) ||
      (status === 'active' && activeNames.has(key(name)))
    )
      throw Error('教学后台花名册存在重复学生或未识别的状态');
    seen.add(id);
    if (status === 'active') activeNames.add(key(name));
    return { id, name, status, qq: scalar(row.qq) };
  });
  const changes: OpsStudent[] = [];
  const roster: OpsStudent[] = [];
  const localByQq = new Map(local.map((row) => [row.qqId, row]));
  const unbound: { candidateQq: boolean }[] = [];
  const approved = approvedNames && new Set(approvedNames.map(key));
  const assigned = new Set<string>();
  const candidates = new Map(
    rows.map((row) => [
      row.id,
      members.filter(
        (member) =>
          isRosterQq(member.userId) &&
          !excluded.has(member.userId) &&
          (!row.qq || row.qq === member.userId) &&
          [member.card, member.nickname].some((value) => identifies(value, row.name)),
      ),
    ]),
  );
  for (const row of rows) {
    const matches = local.filter(
      (student) =>
        key(student.name) === key(row.name) &&
        isRosterQq(student.qqId) &&
        !excluded.has(student.qqId),
    );
    let student = matches.length === 1 ? matches[0] : matches.find((s) => s.qqId === row.qq);
    const active = row.status === 'active' && (!approved || approved.has(key(row.name)));
    if (!active) {
      if (
        student?.active &&
        (!activeNames.has(key(row.name)) || (approved && !approved.has(key(row.name)))) &&
        (!localByQq.has(row.qq) || row.qq === student.qqId)
      )
        changes.push({ ...student, active: 0 });
      continue;
    }
    const available = candidates.get(row.id)!;
    const candidate = available.length === 1 ? available[0] : undefined;
    const candidateId = row.qq || candidate?.userId || '';
    if (
      !student &&
      matches.length === 0 &&
      isRosterQq(candidateId) &&
      !excluded.has(candidateId) &&
      !localByQq.has(candidateId) &&
      !assigned.has(candidateId) &&
      rows.filter(
        (other) =>
          other.qq === candidateId ||
          candidates.get(other.id)?.some((m) => m.userId === candidateId),
      ).length === 1
    ) {
      const member = candidate;
      const displayName = scalar(member?.card) || scalar(member?.nickname);
      const corroborated = [member?.card, member?.nickname].some((value) =>
        identifies(value, row.name),
      );
      if (corroborated) {
        student = { groupId, qqId: candidateId, name: row.name, displayName, active: 1 };
        changes.push(student);
      } else {
        unbound.push({ candidateQq: true });
      }
    } else if (!student) {
      unbound.push({ candidateQq: true });
    }
    if (student && !student.active) changes.push({ ...student, active: 1 });
    if (student) {
      if (assigned.has(student.qqId)) throw Error('学生绑定到重复QQ，未更新花名册');
      assigned.add(student.qqId);
    }
    roster.push(
      student
        ? { ...student, name: row.name, active: 1 }
        : { groupId, qqId: `site:${row.id}`, name: row.name, displayName: row.name, active: 1 },
    );
  }
  for (const [index, name] of (approvedNames ?? []).entries()) {
    if (rows.some((row) => key(row.name) === key(name))) continue;
    const matching = local.filter((student) => key(student.name) === key(name));
    const student = matching.length === 1 ? matching[0] : undefined;
    roster.push(
      student
        ? { ...student, active: 0 }
        : {
            groupId,
            qqId: `site:approved:${index}`,
            name,
            displayName: name,
            active: 0,
          },
    );
  }
  const order = new Map(local.map((row, index) => [row.qqId, index]));
  roster.sort((a, b) => (order.get(a.qqId) ?? Infinity) - (order.get(b.qqId) ?? Infinity));
  return {
    roster,
    importedRoster: rows.map((row): OpsStudent => {
      const planned = roster.find((s) => key(s.name) === key(row.name));
      if (planned) return planned;
      const matching = local.filter((s) => key(s.name) === key(row.name));
      const known = matching.length === 1 ? matching[0] : undefined;
      return {
        groupId,
        qqId: known?.qqId ?? `site:${row.id}`,
        name: row.name,
        displayName: known?.displayName ?? row.name,
        active: row.status === 'active' && (!approved || approved.has(key(row.name))) ? 1 : 0,
      };
    }),
    changes,
    needsMemberCheck: unbound.some((row) => row.candidateQq),
    unboundCount: unbound.length,
  };
}
