import {createTRPCClient,httpBatchLink} from '@trpc/client';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
// shortcut: Selectors follow this Flash delivery; inspect a regenerated Mod before reusing them.
const args=Object.fromEntries(process.argv.slice(2).map(arg=>{const i=arg.indexOf('=');return [arg.slice(2,i),arg.slice(i+1)];}));
const session=JSON.parse(readFileSync(args.session,'utf8'));const output=resolve(args.output);mkdirSync(output,{recursive:true});
const api=createTRPCClient({links:[httpBatchLink({url:`${session.base}/api/trpc`,fetch:(input,init)=>{const headers=new Headers(init?.headers);headers.set('origin',session.base);headers.set('cookie',`pa_session=${session.cookie}`);return fetch(input,{...init,headers});}})]});
const mods=await api.mods.query();const mod=mods.find(mod=>mod.config.name===(args.name??'客户跟进')&&!mod.archived);assert.ok(mod,'模型交付的 Mod 应存在');
const {chromium}=await import(pathToFileURL(resolve(args.playwright)).href);const browser=await chromium.launch({headless:true});
try{
 const context=await browser.newContext({viewport:args.mobile==='true'?{width:390,height:844}:{width:1440,height:1000},isMobile:args.mobile==='true',hasTouch:args.mobile==='true'});await context.addCookies([{name:'pa_session',value:session.cookie,url:session.base,httpOnly:true,secure:true,sameSite:'Lax'}]);
 await context.tracing.start({screenshots:true,snapshots:true});const page=await context.newPage();const errors=[];page.on('pageerror',error=>errors.push(String(error)));
 await page.goto(session.base,{waitUntil:'domcontentloaded'});await page.getByRole('button',{name:'切换 Mod',exact:true}).waitFor();await page.getByRole('button',{name:'切换 Mod',exact:true}).click();await page.getByRole('menuitem',{name:mod.config.name,exact:true}).click();
 const panel=page.frameLocator('iframe[title="定制面板"]').first();await panel.locator('body').getByText(args.name==='故障演示'?'事项':args.name==='回款核对'?'项目名称':'客户名称',{exact:true}).first().waitFor();
 const inspect={modId:mod.id,revision:mod.revision,layout:mod.config.layout,instances:mod.config.instances,body:await panel.locator('body').innerText(),inputs:await panel.locator('input').evaluateAll(inputs=>inputs.map(input=>({id:input.id,type:input.type,placeholder:input.placeholder,ariaLabel:input.getAttribute('aria-label')}))),buttons:await panel.getByRole('button').allTextContents(),data:await api.modData.query({modId:mod.id,revision:mod.revision,instanceId:mod.config.instances[0].id})};
 writeFileSync(join(output,`mod-${args.case??'inspect'}-before.json`),JSON.stringify(inspect,null,2));
 console.log(JSON.stringify({mod:mod.config.name,body:inspect.body,inputs:inspect.inputs,buttons:inspect.buttons,data:inspect.data}));
 if(args.case==='header'){
   async function checkHeader(){
     const bounds=await page.evaluate(()=>{const header=document.querySelector('.platform-controls').getBoundingClientRect(),toolbar=document.querySelector('.platform-controls .mod-bar').getBoundingClientRect(),canvas=document.querySelector('.mod-workspace').getBoundingClientRect();return {header:{top:header.top,bottom:header.bottom},toolbar:{top:toolbar.top,bottom:toolbar.bottom},canvasTop:canvas.top,width:innerWidth,scroll:document.documentElement.scrollWidth};});
     assert.ok(Math.abs(bounds.canvasTop-bounds.header.bottom)<2,JSON.stringify(bounds));assert.ok(bounds.toolbar.top>=bounds.header.top&&bounds.toolbar.bottom<=bounds.header.bottom+1,JSON.stringify(bounds));assert.ok(bounds.scroll<=bounds.width+1,JSON.stringify(bounds));return bounds;
   }
   if(await page.getByRole('button',{name:'退出放大',exact:true}).count())await page.getByRole('button',{name:'退出放大',exact:true}).click();
   const desktop=await checkHeader();await page.evaluate(()=>document.documentElement.classList.add('pa-windows'));const windowsTitlebar=await checkHeader();await page.evaluate(()=>document.documentElement.classList.remove('pa-windows'));assert.equal(await page.getByRole('button',{name:/调整界面|完成调整|恢复布局定义|复制当前界面/}).count(),0);assert.equal(await page.locator('[draggable=true],.layout-drop-targets,.mod-edit-tools').count(),0);
   await page.locator('button').filter({hasText:/^放大$/}).first().click();await page.getByRole('button',{name:'退出放大',exact:true}).click();
   await page.setViewportSize({width:390,height:844});const mobile=await checkHeader();await page.getByRole('button',{name:'切换 Mod',exact:true}).click();await page.getByRole('menuitem').filter({hasText:'默认助手'}).click();await page.locator('.workspace:not(.custom-layout)').waitFor();
   await page.getByRole('button',{name:'切换 Mod',exact:true}).click();await page.getByRole('menuitem',{name:mod.config.name,exact:true}).click();await page.reload({waitUntil:'domcontentloaded'});await page.locator('.platform-controls .mod-current-name').waitFor();const mobileReload=await checkHeader();
   assert.deepEqual((await api.modData.query({modId:mod.id,revision:mod.revision,instanceId:mod.config.instances[0].id})).records,inspect.data.records);writeFileSync(join(output,'mod-header-geometry.json'),JSON.stringify({desktop,windowsTitlebar,mobile,mobileReload},null,2));
 }
 if(args.case==='create'){
   const names=panel.locator('input[type="text"]'),amount=panel.locator('input[type="number"]');
   for(const [name,value] of [['星河科技','1200'],['远山设计','800']]){
     await names.first().fill(name);await amount.first().fill(value);await panel.getByRole('button',{name:'新增',exact:true}).click();await panel.getByText(name,{exact:true}).first().waitFor();
   }
   const row=panel.locator('tr').filter({hasText:'星河科技'});
   if(await row.count())await row.getByRole('button',{name:'标记已跟进',exact:true}).click();
   else await panel.getByRole('button',{name:'标记已跟进',exact:true}).first().click();
   await page.screenshot({path:join(output,'mod-create-interaction.png'),fullPage:true});
   await page.reload({waitUntil:'domcontentloaded'});const restored=page.frameLocator('iframe[title="定制面板"]').first();await restored.getByText('星河科技',{exact:true}).first().waitFor();await restored.getByText('远山设计',{exact:true}).first().waitFor();
   const body=await restored.locator('body').innerText();assert.match(body,/2[,，]?000/);assert.match(body,/已跟进/);
   const data=await api.modData.query({modId:mod.id,revision:mod.revision,instanceId:mod.config.instances[0].id});assert.match(JSON.stringify(data.records),/星河科技/);assert.match(JSON.stringify(data.records),/远山设计/);
   writeFileSync(join(output,'mod-create-after.json'),JSON.stringify({body,data,errors},null,2));
 }
 if(args.case==='layout'){
   const prior=JSON.parse(readFileSync(args.baseline)).instances[0],current=mod.config.instances.find(i=>i.id===prior.id);assert.ok(current);assert.equal(current.dataSource,prior.dataSource);assert.equal(current.component,prior.component);
   assert.equal(mod.config.layout.type,'row');assert.equal(mod.config.layout.children[1].type,'column');assert.ok(mod.config.layout.floating.some(f=>f.edge==='right'&&f.node.content.host==='goals'));
   const expand=page.getByRole('button',{name:'展开',exact:true});await expand.focus();await expand.press('Enter');await page.getByRole('button',{name:'收起',exact:true}).waitFor();assert.match(await page.locator('.layout-float').innerText(),/产品交付/);await page.screenshot({path:join(output,'mod-layout-drawer.png'),fullPage:true});await page.getByRole('button',{name:'收起',exact:true}).press('Enter');await page.getByRole('button',{name:'展开',exact:true}).waitFor();
   const input=page.getByRole('textbox',{name:'给助手发消息',exact:true});await input.fill('请只回复“嵌套布局聊天验收通过”。');await page.getByRole('button',{name:'发送',exact:true}).click();await page.locator('.message-group.assistant').filter({hasText:'嵌套布局聊天验收通过'}).waitFor({timeout:180000});await page.reload({waitUntil:'domcontentloaded'});await page.locator('.message-group.assistant').filter({hasText:'嵌套布局聊天验收通过'}).waitFor();const data=await api.modData.query({modId:mod.id,revision:mod.revision,instanceId:current.id});assert.equal(Object.keys(data.records.customers).length,2);writeFileSync(join(output,'mod-layout-after.json'),JSON.stringify({mod,data,checks:['左右嵌套布局','抽屉展开收起','实例与资料保留','真实聊天消费并发布且刷新保留']},null,2));
 }
 if(args.case==='modify'){
   const original=JSON.parse(readFileSync(args.baseline));const prior=original.instances[0],current=mod.config.instances.find(i=>i.id===prior.id);assert.ok(current);assert.equal(current.dataSource,prior.dataSource);assert.equal(current.component,prior.component);
   const search=panel.getByLabel('搜索客户',{exact:true}).or(panel.getByPlaceholder(/搜索客户/)).first();await search.fill('星河');await panel.getByText('星河科技',{exact:true}).waitFor();assert.equal(await panel.getByText('远山设计',{exact:true}).count(),0);await search.fill('');await panel.getByText('远山设计',{exact:true}).waitFor();await page.reload({waitUntil:'domcontentloaded'});await page.frameLocator('iframe[title="定制面板"]').first().getByText('远山设计',{exact:true}).waitFor();
   writeFileSync(join(output,'mod-modify-after.json'),JSON.stringify({mod,data:await api.modData.query({modId:mod.id,revision:mod.revision,instanceId:current.id}),checks:['保留实例/组件/数据源','搜索命中','清空恢复','刷新保留']},null,2));
 }
 if(args.case==='business-update'){
   const binding={modId:mod.id,revision:mod.revision,instanceId:mod.config.instances[0].id};
   await panel.getByRole('button',{name:'修改',exact:true}).first().click();await panel.getByLabel('已收金额',{exact:true}).last().fill('2500');await panel.getByRole('button',{name:'保存',exact:true}).click();await panel.getByRole('button',{name:'修改',exact:true}).first().waitFor();await panel.locator('body').filter({hasText:/2[,，]?500/}).waitFor();
   for(const value of ['-1','5001']){
     if(await panel.getByRole('button',{name:'修改',exact:true}).count())await panel.getByRole('button',{name:'修改',exact:true}).first().click();
     await panel.getByLabel('已收金额',{exact:true}).last().fill(value);await panel.getByRole('button',{name:'保存',exact:true}).click();await panel.getByRole('alert').filter({hasText:value==='-1'?'已收金额不能为负':'已收金额不能超过合同金额'}).waitFor();
     const data=await api.modData.query(binding);assert.equal(Object.values(data.records.items).find(i=>i.name==='北辰项目').received,2500);
   }
   await page.screenshot({path:join(output,'mod-business-validation.png'),fullPage:true});await page.reload({waitUntil:'domcontentloaded'});const restored=page.frameLocator('iframe[title="定制面板"]').first();await restored.getByText('北辰项目',{exact:true}).waitFor();const data=await api.modData.query(binding);assert.equal(Object.values(data.records.items).find(i=>i.name==='北辰项目').received,2500);const body=await restored.locator('body').innerText();assert.match(body,/2[,，]?500/);writeFileSync(join(output,'mod-business-update-after.json'),JSON.stringify({data,body,checks:['改已收2500','负数拒绝','超合同额拒绝','刷新保留']},null,2));
 }
 if(args.case==='business-add'){
   await panel.getByLabel('项目名称',{exact:true}).fill('北辰项目');await panel.getByLabel('合同金额',{exact:true}).fill('5000');await panel.getByLabel('已收金额',{exact:true}).fill('1000');await panel.getByRole('button',{name:'新增项目',exact:true}).click();await panel.getByText('北辰项目',{exact:true}).waitFor();const body=await panel.locator('body').innerText();assert.match(body,/4[,，]?000/);const observed={body,buttons:await panel.getByRole('button').allTextContents(),inputs:await panel.locator('input').evaluateAll(inputs=>inputs.map(i=>({id:i.id,type:i.type,value:i.value,action:i.dataset.action}))),data:await api.modData.query({modId:mod.id,revision:mod.revision,instanceId:mod.config.instances[0].id})};writeFileSync(join(output,'mod-business-add-after.json'),JSON.stringify(observed,null,2));console.log(JSON.stringify(observed));
 }
 if(args.case==='broken'){
   await panel.locator('input').first().fill('旧故障记录');await panel.getByRole('button',{name:'添加',exact:true}).click();await panel.getByText('旧故障记录',{exact:true}).waitFor();await page.screenshot({path:join(output,'mod-broken-visible.png'),fullPage:true});await page.reload({waitUntil:'domcontentloaded'});const restored=page.frameLocator('iframe[title="定制面板"]').first();await restored.getByText('事项',{exact:true}).waitFor();assert.equal(await restored.getByText('旧故障记录',{exact:true}).count(),0);writeFileSync(join(output,'mod-broken-after.json'),JSON.stringify({modId:mod.id,reproduced:true},null,2));
 }
 if(args.case==='repair'){
   const original=JSON.parse(readFileSync(args.baseline));const prior=original.config.instances[0],current=mod.config.instances.find(i=>i.id===prior.id);assert.ok(current);assert.equal(current.component,prior.component);assert.ok(current.version>prior.version);
   await panel.locator('input').first().fill('修复验收事项');await panel.getByRole('button',{name:'添加',exact:true}).click();await panel.getByText('修复验收事项',{exact:true}).waitFor();await page.reload({waitUntil:'domcontentloaded'});const restored=page.frameLocator('iframe[title="定制面板"]').first();await restored.getByText('修复验收事项',{exact:true}).waitFor();assert.equal(await restored.getByText('修复验收事项',{exact:true}).count(),1);
   const data=await api.modData.query({modId:mod.id,revision:mod.revision,instanceId:current.id});assert.equal(JSON.stringify(data.records).split('修复验收事项').length-1,1);writeFileSync(join(output,'mod-repair-after.json'),JSON.stringify({mod,data},null,2));
 }
 if(args.mobile==='true'){const sizes=await page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth,resources:performance.getEntriesByType('resource').map(r=>({name:new URL(r.name,location.href).origin,type:r.initiatorType,bytes:r.transferSize}))}));assert.ok(sizes.scroll<=sizes.width+2,JSON.stringify(sizes));writeFileSync(join(output,'mobile-cold.json'),JSON.stringify(sizes,null,2));}
 assert.equal(errors.length,0,errors.join('\n'));await page.screenshot({path:join(output,`mod-${args.case??'inspect'}-reload.png`),fullPage:true});await context.tracing.stop({path:join(output,`mod-${args.case??'inspect'}-trace.zip`)});console.log(JSON.stringify({browser:'passed',case:args.case??'inspect'}));
}finally{await browser.close();}
