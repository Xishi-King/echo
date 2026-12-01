import type { FastifyInstance } from 'fastify';

import type { StudentStatsService } from './student-stats-service.js';

export const ADMIN_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Echo 学生档案与进度看板</title>
  <style>
    body { font-family: system-ui, "Microsoft YaHei", sans-serif; margin: 0; background: #0f172a; color: #e2e8f0; }
    main { max-width: 1200px; margin: 24px auto; padding: 0 16px; }
    h1 { font-size: 20px; }
    h2 { font-size: 17px; margin-top: 24px; }
    h3 { font-size: 14px; margin: 16px 0 8px; }
    .cards { display: flex; gap: 12px; margin: 12px 0 20px; flex-wrap: wrap; }
    .card { background: #1e293b; border-radius: 10px; padding: 12px 18px; min-width: 120px; }
    .card b { font-size: 22px; display: block; }
    table { width: 100%; border-collapse: collapse; background: #1e293b; border-radius: 10px; overflow: hidden; }
    th, td { padding: 8px 10px; text-align: left; border-bottom: 1px solid #334155; font-size: 13px; vertical-align: top; }
    th { background: #334155; }
    tr.student { cursor: pointer; }
    tr.student:hover { background: #2d3a52; }
    section { margin-top: 20px; }
    .small { color: #94a3b8; font-size: 12px; }
    details { background: #1e293b; border-radius: 8px; padding: 10px 14px; margin-bottom: 8px; }
    summary { cursor: pointer; font-weight: 600; }
    ul { margin: 6px 0; padding-left: 20px; }
    li { margin-bottom: 4px; font-size: 13px; }
    select, button { background: #334155; color: #e2e8f0; border: 1px solid #475569; border-radius: 8px; padding: 6px 10px; }
    .tag { display: inline-block; background: #334155; border-radius: 999px; padding: 2px 10px; margin: 2px 4px 2px 0; font-size: 12px; }
  </style>
</head>
<body>
<main>
  <h1>Echo 学生档案与进度看板</h1>
  <p><a href="/admin/zoom" style="color:#38bdf8;">进入 Zoom 课堂互动看板 →</a></p>
  <p><a href="/admin/ops" style="color:#38bdf8;">进入 9001班运营（日精进 / 接龙 / 回复统计）→</a></p>
  <p class="small">名字优先取群名片/备注，其次 QQ 昵称；可按群筛选；点学生查看完整评分、问题积累、曲线图。</p>
  <div id="backLink"></div>
  <div>
    <label for="groupFilter">选择群：</label>
    <select id="groupFilter" onchange="loadStudents()"></select>
  </div>
  <div class="cards" id="cards"></div>
  <div id="error" class="small" style="color:#f87171; margin-bottom:12px;"></div>
  <table id="students"><thead><tr>
    <th>学生</th><th>群数</th><th>消息数</th><th>朗读评分</th><th>最近总分</th><th>转人工</th><th>最后活跃</th>
  </tr></thead><tbody></tbody></table>
  <section id="detail"></section>
</main>
<script>
var currentGroup = '';
function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function shortTime(t) { return t ? new Date(t).toLocaleString() : '—'; }
function shortDay(t) { return t ? new Date(t).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''; }
async function loadGroups() {
  try {
    var res = await fetch('/admin/api/groups');
    var groups = await res.json();
    var select = document.getElementById('groupFilter');
    select.innerHTML = '<option value="">全部群</option>' + (Array.isArray(groups) ? groups.map(function (g) {
      return '<option value="' + esc(g.groupId) + '">' + esc(g.name || g.groupId) + '（' + g.studentCount + '人/' + g.messageCount + '条）</option>';
    }).join('') : '');
  } catch (e) {
    document.getElementById('groupFilter').innerHTML = '<option value="">全部群</option>';
  }
}
async function loadStudents() {
  try {
    currentGroup = document.getElementById('groupFilter').value;
    var url = '/admin/api/students' + (currentGroup ? '?groupId=' + encodeURIComponent(currentGroup) : '');
    var res = await fetch(url);
    var students = await res.json();
    document.getElementById('error').textContent = '';
    document.getElementById('detail').innerHTML = '';
    var tbody = document.querySelector('#students tbody');
    tbody.innerHTML = (Array.isArray(students) ? students.map(function (s) {
      return '<tr class="student" data-userid="' + esc(s.userId) + '">' +
        '<td><b>' + esc(s.displayName || s.userId) + '</b> <span class="small">' + (s.displayName ? s.userId : '') + '</span></td>' +
        '<td>' + (currentGroup ? 1 : s.groups.length) + '</td><td>' + s.messageCount + '</td><td>' + s.assessmentCount + '</td>' +
        '<td>' + (s.latestAssessmentTotal ?? '—') + '</td><td>' + s.handoffCount + '</td>' +
        '<td>' + shortTime(s.lastSeen) + '</td></tr>';
    }).join('') : '') || '<tr><td colspan="7">暂无学生</td></tr>';
    Array.prototype.forEach.call(tbody.querySelectorAll('tr.student'), function (tr) {
      tr.addEventListener('click', function () {
        window.location.href = '/admin?student=' + encodeURIComponent(tr.getAttribute('data-userid'));
      });
    });
    var cards = document.getElementById('cards');
    cards.innerHTML =
      '<div class="card">学生数<b>' + students.length + '</b></div>' +
      '<div class="card">总消息<b>' + students.reduce(function (a, s) { return a + s.messageCount; }, 0) + '</b></div>' +
      '<div class="card">评分次数<b>' + students.reduce(function (a, s) { return a + s.assessmentCount; }, 0) + '</b></div>';
  } catch (e) {
    document.getElementById('error').textContent = '加载学生列表失败：' + e;
  }
}
function scoreChart(points) {
  if (!points || points.length === 0) return '<p class="small">暂无评分数据</p>';
  if (points.length === 1) return '<p>最近总分：<b>' + points[0].total + '</b> 分（' + shortDay(points[0].t) + '），再多练几次就会出现曲线。</p>';
  var w = 640, h = 180, pad = 30;
  function x(i) { return pad + (i * (w - pad * 2)) / (points.length - 1); }
  function y(v) { return h - pad - (v / 100) * (h - pad * 2); }
  var line = points.map(function (p, i) { return (i === 0 ? 'M' : 'L') + x(i).toFixed(1) + ',' + y(p.total).toFixed(1); }).join(' ');
  var circles = points.map(function (p, i) {
    return '<circle cx="' + x(i).toFixed(1) + '" cy="' + y(p.total).toFixed(1) + '" r="3.5" fill="#38bdf8"><title>' + shortDay(p.t) + ' ' + p.total + '分</title></circle>';
  }).join('');
  var labels = points.map(function (p, i) {
    return '<text x="' + x(i).toFixed(1) + '" y="' + (h - 6) + '" font-size="10" text-anchor="middle" fill="#94a3b8">' + shortDay(p.t) + '</text>';
  }).join('');
  return '<svg width="' + w + '" height="' + h + '"><polyline points="' + points.map(function (p, i) { return x(i).toFixed(1) + ',' + y(p.total).toFixed(1); }).join(' ') + '" fill="none" stroke="#38bdf8" stroke-width="2"/><path d="' + line + '" fill="none" stroke="#38bdf8" stroke-width="2"/>' + circles + labels + '</svg>';
}
async function openStudent(userId) {
  try {
  var url = '/admin/api/students/' + encodeURIComponent(userId) + (currentGroup ? '?groupId=' + encodeURIComponent(currentGroup) : '');
  var res = await fetch(url);
  var d = await res.json();
  var points = d.assessments.slice().reverse().map(function (a) {
    return { t: a.createdAt, total: a.data.total };
  }).filter(function (p) { return typeof p.total === 'number'; });
  var groups = d.groups.map(function (g) { return '<span class="tag">' + esc(g.name || g.groupId) + '</span>'; }).join('');
  var stats = d.problemStats.map(function (p) { return '<span class="tag">' + esc(p.keyword) + ' ×' + p.count + '</span>'; }).join('');
  var problemDetails = [];
  d.assessments.forEach(function (a) {
    (a.data.improvements || []).forEach(function (item) {
      problemDetails.push('<li><b>' + shortDay(a.createdAt) + '｜' + esc(a.data.level || '') + ' ' + esc(a.data.lesson || '') + '（总分 ' + (a.data.total ?? '—') + '）</b>：' + esc(item) + '</li>');
    });
  });
  var scopeNote = '';
  var chartNote = '';
  var emptyNote = '';
  if (currentGroup) {
    var opt = document.querySelector('#groupFilter option[value="' + currentGroup + '"]');
    var gname = opt ? opt.textContent : currentGroup;
    scopeNote = '（当前只看群：' + esc(gname) + '）';
    if (d.overall) {
      if (d.overall.assessmentCount > 0) {
        chartNote = '<p class="small">该群暂无评分，全部群有 ' + d.overall.assessmentCount + ' 次，切到“全部群”查看。</p>';
        emptyNote = '（全部群有 ' + d.overall.assessmentCount + ' 次，切到“全部群”查看）';
      }
      scopeNote += ' 全部群合计：评分 ' + d.overall.assessmentCount + ' 次，转人工 ' + d.overall.handoffCount + ' 次';
    }
  }
  var assessments = d.assessments.map(function (a) {
    var dims = a.data.dimensions || {};
    var comments = a.data.dimensionComments || {};
    var improves = (a.data.improvements || []).map(function (i) { return '<li>' + esc(i) + '</li>'; }).join('');
    var drills = (a.data.saturationDrills || []).map(function (i) { return '<li>' + esc(i) + '</li>'; }).join('');
    return '<details><summary>' + shortTime(a.createdAt) + '｜' + esc(a.data.level || '') + ' ' + esc(a.data.lesson || '') +
      '｜总分 ' + (a.data.total ?? '—') + '（' + esc(a.data.grade || '') + '）</summary>' +
      '<p class="small">转写：' + esc(a.data.transcript || '') + '</p>' +
      '<p class="small">课文：' + esc(a.data.expectedText || '') + '</p>' +
      '<p>流利度 ' + (dims.fluency ?? '—') + '/30（' + esc(comments.fluency || '') + '）<br>' +
      '发音 ' + (dims.pronunciation ?? '—') + '/20（' + esc(comments.pronunciation || '') + '）<br>' +
      '连读 ' + (dims.connectedSpeech ?? '—') + '/20（' + esc(comments.connectedSpeech || '') + '）<br>' +
      '语调 ' + (dims.intonation ?? '—') + '/15（' + esc(comments.intonation || '') + '）<br>' +
      '重音 ' + (dims.stress ?? '—') + '/15（' + esc(comments.stress || '') + '）</p>' +
      (improves ? '<b>需要提升：</b><ul>' + improves + '</ul>' : '') +
      (drills ? '<b>建议饱和攻击：</b><ul>' + drills + '</ul>' : '') +
      '</details>';
  }).join('') || '<p class="small">暂无评分记录' + emptyNote + '</p>';
  var memories = d.memories.map(function (m) { return '<li><b>' + esc(m.kind) + '</b>：' + esc(m.content.slice(0, 150)) + '</li>'; }).join('');
  var messages = d.messages.map(function (m) {
    return '<li>[' + shortTime(m.messageTime) + '] <b>' + esc(m.text.slice(0, 80)) + '</b>' +
      (m.reply ? ' → ' + esc(m.reply.slice(0, 80)) : '') + '</li>';
  }).join('');
  document.getElementById('detail').innerHTML =
    '<h2>' + esc(d.displayName || d.userId) + (d.displayName ? '（' + esc(d.userId) + '）' : '') +
    '：评分 ' + d.assessmentCount + ' 次，转人工 ' + d.handoffCount + ' 次' + scopeNote + '</h2>' +
    '<div>' + groups + '</div>' +
    '<h3>总分趋势</h3>' + scoreChart(points) + chartNote +
    '<h3>发音问题统计</h3>' + (stats || '<p class="small">暂无问题记录</p>') +
    (problemDetails.length ? '<h3>详细问题记录</h3><ul>' + problemDetails.join('') + '</ul>' : '') +
    '<h3>评分明细（点开看每次完整内容）</h3>' + assessments +
    '<h3>记忆</h3><ul>' + (memories || '<li>暂无</li>') + '</ul>' +
    '<h3>问题积累（最近 100 条）</h3><ul>' + (messages || '<li>暂无</li>') + '</ul>';
  window.scrollTo(0, 0);
  } catch (e) {
    document.getElementById('error').textContent = '加载学生详情失败：' + e;
  }
}
var urlParams = new URLSearchParams(window.location.search);
var detailStudent = urlParams.get('student');
if (detailStudent) {
  document.getElementById('backLink').innerHTML = '<p><a href="/admin">← 返回列表</a></p>';
  document.getElementById('groupFilter').style.display = 'none';
  document.getElementById('cards').style.display = 'none';
  document.querySelector('#students').style.display = 'none';
  openStudent(detailStudent);
} else {
  loadGroups().then(loadStudents).catch(function () { loadStudents(); });
}
</script>
</body>
</html>`;

export function registerAdminDataRoutes(app: FastifyInstance, stats: StudentStatsService): void {
  app.get('/admin', async (_request, reply) => {
    return reply
      .type('text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(ADMIN_HTML);
  });
  app.get('/admin/api/groups', async () => stats.listGroups());
  app.get('/admin/api/students', async (request) => {
    const query = request.query as { groupId?: string };
    return stats.listStudents(query.groupId || undefined);
  });
  app.get('/admin/api/assessments', async (request) => {
    const query = request.query as { limit?: string };
    const limit = Number(query.limit ?? 50);
    return stats.listAssessments(Number.isFinite(limit) ? limit : 50);
  });
  app.get('/admin/api/students/:userId', async (request) => {
    const params = request.params as { userId: string };
    const query = request.query as { groupId?: string };
    return stats.studentDetail(params.userId, query.groupId || undefined);
  });
}

export async function registerAdminRoutes(
  app: FastifyInstance,
  stats: StudentStatsService,
): Promise<void> {
  registerAdminDataRoutes(app, stats);
}
