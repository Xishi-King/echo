import { themeWorkspacePage } from './workspace-theme.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  enrollmentErrorMessage,
  type ClassEnrollmentService,
} from '../class-ops/enrollment-service.js';

export function registerEnrollmentRoutes(
  app: FastifyInstance,
  service: ClassEnrollmentService,
  actor: (q: FastifyRequest) => string | undefined,
  canBind: (q: FastifyRequest, groupId: string) => boolean = () => false,
): void {
  const writable = (q: FastifyRequest) => {
    if (
      !actor(q) ||
      q.headers['sec-fetch-site'] === 'cross-site' ||
      !q.headers['content-type']?.startsWith('application/json')
    )
      return false;
    if (q.headers.origin) {
      try {
        const u = new URL(q.headers.origin);
        if (!['http:', 'https:'].includes(u.protocol) || u.host !== q.headers.host) return false;
      } catch {
        return false;
      }
    }
    return true;
  };
  app.get('/admin/classes/new', async (_q, r) =>
    r.header('cache-control', 'no-store').type('text/html; charset=utf-8').send(ENROLLMENT_PAGE),
  );
  app.post('/admin/api/class-enrollment/mst-preview', async (q, r) => {
    const body = z
      .object({ groupId: z.string().regex(/^\d{5,12}$/u) })
      .strict()
      .safeParse(q.body);
    if (!writable(q)) return r.code(403).send({ error: '请使用现有个人账号登录后操作。' });
    if (!body.success) return r.code(400).send({ error: '请从班级设置查找迈斯通班级。' });
    if (!canBind(q, body.data.groupId))
      return r.code(403).send({ error: '请从可管理的班级设置发起接入。' });
    try {
      return await service.previewMstBinding(actor(q)!, body.data.groupId);
    } catch (e) {
      return r.code(409).send({ error: enrollmentErrorMessage(e) });
    }
  });
  app.post('/admin/api/class-enrollment/mst-confirm', async (q, r) => {
    const body = z.object({ id: z.uuid() }).strict().safeParse(q.body);
    if (!writable(q)) return r.code(403).send({ error: '请使用现有个人账号登录后操作。' });
    if (!body.success) return r.code(400).send({ error: '请重新查找迈斯通班级。' });
    try {
      if (!canBind(q, service.mstBindingGroup(actor(q)!, body.data.id)))
        return r.code(403).send({ error: '当前账号无法修改这个班级。' });
      return await service.confirmMstBinding(actor(q)!, body.data.id);
    } catch (e) {
      return r.code(409).send({ error: enrollmentErrorMessage(e) });
    }
  });
  app.get('/admin/classes/new.js', async (_q, r) =>
    r.type('application/javascript; charset=utf-8').send(ENROLLMENT_SCRIPT),
  );
  app.post('/admin/api/class-enrollment/preview', async (q, r) => {
    const body = z
      .object({ text: z.string().min(1).max(30000), id: z.uuid().optional() })
      .strict()
      .safeParse(q.body);
    if (!writable(q)) return r.code(403).send({ error: '请使用现有个人账号登录后操作。' });
    if (!body.success) return r.code(400).send({ error: '请粘贴班级资料。' });
    try {
      return await service.preview(actor(q)!, body.data.text, body.data.id);
    } catch (e) {
      return r.code(409).send({ error: enrollmentErrorMessage(e) });
    }
  });
  for (const action of ['confirm', 'cancel'] as const)
    app.post('/admin/api/class-enrollment/' + action, async (q, r) => {
      const body = z.object({ id: z.uuid() }).strict().safeParse(q.body);
      if (!writable(q)) return r.code(403).send({ error: '请使用现有个人账号登录后操作。' });
      if (!body.success) return r.code(400).send({ error: '请重新生成开班预览。' });
      try {
        if (action === 'cancel') {
          service.cancel(actor(q)!, body.data.id);
          return { cancelled: true };
        }
        return await service.confirm(actor(q)!, body.data.id);
      } catch (e) {
        return r.code(409).send({ error: enrollmentErrorMessage(e) });
      }
    });
}

