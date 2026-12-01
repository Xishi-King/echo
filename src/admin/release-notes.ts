import { ECHO_VERSION } from '../version.js';
import { WORKSPACE_THEME } from './workspace-theme.js';

export const RELEASE_ANNOUNCEMENT = `Echo v1.0.1 更新公告｜已有班级，一键接通名单

迈斯通后台晚建班，也能在原班级设置中补齐接入，无需重复开班。

新增“查找本班迈斯通班级”：查找对应班级、预览名单与QQ匹配情况，确认后同步名单。QQ待核对不阻挡其他学生接入；老师原有在读／非在读选择保留，同一人在其他班的状态不受影响。后续可使用“导入／刷新迈斯通名单”继续同步。

原有看板网址、个人账号与密码保持不变。

Echo 项目组
2026年11月23日

—— 历史更新 ——
Echo v1.0.0 更新公告｜教学工作台焕新

本次更新围绕助教与老师的日常班级工作，重新整理了后台看板。原有网址、个人账号及密码保持不变。

一、工作入口更清晰
新增今日工作台、待核对原文、任务收集、学生名单、APP 与提醒五个工作分区。切换班级后，各分区展示对应班级的数据。

二、任务核对更顺手
任务明细可在侧边打开，查看学生收集状态和老师原通知后，可直接返回继续处理。待确认与尚未记录仍分别展示，避免把未核实的记录直接算作欠交。

三、学生名单更好找
支持按姓名、群名片或 QQ 搜索，并按本班在读状态筛选。点击学生姓名可查看本班最近任务记录。非本班在读仅影响当前班级，其他班级不受影响。

四、电脑与手机均可使用
电脑端使用固定导航与更清晰的数据表格；手机端可打开导航切换工作分区，明细自动适应手机屏幕。

五、常用设置更易找到
新增班级、班级设置和达标要求入口集中展示。修改名单、核对收集、查看报表等原有功能继续保留。

六、更新内容可随时查看
看板内新增版本号与更新公告入口，后续更新将持续公布版本及使用变化。

使用方式：打开原有看板网址，使用个人账号登录即可。若页面仍显示旧样式，刷新一次页面。
`;

export const UPDATES_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Echo｜更新公告</title><style>${WORKSPACE_THEME}</style></head><body><main class="release-note"><div class="page-brand"><span class="brand-mark" aria-hidden="true">E</span><b>Echo</b><span class="release-version">v${ECHO_VERSION}</span></div><a href="/admin/ops">返回教学工作台</a><h1>已有班级，一键接通名单</h1><p class="note">Echo v${ECHO_VERSION} · 2026 年 11 月 23 日</p><h2>后台晚建班，也能继续接入</h2><p>进入班级设置，点击“查找本班迈斯通班级”，预览班级、名单与 QQ 匹配情况后，确认接入并同步名单。无需重复新增班级。</p><h2>同步名单，保留老师的选择</h2><p>原有本班在读／非在读选择保留，同一人在其他班的状态不受影响。QQ 待核对不阻挡其他学生接入，待核对名单会明确列出。</p><h2>日常维护无需改代码</h2><p>接入后使用“导入／刷新迈斯通名单”继续同步。原有网址、个人账号与密码保持不变。</p><details><summary>v1.0.0 · 教学工作台焕新</summary><p>今日工作台、待核对原文、任务收集、学生名单、APP 与提醒分区展示；支持电脑与手机访问、侧边核对任务和学生详情。</p></details><p>Echo 项目组 · 2026 年 11 月 23 日</p></main></body></html>`;
