/**
 * 管理输入的业务事实范围（纯函数，无 IO）。
 *
 * 目的：模型输入里只带“本次任务真正需要的那个班”的明细（任务、名单、
 * 提交证据、队列），其余授权班只保留 id / 班号 / 名称摘要。跨班能力不靠
 * 夹带全部明细实现，而靠这里的候选摘要 + 既有按需查询接口。
 *
 * 调用方（service）负责把“文本点到的班、待确认动作的班、近 30 分钟上一轮
 * 的班、唯一本人负责班”解析成 id 再传进来；这里不查库、不猜班号。
 */

export interface OpsGroupRef {
  id: string;
  classCode: string;
  name?: string;
}

export interface OpsScopeRequest {
  /** 当前用户有权限管理的全部班。 */
  authorized: readonly OpsGroupRef[];
  /** 本轮文本里明确点到、且已解析成功的班。 */
  named?: readonly string[];
  /** 待确认动作指向的班。 */
  pending?: string;
  /** 近 30 分钟内上一轮操作过的班。 */
  recent?: string;
  /** 唯一本人负责班（defaultAdminGroup 的既有结果）。 */
  home?: string;
}

export type OpsScopeReason =
  | 'named_single'
  | 'named_multiple'
  | 'pending'
  | 'recent'
  | 'home'
  | 'only_class'
  | 'no_target_multi'
  | 'none';

export interface OpsScopePlan {
  /** 需要携带明细事实的班（任务、名单、提交证据、队列）。 */
  detailGroupIds: string[];
  /** 只带 id / 班号 / 名称摘要的授权班。 */
  summaryOnlyGroupIds: string[];
  /** 管多个班又看不出目标：需要澄清一次，不能默认挑一个。 */
  needsClarification: boolean;
  reason: OpsScopeReason;
}

const pick = (ids: readonly OpsGroupRef[], id: string | undefined): string | undefined =>
  id && ids.some((group) => group.id === id) ? id : undefined;

function unique(ids: readonly string[], authorized: readonly OpsGroupRef[]): string[] {
  const allowed = new Set(authorized.map((group) => group.id));
  return [...new Set(ids)].filter((id) => allowed.has(id));
}

export function planOpsFactsScope(request: OpsScopeRequest): OpsScopePlan {
  const authorized = request.authorized;
  const all = authorized.map((group) => group.id);
  if (!authorized.length)
    return {
      detailGroupIds: [],
      summaryOnlyGroupIds: [],
      needsClarification: false,
      reason: 'none',
    };
  const named = unique(request.named ?? [], authorized);
  if (named.length > 1)
    return {
      detailGroupIds: named,
      summaryOnlyGroupIds: all.filter((id) => !named.includes(id)),
      needsClarification: false,
      reason: 'named_multiple',
    };
  const single =
    named[0] ??
    pick(authorized, request.pending) ??
    pick(authorized, request.recent) ??
    pick(authorized, request.home) ??
    (authorized.length === 1 ? authorized[0]!.id : undefined);
  if (single)
    return {
      detailGroupIds: [single],
      summaryOnlyGroupIds: all.filter((id) => id !== single),
      needsClarification: false,
      reason:
        named[0] !== undefined
          ? 'named_single'
          : request.pending && pick(authorized, request.pending) === single
            ? 'pending'
            : request.recent && pick(authorized, request.recent) === single
              ? 'recent'
              : request.home && pick(authorized, request.home) === single
                ? 'home'
                : 'only_class',
    };
  // 多个可管理班又看不出目标：不给任何班的明细，也不替用户挑一个。
  return {
    detailGroupIds: [],
    summaryOnlyGroupIds: all,
    needsClarification: authorized.length > 1,
    reason: 'no_target_multi',
  };
}

/** 按范围计划拆分已经取到的明细：不在范围内的班只剩摘要。 */
export function scopeGroupFacts<T extends { groupId: string }>(
  entries: readonly T[],
  detailGroupIds: readonly string[],
): { detail: T[]; summaries: Array<{ groupId: string }> } {
  const allowed = new Set(detailGroupIds);
  const detail: T[] = [];
  const summaryIds = new Set<string>();
  for (const entry of entries) {
    if (allowed.has(entry.groupId)) detail.push(entry);
    else summaryIds.add(entry.groupId);
  }
  return { detail, summaries: [...summaryIds].map((groupId) => ({ groupId })) };
}