export const ENROLLMENT_PAGE =
  themeWorkspacePage(String.raw`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Echo｜新增班级</title><style>
*{box-sizing:border-box}body{margin:0;background:#0f172a;color:#e2e8f0;font:16px/1.65 system-ui,"Microsoft YaHei",sans-serif}main{max-width:920px;margin:24px auto;padding:20px}a{color:#7dd3fc}section{background:#1e293b;border:1px solid #475569;padding:22px;border-radius:14px;margin:18px 0}textarea{width:100%;min-height:280px;resize:vertical;background:#0f172a;color:#f1f5f9;border:1px solid #64748b;border-radius:9px;padding:14px;font:inherit}button{padding:11px 18px;margin:10px 8px 0 0;border:0;border-radius:8px;background:#38bdf8;color:#082f49;font:inherit;cursor:pointer}button:disabled{opacity:.5;cursor:wait}.secondary{background:#475569;color:#fff}.error{color:#fda4af}.note{color:#cbd5e1}pre{white-space:pre-wrap;overflow-wrap:anywhere}h1{font-size:26px}h2{font-size:21px}.tags{color:#a7f3d0}@media(max-width:600px){main{padding:12px}section{padding:16px}button{width:100%}}
</style></head><body><main><a href="/admin/classes">返回班级设置</a> · <a href="/admin/ops">班级运营</a><h1>新增班级</h1><p>粘贴资料，Echo帮你整理核对。确认一次后开通，无需改文件或重启机器人。</p><section><label for="classInfo">班级资料／补充说明</label><textarea id="classInfo" placeholder="班级名称：M1-XXXX 秋季班&#10;QQ群号：填写群号&#10;上课时间：周五晚上、周六下午&#10;文本课老师：老师姓名&#10;表演课老师：老师姓名&#10;助教：助教姓名（同名时可补QQ）&#10;APP数据达标要求：90分钟，300次，80%&#10;班级名单：&#10;学生姓名，每人一行"></textarea><p class="note">也可以像聊天一样补充“助教换成……”“达标线改成……”。提供的名单作为本班在读，后台其他人设为本班非在读，不影响其他班。</p><button id="previewButton">整理并预览</button><button id="cancelButton" class="secondary" hidden>取消这次开班</button><p id="state" role="status"></p><p id="error" class="error" role="alert"></p></section><section id="preview" hidden><h2>开班预览</h2><div id="previewContent"></div><button id="confirmButton" disabled>确认开通</button></section><section id="result" hidden><h2>开通结果</h2><pre id="resultContent"></pre><button id="downloadButton" hidden>下载助教登录信息</button><a href="/admin/ops">返回看板</a></section></main><script src="/admin/classes/new.js"></script></body></html>`);

