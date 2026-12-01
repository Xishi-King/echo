// Browser-only helpers are kept together so the served client can be exercised offline.
export const OPS_DASHBOARD_CLIENT = String.raw`
var regionKeys=new Map(),detailData=null,todayData=null,automationData=null,automaticBusy=false,loadVersion=0,detailVersion=0;
var evidenceData=null,evidenceVersion=0,evidenceTimer=null,evidenceOffset=0;
function evidenceParams(offset){
  var p=new URLSearchParams({groupId:scope.groupId,state:document.getElementById('evidenceState').value,offset:String(offset||0),limit:'25'});
  [['query','reviewSearch'],['from','evidenceFrom'],['to','evidenceTo'],['taskId','evidenceTask'],['reason','evidenceReason'],['qqId','evidenceQq'],['messageId','evidenceMessage']].forEach(function(pair){var v=document.getElementById(pair[1]).value.trim();if(v)p.set(pair[0],v);});return p;
}
async function searchEvidence(offset){
  if(!scope)return false;var gid=scope.groupId,version=++evidenceVersion,params=evidenceParams(offset),box=document.getElementById('review'),status=document.getElementById('evidenceStatus');
  box.setAttribute('aria-busy','true');status.textContent='正在检索本班已归档原文…';document.getElementById('evidencePrev').disabled=true;document.getElementById('evidenceNext').disabled=true;
  try{var result=await api('/messages?'+params.toString());if(version!==evidenceVersion||!scope||scope.groupId!==gid||document.getElementById('classSelect').value!==gid)return false;
    if(result.offset>0&&result.offset>=result.total)return searchEvidence(result.total?Math.floor((result.total-1)/25)*25:0);
    evidenceData=result;evidenceOffset=result.offset;renderReview();status.textContent='本班归档匹配 '+result.total+' 条；'+(result.total?'当前 '+(result.offset+1)+'–'+(result.offset+result.items.length)+' 条。':'没有符合条件的原文，可调整日期或状态。')+' 只检索已归档消息，不代表全部QQ群历史；未修改统计、未发群。';document.getElementById('evidencePrev').disabled=result.offset===0;document.getElementById('evidenceNext').disabled=!result.hasMore;return true;
  }catch(e){if(version===evidenceVersion&&scope&&scope.groupId===gid){evidenceData=null;regionKeys.delete('review');box.replaceChildren(node('p','本次检索没有完成；没有把旧结果当作最新结果。'));var retry=node('button','重新检索');retry.type='button';retry.addEventListener('click',guard(function(){return searchEvidence(offset);}));box.append(retry);status.textContent='检索未完成：'+String(e.message||e)+'。筛选条件已保留。';}return false;
  }finally{if(version===evidenceVersion)box.setAttribute('aria-busy','false');}
}
function scheduleEvidenceSearch(){evidenceVersion++;clearTimeout(evidenceTimer);evidenceTimer=setTimeout(function(){guard(function(){return searchEvidence(0);})();},300);}
function resetEvidence(){evidenceVersion++;clearTimeout(evidenceTimer);evidenceData=null;evidenceOffset=0;['evidenceFrom','evidenceTo','evidenceTask','evidenceReason','evidenceQq','evidenceMessage'].forEach(function(id){document.getElementById(id).value='';});document.getElementById('evidenceState').value='all';document.getElementById('review').setAttribute('aria-busy','false');document.getElementById('evidenceStatus').textContent='正在读取所选班级归档…';}
function showStudentEvidence(student,task){
  workspaceCloseDrawers();
  document.getElementById('evidenceAdvanced').open=true;
  document.getElementById('reviewSearch').value='';document.getElementById('evidenceQq').value=student.qqId;document.getElementById('evidenceState').value='all';document.getElementById('evidenceTask').value='';document.getElementById('evidenceMessage').value='';document.getElementById('evidenceReason').value='';var day=Date.parse(task.day+'T00:00:00+08:00');document.getElementById('evidenceFrom').value=new Date(day-86400000+28800000).toISOString().slice(0,10);document.getElementById('evidenceTo').value=new Date(day+86400000+28800000).toISOString().slice(0,10);workspaceReveal('reviewSection');return searchEvidence(0);
}
function updateRegion(id,data,render){
  var key=JSON.stringify(data),box=document.getElementById(id);
  if(regionKeys.get(id)===key)return false;
  var opened=Array.from(box.querySelectorAll('details[data-ui-key][open]')).map(function(e){return e.dataset.uiKey;});
  var values=new Map();box.querySelectorAll('[data-draft-key]').forEach(function(e){values.set(e.dataset.draftKey,e.value);});
  var focused=box.contains(document.activeElement)?document.activeElement:null,focusKey=focused&&focused.dataset.draftKey;
  render(box);regionKeys.set(id,key);
  box.querySelectorAll('details[data-ui-key]').forEach(function(e){e.open=opened.includes(e.dataset.uiKey);});
  box.querySelectorAll('[data-draft-key]').forEach(function(e){if(values.has(e.dataset.draftKey)&&Array.from(e.options||[]).some(function(o){return o.value===values.get(e.dataset.draftKey);}))e.value=values.get(e.dataset.draftKey);if(focusKey===e.dataset.draftKey)e.focus({preventScroll:true});});
  return true;
}
function hasDashboardDraft(){return Array.from(document.querySelectorAll('[data-correction-task]')).some(function(e){return !!e.value;})||!!document.getElementById('openingMessageId').value.trim()||!!document.querySelector('dialog[open]');}
async function automaticRefresh(){
  if(document.hidden||automaticBusy)return;
  var active=document.activeElement;
  if(hasDashboardDraft()||(active&&/^(INPUT|SELECT|TEXTAREA)$/.test(active.tagName))){document.getElementById('refreshState').textContent='正在操作，自动刷新暂缓；手动刷新会保留已选内容。';return;}
  automaticBusy=true;try{await load();document.getElementById('refreshState').textContent='最近刷新：'+new Date().toLocaleTimeString('zh-CN');}finally{automaticBusy=false;}
}
function counts(task){return {received:task.completed||0,review:task.reviewCount||0,missing:task.missingCount===undefined?Math.max(0,task.active-task.completed-(task.reviewCount||0)):task.missingCount};}
function renderTaskList(){
  if(!scope)return;
  var kind=document.getElementById('kind').value,search=document.getElementById('taskSearch').value.trim().toLowerCase();
  var tasks=scope.tasks.filter(function(t){return (!kind||t.kind===kind)&&(!search||(t.title+' '+t.day).toLowerCase().includes(search));});
  updateRegion('tasks',[scope.groupId,tasks],function(body){
    body.replaceChildren();tasks.forEach(function(t){
      var actions=node('div'),view=node('button','查看收集明细');view.type='button';view.addEventListener('click',guard(function(){return detail(t.id);}));actions.append(view);
      if(t.kind==='daily'){var a=node('a','导出TXT');a.className='button';a.href='/admin/api/class-ops/export?groupId='+encodeURIComponent(scope.groupId)+'&taskId='+encodeURIComponent(t.id);actions.append(a);}
      var close=node('button',t.status==='active'?'关闭任务':'重新开放');close.type='button';close.addEventListener('click',guard(async function(){var gid=scope.groupId;if(!confirm('确认更改 '+t.title+' 的状态？'))return;if(scope.groupId!==gid)return;await api('/task-status',{taskId:t.id,status:t.status==='active'?'closed':'active'});await load();}));actions.append(close);
      var c=counts(t);body.append(row([t.day,t.title+(t.status==='closed'?'（已关闭）':''),names[t.kind],c.received+' 人',c.review+' 人',c.missing+' 人',actions]));
    });if(!body.children.length)body.append(row(['—','暂无符合筛选的任务','—','—','—','—','—']));
  });
}
function renderReview(){
  if(!scope)return;
  var items=evidenceData&&evidenceData.groupId===scope.groupId?evidenceData.items:[];
  updateRegion('review',[scope.groupId,items,scope.tasks,scope.collectionWritable],function(box){
    box.replaceChildren();items.forEach(function(e){var d=node('details');d.dataset.uiKey='review:'+e.messageId;d.append(node('summary',(e.name||'通知/群消息')+'｜'+new Date(e.sentAt).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})+'｜'+(e.state==='review'?'待归类':e.state==='failed'?'识别失败':e.state==='processed'?'已处理':'待处理')));d.append(node('p','消息 ID：'+e.messageId+'｜QQ：'+e.userId));if(e.tasks&&e.tasks.length)d.append(node('p','关联任务：'+e.tasks.map(function(t){return t.day+' '+t.title;}).join('；')));if(e.manuallyCorrected)d.append(node('p','已有人工修正，自动复核不会覆盖。'));if(e.error||e.decisionReason)d.append(node('p','依据 / 原因：'+(e.error||e.decisionReason)));d.append(node('pre',e.text));if(e.name)appendCorrection(d,e.messageId);box.append(d);});if(!items.length)box.append(node('p','没有符合当前条件的归档原文。'));
  });
}
function renderStudentRows(){
  if(!detailData||!scope||detailData.task.groupId!==scope.groupId)return;
  var d=detailData,search=document.getElementById('studentSearch').value.trim().toLowerCase(),filter=document.getElementById('studentState').value;
  var rows=d.rows.filter(function(s){var state=!s.active?'inactive':s.completed?'received':s.collectionStatus==='review'?'review':'unrecorded';return (!filter?!!s.active:filter===state)&&(!search||(s.name+' '+(s.displayName||'')).toLowerCase().includes(search));});
  updateRegion('studentRows',[scope.groupId,d.task.id,rows,scope.tasks,scope.collectionWritable],function(box){
    box.replaceChildren();rows.forEach(function(s){var e=node('details');e.dataset.uiKey='student:'+s.qqId;e.append(node('summary',s.name+'｜'+(!s.active?'非本班在读':s.completed?'已收':s.collectionStatus==='review'?'待确认':'尚未记录')));e.append(node('p',s.submittedAt?'最后提交：'+new Date(s.submittedAt).toLocaleString():'暂无已确认的有效提交'),node('pre',s.content||'—'));if(s.sourceId){e.append(node('p','原消息：'+s.sourceId+(s.collectionReason?'｜收集依据：'+s.collectionReason:'')));appendCorrection(e,s.sourceId);}var go=node('button','查看此学生任务附近的原文');go.type='button';go.addEventListener('click',guard(function(){return showStudentEvidence(s,d.task);}));e.append(go);box.append(e);});if(!rows.length)box.append(node('p','没有符合筛选的学生。'));
  });
}
function renderWorklist(){
  if(!scope)return;
  var data=todayData&&todayData.groupId===scope.groupId?todayData.value:null,state=automationData&&automationData.groupId===scope.groupId?automationData.value:null;
  var tasks=scope.tasks.filter(function(t){return t.status==='active';}),waiting=scope.queue.pending+scope.queue.failed;
  updateRegion('worklist',[scope.groupId,waiting,tasks.map(function(t){return [t.id,t.title,t.reviewCount,t.missingCount];}),data,state],function(box){
    box.replaceChildren();var review=node('button',waiting?'待核对原文 '+waiting+' 条':'没有待核对原文');review.type='button';review.className=waiting?'needs-attention':'work-complete';review.addEventListener('click',function(){workspaceReveal('reviewSection');});box.append(review);
    var jobs=data?data.handoffs.concat(data.privateHandoffs||[]):[],handoffs=node('button','人工待办 '+jobs.length+' 条');handoffs.type='button';handoffs.addEventListener('click',function(){workspaceReveal('todayHandoffs');});box.append(handoffs);
    var current=data&&data.classes.find(function(c){return c.classCode===data.classCode;}),reminder=current&&current.nextReminder;
    var reminderLine=node('p',current&&current.paused?'自动教学发送已暂停。':reminder&&reminder.at?'下次考核提醒候选：'+new Date(reminder.at).toLocaleString('zh-CN')+'（发送前复查）':'暂无已核实的下次考核提醒候选。');reminderLine.className='work-reminder';box.append(reminderLine);
    if(state&&state.lastError){var recovered=Date.parse(state.lastSuccess)>Date.parse(state.lastError.at),issue=node('button',(recovered?'查看上次异常（已有后续成功）：':'查看最近自动任务异常：')+state.lastError.message);issue.type='button';issue.className='work-history';issue.addEventListener('click',function(){workspaceReveal('automationSection');});box.append(issue);}
    tasks.filter(function(t){return t.reviewCount>0;}).slice(0,5).forEach(function(t){var button=node('button',t.title+'｜待确认 '+t.reviewCount+' 人');button.type='button';button.addEventListener('click',guard(async function(){await detail(t.id);document.getElementById('studentState').value='review';renderStudentRows();}));box.append(button);});
    box.append(node('p','尚未记录不等于已经欠交；是否催交仍按任务期限和原有规则判断。'));
  });
}
function installDashboard(){
  document.getElementById('classSelect').addEventListener('change',resetEvidence);
  ['reviewSearch','evidenceFrom','evidenceTo','evidenceReason','evidenceQq','evidenceMessage'].forEach(function(id){document.getElementById(id).addEventListener('input',scheduleEvidenceSearch);});
  ['evidenceState','evidenceTask'].forEach(function(id){document.getElementById(id).addEventListener('change',scheduleEvidenceSearch);});
  document.getElementById('evidenceSearchButton').addEventListener('click',guard(function(){clearTimeout(evidenceTimer);return searchEvidence(0);}));
  document.getElementById('evidencePrev').addEventListener('click',guard(function(){return searchEvidence(Math.max(0,evidenceOffset-25));}));
  document.getElementById('evidenceNext').addEventListener('click',guard(function(){return searchEvidence(evidenceOffset+25);}));
  document.getElementById('taskSearch').addEventListener('input',renderTaskList);
  document.getElementById('studentSearch').addEventListener('input',renderStudentRows);
  document.getElementById('studentState').addEventListener('change',renderStudentRows);
}
async function load(){
  var version=++loadVersion,selector=document.getElementById('classSelect'),requested=selector.value;
  var data=await api('/overview'+(requested?'?groupId='+encodeURIComponent(requested):''));
  if(version!==loadVersion||selector.value!==requested)return false;
  var group=data.groups.find(function(g){return g.id===data.groupId;});if(!group)throw Error('没有已授权班级');scope=data;
  updateRegion('classSelect',scope.groups,function(box){box.replaceChildren();scope.groups.forEach(function(g){var o=node('option',g.classCode+'｜'+g.name);o.value=g.id;box.append(o);});});selector.value=group.id;
  document.getElementById('classTitle').textContent=group.classCode+' 班级工作台';
  var cards=[['花名册',scope.roster.length],['在读',scope.roster.filter(function(r){return r.active;}).length],['待处理',scope.queue.pending],['待核对',scope.queue.failed]];
  updateRegion('cards',cards,function(box){box.replaceChildren();cards.forEach(function(c){var card=node('div');card.className='card';card.append(node('span',c[0]),node('b',c[1]));box.append(card);});});
  document.getElementById('coverage').textContent='统计起点：'+new Date(scope.enabledAt).toLocaleString('zh-CN')+'；有待处理或待核对原文时结果可能不完整。尚未记录不直接等于欠交。';
  document.getElementById('exportAll').href='/admin/api/class-ops/export?groupId='+encodeURIComponent(group.id);
  var oldTask=document.getElementById('evidenceTask').value;document.getElementById('evidenceTask').replaceChildren(new Option('全部任务',''));scope.tasks.forEach(function(t){document.getElementById('evidenceTask').append(new Option(t.day+' '+t.title,t.id));});if(scope.tasks.some(function(t){return t.id===oldTask;}))document.getElementById('evidenceTask').value=oldTask;
  renderTaskList();renderWorklist();updateWorkspace();await searchEvidence(evidenceData&&evidenceData.groupId===group.id?evidenceOffset:0);
  renderRoster();
  var results=await Promise.all([api('/automation?groupId='+encodeURIComponent(group.id)),api('/today?groupId='+encodeURIComponent(group.id)),selectedTask?detail(selectedTask,false):Promise.resolve()]);
  if(version!==loadVersion||scope.groupId!==group.id||selector.value!==group.id)return false;
  automationData={groupId:group.id,value:results[0]};todayData={groupId:group.id,value:results[1]};
  renderAutomation(results[0],group.id);renderToday(results[1],group.id);renderWorklist();updateWorkspace();
  document.getElementById('refreshState').textContent='最近刷新：'+new Date().toLocaleTimeString('zh-CN')+'；每30秒自动更新。页面刷新不代表来源数据产生于此时。';return true;
}
async function detail(id,open){
  if(!scope)return;var groupId=scope.groupId,request=++detailVersion,changed=selectedTask!==id;selectedTask=id;
  var d=await api('/task/'+encodeURIComponent(id));if(request!==detailVersion||groupId!==scope.groupId||groupId!==document.getElementById('classSelect').value||d.task.groupId!==groupId)return;
  detailData=d;var box=document.getElementById('taskDetail');box.hidden=false;
  if(changed){document.getElementById('studentSearch').value='';document.getElementById('studentState').value='';regionKeys.delete('studentRows');}
  updateRegion('taskHeading',[groupId,d.task,d.active,d.completed,d.review,d.missing],function(heading){
    heading.replaceChildren(node('h2',d.task.title),node('p','本班在读 '+d.active+' 人｜已收 '+d.completed+' 人｜待确认 '+(d.review||[]).length+' 人｜尚未记录 '+d.missing.length+' 人'));
    var notice=node('details');notice.dataset.uiKey='notice:'+id;notice.append(node('summary','老师原通知及本次要求'),node('pre',d.task.instruction));heading.append(notice);if(d.task.slogan)heading.append(node('p','本任务实际口号：'+d.task.slogan));
  });renderStudentRows();if(open!==false)openTaskDrawer();
}
function renderAutomation(state,gid){
  updateRegion('automation',[gid,state],function(box){
    box.replaceChildren();if(!state.enabled){document.getElementById('pending').textContent='本班未开启APP报表、考核或日精进自动提醒。';document.getElementById('integrationNote').textContent=scope.statisticsOnly?'本班仅统计启用后的日精进和接龙，不补录历史、不群发。':'仅对明确授权的班级开启。';return;}
    document.getElementById('pending').textContent='群内APP进度图：14:00、18:00、20:00、22:00；次日00:01最终图私聊给'+(state.recipientName||'本班负责助教')+'；考核/见面提前5分钟提醒。';
    document.getElementById('integrationNote').textContent='按本班网站实际预约与当前分组提醒，过期不补发；结果未确认不自动重发。';
    box.append(node('p','最近检查：'+(state.lastCheck?new Date(state.lastCheck).toLocaleString('zh-CN'):'尚未完成')));
    if(state.lastError)box.append(node('p','上次异常：'+state.lastError.message+'（'+new Date(state.lastError.at).toLocaleString('zh-CN')+'）'));
    if(state.appointmentIssue){var issue=state.appointmentIssue;box.append(node('p','考核名单'+(issue.resolvedAt?'已恢复':'待核对')+'：'+issue.reasons.join('；')+'（'+new Date(issue.firstAt).toLocaleString('zh-CN')+' 至 '+new Date(issue.at).toLocaleString('zh-CN')+'，共 '+issue.checks+' 次检查，非学生人数）'));}
    if(state.latestReport){var files=node('p');['png','xlsx'].forEach(function(format){var link=node('a',format==='png'?'查看最近发出的图片':'下载对应Excel');link.className='button';link.href='/admin/api/class-ops/report?format='+format+'&groupId='+encodeURIComponent(gid);files.append(link);});box.append(files);}
    var list=node('div');(state.recent||[]).forEach(function(job){list.append(node('p',new Date(job.createdAt).toLocaleString('zh-CN')+'｜'+job.summary+'｜'+({sent:'已发送',sending:'发送中/尚未确认',uncertain:'结果未确认（不会自动重发）',failed:'失败'}[job.state]||job.state)));});if(!list.children.length)list.append(node('p','尚无自动发送记录；启用前错过的时点不会补发。'));box.append(list);
  });
}
function renderToday(data,gid){
  var format=function(v){return v?new Date(v).toLocaleString('zh-CN'):'—';};
  document.getElementById('staffVerification').hidden=!data.staffQqVerification;document.getElementById('registerOpening').hidden=!data.owner;
  updateRegion('todayClasses',[gid,data.classes],function(table){table.replaceChildren();data.classes.forEach(function(c){table.append(row([c.classCode,format(c.lastSuccess),c.waiting+' 条',c.paused?'已暂停':c.nextReminder&&c.nextReminder.at?format(c.nextReminder.at)+'（核对于 '+format(c.nextReminder.checkedAt)+'）':'暂无已核实候选',c.paused?'已暂停':c.enabled?'启用':'未接入']));});});
  updateRegion('todayActions',[gid,data.owner,data.enabled,data.paused,data.hold,data.surfMaster,data.surfOptIn,data.surfAvailable,data.memoryAvailable],function(actions){
    actions.replaceChildren(node('p',data.owner?'可管理本班自动教学发送。':'按当前班级权限操作。'));
    if(data.hold&&data.hold.reason)actions.append(node('p','最近一次日精进挂起：'+data.hold.reason+'（'+format(data.hold.at)+'）'));
    if(data.owner&&data.enabled){var pause=node('button',data.paused?'恢复本班自动教学发送':'暂停本班自动教学发送');pause.type='button';pause.addEventListener('click',guard(async function(){if(scope.groupId!==gid||!confirm('确认更改 '+data.classCode+' 的自动教学发送？不会补发过期消息。'))return;await api('/pause',{groupId:gid,paused:!data.paused});await load();}));actions.append(pause);}
    actions.append(node('p','群主动分享：'+(!data.surfMaster?'总开关关闭':data.surfOptIn?'本班已开启':'本班关闭')));
    if(data.owner&&data.surfMaster&&data.surfAvailable){var surf=node('button',data.surfOptIn?'关闭本班主动分享':'开启本班主动分享');surf.type='button';surf.addEventListener('click',guard(async function(){if(scope.groupId!==gid||!confirm('更改 '+data.classCode+' 的主动分享？'))return;await api('/surf',{groupId:gid,enabled:!data.surfOptIn});await load();}));actions.append(surf);}
    if(data.memoryAvailable){var archive=node('button','查看结班聊天归档范围');archive.type='button';archive.addEventListener('click',guard(async function(){if(scope.groupId!==gid)return;var pre=await api('/memory',{groupId:gid,action:'preview'});if(scope.groupId===gid){showArchive(pre,gid,data.classCode);workspaceReveal('archivePreview');}}));actions.append(archive);}
  });
  updateRegion('todayHandoffs',[gid,data.handoffs,data.privateHandoffs,data.handoffWritable,data.owner],function(box){
    box.replaceChildren();function render(title,items,queue){box.append(node('h3',title));if(!items.length)box.append(node('p','当前没有待办。'));items.forEach(function(item){var line=node('p',item.id+'｜'+item.reason+'｜'+format(item.createdAt)+'｜'+(item.status==='CLAIMED'?'已认领':'待认领'));if(queue==='private'&&item.userId)line.append(node('span','｜QQ '+item.userId+(item.preview?'｜'+item.preview:'')));
      if(data.handoffWritable){var button=node('button',item.status==='CLAIMED'?'结案':'认领');button.type='button';button.addEventListener('click',guard(async function(){if(scope.groupId!==gid)return;var resolving=item.status==='CLAIMED',notify=resolving?await askResolve():false;if(notify===null||scope.groupId!==gid)return;var reply=await api('/handoff',{groupId:gid,id:item.id,queue:queue,action:resolving?'resolve':'claim',notifyStudent:notify});if(scope.groupId!==gid)return;var statuses={sent:'已结案，已私聊通知学生。',not_eligible:'已结案，无法核实在读学生，未发通知。',offline:'已结案，QQ 未就绪，未发通知。',uncertain:'已结案，通知结果未确认，不会自动重发。'};document.getElementById('handoffActionStatus').textContent=statuses[reply.notification]||(resolving?'已结案，未发通知。':'已认领。');await load();}));line.append(button);}box.append(line);});}
    render('本班转人工待办',data.handoffs,'group');if(data.owner)render('私聊待办（仅本机负责人）',data.privateHandoffs,'private');else if(!data.handoffWritable)box.append(node('p','共用账号仅查看。可用上方QQ验证或已授权个人账号处理。'));
  });
  updateRegion('todayReceipts',[gid,data.receipts],function(box){box.replaceChildren(node('h3','发送记录（回执不等于对方已读）'));data.receipts.forEach(function(item){box.append(node('p',format(item.updatedAt||item.createdAt)+'｜'+(item.kind||'手动群发')+'｜'+({sent:'已发送',uncertain:'未确认，不会重发',sending:'发送中／待核对',draft:'草稿',cancelled:'已取消',failed:'失败'}[item.state]||item.state)+'｜'+(item.outboundId?'回执 '+item.outboundId:'无回执')));});});
}
`;
