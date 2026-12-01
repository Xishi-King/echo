import { themeWorkspacePage } from './workspace-theme.js';
import {
  CLOSURE_LEAVE_LABELS,
  CLOSURE_PROGRESS_LABELS,
  CLOSURE_STATE_LABELS,
} from './closure-labels.js';
export const CLASSES_PAGE = themeWorkspacePage(
  String.raw`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Echo｜班级设置</title><style>body{font:15px system-ui;background:#0f172a;color:#e2e8f0}main{max-width:1000px;margin:24px auto;padding:18px}details{background:#1e293b;border:1px solid #475569;border-radius:12px;padding:20px;margin:16px 0}summary{cursor:pointer;font-weight:bold}input,button{padding:8px;margin:6px}label{display:inline-block;padding:6px}a{color:#7dd3fc}.error{color:#fda4af}button{cursor:pointer}
.closure{border:1px solid var(--danger,#ae3545);border-radius:10px;padding:16px;margin:22px 0 4px;background:var(--surface,#fff)}
.closure h2{color:#ae3545;font-size:17px;margin:0 0 8px}
.closure .step{font-weight:600;margin:16px 0 6px}
.closure fieldset{border:1px solid var(--line,#dce5e8);border-radius:8px;padding:10px 12px;margin:10px 0;min-width:0}
.closure legend{font-weight:600;padding:0 6px}
.closure label{display:block;padding:7px 0;margin:0}
.closure input[type=text]{width:100%;max-width:340px;margin-top:4px}
.closure ul{margin:6px 0;padding-left:20px}
.closure .danger-text{color:#ae3545;font-weight:600}
.closure .terminal{border-left:3px solid var(--accent,#08766d);padding-left:12px;margin:12px 0}
.closure .facts{margin:8px 0;padding:0;list-style:none}
.closure .facts li{padding:2px 0}
@media(max-width:760px){.closure{padding:14px}.closure input[type=text]{max-width:none}}</style></head><body><main><p><a href="/admin/ops">返回班级运营</a> · <a href="/admin/password">修改个人密码</a></p><h1>班级设置</h1><p><a href="/admin/classes/new">＋ 新增班级：粘贴资料，确认后自动开通</a></p><p>一个班级一份在读设置。导入名单后由老师勾选；取消勾选即退出本班当前业务，不删除历史记录。</p><p id="error" class="error" role="alert"></p><div id="classes"></div></main><script src="/admin/classes/app.js"></script></body></html>`,
);
export const CLASSES_SCRIPT = String.raw`'use strict';
function node(tag,text){var e=document.createElement(tag);if(text!==undefined)e.textContent=String(text);return e;}
async function api(path,body){var r=await fetch('/admin/api/class-ops'+path,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});if(r.status===401){location.href='/admin/login';throw Error('请先登录');}var d=await r.json();if(!r.ok)throw Error(d.error||'读取失败');return d;}
async function bindingApi(action,body){var r=await fetch('/admin/api/class-enrollment/mst-'+action,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});if(r.status===401){location.href='/admin/login';throw Error('请先登录');}var d=await r.json();if(!r.ok)throw Error(d.error||'迈斯通接入暂未完成，请重试');return d;}
function guard(fn){return async function(){document.getElementById('error').textContent='';try{await fn();}catch(e){document.getElementById('error').textContent=e.message||'操作失败';}};}
var CLOSURE_STATE=${JSON.stringify(CLOSURE_STATE_LABELS)};
var CLOSURE_LEAVE=${JSON.stringify(CLOSURE_LEAVE_LABELS)};
var CLOSURE_STEP=${JSON.stringify(CLOSURE_PROGRESS_LABELS)};
function closureStepText(key,value){
  if(key==='leave')return CLOSURE_LEAVE[value]||value;
  return ({done:'已完成',failed:'失败',exported:'已导出',preparing:'正在整理'})[value]||value;
}
async function downloadClosure(operationId,fileName){
  var response=await fetch('/admin/api/class-ops/closure/export?operationId='+encodeURIComponent(operationId),{credentials:'same-origin'});
  if(!response.ok){var body=null;try{body=await response.json();}catch(e){}throw Error((body&&body.error)||'下载失败，请重新准备导出包');}
  var blob=await response.blob(),url=URL.createObjectURL(blob),link=node('a');
  link.href=url;link.download=fileName||'class-closure.zip';document.body.append(link);link.click();link.remove();
  setTimeout(function(){URL.revokeObjectURL(url);},4000);
  return response.headers.get('x-archive-sha256')||'';
}
function titled(text,className){var e=node('p',text);e.className=className;return e;}
function setupClosure(host,g,writable){
  var section=node('section'),panel=node('div'),status=node('p'),start=node('button','查看结课范围');
  section.className='closure';panel.hidden=true;status.className='note';status.setAttribute('role','status');status.setAttribute('aria-live','polite');
  start.type='button';start.disabled=!writable;
  section.append(node('h2','班级结课'),node('p','结课会删除本班在线业务数据，并让 Echo 自动退出本班 QQ 群。未勾选的类别同样会删除；导出包只在准备后 30 分钟内可下载。'),start,status,panel);
  if(!writable)section.append(node('p','当前账号只能查看，不能执行结课。'));
  host.append(section);
  var operation=null,poll=null,clock=null,headNode=null,phrase='',downloaded=false,busy=false;
  // 类别中文名以服务端 preview 为准，界面不写死一套，避免两边说法漂移。
  var categoryLabels={};
  function say(text,kind){status.textContent=text||'';status.className=kind==='error'?'error':kind==='danger'?'danger-text':'note';}
  function stopPoll(){if(poll){clearTimeout(poll);poll=null;}}
  function stopClock(){if(clock){clearInterval(clock);clock=null;}}
  function startClock(){
    stopClock();
    clock=setInterval(function(){
      if(!headNode||!operation){stopClock();return;}
      headNode.textContent=operationHead(operation);
      if(operation.expiresAt&&operation.expiresAt<=Date.now())stopClock();
    },1000);
  }
  function operationHead(op){
    var ticking=op.expiresAt&&(op.state==='preparing'||op.state==='export_ready');
    return (CLOSURE_STATE[op.state]||op.state)+(op.classCode?'｜'+op.classCode:'')+(ticking?'｜'+remaining():'');
  }
  function remaining(){
    if(!operation||!operation.expiresAt)return '';
    var left=operation.expiresAt-Date.now();
    if(left<=0)return '已过期';
    var minutes=Math.floor(left/60000),seconds=Math.floor(left%60000/1000);
    return '导出包剩余 '+minutes+' 分 '+seconds+' 秒';
  }
  function renderFacts(preview){
    var list=node('ul'),counts=preview.counts||{};
    list.className='facts';
    [['学生',counts.roster],['名单绑定',counts.enrollment],['群消息',counts.events],['任务',counts.tasks],['已记录提交',counts.submissions],['待核对原文',counts.reviewCases],['已发报告记录',counts.ownerSends]].forEach(function(pair){
      list.append(node('li',pair[0]+'：'+(pair[1]===undefined?'—':pair[1])));
    });
    return list;
  }
  function renderTerminal(op,prefix){
    var box=node('div');box.className='terminal';
    box.append(node('p',(prefix||'')+(CLOSURE_STATE[op.state]||op.state)));
    if(op.error)box.append(node('p','未完成原因：'+op.error));
    if(op.state==='partial'&&op.purgeDone){
      box.append(node('p','在线业务数据已经清空，未完成的是：'+(op.leaveState==='confirmed'?'无':'退群。'+(CLOSURE_LEAVE[op.leaveState]||''))));
      box.append(node('p','这一步不会自动重试，需要你在 QQ 里核对，不能当作已完成。'));
    }
    if(op.state==='partial'&&!op.purgeDone)box.append(node('p','本班在线业务数据没有清空，班级仍在；可以直接重试，不用重新准备导出包。'));
    var steps=node('ul');
    Object.keys(op.progress||{}).forEach(function(key){
      if(key==='deleted')return;
      steps.append(node('li',(CLOSURE_STEP[key]||key)+'：'+closureStepText(key,op.progress[key])));
    });
    if(steps.childNodes.length)box.append(steps);
    box.append(node('p','删除、退群与导出校验都记录在结课审计里；其他班级、学生个人私聊与全局凭据不受影响。'));
    panel.append(box);
  }
  /**
   * 最终清空表单。导出包就绪时用一次；上次只清了一半、后端仍允许重跑时再用一次。
   * 重试不重新导出：服务端保留了导出包与「已保存」记录，只补没做完的那几步。
   */
  function commitForm(op,heading,buttonText){
    var wrap=node('div');
    wrap.append(titled(heading,'step'));
    var saved=node('label'),savedBox=node('input');savedBox.type='checkbox';
    var alreadySaved=!!op.saved;
    savedBox.checked=alreadySaved;
    savedBox.disabled=alreadySaved||!downloaded;
    saved.append(savedBox,document.createTextNode(' 我已经把这个压缩包保存到电脑'));
    wrap.append(saved);
    if(alreadySaved)wrap.append(node('p','上次的「已保存」已经记在服务端，不用重新下载；导出包还在，需要的话可以再下载一份留底。'));
    else if(!downloaded)wrap.append(node('p','先下载导出包，才能勾选这一步。'));
    var confirmLabel=node('label'),confirmBox=node('input');
    confirmBox.type='text';confirmBox.placeholder='结课 '+g.classCode;confirmBox.autocomplete='off';confirmBox.value=phrase;
    confirmLabel.append(document.createTextNode('输入确认语句（必须完全一致）：'),confirmBox);
    wrap.append(confirmLabel);
    var commit=node('button',buttonText);commit.type='button';commit.className='primary';commit.disabled=true;
    var guardText=node('p','最终确认后立即删除本班在线业务数据并退出 QQ 群，不能撤销；未勾选的导出类别也会删除。');
    guardText.className='danger-text';
    function sync(){commit.disabled=busy||!savedBox.checked||confirmBox.value.trim()!=='结课 '+g.classCode;}
    savedBox.addEventListener('change',sync);
    confirmBox.addEventListener('input',function(){phrase=confirmBox.value;sync();});sync();
    commit.addEventListener('click',guard(async function(){
      if(busy||commit.disabled)return;
      busy=true;sync();commit.textContent='正在执行…';panel.setAttribute('aria-busy','true');
      try{
        operation=await api('/closure/commit',{operationId:op.operationId,confirmation:confirmBox.value.trim(),saved:true});
        renderOperation();
        say(operation.state==='completed'?'结课已完成。':'结课没有全部完成，请按下面的说明核对。',operation.state==='completed'?'note':'error');
      }catch(e){say(e.message||'最终清空未完成',true);renderOperation();}
      finally{busy=false;panel.removeAttribute('aria-busy');}
    }));
    wrap.append(guardText,commit);
    return wrap;
  }
  /**
   * 导出覆盖与缺口。必须在最终确认之前就能看见，不能只藏在 ZIP 的 manifest 里：
   * 老师要在这里决定“这份包够不够用”，而不是删完才发现少了一部分。
   */
  function coverageBlock(op){
    var cov=op&&op.coverage;
    if(!cov)return null;
    var keys=Object.keys(cov);
    if(!keys.length)return null;
    var box=node('div');
    box.append(titled('导出包含什么（最终确认前请核对）','step'));
    var list=node('ul'),short=[];
    keys.forEach(function(key){
      var item=cov[key]||{},label=categoryLabels[key]||key;
      var files=(item.included||[]).length;
      var line=node('li',label+'：'+(item.complete?'已完整导出':'有缺口')+'（'+files+' 个文件）');
      if(item.missing&&item.missing.length){
        short.push(label);
        line.append(node('p','没进包的原因：'+item.missing.join('；')));
      }
      if(!files&&!item.complete)line.append(node('p','这个类别这次没有可用文件。'));
      list.append(line);
    });
    box.append(list);
    if(short.length){
      var warn=node('p','有 '+short.length+' 项（'+short.join('、')+'）没能完整进包。它们同样会在最终确认后删除，需要的话请先另行留存。');
      warn.className='danger-text';
      box.append(warn);
    }else{
      box.append(node('p','选中的类别都已完整进包。未勾选的类别不会进包，但最终确认后同样会删除。'));
    }
    return box;
  }
  function downloadButton(op){
    var grab=node('button',downloaded?'重新下载导出包':'下载导出包');grab.type='button';
    grab.addEventListener('click',guard(async function(){
      if(busy)return;busy=true;grab.disabled=true;
      try{await downloadClosure(op.operationId,op.archive.fileName);downloaded=true;renderOperation();say('已下载导出包。请确认压缩包已经保存到你的电脑，再勾选下方选项。');}
      finally{busy=false;grab.disabled=false;}
    }));
    return grab;
  }
  function cancelClosure(op,label,warning){
    var btn=node('button',label);btn.type='button';
    btn.addEventListener('click',guard(async function(){
      if(!confirm(warning))return;
      stopPoll();stopClock();
      operation=await api('/closure/cancel',{operationId:op.operationId});
      renderOperation();say('已取消，本班恢复到结课前的状态。',null);
    }));
    return btn;
  }
  function renderOperation(){
    var op=operation;panel.replaceChildren();panel.hidden=false;headNode=null;
    if(!op){stopClock();return;}
    var head=node('p',operationHead(op));
    head.className='step';headNode=head;panel.append(head);
    if(op.expiresAt&&(op.state==='preparing'||op.state==='export_ready'))startClock();else stopClock();
    if(op.state==='completed'){
      stopClock();
      renderTerminal(op,'');
      var done=node('button','刷新班级设置');done.type='button';
      done.addEventListener('click',function(){location.href='/admin/classes';});
      panel.append(done);
      return;
    }
    if(op.state==='partial'||op.state==='cancelled'||op.state==='expired'){
      stopClock();
      renderTerminal(op,'');
      var again=node('button','重新读取状态');again.type='button';
      again.addEventListener('click',guard(function(){return refresh(op.operationId);}));
      panel.append(again);
      if(op.state==='partial'){
        if(!op.purgeDone){
          // 后端在 purgeDone=false 时仍接受 commit：导出包和「已保存」都还在，直接补做没完成的那几步。
          if(op.archive&&op.archive.fileName)panel.append(downloadButton(op));
          var covRetry=coverageBlock(op);if(covRetry)panel.append(covRetry);
          panel.append(commitForm(op,'重试最终清空','重新尝试清空并退群'));
          // 重试要是反复失败，得留一条退出路：取消会恢复暂停状态，不会继续删。
          panel.append(node('p','上面的原因如果一直处理不掉，可以取消这次结课：取消会恢复本班操作前的暂停状态，也不会继续删除；导出包会被删掉，需要的话先下载。'));
          panel.append(cancelClosure(op,'取消并恢复本班','外部资料可能已经被部分清理，取消不会继续删除，但已经清掉的部分无法自动补回。导出包会被删除，本班恢复到操作前的暂停状态。确认取消？'));
        }else{
          panel.append(node('p','本班在线业务数据已经清空，只剩退群没确认；这一步不会自动重试，也不会因为重试而重复删除。'));
        }
        return;
      }
      var retry=node('button','重新开始结课');retry.type='button';retry.addEventListener('click',load);panel.append(retry);
      return;
    }
    if(!op.archive||!op.archive.fileName){panel.append(node('p','导出包还没有生成，请稍候或重新准备。'));return;}
    panel.append(titled('第 1 步：下载导出包','step'),node('p','文件名：'+op.archive.fileName+'（sha256 前 12 位 '+String(op.archive.sha256||'').slice(0,12)+'）'));
    panel.append(downloadButton(op));
    if(op.state==='export_ready'||op.state==='preparing'){
      var cov=coverageBlock(op);if(cov)panel.append(cov);
      panel.append(commitForm(op,'第 2 步：确认已保存并最终清空','清空本班数据并退群'));
      var cancel=cancelClosure(op,'取消这次结课','取消后本班恢复结课前的暂停状态，导出包会被删除。确认取消？');
      panel.append(cancel);
      if(op.state==='preparing')startPolling(op.operationId);
    }
  }
  async function refresh(operationId){
    try{operation=await api('/closure/status?operationId='+encodeURIComponent(operationId));}
    catch(e){say(e.message||'操作状态读取失败',true);return;}
    renderOperation();
    if(operation.state==='preparing'||operation.state==='closing')startPolling(operationId);
  }
  function startPolling(operationId){
    stopPoll();
    poll=setTimeout(async function(){
      poll=null;
      try{await refresh(operationId);}catch(e){say(e.message||'状态读取失败',true);}
    },3000);
  }
  async function load(){
    stopPoll();stopClock();panel.replaceChildren();panel.hidden=true;headNode=null;phrase='';
    start.disabled=true;say('正在读取结课范围…');
    var preview;
    try{preview=await api('/closure/preview?groupId='+encodeURIComponent(g.id));}
    catch(e){say(e.message||'结课范围读取失败',true);start.disabled=!writable;return;}
    start.disabled=!writable;
    (preview.categories||[]).forEach(function(item){categoryLabels[item.key]=item.label;});
    if(preview.activeOperationId&&preview.activeState&&['preparing','export_ready','closing'].indexOf(preview.activeState)>=0){
      say('本班已有进行中的结课操作，正在读取它的状态。');start.textContent='重新读取结课状态';
      await refresh(preview.activeOperationId);
      return;
    }
    if(preview.activeState==='partial'){say('上一次结课只完成了一部分，请先核对下面的结果。');start.textContent='重新读取结课状态';await refresh(preview.activeOperationId);return;}
    start.textContent='查看结课范围';
    if(!preview.canClose){say('本班当前不能结课：可能已经结课，或上一次结课还在处理中。如需核对请查看结课审计或联系管理员。',true);return;}
    panel.hidden=false;
    say('请选择要导出的内容。默认都不选；最终确认后本班在线数据会全部删除。');
    panel.append(node('h3',preview.classCode+' 现有资料'),renderFacts(preview));
    var form=node('form'),fieldset=node('fieldset'),legend=node('legend','第 1 步：选择要导出的内容（默认都不选）');
    fieldset.append(legend);
    var boxes=[];
    (preview.categories||[]).forEach(function(item){
      var label=node('label'),box=node('input');box.type='checkbox';box.value=item.key;box.checked=false;
      label.append(box,document.createTextNode(' '+item.label+'（'+item.count+'）'));
      fieldset.append(label);boxes.push(box);
    });
    form.append(fieldset);
    var hint=node('p','至少选择一项才能导出。未选择的类别不会进入压缩包，但清空时一样会删除。');hint.className='note';
    form.append(hint);
    var prepare=node('button','准备导出包');prepare.type='submit';prepare.className='primary';prepare.disabled=true;
    boxes.forEach(function(box){box.addEventListener('change',function(){prepare.disabled=!boxes.some(function(b){return b.checked;});});});
    form.append(prepare);
    form.addEventListener('submit',function(event){
      event.preventDefault();
      guard(async function(){
        var selections=boxes.filter(function(b){return b.checked;}).map(function(b){return b.value;});
        if(!selections.length)return;
        busy=true;prepare.disabled=true;prepare.textContent='正在整理导出包…';panel.setAttribute('aria-busy','true');
        try{
          operation=await api('/closure/prepare',{groupId:g.id,selections:selections});
          downloaded=false;renderOperation();say('导出包已生成，请先下载并保存。');
        }catch(e){prepare.textContent='准备导出包';say(e.message||'准备导出失败',true);}
        finally{busy=false;panel.removeAttribute('aria-busy');prepare.disabled=!boxes.some(function(b){return b.checked;});}
      })();
    });
    panel.append(form);
    if(preview.warning){var warn=node('p',preview.warning);warn.className='note';panel.append(warn);}
    panel.append(node('p','准备导出期间本班会暂停新采集、写入和发送；取消或超时会自动恢复（原本主动暂停的班仍保持暂停）。'));
  }
  start.addEventListener('click',guard(load));
}
guard(async function(){
  var data=await api('/classes'),container=document.getElementById('classes');
  data.groups.forEach(function(g){
    var card=node('details'),body=node('div');card.open=new URLSearchParams(location.search).get('groupId')===g.id;card.append(node('summary',g.classCode+' '+g.name+'｜'+g.staffText+(g.rosterAvailable?'':'｜迈斯通待接入')),body);container.append(card);
    var form=node('form'),fields={};
    [['minutes','练习分钟'],['recordings','录音次数'],['validRate','有效率%']].forEach(function(pair){var label=node('label',pair[1]),input=node('input');input.type='number';input.value=g.thresholds[pair[0]];input.required=true;input.min=pair[0]==='minutes'?'0.01':'0';input.max=pair[0]==='minutes'?'1440':pair[0]==='recordings'?'20000':'100';input.step=pair[0]==='recordings'?'1':'any';input.disabled=!data.writable;fields[pair[0]]=input;label.append(input);form.append(label);});
    var save=node('button','保存达标线');save.disabled=!data.writable;form.append(save);body.append(form);
    form.addEventListener('submit',function(e){e.preventDefault();guard(async function(){save.disabled=true;try{await api('/thresholds',{groupId:g.id,minutes:Number(fields.minutes.value),recordings:Number(fields.recordings.value),validRate:Number(fields.validRate.value)});save.textContent='已保存';}finally{save.disabled=!data.writable;}})();});
    var count=node('p'),list=node('div'),importButton=node('button','导入／刷新迈斯通名单'),busy=false;
    importButton.type='button';importButton.disabled=!data.writable||!g.rosterAvailable;
    body.append(node('h2','本班在读名单'),node('p','从迈斯通导入后，在这里决定谁属于本班。非本班在读者不参与截图、统计、接龙和提醒；网站同步不覆盖你的选择，同一人在其他班不受影响。'),importButton,count,list);
    var binding=node('section'),bindingState=node('p',g.rosterAvailable?'已接入迈斯通，可刷新名单。':'尚未接入迈斯通。后台建班后，在这里查找并确认接入即可，无需重复新增班级。'),find=node('button','查找本班迈斯通班级'),previewBox=node('div'),confirmBind=node('button','确认接入并同步名单'),cancelBind=node('button','取消'),bindingDraft=null;
    binding.setAttribute('aria-label',g.classCode+'迈斯通接入');bindingState.setAttribute('role','status');find.type=confirmBind.type=cancelBind.type='button';find.disabled=!data.writable;previewBox.hidden=true;confirmBind.hidden=cancelBind.hidden=true;binding.append(node('h2','迈斯通班级接入'),bindingState,find,previewBox,confirmBind,cancelBind);body.insertBefore(binding,form);
    find.id='mst-find-'+g.id;
    function bindBusy(value){find.disabled=value||!data.writable;confirmBind.disabled=value;cancelBind.disabled=value;importButton.disabled=value||!data.writable||!g.rosterAvailable;binding.setAttribute('aria-busy',String(value));}
    find.addEventListener('click',guard(async function(){if(busy)return;busy=true;bindBusy(true);bindingState.textContent='正在查找本班并核对名单，请稍候…';try{bindingDraft=await bindingApi('preview',{groupId:g.id});previewBox.replaceChildren(node('p',bindingDraft.classCode+' · '+bindingDraft.sourceName),node('p','迈斯通名单 '+bindingDraft.total+' 人，QQ已匹配 '+bindingDraft.matched+' 人，待核对 '+bindingDraft.unmatched.length+' 人。'),node('p','原有在读／非在读选择保留；待核对不阻挡其他学生接入。'));if(bindingDraft.unmatched.length)previewBox.append(node('p','QQ待核对：'+bindingDraft.unmatched.join('、')));bindingDraft.warnings.forEach(function(s){previewBox.append(node('p',s));});previewBox.hidden=false;confirmBind.hidden=cancelBind.hidden=false;confirmBind.textContent='确认接入并同步名单';bindingState.textContent='请核对班级与名单，再确认接入。';}catch(e){bindingDraft=null;previewBox.hidden=true;confirmBind.hidden=cancelBind.hidden=true;bindingState.textContent='查找未完成，原有资料没有变化。';throw e;}finally{busy=false;bindBusy(false);}}));
    cancelBind.addEventListener('click',function(){bindingDraft=null;previewBox.hidden=true;confirmBind.hidden=cancelBind.hidden=true;bindingState.textContent='已取消，原有班级没有变化。';});
    confirmBind.addEventListener('click',guard(async function(){if(busy||!bindingDraft)return;busy=true;bindBusy(true);bindingState.textContent='正在接入并同步名单，请勿重复提交…';try{var result=await bindingApi('confirm',{id:bindingDraft.id}),fresh=await api('/classes'),updated=fresh.groups.find(function(c){return c.id===g.id;});if(updated){g.students=updated.students;g.rosterAvailable=updated.rosterAvailable;draw();}bindingState.textContent=result.message;if(result.runtimeApplied){bindingDraft=null;previewBox.hidden=true;confirmBind.hidden=cancelBind.hidden=true;importButton.textContent='导入／刷新迈斯通名单';}else{confirmBind.textContent='重新检查接入';}}finally{busy=false;bindBusy(false);}}));
    function draw(){
      list.replaceChildren();count.textContent='已导入 '+g.students.length+' 人，本班在读 '+g.students.filter(function(s){return s.active;}).length+' 人。';
      g.students.forEach(function(s){
        var label=node('label'),check=node('input');check.type='checkbox';check.checked=Boolean(s.active);check.disabled=!data.writable||busy;
        label.append(check,document.createTextNode(s.name+' · '+(s.active?'本班在读':'非本班在读')+(String(s.qqId).startsWith('site:')?'（QQ待核对，可先设置状态）':'')));list.append(label);
        check.addEventListener('change',guard(async function(){
          var active=check.checked;
          if(!confirm('确认将'+s.name+'设为'+(active?'本班在读？':'非本班在读？本班截图、统计及所有提醒将排除他，其他班不受影响。'))){check.checked=!active;return;}
          busy=true;draw();
          try{await api('/student-status',{groupId:g.id,qqId:s.qqId,active:active});s.active=active?1:0;}finally{busy=false;draw();}
        }));
      });
      if(!g.students.length)list.append(node('p','尚无已导入名单，请点击上方按钮从迈斯通导入。'));
    }
    importButton.addEventListener('click',guard(async function(){
      if(busy)return;busy=true;importButton.disabled=true;draw();
      try{var result=await api('/mst-roster/import',{groupId:g.id});g.students=result.students;importButton.textContent='名单已更新，老师原有选择已保留';}
      finally{busy=false;importButton.disabled=!data.writable||!g.rosterAvailable;draw();}
    }));
    setupClosure(card,g,data.writable);
    draw();
  });
})();`;
