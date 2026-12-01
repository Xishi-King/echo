export interface StaffLike {
  qqId: string;
  name: string;
  role: string;
}

/**
 * 00:01 最终练习图与 00:05 简报的收件范围：本班已核验教职全体。
 *
 * 老师、教师、主讲、助教都收同一份事实，只有称呼不同；同一个人在本班挂了
 * 多个角色只收一条（按 QQ 去重），几个班就各发各的——这里只算一个班的名单，
 * 跨班不合并。配置里 QQ 不合法的人不进名单，避免把消息发给占位符。
 */
export function classStaffAudience(input: {
  ownerQq?: string;
  managers?: readonly string[];
  staff: readonly StaffLike[];
}): string[] {
  const candidates = [
    input.ownerQq,
    ...(input.managers ?? []),
    ...input.staff.map((member) => member.qqId),
  ];
  return [...new Set(candidates)].filter(
    (qqId): qqId is string => typeof qqId === 'string' && /^[1-9]\d*$/u.test(qqId),
  );
}
