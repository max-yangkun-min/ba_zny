// Run against local production builds served on 4876 (PA) and 4877 (BA, SPA fallback).
// Intercepts every API and blocks external hosts. These are UI fixtures, not E2E authorization.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
const require = createRequire(new URL('../../../web/e2e-sdk/package.json', import.meta.url));
const { chromium } = require('@playwright/test');
import fs from 'node:fs';
const out=process.env.CONNECTOR_DETAIL_EVIDENCE_DIR || '/tmp/connector-detail-redesign-evidence';
fs.mkdirSync(out,{recursive:true});
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
const results=[];
const review=process.env.CONNECTOR_DETAIL_REVIEW==='1';
const feishuRules=JSON.parse(fs.readFileSync(new URL('../../../apps/personal-agent/tests/fixtures/feishu-rules.fixture.json',import.meta.url),'utf8'));
fs.writeFileSync(`${out}/metadata.json`,JSON.stringify({source:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),workingTree:!!execFileSync('git',['status','--porcelain'],{encoding:'utf8'}).trim(),chrome:browser.version(),fixture:feishuRules.source,review,api:'local fixtures; no external authorization or runner execution'},null,2));
const names={feishu:'飞书','qq-mail':'QQ 邮箱','netease-mail':'网易邮箱',github:'GitHub',browser:'业务账号'};
for(const host of (review?['pa']:process.env.CONNECTOR_DETAIL_HOST ? [process.env.CONNECTOR_DETAIL_HOST] : ['pa','ba']))for(const theme of ['dark','light'])for(const touch of [false,true])for(const provider of (review?['feishu','netease-mail','github']:(process.env.CONNECTOR_DETAIL_PROVIDER?[process.env.CONNECTOR_DETAIL_PROVIDER]:['feishu','qq-mail','netease-mail','github','browser'])))for(const state of (process.env.CONNECTOR_DETAIL_STATE?[process.env.CONNECTOR_DETAIL_STATE]:['connected','attention','disconnected'])){
 if(review && ((theme==='dark')===touch || state!==(provider==='feishu'?'attention':'connected')))continue;
 const name=`connector.${provider==='browser'?'personal':'builtin'}.${provider}`;
 const id=[host,theme,touch?'touch':'desktop',provider,state].join('-');
 const ctx=await browser.newContext({viewport:touch?{width:430,height:932}:{width:1400,height:1000},hasTouch:touch,isMobile:touch,colorScheme:theme});
 const page=await ctx.newPage();page.setDefaultTimeout(6000);const errors=[],requests=[];const actions=[];page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(r.resourceType()==='script')requests.push(new URL(r.url()).pathname)});
 const off=state==='disconnected',warn=state==='attention';
 const cap={id:'bot_send',name:'发送消息',status:warn?'permission_required':'available',identity:'bot',scopes:[],description:'发送消息',limitations:[]};
 const conn={name,display_name:names[provider],available:true,description:'你的应用与服务',source:provider==='browser'?'personal':'builtin',operations:12,active:false,authorization:['feishu','qq-mail','netease-mail','browser'].includes(provider)?{type:provider==='feishu'?'device':provider==='browser'?'browser':'managed',url:''}:null,connection:{status:off?'disconnected':warn&&['github','browser'].includes(provider)?'auth_required':'connected',account_label:off?'':provider.includes('mail')?'example@163.com':'示例账号 · 示例企业',verified_at:'2026-11-05T01:00:00Z',revision:1}};
 let auth={provider:provider==='feishu'?'feishu':provider,phase:off?'disconnected':'ready',connected:!off,enabled:!off,app_id:provider==='feishu'&&!off?'app':undefined,connection_id:off?undefined:'connection',label:conn.connection.account_label,capabilities:provider==='feishu'?[cap]:[],selected_capabilities:provider==='feishu'?[cap.id]:[],permissions:provider==='feishu'?[{scope:'im:message',name:'读取消息内容',identity:'bot',app_status:warn?'missing':'granted',template:true}]:[],permission_template:provider==='feishu'?{id:'standard',name:'推荐权限',source:'official'}:undefined,subscription_state:off?'not_bound':'enabled',user_authorized:!off,delivery_bound:!off,...(warn&&provider.includes('mail')?{error:{code:'AUTH_REQUIRED',message:'邮箱授权需要处理，请检查授权码。',retryable:true,trace_id:'visual-trace'}}:{})};
 const config={state:off?'required':'configured',schema:{type:'object',properties:{token:{type:'string',title:'访问令牌',description:'到原服务的账号设置中获取访问令牌。',writeOnly:true}},required:['token']},values:{},write_only:off?[]:['/token'],revision:'1',errors:[],reason:null};
 const view={name,connection:conn.connection,config,deviceAuthorization:provider==='feishu',managedAuthorization:provider.includes('mail'),browserAuthorization:provider==='browser'};
 const rules=provider==='feishu'?structuredClone(feishuRules):{groups:[{id:'read',label:'查看',description:'只读取，不改动任何内容',default:'allow',current:'allow',tools:['read'],tool_details:[{name:'read',label:'查看'}],category:provider==='feishu'?'im':undefined,category_name:'消息与群组',authorization:'authorized'},{id:'send',label:'发送',description:'对外发送，发出后无法撤回',default:'ask',current:'ask',tools:['send'],tool_details:[{name:'send',label:'发送消息'}],category:provider==='feishu'?'im':undefined,category_name:'消息与群组',authorization:warn?'required':'authorized'}]};
 const dataFor=(n,input={})=>{
 if(n==='snapshot')return {messages:[],tasks:[],works:[],conversations:[{id:'main',role:'main',status:'idle',title:'我的助手'}],cursor:0};
 if(n==='artifacts')return {items:[],nextCursor:null};
 if(['mods','modDrafts'].includes(n))return [];
 if(n==='connectors')return {connectors:[conn]};
 if(n==='connector')return view;
 if(n==='connectorDeviceAuthorization')return auth;
 if(n==='connectorRules')return rules;
 if(n==='rules')return {rules:[{id:'rule',text:'回复简洁友好，不加表情。',source:name}]};
 if(n==='pushTokens')return {tokens:[]};
 if(n==='connectorDiagnostics')return {connection:auth,audit_events:[{id:'event',message:'最近一次核验已完成',trace_id:'visual-trace'}]};
 if(n==='authorizeDeviceConnector'){actions.push(input.action);if(input.action==='pause')auth={...auth,subscription_state:'paused'};if(input.action==='resume')auth={...auth,subscription_state:'enabled'};return auth}
 return {};
 };
 await page.route('**/*',async route=>{
 const u=new URL(route.request().url());if(!['127.0.0.1','localhost'].includes(u.hostname))return route.abort();
 if(u.pathname==='/config.json')return route.fulfill({json:{}});
 if(u.pathname.startsWith('/connector-auth/'))return route.fulfill({contentType:'text/html',body:'<body style="font:16px sans-serif;padding:30px;background:#f6f7f9;color:#283445"><h2>业务系统登录</h2><p>本地浏览器验收：登录画面替身，不连接外部服务。</p><input placeholder="账号"><button>登录</button></body>'});
 if(!u.pathname.startsWith('/api/'))return route.continue();
 if(host==='pa'){
 if(u.pathname==='/api/auth/me')return route.fulfill({json:{user:{id:'visual-test',name:'界面验收',avatar:null}}});
 if(u.pathname.startsWith('/api/trpc/')){
 const keys=u.pathname.slice('/api/trpc/'.length).split(',');let input={};try{input=route.request().postDataJSON()??JSON.parse(u.searchParams.get('input')??'{}')}catch{}
 const res=keys.map((n,i)=>({result:{data:dataFor(n,input[i]??{})}}));return route.fulfill({json:u.searchParams.get('batch')==='1'?res:res[0]});}
 return route.fulfill({json:{}});
 }
 let data={};
 if(u.pathname==='/api/auth/me')data={id:'visual-test',username:'visual-test',display_name:'界面验收',token:'local-fixture',auth_type:'casdoor',avatar_url:null,is_admin:false};
 else if(u.pathname==='/api/users/me/profile')data={work_identity:[],primary_goal:[],coding_experience:null,result_preference:null,response_effort:3,onboarding_handled:true,updated_at:null};
 else if(u.pathname==='/api/chat-groups')data=[];
 else if(u.pathname==='/api/connectors')data={connectors:[conn]};
 else if(u.pathname.endsWith('/rules'))data=rules;
 else if(u.pathname.endsWith('/connection'))data=view;
 else if(u.pathname.endsWith('/authorization'))data=auth;
 else if(u.pathname.endsWith('/diagnostics'))data={connection:auth,audit_events:[]};
 else if(u.pathname.includes('/sessions'))data={sessions:[]};
 return route.fulfill({json:data});
 });
 try{
 await page.goto(`http://127.0.0.1:${host==='pa'?4876:4877}${host==='ba'?'/connectors':''}`,{waitUntil:'domcontentloaded'});
 if(host==='pa'){
 await (touch?page.getByRole('button',{name:'设置',exact:true}).last():page.getByRole('button',{name:'设置',exact:true}).first()).click();await page.getByRole('button',{name:'连接器',exact:true}).click();await page.locator('.connector-card').first().click();
 if(theme==='light')await page.evaluate(()=>{const e=document.createElement('div');e.className='mod-workspace';e.dataset.theme='light';e.hidden=true;document.body.append(e)});
 }else{
 await page.getByRole('button',{name:/^(管理连接|管理授权|连接)$/}).first().click();
 await page.evaluate(t=>{document.documentElement.dataset.theme=t},theme);
 }
 await page.locator('.connector-detail').waitFor();
 if(host==='ba' && await page.locator('html').getAttribute('data-theme')!==theme)throw Error('BA theme was not applied');
 await page.locator('.connector-detail > header').getByText({connected:'已连接',attention:'需要处理',disconnected:'未连接'}[state],{exact:true}).waitFor();
 if(!off&&!(warn&&['github','browser'].includes(provider)))await page.getByRole('radio',{name:'查看：放行'}).waitFor();
 if(off&&provider.includes('mail'))await page.getByLabel('邮箱地址',{exact:true}).waitFor();
 await page.screenshot({animations:'disabled',path:`${out}/${id}.png`});
 const overflow=await page.locator('.connector-detail').evaluate(e=>e.scrollWidth>e.clientWidth+1);
 if(overflow)throw Error('detail horizontal overflow');
 if(host==='pa' && state==='connected') {
  const tabs=page.getByRole('tab'); const count=await tabs.count();
  await page.locator('.connector-detail > header').evaluate(e=>{window.__connectorHeader=e});
  for(let i=1;i<count;i++) { await tabs.nth(i).click(); await page.screenshot({animations:'disabled',path:`${out}/${id}-tab-${i}.png`}); }
  if(count>1)await tabs.first().click();
  if(!await page.locator('.connector-detail > header').evaluate(e=>window.__connectorHeader===e))throw Error('tab switch replaced the detail header');
 }
 if(review){
  const shot=async suffix=>page.screenshot({animations:'disabled',path:`${out}/${id}-${suffix}.png`});
  const menu=async label=>{await page.getByRole('button',{name:'更多操作'}).click();await page.getByRole('menuitem',{name:label,exact:true}).click()};
  if(provider==='feishu'){
   if(await page.getByText('查看是哪些权限',{exact:true}).evaluate(e=>e.closest('details').open))throw Error('Permission details expanded by default');
   await page.getByRole('button',{name:'收起',exact:true}).click();await page.getByText('1 项权限待管理员开通',{exact:true}).waitFor();await shot('notice-collapsed');
   await page.getByRole('button',{name:'1 项权限待管理员开通 展开 ›',exact:true}).click();
   for(const [category,label] of [['消息与群组','表情回应'],['日历','查看'],['文档与演示','查看'],['任务','查看']]){
    const filter=page.getByRole('button',{name:category,exact:true});if(await filter.count()!==1)throw Error(`Duplicate category: ${category}`);
    await filter.click();await page.getByRole('radio',{name:`${label}：${label==='表情回应'?'问我':'放行'}`,exact:true}).waitFor();await shot(`category-${category}`);if(category==='日历'){await page.getByRole('radio',{name:'创建和修改：问我',exact:true}).scrollIntoViewIfNeeded();await shot('category-calendar-write')}
   }
   await page.getByRole('button',{name:'全部',exact:true}).click();await page.getByRole('radio',{name:'日历 · 查看：放行',exact:true}).waitFor();await shot('category-all');
   await page.getByRole('button',{name:'消息与群组',exact:true}).click();
   for(const [label,suffix] of [['飞书官方推荐权限','recommended-permissions'],['遇到问题？','help']]){
    await menu(label);await page.getByRole('button',{name:'返回飞书',exact:true}).waitFor();await shot(suffix);await page.getByRole('button',{name:'返回飞书',exact:true}).click();
   }
   for(const label of ['消息推送','助手偏好']){await page.getByRole('tab',{name:label,exact:true}).click();await shot(label);
    if(label==='消息推送'){
     const toggle=page.getByRole('switch',{name:'向助手推送',exact:true});
     if(await toggle.getAttribute('aria-checked')!=='true')throw Error('Push must initially be enabled');
     await toggle.click();await page.waitForFunction(()=>document.querySelector('[role=switch][aria-label=向助手推送]')?.getAttribute('aria-checked')==='false');await shot('push-paused');
     await toggle.click();await page.waitForFunction(()=>document.querySelector('[role=switch][aria-label=向助手推送]')?.getAttribute('aria-checked')==='true');
     if(actions.slice(-2).join(',')!=='pause,resume')throw Error('Push switch did not preserve pause/resume semantics');
    }}
   await page.getByRole('tab',{name:'使用规则',exact:true}).click();
  }
  await page.getByRole('button',{name:'更多操作'}).click();await page.getByRole('menu').waitFor();if(await page.getByRole('menuitem').count()!==await page.getByRole('menuitem').locator('small').count())throw Error('Menu item is missing its description');await shot('menu');await page.keyboard.press('Escape');
  const confirmations=provider==='feishu'?['在此助手中停用','移除连接并重新连接']:provider==='netease-mail'?['在此助手中停用','移除邮箱连接','更换账号']:['断开连接','更换账号'];
  for(const label of confirmations){await menu(label);await page.getByRole('alertdialog').waitFor();await shot(`confirm-${label}`);await page.getByRole('button',{name:'取消',exact:true}).last().click()}
 }
 const more=page.getByRole('button',{name:'更多操作'});await more.click();await page.getByRole('menu').waitFor();
 if(theme==='light'&&touch&&state==='connected')await page.screenshot({animations:'disabled',path:`${out}/${id}-menu.png`});
 await page.getByRole('menuitem',{name:'遇到问题？',exact:true}).click();await page.getByRole('button',{name:`返回${names[provider]}`,exact:true}).waitFor();
 if(theme==='dark'&&!touch&&state==='attention')await page.screenshot({animations:'disabled',path:`${out}/${id}-diagnostics.png`});
 await page.getByRole('button',{name:`返回${names[provider]}`,exact:true}).click();
 if(!off){await more.click();const item=page.getByRole('menuitem',{name:provider==='feishu'||provider.includes('mail')?'在此助手中停用':'断开连接',exact:true});await item.click();await page.getByRole('alertdialog').waitFor();if(theme==='light'&&touch&&state==='connected')await page.screenshot({animations:'disabled',path:`${out}/${id}-confirmation.png`});await page.getByRole('button',{name:'取消',exact:true}).last().click();}
 if(errors.length)throw Error(errors.join('; '));
 results.push({id,ok:true,errors,scriptRequests:requests});console.log('PASS',id);
 }catch(e){results.push({id,ok:false,error:e.message,errors});await page.screenshot({animations:'disabled',path:`${out}/${id}-failure.png`}).catch(()=>{});console.log('FAIL',id,e.message.slice(0,160));}
 await ctx.close();fs.writeFileSync(`${out}/matrix.json`,JSON.stringify(results,null,2));
}
await browser.close();console.log('RESULT',results.filter(r=>r.ok).length,'/',results.length);if(results.some(r=>!r.ok))process.exitCode=1;
