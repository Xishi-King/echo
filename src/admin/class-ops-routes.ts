import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ClassOpsStore } from '../class-ops/store.js';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { collectionSearchSchema } from '../class-ops/collection-evidence.js';
import type { ClassGraduationService } from '../class-ops/graduation.js';
import type { ClassClosureService } from '../class-ops/class-closure.js';
import { registerClassClosureRoutes } from './class-closure-routes.js';
import { registerClassSettingsRoutes } from './class-settings-routes.js';
import { OPS_DASHBOARD_CLIENT } from './ops-dashboard-client.js';
import { createOpsWorkspacePage, WORKSPACE_CLIENT } from './ops-workspace.js';
import { UPDATES_PAGE } from './release-notes.js';

const PAGE =
  createOpsWorkspacePage(String.raw`<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Echo｜班级运营</title><style>
body{font:15px system-ui,"Microsoft YaHei",sans-serif;background:#0f172a;color:#e2e8f0;margin:0}main{max-width:1200px;margin:24px auto;padding:0 18px}a{color:#7dd3fc}h1{font-size:24px}h2{font-size:19px}p{line-height:1.7}.note{color:#94a3b8}.cards{display:flex;gap:12px;flex-wrap:wrap}.card,section{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:18px;margin:14px 0}.card b{font-size:25px;display:block}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:10px;border-bottom:1px solid #334155;vertical-align:top}button,select,a.button{display:inline-block;background:#334155;border:1px solid #64748b;border-radius:8px;padding:8px 12px;color:#e2e8f0;cursor:pointer;margin:3px}button:disabled{opacity:.5;cursor:wait}pre{white-space:pre-wrap;overflow-wrap:anywhere;font-family:inherit;font-size:14px;line-height:1.7}.scroll{overflow:auto}.error{color:#fda4af}label{display:inline-block;margin:6px}details{margin:8px 0}#taskDetail:empty{display:none}.badge{color:#67e8f9} .small{font-size:12px;color:#94a3b8}</style></head><body><main>
<style>input:not([type=checkbox]){font:inherit;background:#0f172a;color:#e2e8f0;border:1px solid #64748b;border-radius:8px;padding:8px;max-width:100%;box-sizing:border-box}button,select{max-width:100%}button{overflow-wrap:anywhere}.scroll table{min-width:650px}#tasksSection table{min-width:850px}.scroll{max-width:100%;overscroll-behavior-x:contain}section{overflow-wrap:anywhere}@media(max-width:600px){main{padding:0 12px}section{padding:14px}.cards{gap:8px}.card{padding:14px}h1{font-size:22px}}</style><p><a href="/admin">← 学生档案看板</a> · <a href="/admin/classes">班级设置</a> · <a href="/admin/password">改密码</a> · <a href="/admin/logout">退出登录</a></p><h1 id="classTitle">班级运营</h1><label for="classSelect">班级</label><select id="classSelect"></select><p class="note">日精进支持连续分段；接龙补接保留前人，明确整份更正才替换。待确认不直接算未交；非本班在读者不参与当前统计和提醒。</p>
<p id="error" class="error" role="alert"></p><div class="cards" id="cards"></div>
<section id="workSection"><h2>今天需要处理什么</h2><p class="note" id="refreshState" role="status">数据每30秒更新；正在操作时暂缓自动刷新。</p><div id="worklist"></div></section>
<section id="reviewSection"><h2>原文检索与核对</h2><label for="reviewSearch">查找学生或原文</label><input id="reviewSearch" type="search" maxlength="200" placeholder="姓名、QQ、原文或消息 ID" aria-describedby="evidenceStatus"><label for="evidenceState">处理状态</label><select id="evidenceState"><option value="all">全部归档</option><option value="unresolved">待处理 / 待核对</option><option value="review">归属待核对</option><option value="failed">识别失败</option><option value="processed">已处理</option></select><details id="evidenceAdvanced"><summary>更多条件：日期、任务与原因</summary><label for="evidenceFrom">开始日期（北京时间）</label><input id="evidenceFrom" type="date"><label for="evidenceTo">结束日期（北京时间）</label><input id="evidenceTo" type="date"><label for="evidenceTask">关联任务</label><select id="evidenceTask"><option value="">全部任务</option></select><label for="evidenceReason">待核对原因</label><input id="evidenceReason" maxlength="200"><label for="evidenceQq">学生 QQ（精确匹配）</label><input id="evidenceQq" inputmode="numeric" maxlength="80"><label for="evidenceMessage">原消息 ID（精确匹配）</label><input id="evidenceMessage" maxlength="128"></details><button id="evidenceSearchButton" type="button">检索原文</button><p class="note" id="evidenceStatus" role="status" aria-live="polite">正在读取本班归档；不会回放或补发群消息。</p><div id="review" aria-busy="false"></div><div><button type="button" id="evidencePrev" disabled>上一页</button><button type="button" id="evidenceNext" disabled>下一页</button></div></section>
<section id="staffVerification" hidden><h2>助教处理工单</h2><p>用本人已授权的 QQ 验证后，可以认领或结案本班工单，不用另记密码。</p><p class="note">还不是 Echo 的好友？请先加好友，等通过后从 QQ 好友列表打开 Echo 的私聊。不要从班级群发起临时会话，临时会话不能验证。</p><button type="button" id="startStaffVerification">用 QQ 验证</button><div id="staffVerificationCommand" hidden><label for="staffVerificationCode">复制整条指令，从好友私聊发给 Echo</label><input id="staffVerificationCode" readonly size="24"><button type="button" id="copyStaffVerification">复制</button><p class="note">验证码 5 分钟有效，只使用这个页面亲手生成的指令，不替别人转发。</p></div><p id="staffVerificationStatus" role="status"></p></section>
<section><h2>今日运营</h2><p class="note">只展示已授权班级；下次提醒是网站候选，发送前仍会复查。</p><div class="scroll"><table><thead><tr><th>班级</th><th>最近成功</th><th>待核对</th><th>下次考核提醒候选</th><th>自动教学发送</th></tr></thead><tbody id="todayClasses"></tbody></table></div><div id="todayActions"></div><div id="todayHandoffs"></div><div id="todayReceipts"></div></section>
<section id="registerOpening" hidden><h2>开班前见面日精进</h2><p class="note">先预览老师原通知、在读花名册与近期候选提交，再决定是否登记。只补统计，不补发群提醒。</p><label for="openingMessageId">本班老师原通知的 QQ 消息 ID</label><input id="openingMessageId" inputmode="text"><button type="button" id="previewOpening">预览任务</button><div id="openingPreview"></div></section>
<section id="archivePreview" hidden aria-live="polite"></section>
<dialog id="resolveHandoffDialog"><form method="dialog"><h2>结案</h2><p>确认已经处理完这条工单？</p><p><label><input type="checkbox" id="notifyHandoffStudent"> 同时让 Echo 私聊通知学生</label></p><p>仅通知核实的在读学生，不发群，不附原文。</p><button value="cancel">取消</button><button value="resolve">确认结案</button></form></dialog>
<p id="handoffActionStatus" role="status"></p>
<section id="tasksSection"><h2>统计任务</h2><label for="kind">任务类型</label><select id="kind"><option value="">全部</option><option value="daily">日精进</option><option value="reply">口号回复</option><option value="chain">接龙</option></select><label for="taskSearch">查找任务</label><input id="taskSearch" type="search" placeholder="任务名称或日期"><button id="refresh" type="button">刷新（保留选择）</button><a class="button" id="exportAll">导出全部日精进 TXT</a><button id="retry" type="button">重试可恢复消息</button><p class="note" id="coverage"></p><div class="scroll"><table><thead><tr><th>发布日期</th><th>任务</th><th>类型</th><th>已收</th><th>待确认</th><th>尚未记录</th><th>操作</th></tr></thead><tbody id="tasks"></tbody></table></div></section>
<section id="taskDetail" hidden><div id="taskHeading"></div><label for="studentSearch">查找学生</label><input id="studentSearch" type="search" placeholder="姓名或群名片"><label for="studentState">收集状态</label><select id="studentState"><option value="">本班在读（全部状态）</option><option value="received">已收</option><option value="review">待确认</option><option value="unrecorded">尚未记录</option><option value="inactive">非本班在读（历史）</option></select><div id="studentRows"></div></section><section><h2>本班名单</h2><p class="note">从迈斯通导入后由老师设置。取消在读即退出本班截图、统计、排名、接龙及提醒，其他班不受影响；历史记录保留。</p><div class="scroll"><table><thead><tr><th>学生</th><th>群名片</th><th>QQ</th><th>本班在读状态</th></tr></thead><tbody id="roster"></tbody></table></div></section>
<section id="automationSection"><h2>APP、考核与日精进提醒</h2><p id="pending"></p><p class="note" id="integrationNote">未启用的项目不会执行导出或群提醒。只处理明确授权班级。</p><details><summary>日精进自动提醒规则</summary><p>考核日精进按已发布考核排期与有效群提交核对；课程日精进以老师真实任务通知为准。仅在核实到提醒时点且有确定未交者时提醒，已交、待确认或排期无法核实者不点名催交。均按北京时间；成长后台提交情况尚未接入核对。</p></details><div id="automation"></div></section>
</main><script src="/admin/ops/app.js"></script></body></html>`);

