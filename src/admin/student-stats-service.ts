import type { PrismaClient } from '@prisma/client';

import type { GroupNameResolver } from './group-name-resolver.js';

export interface StudentGroupInfo {
  groupId: string;
  name?: string;
  messageCount: number;
  assessmentCount: number;
}

export interface StudentSummary {
  userId: string;
  displayName?: string;
  messageCount: number;
  lastSeen?: string;
  handoffCount: number;
  assessmentCount: number;
  latestAssessmentTotal?: number;
  groups: StudentGroupInfo[];
}

export interface GroupSummary {
  groupId: string;
  name?: string;
  messageCount: number;
  assessmentCount: number;
  studentCount: number;
}

export interface ParsedAssessment {
  level?: string;
  lesson?: string;
  transcript?: string;
  expectedText?: string;
  coverage?: string;
  total?: number;
  grade?: string;
  dimensions?: {
    fluency?: number;
    pronunciation?: number;
    connectedSpeech?: number;
    intonation?: number;
    stress?: number;
  };
  improvements?: string[];
  saturationDrills?: string[];
  dimensionComments?: {
    fluency?: string;
    pronunciation?: string;
    connectedSpeech?: string;
    intonation?: string;
    stress?: string;
  };
}

export interface AssessmentView {
  userId: string;
  groupId?: string;
  createdAt: string;
  data: ParsedAssessment;
}

export interface ProblemStat {
  keyword: string;
  count: number;
}

export interface MessageView {
  messageTime: string;
  sourceType: string;
  groupId?: string;
  text: string;
  reply: string;
  status: string;
}

export interface StudentDetail {
  userId: string;
  displayName?: string;
  assessmentCount: number;
  handoffCount: number;
  overall?: { assessmentCount: number; handoffCount: number };
  groups: StudentGroupInfo[];
  assessments: AssessmentView[];
  memories: Array<{ kind: string; content: string; createdAt: string }>;
  messages: MessageView[];
  problemStats: ProblemStat[];
}

const PROBLEM_KEYWORDS = [
  '连读',
  '弱读',
  '省读',
  '省略',
  '重音',
  '词尾',
  '元音',
  '辅音',
  '升调',
  '语调',
  '发音',
  '漏词',
  '漏掉',
  '吞音',
  '失去爆破',
  '节奏',
  '卡顿',
  '停顿',
  '重复',
];

