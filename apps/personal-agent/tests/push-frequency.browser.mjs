// Local production UI + real PA HTTP/storage/tools; BA/SW are fixtures, no external service.
// Run from apps/personal-agent after pnpm build:
// pnpm exec tsx tests/push-frequency.browser.mjs --no-listen
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {createApp} from '../server/index.ts';
import {conversationTools} from '../server/tools.ts';
import {toolSource} from './support.ts';
const require=createRequire(new URL('../../../web/e2e-sdk/package.json',import.meta.url));
const {chromium,expect}=require('@playwright/test');
const directory=mkdtempSync(join(tmpdir(),'pa-push-browser-'));
const output=resolve(process.env.PA_PUSH_EVIDENCE_DIR ?? '/tmp/pa-push-frequency-evidence');mkdirSync(output,{recursive:true});rmSync(join(output,'result.json'),{force:true});
const config={dataDir:directory,baUrl:'http://ba.invalid',publicUrl:'http://127.0.0.1',port:0};
const {app,engine,store}=await createApp(config);
engine.wake=()=>{};engine.prepareMain=()=>{};
store.saveUser({id:'alice',name:'本地验收',avatar:null},'test-only');
store.saveUserPreferences('alice',{developerMode:true}); // This fixture exercises developer-only push settings.
const main=store.main('alice');store.run('UPDATE conversations SET ba_id=? WHERE id=?','fixture-main',main.id);
store.createPushToken('alice','普通系统');
const names=['connector.builtin.feishu','connector.builtin.qq-mail','connector.builtin.netease-mail'];
const settings={};let unavailable=false,failWrite=false,paused=false,writes=0,holdNextWrite=true,releaseWrite;
let writeStartedResolve;const writeStarted=new Promise(resolve=>{writeStartedResolve=resolve});
const option=(value,label,interval_seconds)=>({value,label,...(interval_seconds?{interval_seconds}:{})});
for(const name of names){
 const connection_id=`fixture-${name}`;
 const token=store.ensureManagedPushToken('alice',connection_id,name,name.endsWith('feishu')?'feishu':'email');store.markManagedPushBound('alice',connection_id,token.id);
 settings[name]={connection_id,...(name.endsWith('feishu')?{ack_reaction:false,ack_reaction_available:false}:{}),items:(name.endsWith('feishu')?[
  {id:'personal',description:'本人私聊和 @ 我；机器人实时事件不受影响',default:'realtime',value:'realtime',options:[option('realtime','实时（约20秒）',20),option('5m','每5分钟汇总',300),option('30m','每30分钟汇总',1800)]},
  {id:'group_digest',description:'其他群消息合并成摘要',default:'30m',value:'30m',options:[option('30m','每30分钟汇总',1800),option('1h','每小时汇总',3600),option('1d','每天一次',86400),option('off','不推送')]},
 ]:[
  {id:'new_mail',description:'普通来信',default:'realtime',value:'realtime',options:[option('realtime','实时',20),option('15m','每15分钟汇总',900),option('1h','每小时汇总',3600)]},
  {id:'bulk_digest',description:'订阅和通知类邮件',default:'5m',value:'5m',options:[option('5m','每5分钟汇总',300),option('1h','每小时汇总',3600),option('1d','每天一次',86400),option('off','不推送')]},
 ]).map(item=>({...item,next_push_at:Date.now()+item.options.find(option=>option.value===item.value).interval_seconds*1000}))};
}
const catalog=names.map((name,index)=>({name,display_name:['飞书','QQ 邮箱','网易邮箱'][index],available:true,source:'builtin',operations:1,connection:{status:'connected',account_label:'本地测试',verified_at:''}}));
engine.blade.client=()=>({json:async(_method,path)=>path==='/api/connectors'?{connectors:catalog}:{name:names.find(name=>path.includes(name)),config:{state:'configured',schema:null,values:{},write_only:[],revision:null},connection:{status:'connected',account_label:'本地测试',verified_at:''},authorization:{type:path.includes('feishu')?'device':'managed'}},auth:{getMe:async()=>({id:'alice',display_name:'本地验收',is_admin:false}),subaccounts:async()=>({items:[]})},connectors:{
 rules:async()=>({groups:[]}),
 authorization:async name=>({app_id:'fixture-app',label:'本地测试',user_authorized:true,provider:name.endsWith('feishu')?'feishu':'email',enabled:true,capabilities:[],selected_capabilities:[],permissions:[],phase:'ready',connection_id:settings[name].connection_id,connected:true,delivery_bound:true,subscription_state:paused?'paused':'enabled'}),
 pushSettings:async name=>{if(unavailable)return {available:false,reason:'当前未提供推送频率设置'};return {available:true,...structuredClone(settings[name])}},
 setPushSettings:async(name,changes,options)=>{writes++;if(holdNextWrite){holdNextWrite=false;await new Promise(resolve=>{releaseWrite=resolve;writeStartedResolve()})}assert.equal(options.expectedConnectionId,settings[name].connection_id);if(failWrite)throw new Error('fixture write rejected');for(const [id,value]of Object.entries(changes)){if(id==='ack_reaction'){assert.equal(typeof value,'boolean');settings[name].ack_reaction=value;continue;}const item=settings[name].items.find(i=>i.id===id);assert.ok(item.options.some(o=>o.value===value));item.value=value;item.next_push_at=value==='off'?null:Date.now()+item.options.find(option=>option.value===value).interval_seconds*1000;}writeFileSync(join(directory,'upstream-fixture.json'),JSON.stringify(settings));return {available:true,...structuredClone(settings[name])}},
}});
const base=await app.listen({host:'127.0.0.1',port:0});config.publicUrl=base;
const browser=await chromium.launch({headless:true,channel:'chrome'});
const context=await browser.newContext({viewport:{width:1440,height:1000}});
await context.addCookies([{name:'pa_session',value:store.login('alice'),url:base}]);
const page=await context.newPage();const errors=[],externalRequests=[];page.on('pageerror',error=>errors.push(error.message));page.on('request',request=>{if(!request.url().startsWith(base))externalRequests.push(request.url())});
const open=async()=>{await page.goto(base);await page.getByRole('button',{name:'设置',exact:true}).first().click();await page.getByRole('button',{name:'推送接口',exact:true}).click();await expect(page.locator('.push-row-group')).toHaveCount(4);};
const expand=async()=>{for(const details of await page.locator('.push-frequency').all()){if((await details.getAttribute('open'))===null)await details.locator('summary').click();}};
try{
 await open();
 await expect(page.locator('.push-section > summary')).toHaveText(['内置 · 飞书','内置 · QQ 邮箱','内置 · 网易邮箱','默认推送']);
 for(const title of ['飞书','QQ 邮箱','网易邮箱'])await expect(page.locator('.push-row-text strong').filter({hasText:new RegExp('^'+title+'$')})).toBeVisible();
 const defaults=page.locator('.push-section').filter({has:page.locator(':scope > summary',{hasText:'默认推送'})});
 await expect(defaults.getByRole('button',{name:'生成推送地址',exact:true})).toBeVisible();
 await expect(defaults.getByText('普通系统',{exact:true})).toBeVisible();
 await defaults.locator(':scope > summary').click();await expect(defaults.getByRole('button',{name:'生成推送地址',exact:true})).toBeHidden();await defaults.locator(':scope > summary').click();
 await expect(page.getByText('连接器消息',{exact:true})).toHaveCount(0);
 await expect(page.locator('.push-frequency')).toHaveCount(3);await expand();
 await expect(page.getByText('机器人收到的消息',{exact:true})).toHaveCount(1);
 const ack=page.getByRole('switch',{name:'有人找机器人时先回个表情',exact:true});await expect(ack).toHaveCount(1);await expect(ack).not.toBeChecked();
 await expect(page.getByText('私聊机器人或在群里 @ 机器人时，机器人先回“敲键盘”表情，再交给助手处理。',{exact:true})).toBeVisible();
 const ackBox=await ack.boundingBox();assert.ok(ackBox.width>=24&&ackBox.height>=14,'switch must have visible dimensions');
 assert.notEqual(await ack.evaluate(el=>getComputedStyle(el).backgroundColor),'rgba(0, 0, 0, 0)','switch must be painted');
 await expect(page.getByRole('radiogroup',{name:'私聊和 @ 我',exact:true}).getByRole('radio',{name:'每30分钟汇总',exact:true})).toBeVisible();
 for(const brand of ['QQ 邮箱','网易邮箱']){const card=page.locator('.push-row-group').filter({has:page.locator('.push-row-text span',{hasText:brand})});await expect(card.getByRole('radiogroup',{name:'新邮件',exact:true}).getByRole('radio',{name:'每小时汇总',exact:true})).toBeVisible();await expect(card.getByRole('radiogroup',{name:'新邮件',exact:true}).getByRole('radio')).toHaveCount(3);await expect(card.getByRole('radiogroup',{name:'群发邮件',exact:true}).getByRole('radio',{name:'每天一次',exact:true})).toBeVisible();await expect(card.getByRole('radiogroup',{name:'群发邮件',exact:true}).getByRole('radio')).toHaveCount(4);}
 const group=page.getByRole('radiogroup',{name:'其他群消息',exact:true});
 await expect(group.getByRole('radio',{name:'每天一次',exact:true})).toBeVisible();
 await group.getByText('每小时汇总',{exact:true}).click();await writeStarted;await expect(group.getByRole('radio',{name:'每小时汇总',exact:true})).toBeDisabled();await expect(page.getByText('正在保存…',{exact:true})).toBeVisible();releaseWrite();
 await expect(group.getByRole('radio',{name:'每小时汇总',exact:true})).toBeChecked();
 assert.equal(settings[names[0]].items[1].value,'1h');
 const thumbBefore=await ack.locator('[data-slot=switch-thumb]').boundingBox();
 await ack.click();await expect(ack).toBeChecked();assert.equal(settings[names[0]].ack_reaction,true);
 await expect.poll(async()=>{const box=await ack.locator('[data-slot=switch-thumb]').boundingBox();return box.x-thumbBefore.x;}).toBeGreaterThan(10);
 await expect(page.getByText('机器人暂时不能添加表情；偏好已保留，具备能力后生效。',{exact:true})).toBeVisible();
 await open();await expand();await expect(ack).toBeChecked();
 failWrite=true;await ack.click();await expect(page.getByText('修改结果尚未确认，请先查看当前推送频率，不要自动重复修改',{exact:true}).first()).toBeVisible();await expect(ack).toBeChecked();failWrite=false;
 await ack.click();await expect(ack).not.toBeChecked();await ack.click();await expect(ack).toBeChecked();
 await page.screenshot({path:join(output,'ack-desktop.png'),fullPage:true});

 const mail=page.locator('.push-row-group').filter({has:page.locator('.push-row-text span',{hasText:'QQ 邮箱'})});
 await expect(mail.getByRole('radiogroup',{name:'群发邮件',exact:true}).getByRole('radio',{name:'每5分钟汇总',exact:true})).toBeChecked();
 await mail.getByRole('radiogroup',{name:'新邮件',exact:true}).getByText('每15分钟汇总',{exact:true}).click();
 await expect(mail.getByRole('radiogroup',{name:'新邮件',exact:true}).getByRole('radio',{name:'每15分钟汇总',exact:true})).toBeChecked();
 const netease=page.locator('.push-row-group').filter({has:page.locator('.push-row-text span',{hasText:'网易邮箱'})});
 await expect(netease.getByRole('radiogroup',{name:'群发邮件',exact:true}).getByRole('radio',{name:'每5分钟汇总',exact:true})).toBeChecked();
 await expect(netease.locator('.push-frequency-row').filter({has:page.getByRole('radiogroup',{name:'新邮件',exact:true})}).locator('.push-frequency-timing')).toHaveText('收到即推送。');
 await netease.screenshot({path:join(output,'netease-mail.png')});
 await page.screenshot({path:join(output,'desktop.png'),fullPage:true});
 await open();await expand();await expect(group.getByRole('radio',{name:'每小时汇总',exact:true})).toBeChecked();
 for(const brand of ['QQ 邮箱','网易邮箱'])await page.locator('.push-row-group').filter({has:page.locator('.push-row-text strong',{hasText:brand})}).getByRole('radiogroup',{name:'新邮件',exact:true}).getByText('每小时汇总',{exact:true}).click();
 // Both surfaces use the same SW projection and component; edits must round-trip in both directions.
 for(const [index,tab] of [[0,'消息推送'],[1,'新邮件推送'],[2,'新邮件推送']]){
  await page.getByRole('button',{name:'连接器',exact:true}).first().click();
  await page.locator('.connector-card').filter({hasText:catalog[index].display_name}).click();
  await page.getByRole('tab',{name:tab,exact:true}).click();await expand();
  if(index===0){await expect(ack).toBeChecked();await ack.click();await expect(ack).not.toBeChecked();}else await expect(ack).toHaveCount(0);
  const id=index===0?'其他群消息':'新邮件';
  const radio=page.getByRole('radiogroup',{name:id,exact:true});
  await expect(radio.getByRole('radio',{name:'每小时汇总',exact:true})).toBeChecked();
  await radio.getByRole('radio',{name:index===0?'每天一次':'实时',exact:true}).click();
  await expect(radio.getByRole('radio',{name:index===0?'每天一次':'实时',exact:true})).toBeChecked();
  await page.screenshot({path:join(output,`detail-${index}.png`),fullPage:true});
  await page.getByRole('button',{name:'推送接口',exact:true}).click();await expand();
  if(index===0){await expect(ack).not.toBeChecked();await ack.click();await expect(ack).toBeChecked();}
  const card=page.locator('.push-row-group').filter({has:page.locator('.push-row-text strong',{hasText:catalog[index].display_name})});
  await expect(card.getByRole('radiogroup',{name:id,exact:true}).getByRole('radio',{name:index===0?'每天一次':'实时',exact:true})).toBeChecked();
 }
 // Invoke the actual main tool without a model/runner; SSE must refresh the already open page.
 const tool=conversationTools(engine,store.conversation(main.id)).find(t=>t.name==='set_push_frequency');
 const result=await tool.handler({requestId:'browser-main-frequency',connector:names[0],item:'group_digest',value:'1d'},{sessionId:'fixture-main',...toolSource(store,main.id),signal:new AbortController().signal});assert.ok(!result.isError,JSON.stringify(result));
 await expect(group.getByRole('radio',{name:'每天一次',exact:true})).toBeChecked();
 failWrite=true;await group.getByText('每小时汇总',{exact:true}).click();
 await expect(page.getByText('修改结果尚未确认，请先查看当前推送频率，不要自动重复修改',{exact:true}).first()).toBeVisible();
 await expect(group.getByRole('radio',{name:'每天一次',exact:true})).toBeChecked();failWrite=false;
 // Keyboard focus is on the visible segmented label while Radix owns radio interaction.
 await group.getByRole('radio',{name:'每天一次',exact:true}).focus();await page.keyboard.down('ArrowRight');await expect(group.getByRole('radio',{name:'不推送',exact:true})).toBeFocused();await page.keyboard.up('ArrowRight');
 await expect(group.getByRole('radio',{name:'不推送',exact:true})).toBeChecked();
 await expect(page.getByText('修改结果尚未确认，请先查看当前推送频率，不要自动重复修改',{exact:true})).toHaveCount(0);
 await expect(page.getByText('已设为不推送，继续接收和保存，恢复后不补推。',{exact:true})).toBeVisible();
 paused=true;store.event('alice','push');await expect(page.getByText('推送已暂停，恢复后再按设置汇总。',{exact:true}).first()).toBeVisible();
 await page.setViewportSize({width:390,height:844});
 await page.screenshot({path:join(output,'mobile.png'),fullPage:true});
 writeFileSync(join(output,'mobile-boxes.json'),JSON.stringify(await page.locator('.push-frequency-options').evaluateAll(elements=>elements.map(el=>({rect:el.getBoundingClientRect().toJSON(),parent:el.parentElement.getBoundingClientRect().toJSON()}))),null,2));
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),'page overflows mobile viewport');
 for(const radio of await page.locator('.push-frequency-options').all()) {const box=await radio.boundingBox();assert.ok(box && box.x>=0 && box.x+box.width<=390,'presets overflow viewport');}
 await page.screenshot({path:join(output,'mobile.png'),fullPage:true});
 unavailable=true;store.event('alice','push');await expect(page.locator('.push-frequency')).toHaveCount(0);await expect(page.locator('.push-row-group')).toHaveCount(4);
 assert.deepEqual(errors,[]);assert.deepEqual(externalRequests,[]);
 writeFileSync(join(output,'result.json'),JSON.stringify({result:'passed',scope:'production UI + local PA HTTP/storage/tool, simulated BA/SW; no real runner/SW acceptance',writes,presets:Object.fromEntries(names.map(name=>[name,Object.fromEntries(settings[name].items.map(item=>[item.id,item.options.map(option=>option.value)]))])),checks:['gateway ack switch only for Feishu','ack preference saves while bot capability unavailable','ack refresh and failed rollback','visible switch styling','three managed connectors','complete SW contract presets including mail 1h','server-supplied options','realtime has no digest deadline','save/readback','saving disables controls','refresh','main tool and SSE','failure retains old value','keyboard','off','paused','mobile','unavailable hides frequency'],browserErrors:errors,externalRequests},null,2));
 console.log(`PASS: ${output}`);
}finally{releaseWrite?.();await context.close();await browser.close();await app.close();rmSync(directory,{recursive:true,force:true});}
