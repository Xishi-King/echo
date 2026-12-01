import type { FastifyInstance } from 'fastify';

import type { ZoomChatService } from './zoom-chat-service.js';

export const ZOOM_CHAT_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Zoom 课堂互动看板</title>
  <style>
    :root { color-scheme: dark; --bg:#0f172a; --card:#1e293b; --line:#334155; --muted:#94a3b8; --blue:#38bdf8; --green:#34d399; --orange:#fb923c; }
    * { box-sizing: border-box; }
    body { margin:0; background:var(--bg); color:#e2e8f0; font-family:system-ui,"Microsoft YaHei",sans-serif; }
    main { max-width:1380px; margin:22px auto; padding:0 16px 50px; }
    a { color:var(--blue); text-decoration:none; }
    header { display:flex; align-items:flex-start; justify-content:space-between; gap:16px; flex-wrap:wrap; }
    h1 { margin:0; font-size:24px; } h2 { font-size:18px; margin:24px 0 10px; }
    .muted { color:var(--muted); font-size:12px; }
    .toolbar { display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin:18px 0; }
    select,input,button { background:var(--card); color:#e2e8f0; border:1px solid #475569; border-radius:9px; padding:9px 12px; }
    select { min-width:360px; } input { min-width:260px; } button { cursor:pointer; }
    .cards { display:grid; grid-template-columns:repeat(6,minmax(130px,1fr)); gap:10px; }
    .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:14px; }
    .card b { display:block; font-size:25px; margin-top:4px; color:#f8fafc; }
    .grid { display:grid; grid-template-columns:minmax(430px,1fr) minmax(430px,1.35fr); gap:16px; }
    .panel { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:14px; min-width:0; }
    table { width:100%; border-collapse:collapse; }
    th,td { padding:8px; border-bottom:1px solid var(--line); text-align:left; font-size:12px; vertical-align:top; }
    th { position:sticky; top:0; background:var(--card); color:#cbd5e1; }
    tr.clickable { cursor:pointer; } tr.clickable:hover,tr.selected { background:#2d3a52; }
    .scroll { max-height:620px; overflow:auto; }
    .timeline { display:flex; align-items:flex-end; gap:3px; height:160px; padding-top:18px; overflow-x:auto; }
    .bar-wrap { min-width:24px; height:100%; display:flex; flex-direction:column; justify-content:flex-end; align-items:center; }
    .bar { width:18px; min-height:2px; background:linear-gradient(180deg,var(--blue),#2563eb); border-radius:5px 5px 0 0; }
    .bar-label { font-size:9px; color:var(--muted); transform:rotate(-55deg); transform-origin:top center; margin-top:5px; white-space:nowrap; }
    .tag { display:inline-block; background:#334155; border-radius:999px; padding:3px 9px; margin:2px; font-size:11px; }
    .tag.warn { color:#fed7aa; background:#7c2d12; }
    .message-text { white-space:pre-wrap; word-break:break-word; }
    .numeric { color:#93c5fd; } .text { color:#f8fafc; }
    #status { min-height:18px; color:var(--muted); font-size:12px; }
    @media (max-width:1000px) { .cards{grid-template-columns:repeat(3,1fr)} .grid{grid-template-columns:1fr} }
    @media (max-width:640px) { select,input{min-width:100%;width:100%}.cards{grid-template-columns:repeat(2,1fr)} }
  </style>
</head>
<body><main>
  <header>
    <div><h1>Zoom 课堂互动看板</h1><p class="muted">自动读取 .\\data\\zoom 下新生成的 chat.txt；页面每30秒刷新。仅能统计发过消息的人，未发言学生需结合出勤名单判断。</p></div>
    <div><a href="/admin">← 返回学生档案</a>&nbsp;&nbsp;<a href="/admin/logout">退出</a></div>
  </header>
  <div class="toolbar">
    <label for="session">课程：</label><select id="session"></select>
    <button id="refresh">立即扫描</button>
    <span id="status"></span>
  </div>
  <div class="cards" id="cards"></div>
  <h2>课堂互动时间线（每5分钟）</h2>
  <section class="panel"><div class="timeline" id="timeline"></div></section>
  <div class="grid">
    <section><h2>学生打屏情况</h2><div class="panel scroll"><table><thead><tr><th>学生</th><th>消息</th><th>数字打屏</th><th>文字回答</th><th>活跃分钟</th><th>最后发言</th></tr></thead><tbody id="participants"></tbody></table></div></section>
    <section><h2>评论区明细</h2><div class="toolbar"><input id="search" placeholder="搜索学生或发言内容" /><button id="clear">显示全部</button></div><div class="panel scroll"><table><thead><tr><th>时间</th><th>学生</th><th>类型</th><th>内容</th></tr></thead><tbody id="messages"></tbody></table></div></section>
  </div>
  <h2>超过5分钟没有新消息的区间</h2><section class="panel" id="gaps"></section>
</main>
<script>
var sessions = [], current = null, selectedParticipant = '';
function esc(value) { return String(value == null ? '' : value).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function time(value) { return value ? new Date(value).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}) : '—'; }
function dateTime(value) { return value ? new Date(value).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}) : '—'; }
function setStatus(value) { document.getElementById('status').textContent = value; }
async function loadSessions(keepSelection) {
  setStatus('正在扫描 Zoom 记录……');
  var previous = keepSelection ? document.getElementById('session').value : '';
  var response = await fetch('/admin/api/zoom/sessions',{cache:'no-store'});
  if (!response.ok) throw new Error('课程列表加载失败');
  sessions = await response.json();
  var select = document.getElementById('session');
  select.innerHTML = sessions.map(function(s){ return '<option value="'+esc(s.id)+'">'+esc(new Date(s.startedAt).toLocaleString('zh-CN'))+'｜'+esc(s.hostName)+'｜'+s.messageCount+'条</option>'; }).join('');
  if (previous && sessions.some(function(s){return s.id===previous;})) select.value = previous;
  setStatus('已扫描 '+sessions.length+' 节课，最近更新：'+new Date().toLocaleTimeString());
  if (select.value) await loadDetail(select.value);
}
async function loadDetail(id) {
  var response = await fetch('/admin/api/zoom/sessions/'+encodeURIComponent(id),{cache:'no-store'});
  if (!response.ok) throw new Error('课程详情加载失败');
  current = await response.json(); selectedParticipant='';
  renderCards(); renderTimeline(); renderParticipants(); renderMessages(); renderGaps();
}
function renderCards() {
  var c=current; var items=[['参与打屏',c.participantCount+'人'],['活跃学生',c.activeParticipantCount+'人'],['消息总数',c.messageCount+'条'],['文字回答',c.textMessageCount+'条'],['数字打屏',c.numericMessageCount+'条'],['互动密度',c.messagesPerMinute+'条/分']];
  document.getElementById('cards').innerHTML=items.map(function(i){return '<div class="card"><span class="muted">'+i[0]+'</span><b>'+i[1]+'</b></div>';}).join('');
}
function renderTimeline() {
  var max=Math.max.apply(null,current.timeline.map(function(b){return b.messageCount;}).concat([1]));
  document.getElementById('timeline').innerHTML=current.timeline.map(function(b){var h=Math.max(3,Math.round(b.messageCount/max*125));return '<div class="bar-wrap" title="'+esc(b.label)+'：'+b.messageCount+'条，'+b.participantCount+'人"><div class="bar" style="height:'+h+'px"></div><span class="bar-label">'+esc(b.label)+'</span></div>';}).join('')||'<span class="muted">暂无互动数据</span>';
}
function renderParticipants() {
  document.getElementById('participants').innerHTML=current.participants.map(function(p){return '<tr class="clickable '+(selectedParticipant===p.name?'selected':'')+'" data-name="'+esc(p.name)+'"><td><b>'+esc(p.name)+'</b></td><td>'+p.messageCount+'</td><td>'+p.numericCount+'</td><td>'+p.textCount+'</td><td>'+p.activeMinutes+'</td><td>'+time(p.lastMessageAt)+'</td></tr>';}).join('')||'<tr><td colspan="6">暂无发言</td></tr>';
  Array.prototype.forEach.call(document.querySelectorAll('#participants tr[data-name]'),function(row){row.onclick=function(){selectedParticipant=row.getAttribute('data-name');document.getElementById('search').value=selectedParticipant;renderParticipants();renderMessages();};});
}
function renderMessages() {
  var q=document.getElementById('search').value.trim().toLowerCase();
  var list=current.messages.filter(function(m){return !q||(m.participant+' '+m.text).toLowerCase().indexOf(q)>=0;});
  document.getElementById('messages').innerHTML=list.map(function(m){var label=m.kind==='numeric'?'数字':(m.kind==='text'?'文字':'短答');return '<tr><td>'+esc(m.time)+'</td><td>'+esc(m.participant)+'</td><td><span class="tag '+(m.kind==='numeric'?'':'warn')+'">'+label+'</span></td><td class="message-text '+esc(m.kind)+'">'+esc(m.text)+'</td></tr>';}).join('')||'<tr><td colspan="4">没有匹配的消息</td></tr>';
}
function renderGaps() {
  document.getElementById('gaps').innerHTML=current.quietGaps.length?current.quietGaps.map(function(g){return '<span class="tag warn">'+time(g.start)+'–'+time(g.end)+'（'+g.minutes+'分钟）</span>';}).join(''):'<span class="muted">本节课没有超过5分钟的评论区空档。</span>';
}
document.getElementById('session').onchange=function(){loadDetail(this.value).catch(function(e){setStatus(e.message);});};
document.getElementById('refresh').onclick=function(){loadSessions(true).catch(function(e){setStatus(e.message);});};
document.getElementById('search').oninput=renderMessages;
document.getElementById('clear').onclick=function(){selectedParticipant='';document.getElementById('search').value='';renderParticipants();renderMessages();};
loadSessions(false).catch(function(e){setStatus(e.message);});
setInterval(function(){loadSessions(true).catch(function(e){setStatus(e.message);});},30000);
</script></body></html>`;

export function registerZoomChatRoutes(app: FastifyInstance, zoomChats: ZoomChatService): void {
  app.get('/admin/zoom', async (_request, reply) =>
    reply.type('text/html; charset=utf-8').header('cache-control', 'no-store').send(ZOOM_CHAT_HTML),
  );
  app.get('/admin/api/zoom/sessions', async () => zoomChats.listSessions());
  app.get('/admin/api/zoom/sessions/:sessionId', async (request, reply) => {
    const params = request.params as { sessionId: string };
    const detail = await zoomChats.getSession(params.sessionId);
    if (!detail) return reply.status(404).send({ error: 'ZOOM_SESSION_NOT_FOUND' });
    return detail;
  });
}
