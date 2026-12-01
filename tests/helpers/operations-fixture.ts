import fs from 'node:fs';
import path from 'node:path';
import { ClassOpsStore } from '../../src/class-ops/store.js';
import { classOpsConfigSchema } from '../../src/class-ops/config.js';
import {
  ConfirmedOperations,
  type OperationCapabilities,
} from '../../src/class-ops/confirmed-operations.js';
import { practiceReport } from '../../src/class-ops/teaching-policy.js';
import { renderPracticeReport } from '../../src/class-ops/teaching-automation.js';
import { getThresholds, thresholdsFileFor } from '../../src/class-ops/thresholds.js';
import { filterRoster } from '../../src/class-ops/visibility.js';

export const experimentRoot = path.resolve(
  process.env.ECHO_STAGE1_TEST_ROOT ?? '../02_Agent工作区/Codex/任务/自动化测试/QQ业务入口',
);
export const fixedDay = '2026-11-24';
export function makeFixture(
  options: { directory?: string; image?: boolean; overrides?: Partial<OperationCapabilities> } = {},
) {
  const resultRoot = path.join(experimentRoot, 'results');
  fs.mkdirSync(resultRoot, { recursive: true });
  const directory = options.directory ?? fs.mkdtempSync(path.join(resultRoot, 'case-'));
  if (!path.resolve(directory).startsWith(resultRoot + path.sep))
    throw Error('测试目录必须位于隔离 results 内');
  fs.mkdirSync(directory, { recursive: true });
  const config = classOpsConfigSchema.parse({
    enabled: true,
    ownerQq: '800',
    outboundGroupNotificationsEnabled: false,
    groups: ['100', '200'].map((id, i) => ({
      id,
      name: '虚构班',
      classCode: 'M1-' + (9001 + i),
      managerQq: String(900 + i),
      staff: [{ qqId: String(900 + i), name: '测试助教', role: '助教' }],
      roster: ['甲同学', '乙同学', '丙同学'].map((name, j) => ({
        name,
        qqId: String(4001 + j),
        active: true,
      })),
    })),
    integrations: {
      appPractice: { enabled: false, times: [], timezone: 'Asia/Shanghai', reason: 'synthetic' },
      assessmentReminders: { enabled: false, leadMinutes: 5, reason: 'synthetic' },
    },
  });
  const store = new ClassOpsStore(path.join(directory, 'class-ops.db'), config);
  const audit: Array<Parameters<NonNullable<OperationCapabilities['audit']>>[0]> = [];
  const counters = { renders: 0, practiceReads: 0, qqCalls: 0 };
  const capabilities: OperationCapabilities = {
    async practice(groupId, day) {
      counters.practiceReads++;
      const report = practiceReport(
        {
          ok: true,
          day,
          snap: 'final',
          students: [
            { name: '甲同学', st: 'pass', practice_min: 90, record_cnt: 300, valid_rate: 90 },
            { name: '乙同学', st: 'fail', practice_min: 20, record_cnt: 50, valid_rate: 30 },
            { name: '丙同学', st: 'pass', practice_min: 100, record_cnt: 330, valid_rate: 85 },
          ],
        },
        filterRoster(
          store.students(groupId).filter((s) => s.active),
          store.hiddenNames(groupId),
        ),
        { day, slot: '00:01', final: true, asOf: '2026-11-25 00:01:00' },
        {
          requireRosterMatch: true,
          thresholds: getThresholds(thresholdsFileFor(store.file), groupId),
        },
      );
      report.note = '隔离实验：合成APP数据，非真实班级';
      return report;
    },
    async render(groupId, report) {
      counters.renders++;
      if (!options.image) throw Error('测试渲染未启用');
      const group = config.groups.find((g) => g.id === groupId)!;
      return renderPracticeReport(
        {
          enabled: false,
          baseUrl: 'https://synthetic.invalid',
          classId: 0,
          classCode: group.classCode,
          groupId,
          ownerQq: '800',
          credentialScript: '',
          pythonPath:
            process.env.ECHO_TEST_PYTHON ??
            'python',
          artifactNode: process.execPath,
          renderer: path.resolve('scripts/teaching-report/render.py'),
          reportDirectory: path.join(directory, 'artifacts'),
          databasePath: store.file,
        },
        report,
        store.hiddenNames(groupId),
      );
    },
    audit: (event) => audit.push(event),
    ...options.overrides,
  };
  const operations = new ConfirmedOperations(store, capabilities);
  return { directory, store, config, capabilities, operations, audit, counters };
}
