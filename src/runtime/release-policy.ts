import type { AppConfig } from '../config/env.js';

type InsightsPolicy = Pick<AppConfig, 'INSIGHTS_DAILY_ENABLED' | 'INSIGHTS_DAILY_GROUP_IDS'>;
type NaturalTurnPolicy = Pick<
  AppConfig,
  | 'STUDENT_NATURAL_TURN_ENABLED'
  | 'STUDENT_NATURAL_TURN_GROUP_IDS'
  | 'STUDENT_NATURAL_TURN_USER_IDS'
>;

/** Feature gates only: these do not isolate the database or change class authorization. */
export function dailyInsightsAllowed(config: InsightsPolicy, groupId: string): boolean {
  return (
    config.INSIGHTS_DAILY_ENABLED &&
    (!config.INSIGHTS_DAILY_GROUP_IDS ||
      config.INSIGHTS_DAILY_GROUP_IDS.split(',').includes(groupId))
  );
}

export function naturalTurnAllowed(
  config: NaturalTurnPolicy,
  input: { groupId?: string; userId: string },
  /** 班级渠道本身要真实接入：清空灰度名单不等于把机器人碰巧在的群都当班级。 */
  isConfiguredGroup?: (groupId: string) => boolean,
): boolean {
  if (!config.STUDENT_NATURAL_TURN_ENABLED) return false;
  const groups = config.STUDENT_NATURAL_TURN_GROUP_IDS;
  const users = config.STUDENT_NATURAL_TURN_USER_IDS;
  // A private-user entry must never open that user's conversations in other groups.
  if (input.groupId) {
    if (isConfiguredGroup && !isConfiguredGroup(input.groupId)) return false;
    if (!groups && !users) return true;
    return groups.split(',').includes(input.groupId);
  }
  if (!groups && !users) return true;
  return users.split(',').includes(input.userId);
}

// Deliberate allowlist, not a get_*/can_* prefix match: unknown gateway extensions fail closed.
const READ_ONLY_ONEBOT_ACTIONS = new Set([
  'get_login_info',
  'get_version_info',
  'get_status',
  'get_group_list',
  'get_friend_list',
  'get_group_info',
  'get_group_member_list',
  'get_stranger_info',
  'get_group_msg_history',
  'get_msg',
  'get_record',
  'get_image',
  'can_send_image',
  'can_send_record',
]);

export function isReadOnlyOneBotAction(action: string): boolean {
  return READ_ONLY_ONEBOT_ACTIONS.has(action);
}
