import type { OneBotGroupMemberInfo } from '../onebot/types.js';
import type { OneBotHttpClient } from '../onebot/http-client.js';
import type { ClassOpsConfig } from './config.js';
import { MstTeachingClient } from './mst-client.js';
import type { EnrollmentInput } from './enrollment-input.js';
import type { TeachingSiteConfig } from './teaching-site-client.js';
import { shanghaiDay } from './config.js';

export interface EnrollmentFacts {
  group: { id: string; name: string };
  members: OneBotGroupMemberInfo[];
  mst?: { id: number; name: string; students: Array<{ uid: string; name: string }> };
  warnings: string[];
}
export type EnrollmentDiscovery = (
  input: EnrollmentInput,
  config: ClassOpsConfig,
) => Promise<EnrollmentFacts>;
export function discoverEnrollment(
  api: Pick<OneBotHttpClient, 'listJoinedGroupIds' | 'getGroupInfo' | 'getGroupMemberList'>,
  template: () => TeachingSiteConfig | undefined,
): EnrollmentDiscovery {
  return async (input) => {
    if (!input.groupId || !input.classCode) throw Error('请补充班号和QQ群号。');
    if (!api.listJoinedGroupIds || !api.getGroupInfo || !api.getGroupMemberList)
      throw Error('QQ连接暂时不支持读取群资料，请稍后重试。');
    const joined = await api.listJoinedGroupIds();
    if (!joined.includes(input.groupId))
      throw Error('Echo还没加入这个QQ群，请先把Echo拉进群，再回来预览；草稿会保留。');
    const [info, members] = await Promise.all([
      api.getGroupInfo(input.groupId),
      api.getGroupMemberList(input.groupId),
    ]);
    const facts: EnrollmentFacts = {
      group: { id: input.groupId, name: info.name || input.name || input.classCode },
      members,
      warnings: [],
    };
    const base = template();
    if (!base) {
      facts.warnings.push('APP数据源尚未配置，先开通看板和群收集。');
      return facts;
    }
    const client = new MstTeachingClient({
      ...base,
      dataSource: 'mst',
      groupId: input.groupId,
      classCode: input.classCode,
      classId: 0,
      mstClassId: input.mstClassId,
    });
    try {
      const candidates = input.mstClassId
        ? [{ id: input.mstClassId }]
        : (await client.listClasses()).filter((c) => c.classCode === input.classCode);
      if (candidates.length !== 1) {
        facts.warnings.push(
          candidates.length
            ? '迈斯通有同班号记录，请补充正确的迈斯通班级编号。'
            : '暂未找到迈斯通班级，先开通看板和群收集。',
        );
        return facts;
      }
      const source = new MstTeachingClient({
        ...base,
        dataSource: 'mst',
        groupId: input.groupId,
        classCode: input.classCode,
        classId: 0,
        mstClassId: candidates[0]!.id,
      });
      try {
        const day = shanghaiDay(new Date());
        const detail = await source.classDetail(day);
        const students = await source.students(day);
        facts.mst = { id: detail.id, name: detail.name, students };
      } finally {
        source.close();
      }
    } catch {
      facts.warnings.push('迈斯通名单暂时读取失败，先按提供的名单开班；APP数据待接入。');
    } finally {
      client.close();
    }
    return facts;
  };
}