export const CLASS_OPS_SCRIPT = String.raw`'use strict';
${OPS_DASHBOARD_CLIENT}
${WORKSPACE_CLIENT}
var scope=null,selectedTask=null;var names={daily:'日精进',reply:'口号回复',chain:'接龙'};
function node(tag,text){var n=document.createElement(tag);if(text!==undefined)n.textContent=String(text);return n;}
async function api(path,body){var r=await fetch('/admin/api/class-ops'+path,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});if(r.status===401){location.href='/admin/login';throw Error('请先登录');}var d=await r.json();if(!r.ok)throw Error(d.error||'操作未完成');return d;}
function guard(fn){return async function(){workspaceSetError('');try{await fn.apply(null,arguments);}catch(e){workspaceSetError(String(e.message||e));}};}
function askResolve(){return new Promise(function(done){
  var dialog=document.getElementById('resolveHandoffDialog'),check=document.getElementById('notifyHandoffStudent');
  if(dialog.open){done(null);return;}check.checked=false;dialog.returnValue='cancel';
  dialog.addEventListener('close',function(){done(dialog.returnValue==='resolve'?check.checked:null);},{once:true});dialog.showModal();
});}
function showArchive(pre,gid,code){
  var box=document.getElementById('archivePreview');box.hidden=false;box.replaceChildren(node('h2',code+' 结班清理预览'));
  var c=pre.counts,t=pre.teachingCounts;
  box.append(node('p','本班聊天档案：消息 '+c.messages+'、对话 '+c.turns+'、记忆 '+c.notes+'、群上下文 '+c.groupHistory+'、群资料 '+c.groupProfiles+'、转人工 '+c.handoffs+'。'));
  box.append(node('p','本班教学记录：花名册 '+t.roster+' 人、教学群原文 '+t.events+' 条、任务 '+t.tasks+' 项、来源 '+t.sources+' 条、提交 '+t.submissions+' 份、接龙 '+t.chains+' 项、手动群发记录 '+t.sends+' 条。'));
  var g=pre.graduation;if(!g){box.append(node('p','这里仅提供预览，结班归档未启用。'));return;}
  if(g.state)box.append(node('p','上次归档文件：'+g.state.fileName+'；已确认发给 '+g.state.delivered+' 位老师。'));
  if(g.done){box.append(node('p','本班已结班，Echo 已清理在线档案，不再接收本班消息。'));return;}
  if(g.state&&g.state.phase==='sending'){box.append(node('p','上次发送结果未确认。原档案保留，不会重发或清理。'));return;}
  box.append(node('p','保留并发给本班老师：日精进已确认 '+g.confirmed+' 份、待核对 '+g.review+' 份。老师：'+(g.teachers.join('、')||'未登记')+'。'));
  box.append(node('p','老师均有发送回执后，才清理本班在线档案和教学记录。不会动私聊、其他班或 QQ 原聊天。'));
  if(g.pending)box.append(node('p','还有 '+g.pending+' 条消息待处理，完成后才能归档。'));
  var link=node('a','去班级设置完成结课');link.href='/admin/classes';
  box.append(node('p','结班已改为结课四步：准备导出、下载并保存、勾选已保存、输入精确确认。'),link);
}
var verificationPoll;var verificationCode=document.getElementById('staffVerificationCode');
var verificationStatus=document.getElementById('staffVerificationStatus');
var verificationCommand=document.getElementById('staffVerificationCommand');
var verificationStart=document.getElementById('startStaffVerification');
verificationStart.addEventListener('click',guard(async function(){
  clearTimeout(verificationPoll);verificationStart.disabled=true;
  try{var challenge=await api('/staff-qq',{action:'start'});verificationCode.value=challenge.command;verificationCommand.hidden=false;
    verificationStatus.textContent='等待本人 QQ 验证…若一直没变化，请确认是从好友列表打开的 Echo 私聊。';
    async function check(){
      if(Date.now()>challenge.expiresAt){verificationStatus.textContent='验证已过期，请重新生成。';verificationCode.value='';verificationCommand.hidden=true;verificationStart.disabled=false;return;}
      try{var result=await api('/staff-qq',{action:'finish'});
        if(result.state==='verified'){location.reload();return;}
        if(result.state==='expired'){verificationStatus.textContent='验证已失效，请重新生成。';verificationCode.value='';verificationCommand.hidden=true;verificationStart.disabled=false;return;}
      }catch(e){verificationStatus.textContent='验证暂时未完成，可稍后重新试。';verificationStart.disabled=false;return;}
      verificationPoll=setTimeout(check,3000);
    }
    verificationPoll=setTimeout(check,2000);
  }catch(e){verificationStart.disabled=false;throw e;}
}));
document.getElementById('copyStaffVerification').addEventListener('click',guard(async function(){
  verificationCode.select();
  if(navigator.clipboard){await navigator.clipboard.writeText(verificationCode.value);verificationStatus.textContent='已复制，请从 QQ 好友列表打开 Echo 的私聊并发送。';}
  else verificationStatus.textContent='已选中指令，请手动复制。';
}));
function row(cells){var tr=node('tr');cells.forEach(function(c){var td=node('td');if(c instanceof Node)td.append(c);else td.textContent=String(c);tr.append(td);});return tr;}
function appendCorrection(panel,messageId){
  if(!scope.collectionWritable||!messageId)return;
  var gid=scope.groupId,pick=node('select'),operation=node('select'),button=node('button','修正收集');
  pick.dataset.draftKey='task:'+messageId;pick.dataset.correctionTask=messageId;pick.setAttribute('aria-label','原文归属任务');operation.dataset.draftKey='operation:'+messageId;operation.setAttribute('aria-label','修正方式');
  pick.append(new Option('选择原文应该归入的任务',''));
  scope.tasks.filter(function(t){return t.status==='active'&&(t.kind==='daily'||t.kind==='chain');}).forEach(function(t){pick.append(new Option(t.day+' '+t.title,t.id));});
  [['submit','日精进归入此任务'],['add','接龙补接（不覆盖）'],['remove','明确取消接龙'],['snapshot','明确更正整份接龙']].forEach(function(pair){operation.append(new Option(pair[1],pair[0]));});
  pick.addEventListener('change',function(){var task=scope.tasks.find(function(t){return t.id===pick.value;});if(task)operation.value=task.kind==='daily'?'submit':'add';});
  button.type='button';button.addEventListener('click',guard(async function(){
    if(!pick.value||!scope||scope.groupId!==gid)return;
    button.disabled=true;try{var args={groupId:gid,messageId:messageId,taskId:pick.value,operation:operation.value},preview=await api('/collection-correction',Object.assign({},args,{preview:true}));if(!scope||scope.groupId!==gid)return;if(!confirm('确认按所选任务和方式修正这条原文？保留修正记录，不发送群消息。'))return;var result=await api('/collection-correction',Object.assign({},args,{token:preview.token,issuedAt:preview.issuedAt}));pick.value='';await load();if(result.status==='partial')document.getElementById('evidenceStatus').textContent='已修正能确认的部分；仍有 '+result.unmatched.length+' 行姓名待核对，没有发群。';}finally{button.disabled=false;}
  }));panel.append(pick,operation,button);
}
document.getElementById('classSelect').addEventListener('change',guard(async function(){workspaceCloseDrawers();document.getElementById('rosterSearch').value='';document.getElementById('rosterFilter').value='';loadVersion++;detailVersion++;selectedTask=null;detailData=null;todayData=null;automationData=null;regionKeys.clear();document.getElementById('openingMessageId').value='';document.getElementById('openingPreview').replaceChildren();document.getElementById('archivePreview').hidden=true;document.getElementById('taskDetail').hidden=true;document.getElementById('handoffActionStatus').textContent='';['reviewSearch','taskSearch','studentSearch','studentState'].forEach(function(id){document.getElementById(id).value='';});['cards','tasks','roster','taskHeading','studentRows','review','automation','worklist','todayClasses','todayActions','todayHandoffs','todayReceipts'].forEach(function(id){document.getElementById(id).replaceChildren();});document.getElementById('exportAll').removeAttribute('href');document.getElementById('integrationNote').textContent='';await load();}));document.getElementById('refresh').addEventListener('click',guard(load));document.getElementById('kind').addEventListener('change',renderTaskList);document.getElementById('retry').addEventListener('click',guard(async function(){if(!scope||scope.groupId!==document.getElementById('classSelect').value)return;await api('/retry',{groupId:scope.groupId});await load();}));installWorkspace();installDashboard();guard(load)();setInterval(function(){guard(automaticRefresh)();},30000);
document.getElementById('previewOpening').addEventListener('click',guard(async function(){
  if(!scope)return;var groupId=scope.groupId,input=document.getElementById('openingMessageId'),messageId=input.value.trim(),box=document.getElementById('openingPreview');
  box.replaceChildren();if(!messageId)throw Error('请填写本班老师原通知的消息 ID。');
  var result=await api('/onboarding',{groupId:groupId,messageId:messageId,action:'preview'}),p=result.preview;
  if(!scope||scope.groupId!==groupId||input.value.trim()!==messageId)return;
  box.append(node('h3',p.classCode+'｜'+p.title),node('p','任务日期：'+p.day+'；通知作者：'+p.sourceAuthor+'；来源消息：'+p.sourceId),node('pre',p.sourceExcerpt));
  var details=node('details');details.append(node('summary','在读花名册：'+p.roster.length+' 人（点击展开）'),node('p',p.roster.join('、')||'暂无在读学生'));box.append(details);
  box.append(node('p','近期候选提交：'+p.candidateCount+' 人，尚未计入完成。以下是候选原文节选。'));
  p.examples.forEach(function(item){box.append(node('pre',item.name+'｜'+item.messageId+'\n'+item.excerpt));});
  if(p.registeredId){box.append(node('p','此通知已登记，无需重复建任务。'));return;}
  var button=node('button','确认登记此任务');button.type='button';button.addEventListener('click',guard(async function(){
    if(!scope||scope.groupId!==groupId||input.value.trim()!==messageId)return;button.disabled=true;
    try{await api('/onboarding',{groupId:groupId,messageId:messageId,action:'register',token:p.token});box.replaceChildren(node('p','已登记；符合条件的候选会继续复核，不会补发群催交。'));await load();}
    catch(e){box.replaceChildren();throw e;}
  }));box.append(button);
}));
document.getElementById('openingMessageId').addEventListener('input',function(){document.getElementById('openingPreview').replaceChildren();});
`;

