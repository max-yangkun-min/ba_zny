// Production UI and real PA HTTP/SQLite. BA/SuperWork authorization and settings are fixtures.
// Run from apps/personal-agent after pnpm build:
// pnpm exec tsx tests/connector-settings.browser.mjs --no-listen
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {createApp} from '../server/index.ts';
const require=createRequire(new URL('../../../web/e2e-sdk/package.json',import.meta.url));
const {chromium,expect}=require('@playwright/test');
const directory=mkdtempSync(join(tmpdir(),'pa-settings-browser-'));
const output=resolve(process.env.PA_CONNECTOR_EVIDENCE_DIR ?? '/tmp/pa-connector-settings-evidence');mkdirSync(output,{recursive:true});rmSync(join(output,'result.json'),{force:true});
const definition=JSON.parse(readFileSync('../../builtin/connectors/feishu/guide.json','utf8'));
const config={dataDir:directory,baUrl:'http://ba.invalid',publicUrl:'http://127.0.0.1',port:0};
const {app,engine,store}=await createApp(config);
engine.wake=()=>{};engine.prepareMain=()=>{};
store.saveUser({id:'alice',name:'本地验收',avatar:null},'test-only');
const name='connector.builtin.feishu', names=[name];let connected=false;
const settings={[name]:{available:true,connection_id:'fixture-connection',ack_reaction:false,ack_reaction_available:false,items:[]}};
const token=store.ensureManagedPushToken('alice','fixture-connection',name,'feishu');store.markManagedPushBound('alice','fixture-connection',token.id);
const authorization=()=>({app_id:connected?'fixture-app':undefined,label:'本地测试',user_authorized:connected,provider:'feishu',enabled:true,capabilities:[],selected_capabilities:[],permissions:[],phase:'ready',connection_id:'fixture-connection',connected,delivery_bound:connected,subscription_state:'enabled'});
const connection=()=>({status:connected?'connected':'disconnected',account_label:'本地测试',verified_at:''});
engine.blade.client=()=>({json:async(_method,path)=>path==='/api/connectors'?{connectors:[{name,display_name:'飞书',available:true,source:'builtin',operations:1,connection:connection()}]}:{name,config:{state:'configured',schema:null,values:{},write_only:[],revision:null},connection:connection(),authorization:{type:'device'}},auth:{getMe:async()=>({id:'alice',display_name:'本地验收',is_admin:false}),subaccounts:async()=>({items:[]})},connectors:{
 guide:async()=>({questionnaire:definition,content:'说明书',description:'飞书'}),rules:async()=>({groups:[]}),authorization:async()=>authorization(),
 authorize:async()=>{connected=true;return authorization();},
 pushSettings:async()=>structuredClone(settings[name]),setPushSettings:async(_name,changes,options)=>{assert.equal(options.expectedConnectionId,'fixture-connection');Object.assign(settings[name],changes);return structuredClone(settings[name]);},
}});
const base=await app.listen({host:'127.0.0.1',port:0});config.publicUrl=base;
const browser=await chromium.launch({headless:true,channel:'chrome'});
const context=await browser.newContext({viewport:{width:1280,height:1000}});
await context.addCookies([{name:'pa_session',value:store.login('alice','alice',true),url:base}]);
const page=await context.newPage();page.setDefaultTimeout(5000);const errors=[];page.on('pageerror',error=>errors.push(error.message));
try {
 await page.goto(base);await page.getByRole('button',{name:'设置',exact:true}).first().click();await page.getByRole('button',{name:'连接器',exact:true}).click();
 await page.locator('.connector-card').filter({hasText:'飞书'}).click();
 await page.getByRole('button',{name:'连接飞书',exact:true}).click();
 const firstDialog=page.getByRole('dialog',{name:'飞书连接设置',exact:true});await expect(firstDialog.getByRole('combobox')).toHaveCount(5);assert.equal(store.rules('alice').length,0);await firstDialog.getByRole('button',{name:'关闭',exact:true}).click();
 await page.getByRole('tab',{name:'助手偏好'}).click();
 await expect(page.getByText('响应程度（默认）',{exact:true})).toBeVisible();
 const start=Date.now();await page.getByRole('button',{name:'重新设置',exact:true}).click();
 const dialog=page.getByRole('dialog',{name:'飞书连接设置',exact:true});
 await expect(dialog.getByRole('combobox')).toHaveCount(5,{timeout:1000});
 const elapsed=Date.now()-start;assert.ok(elapsed<1000,`form opens in ${elapsed}ms`);
 await expect(dialog.getByRole('combobox',{name:'飞书消息响应程度'})).toContainText('积极');
 await dialog.getByRole('button',{name:'关闭',exact:true}).click();assert.equal(store.rules('alice').length,0);
 const obsolete=['飞书群里有人 @ 我时直接回复，尽量帮我处理','飞书回复用轻松语气，多用表情'];
 for(const text of obsolete)store.addRule('alice',text,name);
 await page.getByRole('button',{name:'重新设置',exact:true}).click();
 await dialog.getByRole('combobox',{name:'飞书消息响应程度'}).click();
await page.getByRole('option',{name:'消极',exact:true}).click();
 await dialog.getByRole('combobox',{name:'PA 消息同步到飞书'}).click();await page.getByRole('option',{name:'只同步需要我处理的',exact:true}).click();
 await dialog.getByRole('combobox',{name:'发给机器人的消息先回表情'}).click();await page.getByRole('option',{name:'开启（默认）',exact:true}).click();
 for(const text of obsolete)await expect(dialog.getByRole('listitem').filter({hasText:text})).toBeVisible();
 await page.screenshot({path:join(output,'questionnaire.png'),fullPage:true,animations:'disabled'});
 await dialog.getByRole('button',{name:'保存设置',exact:true}).click();await expect(dialog).toHaveCount(0);
 assert.equal(store.rules('alice').length,3);assert.equal(store.userPreferences('alice').feishuMessageSync,'needed');assert.equal(settings[names[0]].ack_reaction,true);
 await expect(page.getByRole('status').filter({hasText:'已保存。已删除旧规则：'})).toBeVisible();
 for(const text of obsolete)assert.ok(!store.rules('alice').some(rule=>rule.text===text));
 await expect(page.getByText('消极；只收不回，在汇总里告诉我。',{exact:true})).toBeVisible();
 await page.getByRole('button',{name:'重新设置',exact:true}).click();await expect(dialog.getByRole('combobox',{name:'飞书消息响应程度'})).toContainText('消极');
 await dialog.getByRole('button',{name:'关闭',exact:true}).click();await page.reload();
 await page.getByRole('button',{name:'设置',exact:true}).first().click();await page.getByRole('button',{name:'连接器',exact:true}).click();await page.locator('.connector-card').filter({hasText:'飞书'}).click();await page.getByRole('tab',{name:'助手偏好'}).click();
 await expect(page.getByText('消极；只收不回，在汇总里告诉我。',{exact:true})).toBeVisible();
 await page.setViewportSize({width:390,height:844});await page.getByRole('button',{name:'重新设置',exact:true}).click();await expect(dialog.getByRole('combobox')).toHaveCount(5);await page.screenshot({path:join(output,'questionnaire-mobile.png'),fullPage:true,animations:'disabled'});await dialog.getByRole('button',{name:'关闭',exact:true}).click();
 await page.setViewportSize({width:1280,height:1000});await page.getByRole('tab',{name:'消息推送'}).click();
 await expect(page.getByRole('combobox',{name:'同步到飞书',exact:true})).toContainText('只同步需要我处理的');
 await page.getByRole('combobox',{name:'同步到飞书',exact:true}).click();await page.getByRole('option',{name:'全部同步',exact:true}).click();
 await expect.poll(()=>store.userPreferences('alice').feishuMessageSync).toBe('all');
 await expect(page.getByRole('status').filter({hasText:/^已保存$/})).toBeVisible();
 const main=store.main('alice');store.insertMessage('alice','assistant','同步失败验收',[],{source:main.id});await engine.feishuForwarding.tick();
 await page.reload();await page.getByRole('button',{name:'设置',exact:true}).first().click();await page.getByRole('button',{name:'连接器',exact:true}).click();await page.locator('.connector-card').filter({hasText:'飞书'}).click();await page.getByRole('tab',{name:'消息推送'}).click();
 await expect(page.getByRole('combobox',{name:'同步到飞书',exact:true})).toContainText('全部同步');
 await expect(page.getByText(/最近一条消息没能同步到飞书：/)).toBeVisible();await page.screenshot({path:join(output,'forwarding.png'),fullPage:true,animations:'disabled'});
 assert.deepEqual(errors,[]);writeFileSync(join(output,'result.json'),JSON.stringify({elapsed,rules:store.rules('alice'),settings:store.userPreferences('alice'),errors},null,2));
 console.log(JSON.stringify({elapsed,rules:store.rules('alice').length,errors}));
} catch(error) {console.error(error);await page.screenshot({path:join(output,'failure.png'),fullPage:true,animations:'disabled'});throw error;} finally {await browser.close();await app.close();rmSync(directory,{recursive:true,force:true});}