export const ENROLLMENT_SCRIPT = String.raw`'use strict';
var draft=null,busy=false,loginText='';
function el(id){return document.getElementById(id);}
function line(text,cls){var p=document.createElement('p');p.textContent=text;if(cls)p.className=cls;el('previewContent').append(p);}
async function api(action,body){var r=await fetch('/admin/api/class-enrollment/'+action,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});if(r.status===401){location.href='/admin/login';throw Error('请先登录');}var d=await r.json();if(!r.ok)throw Error(d.error||'操作暂未完成');return d;}
async function run(fn){if(busy)return;busy=true;el('error').textContent='';el('previewButton').disabled=true;el('confirmButton').disabled=true;el('cancelButton').disabled=true;try{await fn();}catch(e){el('error').textContent=e.message||'操作失败';el('state').textContent='未确认的资料不会开通。';}finally{busy=false;el('previewButton').disabled=false;el('cancelButton').disabled=false;}}
el('classInfo').addEventListener('input',function(){el('confirmButton').disabled=true;el('state').textContent=draft?'资料已修改，请重新整理预览。':'';});
el('previewButton').addEventListener('click',function(){run(async function(){el('state').textContent='正在核对群资料、老师助教和名单，请稍候……';draft=await api('preview',{text:el('classInfo').value,...(draft?{id:draft.id}:{})});el('preview').hidden=false;el('result').hidden=true;el('cancelButton').hidden=false;el('previewContent').replaceChildren();line((draft.classCode||'新班')+'｜'+(draft.name||''));if(draft.groupId)line('QQ群：'+draft.groupId);if(draft.schedule)line('上课时间：'+draft.schedule);draft.staff.forEach(function(s){line(s.role+'：'+s.name+(s.matched?'':'（QQ待核对）'));});line('本班在读 '+draft.active+' 人，QQ已匹配 '+draft.matched+' 人。');if(draft.unmatched.length)line('QQ待核对：'+draft.unmatched.join('、'));if(draft.inactive.length)line('非本班在读（仅影响本班）：'+draft.inactive.join('、'));line('APP达标线：'+draft.thresholds.minutes+'分钟／'+draft.thresholds.recordings+'次／'+draft.thresholds.validRate+'%');line('默认开启：'+draft.defaults.join('、'),'tags');line('APP数据：'+(draft.appConnected?'已找到对应班级':'待接入'));draft.warnings.forEach(function(s){line(s,'note');});draft.missing.forEach(function(s){line('还需要：'+s,'error');});el('confirmButton').disabled=!draft.ready;el('state').textContent=draft.ready?'核对预览后，点击一次“确认开通”。':'直接在上方补充缺少的信息，再点整理预览。';});});
function showResult(r){el('result').hidden=false;el('preview').hidden=true;el('cancelButton').hidden=true;el('state').textContent=r.message;var text=r.message+'\n'+(r.unmatched.length?'QQ待核对：'+r.unmatched.join('、')+'\n':'')+(r.runtimeApplied?'APP数据：'+(r.appConnected?'已接入':'待接入')+'\n日精进、接龙：已开启\n':'实时接入暂未完成，请点击下方按钮重新检查，不会重复新增班级。\n')+'看板：https://10-2-0-10.tailf431df.ts.net/admin/ops\n';loginText='Echo 班级看板登录信息\n\n班级：'+r.classCode+'\n网址：https://10-2-0-10.tailf431df.ts.net/admin/ops\n账号：'+r.account.username+'\n'+(r.account.created?'初始密码：'+r.account.initialPassword+'\n首次登录后，请修改个人密码。':'沿用本人原来的密码，未修改。');el('resultContent').textContent=text+'\n'+loginText;el('downloadButton').hidden=false;var retry=el('retryActivation');if(!retry){retry=document.createElement('button');retry.id='retryActivation';retry.textContent='重新检查接入';el('result').append(retry);}retry.hidden=r.runtimeApplied;retry.onclick=function(){run(async function(){showResult(await api('confirm',{id:r.id}));});};draft=null;}
el('confirmButton').addEventListener('click',function(){run(async function(){if(!draft||!draft.ready)return;el('state').textContent='正在开通，请勿重复提交……';showResult(await api('confirm',{id:draft.id}));});});
el('cancelButton').addEventListener('click',function(){run(async function(){if(draft)await api('cancel',{id:draft.id});draft=null;el('preview').hidden=true;el('cancelButton').hidden=true;el('state').textContent='已取消，原有班级没有变化。';});});
el('downloadButton').addEventListener('click',function(){var url=URL.createObjectURL(new Blob([loginText],{type:'text/plain;charset=utf-8'})),a=document.createElement('a');a.href=url;a.download='Echo助教登录信息.txt';a.click();setTimeout(function(){URL.revokeObjectURL(url);},1000);});`;
