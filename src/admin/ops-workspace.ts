import { ECHO_VERSION } from '../version.js';
import { WORKSPACE_THEME } from './workspace-theme.js';

const paths: Record<string, string> = {
  home: '<path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z"/><path d="M9 21v-8h6v8"/>',
  review: '<path d="M9 4H5v17h14V4h-4M9 3h6v4H9Z"/><path d="M8 12h8m-8 4h5"/>',
  tasks:
    '<rect x="3" y="4" width="18" height="17" rx="2"/><path d="M7 2v4m10-4v4M3 10h18m-14 4h4m2 0h4m-10 4h4"/>',
  students:
    '<circle cx="9" cy="8" r="3"/><path d="M3 21v-3a6 6 0 0 1 12 0v3m2-16a3 3 0 0 1 0 6m3 10v-3a6 6 0 0 0-3-5"/>',
  automation:
    '<path d="M4 16V8m5 12V4m6 13V7m5 13V4"/><circle cx="4" cy="8" r="2"/><circle cx="9" cy="14" r="2"/><circle cx="15" cy="7" r="2"/><circle cx="20" cy="15" r="2"/>',
  runtime: '<path d="M3 12h4l2 6 4-14 2 8h6"/>',
};
const icon = (key: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true">${paths[key]}</svg>`;

/** Keep the mature operations controls intact while replacing their page shell. */
export function createOpsWorkspacePage(legacy: string): string {
  const start = legacy.indexOf('<p id="error"');
  const end = legacy.indexOf('</main>');
  if (start < 0 || end < start) throw new Error('Operations content boundary is missing');
  let content = legacy.slice(start, end);
  const panels: Record<string, string> = {
    workSection: 'home',
    reviewSection: 'review',
    staffVerification: 'home',
    registerOpening: 'tasks',
    archivePreview: 'home',
    tasksSection: 'tasks',
    automationSection: 'automation',
  };
  for (const [id, panel] of Object.entries(panels)) {
    content = content.replace(
      `<section id="${id}"`,
      `<section data-panel="${panel}"${panel === 'home' ? '' : ' class="is-panel-hidden"'} id="${id}"`,
    );
  }
  content = content
    .replace(
      '<section><h2>今日运营</h2>',
      '<section data-panel="home" id="todaySection"><h2>今日运营</h2>',
    )
    .replace(
      '<section><h2>本班名单</h2>',
      '<section data-panel="students" class="is-panel-hidden" id="rosterSection"><h2>本班名单</h2><div class="roster-toolbar"><label for="rosterSearch">查找学生<input id="rosterSearch" type="search" placeholder="姓名、群名片或 QQ"></label><label for="rosterFilter">在读状态<select id="rosterFilter"><option value="">全部学生</option><option value="active">本班在读</option><option value="inactive">非本班在读</option></select></label><p class="note" id="rosterCount" role="status"></p></div>',
    )
    .replace('<h2>统计任务</h2>', '<h2>任务收集</h2>')
    .replace('<h2>待处理 / 待核对原文</h2>', '<h2>待核对原文</h2>');
  const nav = [
    ['home', '今日工作台'],
    ['review', '待核对原文'],
    ['tasks', '任务收集'],
    ['students', '学生名单'],
    ['automation', 'APP 与提醒'],
    ['runtime', '运行监测'],
  ]
    .map(
      ([id, label]) =>
        `<a href="#${id}" data-workspace-nav="${id}"${id === 'home' ? ' aria-current="page"' : ''}>${icon(id!)}<span>${label}</span>${id === 'review' ? '<span id="reviewNavCount" class="nav-count"></span>' : ''}</a>`,
    )
    .join('');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#163e42"><meta name="description" content="Echo 教学工作台：处理班级待办、核对收集、维护在读名单与查看提醒。"><title>Echo｜教学工作台</title><style>${WORKSPACE_THEME}</style></head><body class="workspace"><a href="#workspaceMain" class="skip-link">跳到工作内容</a>
<aside class="rail" id="workspaceRail" aria-label="工作台导航"><button type="button" class="mobile-close" id="closeWorkspaceMenu">关闭导航</button><a class="brand" href="/admin/ops"><span class="brand-mark" aria-hidden="true">E</span>Echo</a><p class="rail-title">教学协作</p><nav aria-label="工作内容">${nav}</nav><div class="rail-bottom"><a href="/admin/classes/new">新增班级</a><a href="/admin/classes">班级设置</a><a href="/admin/updates">更新公告 <span class="release-version">v${ECHO_VERSION}</span></a><a href="/admin/password">修改个人密码</a><a href="/admin/logout">退出登录</a><span class="release-version">Echo v${ECHO_VERSION}</span></div></aside>
<button type="button" class="sheet-backdrop" id="workspaceBackdrop" aria-label="关闭导航" tabindex="-1" hidden></button><div class="shell"><header class="topbar"><div class="topbar-title"><button type="button" class="menu-toggle" id="workspaceMenu" aria-controls="workspaceRail" aria-expanded="false">导航</button><span id="workspaceLocation">今日工作台</span></div><div class="topbar-right"><span id="workspaceDate"></span><button type="button" id="workspaceRefresh">刷新数据</button></div></header>
<main id="workspaceMain" tabindex="-1"><div class="page-heading"><div><h1 id="classTitle">教学工作台</h1><p id="workspaceDescription">先处理待办，再看班级进展。</p></div><div class="class-picker"><label for="classSelect">当前班级</label><select id="classSelect" aria-label="切换当前班级"></select></div></div>
${content}
<section data-panel="runtime" class="is-panel-hidden" id="runtimeSection"><h2>运行监测</h2><p class="note" id="runtimeSummary" role="status">正在读取运行状态…</p><div id="runtimeServices"></div><h3>最近 24 小时消息</h3><p class="note" id="runtimeMessages"></p><h3>自动恢复</h3><p class="note" id="runtimeRecovered"></p><h3>仍需要人工</h3><div id="runtimeHuman"></div></section>
<section data-panel="home" id="workspaceQuickLinks"><h2>常用操作</h2><div class="welcome-links"><a href="#tasks" class="button">查看任务收集</a><a href="#students" class="button">维护本班名单</a><a href="/admin/classes/new" class="button primary">新增班级</a><a href="/admin/classes" class="button">修改达标要求</a></div><p class="context-help">只调整当前班级的在读状态，其他班级不受影响。发群及关键变更仍会先预览、再确认。</p><a href="/admin">← 学生档案看板</a> · </section>
<noscript><p class="error">请启用浏览器 JavaScript 后使用看板；未执行任何操作。</p></noscript></main></div>
<dialog id="taskDrawer" class="drawer" aria-labelledby="taskDrawerLabel"><div class="drawer-top"><p id="taskDrawerLabel">任务收集明细</p><button type="button" class="drawer-close" data-close-drawer="taskDrawer">关闭明细</button></div><div class="drawer-content" id="taskDrawerContent"><p id="taskDrawerError" class="error" role="alert" data-workspace-error></p></div></dialog>
<dialog id="studentDrawer" class="drawer" aria-labelledby="studentPreviewTitle"><div class="drawer-top"><p>本班学生详情</p><button type="button" class="drawer-close" data-close-drawer="studentDrawer">关闭详情</button></div><div class="drawer-content" id="studentPreview"><h2 id="studentPreviewTitle">学生详情</h2><div id="studentPreviewBody"></div></div></dialog>
<script src="/admin/ops/app.js"></script></body></html>`;
}

export const WORKSPACE_CLIENT = String.raw`
var workspaceViews={home:['今日工作台','先处理待办，再看班级进展。'],review:['待核对原文','对照学生原文修正归属，修正不补发群消息。'],tasks:['任务收集','查看日精进、接龙与口号回复的收集进展。'],students:['学生名单','本班在读状态决定截图、统计与提醒的参与范围。'],automation:['APP 与提醒','查看最近的报表、提醒安排与发送结果。'],runtime:['运行监测','看核心服务是否正常、哪些异常已自动恢复、哪些仍需人工。']},studentPreviewVersion=0;
function workspaceSetError(message){document.getElementById('error').textContent='';document.querySelectorAll('[data-workspace-error]').forEach(function(e){e.textContent='';});var dialog=document.querySelector('dialog[open]'),target=dialog&&dialog.querySelector('[data-workspace-error]');(target||document.getElementById('error')).textContent=message;}
function workspaceGo(view,focus){
  if(!workspaceViews[view])view='home';
  document.querySelectorAll('[data-panel]').forEach(function(e){e.classList.toggle('is-panel-hidden',e.dataset.panel!==view);});
  document.querySelectorAll('[data-workspace-nav]').forEach(function(e){if(e.dataset.workspaceNav===view)e.setAttribute('aria-current','page');else e.removeAttribute('aria-current');});
  document.getElementById('workspaceLocation').textContent=workspaceViews[view][0];document.getElementById('workspaceDescription').textContent=workspaceViews[view][1];
  workspaceMenu(false);if(focus){document.getElementById('workspaceMain').focus({preventScroll:true});window.scrollTo({top:0});}
}
function workspaceReveal(id){
  var e=document.getElementById(id);if(!e)return;if(!e.closest('dialog'))workspaceCloseDrawers();var panel=e.closest('[data-panel]');if(panel){var view=panel.dataset.panel;if(location.hash!=='#'+view)history.pushState(null,'','#'+view);workspaceGo(view,false);}
  var dialog=e.closest('dialog');if(dialog&&!dialog.open)dialog.showModal();
  if(!matchMedia('(prefers-reduced-motion: reduce)').matches)e.scrollIntoView({behavior:'smooth',block:'start'});else e.scrollIntoView({block:'start'});
}
function workspaceMenu(open){
  document.body.classList.toggle('nav-open',open);document.getElementById('workspaceMenu').setAttribute('aria-expanded',String(open));document.getElementById('workspaceBackdrop').hidden=!open;
  if(matchMedia('(max-width:760px)').matches){document.getElementById('workspaceRail').inert=!open;document.querySelector('.shell').inert=open;}
}
function workspaceCloseDrawers(){studentPreviewVersion++;['taskDrawer','studentDrawer'].forEach(function(id){var d=document.getElementById(id);if(d.open)d.close();});}
function openTaskDrawer(){var d=document.getElementById('taskDrawer');if(!d.open)d.showModal();}
function renderRoster(){
  if(!scope)return;var gid=scope.groupId,search=document.getElementById('rosterSearch').value.trim().toLowerCase(),filter=document.getElementById('rosterFilter').value;
  var list=scope.roster.filter(function(s){return (!filter||(filter==='active'?!!s.active:!s.active))&&(!search||(s.name+' '+s.displayName+' '+s.qqId).toLowerCase().includes(search));});
  document.getElementById('rosterCount').textContent='显示 '+list.length+' / '+scope.roster.length+' 人';
  updateRegion('roster',[gid,list],function(box){box.replaceChildren();list.forEach(function(s){
    var name=node('button',s.name);name.type='button';name.className='roster-name';name.addEventListener('click',guard(function(){return showStudent(s.qqId);}));
    var label=node('label'),cb=node('input');cb.type='checkbox';cb.checked=!!s.active;label.append(cb,document.createTextNode(s.active?' 本班在读':' 非本班在读'));
    cb.addEventListener('change',guard(async function(){var active=cb.checked;if(!scope||scope.groupId!==gid)return;if(!confirm('确认将 '+s.name+' 设为'+(active?'本班在读？':'非本班在读？本班截图、统计和提醒将排除他，其他班不受影响。'))){cb.checked=!active;return;}cb.disabled=true;try{await api('/student-status',{groupId:gid,qqId:s.qqId,active:active});regionKeys.delete('roster');await load();}catch(e){cb.checked=!active;throw e;}finally{cb.disabled=false;}}));
    box.append(row([name,s.displayName||'—',String(s.qqId).startsWith('site:')?'待核对':s.qqId,label]));
  });if(!list.length)box.append(row(['没有符合筛选的学生','—','—','请调整姓名或状态筛选']));});
}
async function showStudent(qqId){
  if(!scope)return;var gid=scope.groupId,version=++studentPreviewVersion,student=scope.roster.find(function(s){return s.qqId===qqId;});if(!student)return;
  var dialog=document.getElementById('studentDrawer'),body=document.getElementById('studentPreviewBody');document.getElementById('studentPreviewTitle').textContent=student.name;body.replaceChildren(node('p','正在读取本班记录…'));if(!dialog.open)dialog.showModal();body.setAttribute('aria-busy','true');
  try{var d=await api('/student?groupId='+encodeURIComponent(gid)+'&qqId='+encodeURIComponent(qqId));if(version!==studentPreviewVersion||!scope||scope.groupId!==gid||!dialog.open)return;
    body.replaceChildren();var state=node('span',d.student.active?'本班在读':'非本班在读');state.className='state-pill'+(d.student.active?'':' inactive');body.append(state,node('p','群名片：'+(d.student.displayName||'暂无')));
    if(!d.student.active)body.append(node('p','已退出本班当前截图、统计与提醒。下面仅保留历史收集记录；其他班不受影响。'));
    body.append(node('h3','最近任务记录'),node('p','展示最近 '+d.limit+' 项任务；尚未记录不等于欠交。'));
    d.tasks.forEach(function(t){var line=node('div');line.className='drawer-task';var text=node('div');text.append(node('strong',t.title),node('p',t.day+' · '+(t.completed?'已收':t.collectionStatus==='review'?'待确认':d.student.active?'尚未记录':'历史未记录')));var go=node('button','查看任务原文');go.type='button';go.addEventListener('click',guard(async function(){dialog.close();await detail(t.id);}));line.append(text,go);body.append(line);});if(!d.tasks.length)body.append(node('p','还没有可展示的任务；学生状态仍已正常读取。'));
  }catch(e){if(version===studentPreviewVersion&&dialog.open){body.replaceChildren(node('p','读取未完成：'+String(e.message||e)));var retry=node('button','重新读取');retry.type='button';retry.addEventListener('click',guard(function(){return showStudent(qqId);}));body.append(retry);}}finally{if(version===studentPreviewVersion)body.removeAttribute('aria-busy');}
}
async function loadRuntime(){
  var summary=document.getElementById('runtimeSummary');if(!summary)return;
  summary.textContent='正在读取运行状态…';
  try{
    var r=await fetch('/admin/api/runtime/overview',{credentials:'same-origin'});
    if(!r.ok)throw new Error('HTTP '+r.status);
    var d=await r.json(),labels={ok:'正常',degraded:'需注意',down:'异常',unknown:'未知'};
    summary.textContent='检查时间 '+new Date(d.checkedAt).toLocaleString('zh-CN')+' · 已运行 '+Math.round(d.process.uptimeSeconds/60)+' 分钟 · 内存 '+d.process.rssMb+' MB';
    var svc=document.getElementById('runtimeServices');svc.replaceChildren();
    d.services.forEach(function(s){var p=document.createElement('p');p.textContent=s.label+'：'+(labels[s.state]||s.state)+' · '+s.detail;svc.append(p);});
    document.getElementById('runtimeMessages').textContent='处理中 '+d.messages.processing+' · 已完成 '+d.messages.completed+' · 转人工 '+d.messages.handoff+' · 失败 '+d.messages.failed+' · 被拦 '+d.messages.blocked;
    document.getElementById('runtimeRecovered').textContent=(d.recovered.lastRunAt?'最近一次 '+new Date(d.recovered.lastRunAt).toLocaleString('zh-CN')+' · ':'')+'已运行 '+d.recovered.runs+' 轮（最近 '+d.recovered.windowHours+' 小时）· 补记已送达 '+d.recovered.repaired+' 条 · 发送结果未知 '+d.recovered.deliveryUnknown+' 条 · 未送达 '+d.recovered.undelivered+' 条 · 清理去重记录 '+d.recovered.dedupRows+' 条'+(d.recovered.journalWriteFailures?' · 有 '+d.recovered.journalWriteFailures+' 笔投递记录没写进台账':'')+(d.recovered.journalDegraded?' · 投递台账当前不可用：'+(d.recovered.journalError||'未记录错误'):'')+(d.recovered.lastError?' · 最近错误：'+d.recovered.lastError:'');
    var human=document.getElementById('runtimeHuman');human.replaceChildren();
    if(!d.needsHuman.length)human.append(node('p','目前没有需要人工处理的消息。'));
    d.needsHuman.forEach(function(f){var p=document.createElement('p');p.textContent=new Date(f.at).toLocaleString('zh-CN')+' · '+(f.groupId||'私聊')+' · '+(f.errorType||'未分类')+' · '+(f.errorMessage||'');human.append(p);});
  }catch(e){summary.textContent='读取失败：'+String(e.message||e);}
}
function updateWorkspace(){if(!scope)return;document.getElementById('reviewNavCount').textContent=scope.queue.pending+scope.queue.failed||'';renderRoster();}
function installWorkspace(){
  document.getElementById('taskDrawerContent').append(document.getElementById('taskDetail'));
  var today=document.getElementById('todaySection'),arrangements=node('details'),arrangementTitle=node('summary','班级提醒安排与发送设置');arrangements.append(arrangementTitle,today.querySelector('.scroll'),document.getElementById('todayActions'));today.append(arrangements);
  var receipts=node('details');receipts.append(node('summary','最近发送记录'),document.getElementById('todayReceipts'));today.append(receipts);
  document.querySelectorAll('[data-close-drawer]').forEach(function(e){e.addEventListener('click',function(){document.getElementById(e.dataset.closeDrawer).close();});});
  document.getElementById('studentDrawer').addEventListener('close',function(){studentPreviewVersion++;});
  document.getElementById('workspaceMenu').addEventListener('click',function(){workspaceMenu(true);document.getElementById('closeWorkspaceMenu').focus();});
  function closeMenu(){workspaceMenu(false);document.getElementById('workspaceMenu').focus();}
  document.getElementById('closeWorkspaceMenu').addEventListener('click',closeMenu);document.getElementById('workspaceBackdrop').addEventListener('click',closeMenu);
  document.addEventListener('keydown',function(e){if(e.key==='Escape'&&document.body.classList.contains('nav-open'))closeMenu();if(e.key==='Tab'&&document.body.classList.contains('nav-open')&&matchMedia('(max-width:760px)').matches){var items=Array.from(document.querySelectorAll('#workspaceRail a,#workspaceRail button')).filter(function(e){return e.getClientRects().length;});if(e.shiftKey&&document.activeElement===items[0]){e.preventDefault();items.at(-1).focus();}else if(!e.shiftKey&&document.activeElement===items.at(-1)){e.preventDefault();items[0].focus();}}});
  matchMedia('(max-width:760px)').addEventListener('change',function(){document.getElementById('workspaceRail').inert=false;document.querySelector('.shell').inert=false;workspaceMenu(false);});
  document.getElementById('workspaceRefresh').addEventListener('click',guard(async function(){var b=document.getElementById('workspaceRefresh');b.disabled=true;b.textContent='正在刷新…';try{await load();}finally{b.disabled=false;b.textContent='刷新数据';}}));
  ['rosterSearch','rosterFilter'].forEach(function(id){document.getElementById(id).addEventListener(id==='rosterSearch'?'input':'change',renderRoster);});
  window.addEventListener('hashchange',function(){workspaceGo(location.hash.slice(1),true);if(location.hash==='#runtime')guard(loadRuntime)();});workspaceGo(location.hash.slice(1),false);
  if(location.hash==='#runtime')guard(loadRuntime)();
  document.getElementById('workspaceDate').textContent=new Date().toLocaleDateString('zh-CN',{month:'long',day:'numeric',weekday:'long'});
}
`;
