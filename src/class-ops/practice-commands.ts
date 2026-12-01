import type { AdminIntent } from './model.js';
import type { PracticeReport, PracticeRow } from './teaching-policy.js';

export interface PracticeContext {
  groupId: string;
  day: string;
  referenceId?: string;
  source?: 'private-final-report';
  studentNames?: string[];
  at: number;
}

const otherWork = /日精进|接龙|口号|交作业|课后总结|预约|考核提醒|名单在读/u;
const reminder = /@|艾特|催交|提醒.{0,10}(?:他们|同学|学生|未达标)/u;
const action = /刷新|重新拉取|重拉|重新同步|(?:更新|同步)(?:一下|下|一遍|一份|数据|报表)/u;
const image = /图片|图表|(?:做|出|发|导出|生成)(?:成|个|张|一张)?图|截图|表格|数据图|报表/u;
const groupSend =
  /(?:发|丢|推|贴|传|转)(?:到|在|给|进|去)?[^。！？\n]{0,16}(?:班群|群里|群内|群聊|\d{2,4}班群)|(?:班群|群里|群内|群聊)[^。！？\n]{0,10}(?:发|推|贴)/u;
const sendVerb = /(?:再)?(?:发|推|转|贴)(?:一下|一份|一张|过来|出去|下|给|到|在|图|群)/u;

export function classifyPracticeText(text: string, recent?: PracticeContext): boolean {
  if (otherWork.test(text) || reminder.test(text)) return false;
  if (
    /(?:APP|练习|练习量|有效率|录音数).{0,10}(?:数据|进度|报表|统计|达标)|^\s*(?:APP|练习数据)\s*[。？！]?$/iu.test(
      text,
    )
  )
    return true;
  if (
    /数据|达标人数/u.test(text) &&
    /刷新|更新|查|看|今天|现在|发|做|达标|班|^数据[。！？?\s]*$/u.test(text)
  )
    return true;
  return Boolean(
    recent &&
    /^(?:那|刚才|这个|这份|再|还|也|把|给我|他|她|做|出|发|导出)/u.test(text.trim()) &&
    (action.test(text) ||
      image.test(text) ||
      groupSend.test(text) ||
      /(?:他|她)(?:的|呢)|那(?:昨天|今天)呢/u.test(text)),
  );
}

export function resolvePracticeActions(text: string, intent: AdminIntent, inGroup = false) {
  const privateOnly =
    /(?:不|别|不用|不要|先别)\s*(?:往|在|发|推|转).{0,6}(?:群|班群)|只.{0,4}发(?:给)?我|私聊发/u.test(
      text,
    );
  const noRefresh =
    /(?:不用|别|不需要|不要|先别)(?:主动)?(?:刷新|同步|重拉)|只(?:看|读|查)(?:旧|现有)?快照/u.test(
      text,
    );
  const destination =
    !privateOnly &&
    (inGroup || groupSend.test(text) || (intent.appDestination === 'group' && sendVerb.test(text)))
      ? 'group'
      : 'private';
  return {
    refresh: !noRefresh && (action.test(text) || intent.appOperation === 'refresh'),
    image: destination === 'group' || image.test(text) || intent.appFormat === 'image',
    destination,
  } as const;
}

export function isGroupPracticeRequest(text: string, explicitlyAddressed: boolean): boolean {
  if (!classifyPracticeText(text)) return false;
  return (
    groupSend.test(text) ||
    (sendVerb.test(text) && (explicitlyAddressed || /APP\s*数据|我们班的.{0,5}数据/iu.test(text)))
  );
}

export function formatPracticeResult(
  classCode: string,
  report: PracticeReport,
  refreshed: boolean,
  selected?: PracticeRow[],
): string {
  const title = `${classCode}班 ${report.day} APP练习数据（${refreshed ? '已请求刷新并核对同步记录' : '网站快照'}，截至 ${report.asOf}）`;
  const note = report.note ? '\n备注：' + report.note : '';
  if (selected?.length) {
    return (
      title +
      '\n' +
      selected
        .map(
          (row) =>
            `${row.name}：${row.status === 'nodata' ? '暂无数据' : `时长 ${row.minutes ?? '—'} 分钟，录音 ${row.recordings ?? '—'} 条，有效率 ${row.validRate === null ? '—' : row.validRate + '%'}；${row.status === 'pass' ? '已达标' : '未达标'}`}`,
        )
        .join('\n') +
      note
    );
  }
  return (
    title +
    `\n已达标 ${report.counts.pass} 人，未达标 ${report.counts.fail} 人，没数据 ${report.counts.nodata} 人。` +
    (report.counts.fail
      ? '\n未达标：' +
        report.rows
          .filter((row) => row.status === 'fail')
          .map((row) => row.name)
          .join('、')
      : '') +
    (report.counts.nodata
      ? '\n没数据：' +
        report.rows
          .filter((row) => row.status === 'nodata')
          .map((row) => row.name)
          .join('、')
      : '') +
    note
  );
}