function safeParseAssessment(content: string): ParsedAssessment {
  try {
    const parsed = JSON.parse(content) as ParsedAssessment;
    return typeof parsed === 'object' && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

export class StudentStatsService {
  public constructor(
    private readonly prisma: PrismaClient,
    private readonly groupNames: GroupNameResolver,
  ) {}

  public async listGroups(): Promise<GroupSummary[]> {
    const [messageGroups, assessmentGroups, members] = await Promise.all([
      this.prisma.messageLog.groupBy({
        by: ['groupId'],
        _count: { _all: true },
        where: { groupId: { not: null } },
      }),
      this.prisma.studentMemory.groupBy({
        by: ['groupId'],
        _count: { _all: true },
        where: { kind: 'assessment', groupId: { not: null } },
      }),
      this.prisma.messageLog.findMany({
        where: { groupId: { not: null } },
        select: { groupId: true, userId: true },
        distinct: ['groupId', 'userId'],
      }),
    ]);
    const assessmentMap = new Map(
      assessmentGroups.map((group) => [group.groupId!, group._count._all] as const),
    );
    const studentCountMap = new Map<string, Set<string>>();
    for (const member of members) {
      if (!member.groupId) continue;
      const set = studentCountMap.get(member.groupId) ?? new Set<string>();
      set.add(member.userId);
      studentCountMap.set(member.groupId, set);
    }
    return await Promise.all(
      messageGroups.map(async (group) => {
        const groupId = group.groupId!;
        return {
          groupId,
          name: await this.groupNames.name(groupId),
          messageCount: group._count._all,
          assessmentCount: assessmentMap.get(groupId) ?? 0,
          studentCount: studentCountMap.get(groupId)?.size ?? 0,
        };
      }),
    );
  }

  public async listStudents(groupId?: string, limit = 300): Promise<StudentSummary[]> {
    const [msgByUserGroup, assessmentRows, handoffGroups, groupProfiles, userProfiles] =
      await Promise.all([
        this.prisma.messageLog.groupBy({
          by: ['userId', 'groupId'],
          _count: { _all: true },
          _max: { messageTime: true },
          where: { groupId: { not: null } },
        }),
        this.prisma.studentMemory.findMany({
          where: { kind: 'assessment' },
          orderBy: { createdAt: 'desc' },
          select: { userId: true, groupId: true, content: true },
        }),
        this.prisma.messageLog.groupBy({
          by: ['userId'],
          _count: { _all: true },
          where: { handedOff: true },
        }),
        this.prisma.groupMemberProfile.findMany({
          select: { qqId: true, groupId: true, card: true, nickname: true, updatedAt: true },
        }),
        this.prisma.userProfile.findMany({ select: { qqId: true, nickname: true } }),
      ]);

    const userGroups = new Map<string, Map<string, { messages: number; lastSeen?: Date }>>();
    const totals = new Map<
      string,
      { messages: number; assessments: number; latestTotal?: number; lastSeen?: Date }
    >();
    for (const row of msgByUserGroup) {
      if (!row.groupId) continue;
      const groupMap =
        userGroups.get(row.userId) ?? new Map<string, { messages: number; lastSeen?: Date }>();
      const current = groupMap.get(row.groupId) ?? { messages: 0, lastSeen: undefined };
      current.messages += row._count._all;
      if (row._max.messageTime && (!current.lastSeen || row._max.messageTime > current.lastSeen)) {
        current.lastSeen = row._max.messageTime;
      }
      groupMap.set(row.groupId, current);
      userGroups.set(row.userId, groupMap);

      const total = totals.get(row.userId) ?? {
        messages: 0,
        assessments: 0,
        latestTotal: undefined,
        lastSeen: undefined,
      };
      total.messages += row._count._all;
      if (row._max.messageTime && (!total.lastSeen || row._max.messageTime > total.lastSeen)) {
        total.lastSeen = row._max.messageTime;
      }
      totals.set(row.userId, total);
    }
    for (const row of assessmentRows) {
      const total = totals.get(row.userId) ?? {
        messages: 0,
        assessments: 0,
        latestTotal: undefined,
        lastSeen: undefined,
      };
      total.assessments += 1;
      const parsed = safeParseAssessment(row.content);
      if (total.latestTotal === undefined && parsed.total !== undefined) {
        total.latestTotal = parsed.total;
      }
      totals.set(row.userId, total);
      if (row.groupId) {
        const groupMap =
          userGroups.get(row.userId) ?? new Map<string, { messages: number; lastSeen?: Date }>();
        const current = groupMap.get(row.groupId) ?? { messages: 0, lastSeen: undefined };
        groupMap.set(row.groupId, current);
        userGroups.set(row.userId, groupMap);
      }
    }

    const groupNameMap = new Map<string, { name: string; updatedAt: number }>();
    const overallNameMap = new Map<string, { name: string; updatedAt: number }>();
    for (const profile of groupProfiles) {
      const name = profile.card?.trim() || profile.nickname?.trim();
      if (!name) continue;
      const key = `${profile.groupId}:${profile.qqId}`;
      const updatedAt = profile.updatedAt.getTime();
      const current = groupNameMap.get(key);
      if (!current || updatedAt > current.updatedAt) {
        groupNameMap.set(key, { name, updatedAt });
      }
      const overall = overallNameMap.get(profile.qqId);
      if (!overall || updatedAt > overall.updatedAt) {
        overallNameMap.set(profile.qqId, { name, updatedAt });
      }
    }
    const userNicknameMap = new Map(
      userProfiles
        .map((profile) => [profile.qqId, profile.nickname?.trim()] as const)
        .filter((entry): entry is readonly [string, string] => Boolean(entry[1])),
    );
    const handoffMap = new Map(handoffGroups.map((group) => [group.userId, group._count._all]));

    const students: StudentSummary[] = [];
    for (const [userId, total] of totals) {
      const groupMap =
        userGroups.get(userId) ?? new Map<string, { messages: number; lastSeen?: Date }>();
      if (groupId && !groupMap.has(groupId)) continue;
      const groups: StudentGroupInfo[] = [];
      for (const [gid, info] of groupMap) {
        const key = `${gid}:${userId}`;
        groups.push({
          groupId: gid,
          name: groupNameMap.get(key)?.name,
          messageCount: info.messages,
          assessmentCount: 0,
        });
      }
      for (const row of assessmentRows) {
        if (row.userId !== userId || !row.groupId) continue;
        const group = groups.find((item) => item.groupId === row.groupId);
        if (group) group.assessmentCount += 1;
      }
      const displayName = groupId
        ? groupNameMap.get(`${groupId}:${userId}`)?.name
        : overallNameMap.get(userId)?.name;
      students.push({
        userId,
        displayName: displayName ?? userNicknameMap.get(userId),
        messageCount: total.messages,
        lastSeen: total.lastSeen?.toISOString(),
        handoffCount: handoffMap.get(userId) ?? 0,
        assessmentCount: total.assessments,
        latestAssessmentTotal: total.latestTotal,
        groups: groups.sort((left, right) => right.messageCount - left.messageCount),
      });
    }
    return students.sort((left, right) => right.messageCount - left.messageCount).slice(0, limit);
  }

  public async studentDetail(userId: string, groupId?: string): Promise<StudentDetail> {
    const whereMessages = groupId ? { userId, groupId } : { userId };
    const [
      assessmentRows,
      memoryRows,
      messages,
      handoffCount,
      groupProfiles,
      userProfile,
      userMessageGroups,
      userAssessmentGroups,
    ] = await Promise.all([
      this.prisma.studentMemory.findMany({
        where: { userId, kind: 'assessment', ...(groupId ? { groupId } : {}) },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      this.prisma.studentMemory.findMany({
        where: { userId, kind: { not: 'assessment' }, ...(groupId ? { groupId } : {}) },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      this.prisma.messageLog.findMany({
        where: whereMessages,
        orderBy: { messageTime: 'desc' },
        take: 100,
        select: {
          messageTime: true,
          sourceType: true,
          groupId: true,
          originalText: true,
          transcriptText: true,
          replyText: true,
          status: true,
        },
      }),
      this.prisma.messageLog.count({ where: { ...whereMessages, handedOff: true } }),
      this.prisma.groupMemberProfile.findMany({
        where: { qqId: userId },
        select: { groupId: true, card: true, nickname: true, updatedAt: true },
      }),
      this.prisma.userProfile.findUnique({
        where: { qqId: userId },
        select: { nickname: true },
      }),
      this.prisma.messageLog.groupBy({
        by: ['groupId'],
        _count: { _all: true },
        where: { userId, groupId: { not: null } },
      }),
      this.prisma.studentMemory.groupBy({
        by: ['groupId'],
        _count: { _all: true },
        where: { userId, kind: 'assessment', groupId: { not: null } },
      }),
    ]);

    const latestGroupProfile = groupProfiles
      .filter((profile) => profile.card?.trim() || profile.nickname?.trim())
      .sort((left, right) => right.updatedAt.getTime() - left.updatedAt.getTime())[0];
    const displayName =
      latestGroupProfile?.card?.trim() ||
      latestGroupProfile?.nickname?.trim() ||
      userProfile?.nickname?.trim() ||
      undefined;

    const overall = groupId
      ? await Promise.all([
          this.prisma.studentMemory.count({ where: { userId, kind: 'assessment' } }),
          this.prisma.messageLog.count({ where: { userId, handedOff: true } }),
        ])
      : undefined;

    const assessments = assessmentRows.map((row) => ({
      userId: row.userId,
      groupId: row.groupId ?? undefined,
      createdAt: row.createdAt.toISOString(),
      data: safeParseAssessment(row.content),
    }));

    const groupMap = new Map<string, { messages: number; assessments: number }>();
    for (const row of userMessageGroups) {
      if (!row.groupId) continue;
      const current = groupMap.get(row.groupId) ?? { messages: 0, assessments: 0 };
      current.messages = row._count._all;
      groupMap.set(row.groupId, current);
    }
    for (const row of userAssessmentGroups) {
      if (!row.groupId) continue;
      const current = groupMap.get(row.groupId) ?? { messages: 0, assessments: 0 };
      current.assessments = row._count._all;
      groupMap.set(row.groupId, current);
    }
    const groups: Array<{
      groupId: string;
      name?: string;
      messageCount: number;
      assessmentCount: number;
    }> = [];
    for (const [groupId, info] of groupMap) {
      groups.push({
        groupId,
        name: await this.groupNames.name(groupId),
        messageCount: info.messages,
        assessmentCount: info.assessments,
      });
    }
    groups.sort((left, right) => right.messageCount - left.messageCount);

    const problemCounts = new Map<string, number>();
    for (const assessment of assessments) {
      for (const item of assessment.data.improvements ?? []) {
        for (const keyword of PROBLEM_KEYWORDS) {
          if (item.includes(keyword)) {
            problemCounts.set(keyword, (problemCounts.get(keyword) ?? 0) + 1);
          }
        }
      }
    }
    const problemStats = [...problemCounts.entries()]
      .map(([keyword, count]) => ({ keyword, count }))
      .sort((left, right) => right.count - left.count)
      .slice(0, 12);

    return {
      userId,
      displayName,
      assessmentCount: assessmentRows.length,
      handoffCount,
      overall: overall ? { assessmentCount: overall[0], handoffCount: overall[1] } : undefined,
      groups,
      assessments,
      memories: memoryRows.map((row) => ({
        kind: row.kind,
        content: row.content,
        createdAt: row.createdAt.toISOString(),
      })),
      messages: messages.map((row) => ({
        messageTime: row.messageTime.toISOString(),
        sourceType: row.sourceType,
        groupId: row.groupId ?? undefined,
        text: row.originalText ?? row.transcriptText ?? '',
        reply: row.replyText ?? '',
        status: row.status,
      })),
      problemStats,
    };
  }

  public async listAssessments(limit = 50): Promise<AssessmentView[]> {
    const rows = await this.prisma.studentMemory.findMany({
      where: { kind: 'assessment' },
      orderBy: { createdAt: 'desc' },
      take: Math.min(200, Math.max(1, limit)),
    });
    return rows.map((row) => ({
      userId: row.userId,
      groupId: row.groupId ?? undefined,
      createdAt: row.createdAt.toISOString(),
      data: safeParseAssessment(row.content),
    }));
  }
}
