import type { ClosureLeaveState, ClosureState } from '../class-ops/class-closure.js';

/**
 * 结课界面的固定说法。状态名来自 DS 的结课后端，界面只做翻译：
 * 说法集中在这里，测试才能证明「只有 confirmed 才敢写已退群」。
 */
export const CLOSURE_STATE_LABELS: Record<ClosureState, string> = {
  preparing: '正在整理导出包',
  export_ready: '导出包已就绪',
  closing: '正在清空本班数据',
  partial: '部分完成，需要核对',
  completed: '已完成结课',
  cancelled: '已取消',
  expired: '已过期',
};

export const CLOSURE_LEAVE_LABELS: Record<ClosureLeaveState, string> = {
  not_started: '未执行退群',
  confirmed: '已退群',
  uncertain: '退群结果未知，请到 QQ 确认机器人是否还在群里',
  failed: '退群失败，请到 QQ 里手动退出',
};

/** 进度键来自后端 progress，界面只给教学语言，不暴露阶段代码。 */
export const CLOSURE_PROGRESS_LABELS: Record<string, string> = {
  external: '外部资料（班级记忆、教学归档、报表、配置名单、交接审计）',
  database: '在线业务数据',
  leave: '退出本班 QQ 群',
};