function mutationAllowed(request: FastifyRequest): boolean {
  return (
    request.headers['content-type']?.startsWith('application/json') === true &&
    request.headers['sec-fetch-site'] !== 'cross-site'
  );
}
export interface ClassTeachingView {
  roster?: (day: string) => Promise<Array<{ name: string; uid?: string }>>;
  reportStale?: () => boolean;
  groupId?: string;
  status: () => unknown;
  restrictedAppointmentIssues?: () => unknown;
  /** Latest multi-day insight report and the assistant digest, read-only. */
  insights?: () => unknown;
  file: (format: 'png' | 'xlsx') => string | undefined;
}
export interface ClassHandoffView {
  list(groupId: string | null): Promise<unknown[]>;
  transition(
    groupId: string | null,
    id: string,
    action: 'claim' | 'resolve',
    actor: string,
    notifyStudent?: boolean,
  ): Promise<
    boolean | { ok: true; notification: 'sent' | 'not_eligible' | 'offline' | 'uncertain' }
  >;
}
export interface ClassMemoryView {
  preview(groupId: string): Promise<Record<string, number>>;
  clear(groupId: string): Promise<Record<string, number>>;
}
export function registerClassOpsRoutes(
  app: FastifyInstance,
  store: ClassOpsStore,
  teaching?: ClassTeachingView | Map<string, ClassTeachingView>,
  scope: (request: FastifyRequest) => readonly string[] | undefined = () => undefined,
  handoff?: ClassHandoffView,
  surfMaster = false,
  memory?: ClassMemoryView,
  handoffActor: (request: FastifyRequest) => string | undefined = () => undefined,
  qqVerificationEnabled = false,
  graduation?: ClassGraduationService,
  closure?: ClassClosureService,
  closureStaff?: (request: FastifyRequest, groupId: string) => boolean,
): void {
  const defaultGroup = (q: FastifyRequest) => {
    const ids = scope(q);
    return ids ? ids.find((id) => !store.isGraduated(id)) : store.config.groups[0]?.id;
  };
  const allowed = (q: FastifyRequest, id: string) =>
    store.allowed(id) &&
    (scope(q) === undefined || (!store.isGraduated(id) && scope(q)?.includes(id)));
  const view = (id: string) =>
    teaching instanceof Map
      ? teaching.get(id)
      : (teaching?.groupId ?? store.config.groups[0]?.id) === id
        ? teaching
        : undefined;
  const teachingStatus = (id: string) => (view(id)?.status() ?? {}) as Record<string, unknown>;
  registerClassSettingsRoutes(app, store, scope, handoffActor, view);
  registerClassClosureRoutes(app, store, closure, scope, handoffActor, closureStaff);
  app.get('/admin/api/class-ops/messages', async (q, r) => {
    const parsed = collectionSearchSchema.safeParse(q.query);
    if (!parsed.success) return r.code(400).send({ error: '请检查原文搜索条件和日期范围' });
    if (!allowed(q, parsed.data.groupId)) return r.code(403).send({ error: '未授权班级' });
    try {
      return store.searchCollection(parsed.data);
    } catch {
      return r.code(409).send({ error: '任务与所选班级不一致，请重新选择' });
    }
  });
  app.post('/admin/api/class-ops/collection-correction', async (q, r) => {
    const data = z
      .object({
        groupId: z.string(),
        messageId: z.string(),
        taskId: z.string(),
        operation: z.enum(['submit', 'snapshot', 'add', 'remove']),
        preview: z.boolean().optional(),
        issuedAt: z.number().int().optional(),
        token: z.string().max(64).optional(),
      })
      .safeParse(q.body);
    if (
      !mutationAllowed(q) ||
      !data.success ||
      !allowed(q, data.data.groupId) ||
      (scope(q) !== undefined && !handoffActor(q))
    )
      return r.code(403).send({ error: '请用可管理本班的账号修正' });
    try {
      const actor = handoffActor(q) ?? 'owner';
      const { groupId, messageId, taskId, operation } = data.data;
      const fingerprint = store.correctionFingerprint(groupId, messageId, taskId, operation);
      const issuedAt = data.data.preview ? Date.now() : data.data.issuedAt;
      if (issuedAt === undefined || issuedAt > Date.now() || Date.now() - issuedAt > 300000)
        return r.code(409).send({ error: '修正预览已过期，请重新预览' });
      const token = createHash('sha256')
        .update(
          JSON.stringify([actor, groupId, messageId, taskId, operation, issuedAt, fingerprint]),
        )
        .digest('hex');
      if (data.data.preview) return { preview: true, token, issuedAt };
      if (data.data.token !== token)
        return r.code(409).send({ error: '原文或任务已经变化，请重新预览确认' });
      const result = store.correctCollection(
        data.data.groupId,
        data.data.messageId,
        data.data.taskId,
        data.data.operation,
        actor,
      );
      if (!store.correctionApplied(groupId, messageId, taskId, operation, actor))
        throw Error('修正结果未核实，请刷新后核对');
      return { ok: true, ...result };
    } catch (error) {
      return r
        .code(409)
        .send({ error: error instanceof Error ? error.message : '原文或任务需要核对' });
    }
  });
  app.get('/admin/api/class-ops/today', async (q, r) => {
    const id = (q.query as { groupId?: string }).groupId ?? defaultGroup(q);
    const group = store.config.groups.find((g) => g.id === id);
    if (!group || !allowed(q, group.id)) return r.status(403).send({ error: '未授权班级' });
    const owner = scope(q) === undefined;
    const status = teachingStatus(group.id);
    return {
      owner,
      classCode: group.classCode,
      paused: store.automationPaused(group.id),
      enabled: status.enabled === true,
      surfMaster,
      surfOptIn: store.surfOptedIn(group.id),
      surfAvailable: !group.statisticsOnly && store.config.outboundGroupNotificationsEnabled,
      memoryAvailable: owner && Boolean(memory),
      handoffWritable: Boolean(handoff && handoffActor(q)),
      staffQqVerification: qqVerificationEnabled && !owner && !handoffActor(q),
      classes: store.config.groups
        .filter((g) => allowed(q, g.id))
        .map((g) => {
          const state = teachingStatus(g.id),
            queue = store.queueInfo(g.id);
          return {
            classCode: g.classCode,
            enabled: state.enabled === true,
            paused: store.automationPaused(g.id),
            lastSuccess: state.lastSuccess,
            nextReminder: state.nextReminder,
            waiting: queue.failed + queue.pending,
          };
        }),
      hold: status.reflectionLastHold,
      receipts: [
        ...store.ownerSendReceipts(group.id),
        ...(Array.isArray(status.recent)
          ? (status.recent as unknown[]).map((raw) => {
              const row = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
              const text = (key: string) => (typeof row[key] === 'string' ? row[key] : undefined);
              return {
                kind: text('kind'),
                state: text('state'),
                createdAt: text('createdAt'),
                outboundId: text('outboundId'),
              };
            })
          : []),
      ]
        .sort((a, b) => {
          const x = a as { updatedAt?: string; createdAt?: string };
          const y = b as { updatedAt?: string; createdAt?: string };
          return (y.updatedAt ?? y.createdAt ?? '').localeCompare(x.updatedAt ?? x.createdAt ?? '');
        })
        .slice(0, 30),
      handoffs: handoff ? await handoff.list(group.id) : [],
      privateHandoffs: owner && handoff ? await handoff.list(null) : [],
    };
  });
  app.post('/admin/api/class-ops/pause', async (q, r) => {
    const parsed = z.object({ groupId: z.string(), paused: z.boolean() }).safeParse(q.body);
    if (
      !mutationAllowed(q) ||
      scope(q) !== undefined ||
      !parsed.success ||
      !allowed(q, parsed.data.groupId)
    )
      return r.status(403).send({ error: '只允许本机负责人更改本班自动教学发送' });
    if (store.isGraduated(parsed.data.groupId))
      return r.status(409).send({ error: '本班已结班，不再恢复自动发送' });
    if (!view(parsed.data.groupId))
      return r.status(409).send({ error: '本班没有接入教学自动任务' });
    store.setAutomationPaused(parsed.data.groupId, parsed.data.paused);
    return { ok: true };
  });
  app.post('/admin/api/class-ops/surf', async (q, r) => {
    const parsed = z.object({ groupId: z.string(), enabled: z.boolean() }).safeParse(q.body);
    if (
      !mutationAllowed(q) ||
      scope(q) !== undefined ||
      !parsed.success ||
      !allowed(q, parsed.data.groupId)
    )
      return r.status(403).send({ error: '只允许本机负责人设置本班主动分享' });
    if (!store.canSendGroup(parsed.data.groupId) || (parsed.data.enabled && !surfMaster))
      return r.status(409).send({ error: '主动分享总开关关闭，或本班尚未授权群发' });
    store.setSurfOptIn(parsed.data.groupId, parsed.data.enabled);
    return { ok: true };
  });
  app.post('/admin/api/class-ops/handoff', async (q, r) => {
    const parsed = z
      .object({
        groupId: z.string(),
        id: z.string().min(1).max(80),
        action: z.enum(['claim', 'resolve']),
        queue: z.enum(['group', 'private']).default('group'),
        notifyStudent: z.boolean().optional(),
      })
      .safeParse(q.body);
    const actor = handoffActor(q);
    if (
      !mutationAllowed(q) ||
      !actor ||
      !handoff ||
      !parsed.success ||
      !allowed(q, parsed.data.groupId) ||
      (parsed.data.queue === 'private' && scope(q) !== undefined)
    )
      return r
        .status(403)
        .send({ error: '需要本机负责人或本班具名助教账号；私聊待办仅限本机负责人' });
    const { groupId, id, action, queue, notifyStudent } = parsed.data;
    if (notifyStudent && action !== 'resolve')
      return r.status(400).send({ error: '只有结案时可选通知学生' });
    const handoffGroup = queue === 'private' ? null : groupId;
    const result = notifyStudent
      ? await handoff.transition(handoffGroup, id, action, actor, true)
      : await handoff.transition(handoffGroup, id, action, actor);
    if (!result) return r.status(409).send({ error: '待办状态已变更或不属于该收件箱' });
    return result === true ? { ok: true } : result;
  });
  app.post('/admin/api/class-ops/onboarding', async (q, r) => {
    const parsed = z
      .object({
        groupId: z.string(),
        messageId: z.string().regex(/^-?\d{1,16}$/u),
        action: z.enum(['preview', 'register']),
        token: z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .optional(),
      })
      .safeParse(q.body);
    if (
      !mutationAllowed(q) ||
      scope(q) !== undefined ||
      !parsed.success ||
      !allowed(q, parsed.data.groupId)
    )
      return r.status(403).send({ error: '仅本机负责人可按本班原通知登记' });
    const { groupId, messageId, action, token } = parsed.data;
    const now = Date.now();
    const preview = store.previewOnboardingTask(groupId, messageId, now);
    if (!preview)
      return r.status(409).send({ error: '没有可核实的本班老师通知，或已存在不同的开班任务' });
    if (action === 'preview') return { preview };
    if (!token || token !== preview.token)
      return r.status(409).send({ error: '请先预览，或重新预览最新花名册与候选证据' });
    const id = store.registerOnboardingTask(groupId, messageId, now);
    if (!id)
      return r.status(409).send({ error: '没有可核实的本班老师通知，或已存在不同的开班任务' });
    return { ok: true, id };
  });
  app.post('/admin/api/class-ops/memory', async (q, r) => {
    const parsed = z
      .object({
        groupId: z.string(),
        action: z.enum(['preview', 'clear']),
        confirmation: z.string().optional(),
        scope: z.literal('chat').optional(),
      })
      .safeParse(q.body);
    if (
      !mutationAllowed(q) ||
      scope(q) !== undefined ||
      !memory ||
      !parsed.success ||
      !allowed(q, parsed.data.groupId)
    )
      return r.status(403).send({ error: '只允许本机负责人处理已授权班级的聊天归档' });
    const { groupId, action, confirmation } = parsed.data;
    if (action === 'preview')
      return {
        counts: await memory.preview(groupId),
        teachingCounts: store.teachingArchiveCounts(groupId),
        clearable: graduation ? [] : ['chat'],
        graduation: graduation?.preview(groupId),
      };
    if (graduation)
      return r.status(409).send({ error: '请通过结班归档流程先保存并发送日精进，再清理本班档案' });
    const code = store.config.groups.find((g) => g.id === groupId)!.classCode;
    const detached = store.classDetachedAt(groupId);
    if (
      parsed.data.scope !== 'chat' ||
      confirmation !== '清理 ' + code ||
      !store.automationPaused(groupId) ||
      !detached ||
      Date.now() - detached < 5 * 60000
    )
      return r
        .status(409)
        .send({ error: '需结班后让 Echo 退群、暂停自动教学发送并等待五分钟，再输入精确确认语句' });
    try {
      return { ok: true, counts: await memory.clear(groupId) };
    } catch {
      return r
        .status(409)
        .send({ error: '无法确认已退群、账号状态或清理结果；请查看审计记录，不会自动重试' });
    }
  });
  app.post('/admin/api/class-ops/graduation', async (q, r) => {
    if (closure)
      return r
        .status(410)
        .send({ error: '结课已改为预览、导出、保存确认、最终清空四步，请使用新的结课流程' });
    const parsed = z
      .object({ groupId: z.string(), confirmation: z.string().max(64) })
      .safeParse(q.body);
    if (
      !mutationAllowed(q) ||
      scope(q) !== undefined ||
      !graduation ||
      !parsed.success ||
      !allowed(q, parsed.data.groupId)
    )
      return r.status(403).send({ error: '只有本机负责人可发起结班' });
    try {
      return await graduation.run(parsed.data.groupId, parsed.data.confirmation);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const safe =
        /^(?:班级确认|本班已|本班没有|上次发|请先确认|还有消息|归档后|已保存|有本班|QQ 没有|尚未确认|无法核实|教学数据范围|数据或归档|清理教学统计)/u.test(
          message,
        )
          ? message
          : '结班未完成，请核对归档与 QQ 回执；不要重复发送。';
      return r.status(409).send({ error: safe });
    }
  });
  app.get('/admin/api/class-ops/automation', async (q, r) => {
    const groupId = (q.query as { groupId?: string }).groupId ?? defaultGroup(q);
    if (!groupId || !allowed(q, groupId)) return r.status(403).send({ error: '未授权班级' });
    return view(groupId)?.status() ?? { enabled: false };
  });
  app.get('/admin/api/class-ops/insights', async (q, r) => {
    const groupId = (q.query as { groupId?: string }).groupId ?? defaultGroup(q);
    if (!groupId || !allowed(q, groupId)) return r.status(403).send({ error: '未授权班级' });
    return r
      .header('cache-control', 'no-store')
      .send(view(groupId)?.insights?.() ?? { report: null, assistant: null, dispatches: [] });
  });
  app.get('/admin/api/class-ops/appointment-issues', async (q, r) => {
    const groupId = (q.query as { groupId?: string }).groupId ?? defaultGroup(q);
    if (scope(q) !== undefined || !groupId || !allowed(q, groupId))
      return r.code(403).send({ error: '需本机负责人的权限。' });
    return r
      .header('cache-control', 'no-store')
      .send({ items: view(groupId)?.restrictedAppointmentIssues?.() ?? [] });
  });
  app.get('/admin/api/class-ops/report', async (q, r) => {
    const format = (q.query as { format?: string }).format;
    const groupId = (q.query as { groupId?: string }).groupId ?? defaultGroup(q);
    if (!groupId || !allowed(q, groupId))
      return r.status(404).send({ error: '本班没有可下载的报表' });
    if (format !== 'png' && format !== 'xlsx') return r.status(400).send({ error: '文件类型无效' });
    if (view(groupId)?.reportStale?.())
      return r
        .status(409)
        .send({ error: '本班名单已经调整，请重新生成报表；旧图不会继续作为当前结果展示' });
    const file = view(groupId)?.file(format);
    if (!file) return r.status(404).send({ error: '尚无已发送报表' });
    return r
      .header('cache-control', 'no-store')
      .header(
        'content-disposition',
        `${format === 'png' ? 'inline' : 'attachment'}; filename="practice-report.${format}"`,
      )
      .type(
        format === 'png'
          ? 'image/png'
          : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      )
      .send(createReadStream(path.resolve(file)));
  });
  app.get('/admin/updates', async (_q, r) =>
    r.type('text/html; charset=utf-8').header('cache-control', 'no-store').send(UPDATES_PAGE),
  );
  app.get('/admin/ops', async (q, r) =>
    r
      .type('text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(scope(q) ? PAGE.replace('<a href="/admin">← 学生档案看板</a> · ', '') : PAGE),
  );
  app.get('/admin/ops/app.js', async (_q, r) =>
    r
      .type('text/javascript; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(CLASS_OPS_SCRIPT),
  );
  app.get('/admin/api/class-ops/overview', async (q, r) => {
    const groupId = (q.query as { groupId?: string }).groupId ?? defaultGroup(q);
    const group = store.config.groups.find((g) => g.id === groupId);
    if (!group || !allowed(q, group.id)) return r.status(403).send({ error: '未授权班级' });
    return {
      groupId: group.id,
      statisticsOnly: group.statisticsOnly === true,
      groups: store.config.groups
        .filter((g) => allowed(q, g.id))
        .map((g) => ({ id: g.id, name: g.name, classCode: g.classCode })),
      roster: store.students(group.id),
      tasks: store.tasks(group.id).map((t) => {
        const s = store.summary(t.id);
        return {
          ...t,
          active: s.active,
          completed: s.completed,
          reviewCount: s.review.length,
          missingCount: s.missing.length,
        };
      }),
      queue: store.queueInfo(group.id),
      review: store.reviewEvents(group.id),
      collectionWritable: scope(q) === undefined || Boolean(handoffActor(q)),
      enabledAt: store.enabledAt(group.id),
      integrations: store.config.integrations,
    };
  });
  app.get('/admin/api/class-ops/task/:id', async (q, r) => {
    const id = (q.params as { id: string }).id;
    const task = store.task(id);
    if (!task || !allowed(q, task.groupId))
      return r.status(404).send({ error: '任务不存在或未授权' });
    return store.summary(id);
  });
  app.get('/admin/api/class-ops/student', async (q, r) => {
    const args = z
      .object({ groupId: z.string().min(1), qqId: z.string().min(1) })
      .safeParse(q.query);
    if (!args.success || !allowed(q, args.data.groupId))
      return r.code(403).send({ error: '未授权班级' });
    const { groupId, qqId } = args.data;
    if (!store.config.groups.some((g) => g.id === groupId))
      return r.code(404).send({ error: '班级不存在' });
    const student = store.students(groupId).find((s) => s.qqId === qqId);
    if (!student) return r.code(404).send({ error: '本班没有这位学生' });
    const limit = 60;
    const tasks = store
      .tasks(groupId)
      .slice(0, limit)
      .map((task) => {
        const row = store.summary(task.id).rows.find((s) => s.qqId === qqId);
        return {
          id: task.id,
          title: task.title,
          day: task.day,
          completed: row?.completed ?? false,
          collectionStatus: row?.collectionStatus ?? 'unrecorded',
        };
      });
    return { groupId, student, tasks, limit };
  });
  app.get('/admin/api/class-ops/export', async (q, r) => {
    const args = z
      .object({ groupId: z.string(), taskId: z.string().optional() })
      .safeParse(q.query);
    if (!args.success || !allowed(q, args.data.groupId))
      return r.status(403).send({ error: '未授权班级' });
    if (args.data.taskId) {
      const t = store.task(args.data.taskId);
      if (!t || t.groupId !== args.data.groupId || t.kind !== 'daily')
        return r.status(404).send({ error: '日精进任务不存在' });
    }
    return r
      .header('cache-control', 'no-store')
      .header(
        'content-disposition',
        `attachment; filename="daily-progress.txt"; filename*=UTF-8''${encodeURIComponent(store.config.groups.find((g) => g.id === args.data.groupId)!.classCode + '班日精进汇总.txt')}`,
      )
      .type('text/plain; charset=utf-8')
      .send('\uFEFF' + store.exportDaily(args.data.groupId, args.data.taskId));
  });
  app.post('/admin/api/class-ops/student-status', async (q, r) => {
    const data = z
      .object({ groupId: z.string(), qqId: z.string(), active: z.boolean() })
      .safeParse(q.body);
    if (!mutationAllowed(q) || !data.success || !allowed(q, data.data.groupId))
      return r.status(403).send({ error: '请求未授权' });
    if (!store.students(data.data.groupId).some((s) => s.qqId === data.data.qqId))
      return r.status(404).send({ error: '学生不在花名册' });
    store.setActive(
      data.data.groupId,
      data.data.qqId,
      data.data.active,
      handoffActor(q) ?? 'owner',
    );
    return { ok: true };
  });
  app.post('/admin/api/class-ops/task-status', async (q, r) => {
    const data = z
      .object({ taskId: z.string(), status: z.enum(['active', 'closed']) })
      .safeParse(q.body);
    if (!mutationAllowed(q) || !data.success) return r.status(403).send({ error: '请求未授权' });
    const task = store.task(data.data.taskId);
    if (!task || !allowed(q, task.groupId)) return r.status(404).send({ error: '任务不存在' });
    store.setTaskStatus(data.data.taskId, data.data.status);
    return { ok: true };
  });
  app.post('/admin/api/class-ops/retry', async (q, r) => {
    if (!mutationAllowed(q)) return r.status(403).send({ error: '请求未授权' });
    const args = z.object({ groupId: z.string().optional() }).safeParse(q.body);
    const groupId = args.success ? (args.data.groupId ?? defaultGroup(q)) : undefined;
    if (!groupId || !allowed(q, groupId)) return r.status(403).send({ error: '未授权班级' });
    const queued = store.requeueTransientFailures(Date.now(), groupId, true);
    return {
      ok: true,
      queued,
      queue: store.queueInfo(groupId),
      message: '仅重试暂时故障，归属不明和人工确认记录保持不变；排队不代表已经完成。',
    };
  });
}
