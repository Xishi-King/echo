export const teamPage = `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Echo 班级运营</title>
<style>
body{font:1rem/1.5 system-ui,sans-serif;margin:auto;max-width:52rem;padding:1rem;background:#f2f5f8;color:#172b43}
section{background:white;border:1px solid #ccd8e3;border-radius:.6rem;padding:1rem;margin-bottom:1rem}
label,input,select{display:block;width:100%;box-sizing:border-box}input,select,button{margin:.25rem 0 .7rem;font:inherit;padding:.45rem}button{cursor:pointer}pre{white-space:pre-wrap;overflow-wrap:anywhere}
</style>
<h1>Echo 班级运营</h1>
<p id="status" role="status"></p>
<section>
<label for="current">班级</label><select id="current"></select>
<button id="home" type="button">设为此设备常用班级</button><button id="reload" type="button">刷新</button>
<pre id="overview"></pre>
<details><summary>最近班级配置操作</summary><pre id="audit"></pre></details>
</section>
<section><h2>建班或更新班级</h2>
<form id="details">
<label>班级编号<input name="classCode" required placeholder="M1-9003"></label>
<label>班级名称<input name="name" required></label>
<label>QQ群号<input name="groupId" required inputmode="numeric"></label>
<label>老师姓名<input name="teacherName"></label>
<label>老师 QQ<input name="teacherQq" inputmode="numeric"></label>
<label>助教姓名<input name="assistantName"></label>
<label>助教 QQ<input name="assistantQq" inputmode="numeric"></label>
<button>保存</button>
</form>
</section>
<section><h2>QQ 通知</h2>
<form id="notice">
<label>发送方式<select name="channel"><option value="group">普通群消息</option><option value="private">学生私信</option></select></label>
<label>学生姓名（私信）<input name="student"></label>
<label>发送时间（北京时间，可留空）<input name="time" type="datetime-local"></label>
<label>正文<input name="text" required maxlength="500"></label>
<button>预览</button>
</form>
<pre id="preview"></pre><button type="button" id="confirmNotice" hidden>确认发送</button>
<div id="receipts"></div>
</section>
<script>
const byId = id => document.getElementById(id);
const status = byId('status'), current = byId('current'), form = byId('details');
const key = location.hash.slice(1) || sessionStorage.getItem('echo-team-key') || '';
if (location.hash) {
  sessionStorage.setItem('echo-team-key', key);
  history.replaceState(null, '', location.pathname);
}
let snapshot;
async function api(path, body) {
  const response = await fetch('/api/team/' + path, {
    headers: {Authorization:'Bearer '+key, 'Content-Type':'application/json'},
    ...(body ? {method:'POST', body:JSON.stringify(body)} : {})
  });
  const result = await response.json();
  if (!response.ok) throw result;
  return result;
}
function run(work) { return () => work().catch(error => {status.textContent = error.error || '请求失败，请稍后重试。';}); }
async function show() {
  const group = snapshot.classes.find(row => row.classCode === current.value);
  if (!group) { renderReceipts([]); form.reset(); byId('overview').textContent = ''; return; }
  form.reset();
  form.elements.classCode.value = group.classCode;
  form.elements.name.value = group.name;
  form.elements.groupId.value = group.id;
  const overview = byId('overview');
  overview.textContent = group.staff.map(p => p.role+' '+p.name).join('、');
  const selected = current.value;
  try {
    const detail = await api('class/'+encodeURIComponent(selected));
    if (current.value !== selected) return;
    renderReceipts(detail.receipts);
    const issues = detail.issues;
    if (issues?.appointment && !issues.appointment.resolvedAt) overview.textContent += '\\n考核名单待核对：'+issues.appointment.reasons.join('、');
    for (const issue of Object.values(issues?.incidents || {})) {
      if (!issue.resolvedAt) overview.textContent += '\\n待处理 '+issue.reason+' · '+issue.stage+' · '+issue.id;
    }
    overview.textContent += '\\n近期任务：'+ detail.tasks.map(t => t.title).join('、') +
      '\\n发送记录：'+detail.receipts.length+' 条';
  } catch (error) { if (current.value === selected) overview.textContent += '\\n'+(error.error || '加载失败'); }
}

const notice = byId('notice'), confirmNotice = byId('confirmNotice');
let previewToken, shownToken, previewVersion = 0;
function invalidatePreview() {
  previewVersion++;
  shownToken = undefined;
  confirmNotice.hidden = true;
  byId('preview').textContent = '';
}
notice.oninput = invalidatePreview;
current.addEventListener('change', invalidatePreview);
notice.onsubmit = event => {
  event.preventDefault();
  invalidatePreview();
  run(async () => {
    if (!current.value) throw {error:'请先选择班级。'};
    const group = current.value, version = previewVersion;
    const values = Object.fromEntries(new FormData(notice));
    const data = await api('preview', {
      classCode:group, channel:values.channel, student:values.student || undefined,
      text:values.text, time:values.time ? values.time+':00+08:00' : undefined,
      previous:previewToken,
    });
    previewToken = data.token;
    if (version !== previewVersion || current.value !== group) return;
    shownToken = data.token;
    byId('preview').textContent = data.preview;
    confirmNotice.hidden = false;
  })();
};
confirmNotice.onclick = run(async () => {
  const token = shownToken;
  if (!token) return;
  invalidatePreview();
  const result = await api('confirm',{token});
  await refresh(current.value);
  status.textContent = result.message;
});
function renderReceipts(receipts) {
  const states = {draft:'草稿',scheduled:'已排程',sending:'已尝试／待核对',sent:'已确认',failed:'失败',
    cancelled:'已取消',expired:'已失效',uncertain:'回执不明'};
  byId('receipts').replaceChildren(...receipts.map(receipt => {
    const line = document.createElement('p');
    line.textContent = new Date(receipt.updatedAt).toLocaleString()+' · '+(states[receipt.state] || receipt.state);
    if (receipt.state === 'scheduled') {
      const cancel = document.createElement('button');
      cancel.textContent = '取消排程';
      cancel.onclick = run(async () => {
        await api('cancel',{id:receipt.id});
        await refresh(current.value);
        status.textContent='已取消排程';
      });
      line.append(' ',cancel);
    }
    return line;
  }));
}

async function refresh(selected) {
  snapshot = await api('classes');
  byId('audit').textContent = snapshot.recent.map(entry => new Date(entry.at).toLocaleString()+' · '+entry.classCode+' · '+(entry.oldGroup || '新建班级')+' → '+entry.newGroup).join('\\n');
  current.replaceChildren(new Option('新建班级',''), ...snapshot.classes.map(g => new Option(g.name,g.classCode)));
  current.value = selected ?? localStorage.getItem('echo-team-home') ?? snapshot.classes[0]?.classCode ?? '';
  status.textContent = snapshot.pendingRestart ? '配置已保存，等待重启 Echo 服务应用。' : '当前配置已应用。';
  await show();
}
current.onchange = run(show);
byId('reload').onclick = run(() => refresh(current.value));
byId('home').onclick = () => { if (current.value) {localStorage.setItem('echo-team-home',current.value); status.textContent='常用班级已保存到此设备。';} };
form.onsubmit = event => {
  event.preventDefault();
  run(async () => {
    const values = Object.fromEntries(new FormData(form));
    const data = {revision:snapshot.revision,home:localStorage.getItem('echo-team-home') || undefined,
      classCode:values.classCode, name:values.name, groupId:values.groupId};
    for (const who of ['teacher','assistant']) {
      if (values[who+'Name'] || values[who+'Qq']) data[who] = {name:values[who+'Name'], qqId:values[who+'Qq']};
    }
    try { await api('classes',data); } catch (error) {
      if (!error.next) throw error;
      const describe = v => v ? [v.name,v.groupId,...v.staff.map(p=>p.role+' '+p.name+' '+p.qqId)].join(' / ') : '未建班';
      if (!confirm(error.error+'\\n原配置 '+describe(error.previous)+'\\n新配置 '+describe(error.next))) return;
      await api('classes',{...data,confirmation:error.confirmation});
    }
    await refresh(data.classCode);
  })();
};
run(() => refresh())();
</script>
</html>`;
