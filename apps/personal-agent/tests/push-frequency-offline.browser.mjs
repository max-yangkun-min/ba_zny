// Local Go/Python stack must run with BLADE_SERVICE_SUPERWORK_URL=''.
// pnpm build && pnpm exec tsx tests/push-frequency-offline.browser.mjs --no-listen
// Real BA HTTP + PA HTTP/SQLite/UI; direct handlers, no model/runner assertion.
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {createApp} from '../server/index.ts';
import {conversationTools} from '../server/tools.ts';
import {toolSource} from './support.ts';
const require=createRequire(new URL('../../../web/e2e-sdk/package.json',import.meta.url));
const {chromium,request,expect}=require('@playwright/test');
const baUrl=process.env.BA_OFFLINE_URL??'http://127.0.0.1:8020';
assert.ok(['127.0.0.1','localhost'].includes(new URL(baUrl).hostname),'only local test BA');
const output=resolve(process.env.PA_OFFLINE_EVIDENCE_DIR??'/tmp/pa-push-offline-evidence');mkdirSync(output,{recursive:true});
const auth=await request.newContext({baseURL:baUrl});
const html=await (await auth.get('/api/auth/login')).text();
const state=html.match(/name="state"\s+value="([^"]+)"/)?.[1];assert.ok(state,'mock login state');
assert.ok((await auth.post('/api/auth/login',{form:{state,username:'dev',password:'dev'},maxRedirects:0})).status()<400);
const identity=await auth.get('/api/auth/me');assert.equal(identity.status(),200,await identity.text());const me=await identity.json();assert.ok(me.token);
const directory=mkdtempSync(join(tmpdir(),'pa-offline-'));
const config={dataDir:directory,baUrl,publicUrl:'http://127.0.0.1',port:0};
const {app,engine,store}=await createApp(config);
engine.wake=()=>{};engine.prepareMain=()=>{};
store.saveUser({id:me.id,name:'离线降级验收',avatar:null},me.token);
store.saveUserPreferences(me.id,{developerMode:true}); // This fixture exercises developer-only push settings.
const client=engine.blade.client(me.id),main=store.main(me.id);let sessionId;
const results={scope:'real local BA without SW + PA HTTP/SQLite/UI; direct handlers, no LLM/runner execution',capabilities:[],tools:[],cleanup:{}};
const browser=await chromium.launch({headless:true,channel:'chrome'});
const context=await browser.newContext({viewport:{width:1440,height:1000}}),errors=[];
try{
 for(const slug of ['feishu','qq-mail','netease-mail','github'])for(const method of ['GET','PUT']){
  const response=await client.fetch(method,`/api/connectors/connector.builtin.${slug}/push-settings`,method==='PUT'?{body:JSON.stringify({group_digest:'1h'}),headers:{'Content-Type':'application/json'}}:undefined);
  const body=await response.json();assert.equal(response.status,200);assert.equal(body.available,false);assert.ok(body.reason);
  results.capabilities.push({slug,method,status:response.status,body});
 }
 // The local capability probe doesn't provision a sandbox: this is a direct handler fixture identity.
 sessionId='offline-capability-fixture';
 store.run('UPDATE conversations SET ba_id=? WHERE id=?',sessionId,main.id);store.createPushToken(me.id,'普通系统');
 const base=await app.listen({host:'127.0.0.1',port:0});config.publicUrl=base;
 await context.addCookies([{name:'pa_session',value:store.login(me.id),url:base}]);
 const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
 await page.goto(base);await page.getByRole('button',{name:'设置',exact:true}).first().click();await page.getByRole('button',{name:'推送接口',exact:true}).click();
 await expect(page.getByText('普通系统',{exact:true})).toBeVisible();await expect(page.getByRole('button',{name:'生成推送地址',exact:true})).toBeVisible();
 await expect(page.locator('.push-frequency')).toHaveCount(0);await expect(page.locator('.push-frequency-error')).toHaveCount(0);
 await page.screenshot({path:join(output,'push-offline.png'),fullPage:true});
 const tools=conversationTools(engine,store.conversation(main.id));
 for(const [name,input]of [['list_push_endpoints',{}],['set_push_frequency',{requestId:'offline-live-action',connector:'connector.builtin.feishu',item:'group_digest',value:'1h'}],['send_user_message',{requestId:'offline-live-publish',content:'当前环境未提供推送频率设置。7加8等于15，其他事情可以继续。'}]]){
  const source=toolSource(store,main.id),before=performance.now();
  const result=await tools.find(t=>t.name===name).handler(input,{sessionId,...source,signal:new AbortController().signal});
  assert.ok(!result.isError,JSON.stringify(result));if(name==='set_push_frequency')assert.equal(result.structuredContent.available,false);
  results.tools.push({name,duration_ms:Math.round(performance.now()-before),result});
 }
 assert.ok(store.messages(me.id).some(m=>m.role==='assistant'&&m.content.includes('7加8等于15')));
 await page.getByRole('button',{name:'关闭',exact:true}).click();
 await expect(page.getByText('当前环境未提供推送频率设置。7加8等于15，其他事情可以继续。',{exact:true})).toBeVisible();
 await page.screenshot({path:join(output,'main-after-unavailable.png'),fullPage:true});
 assert.deepEqual(errors,[]);results.browserErrors=errors;results.result='passed';
}finally{
 results.cleanup.baSessionCreated=false;
 await context.close();await browser.close();await auth.dispose();await app.close();rmSync(directory,{recursive:true,force:true});results.cleanup.localDataDeleted=true;
 writeFileSync(join(output,'result.json'),JSON.stringify(results,null,2));
}
console.log('PASS: '+output);
