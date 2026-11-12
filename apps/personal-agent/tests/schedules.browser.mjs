// Production build + real PA HTTP/SQLite. Remote BA is a fixture; runner is
// separately exercised by test_pa_schedules_real_path.
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {createApp} from '../server/index.ts';
const {chromium,expect}=createRequire(new URL('../../../web/e2e-sdk/package.json',import.meta.url))('@playwright/test');
const directory=mkdtempSync(join(tmpdir(),'pa-schedules-browser-'));
const output='/tmp/ba-4470-orchestration/schedules-ui';mkdirSync(output,{recursive:true});
const config={dataDir:directory,baUrl:'http://ba.invalid',publicUrl:'http://127.0.0.1',port:0};
const {app,engine,store}=await createApp(config);engine.wake=()=>{};engine.prepareMain=()=>{};
store.saveUser({id:'alice',name:'本地验收',avatar:null},'test-only');
engine.blade.client=()=>({auth:{getMe:async()=>({id:'alice',display_name:'本地验收',is_admin:false}),subaccounts:async()=>({items:[]})},computers:{listAccount:async()=>({computers:[]})}});
const start=new Date();
const schedule=engine.schedules.create('alice',{title:'每日预算核对',instruction:'核对开支',cron:'0 9 * * *'});
store.run('UPDATE schedules SET progress=?,adjusted_at=? WHERE id=?',JSON.stringify({conclusion:'已核对本周开支，剩余58元',nextStep:'明天继续核对',checkedAt:start.toISOString()}),start.toISOString(),schedule.id);
engine.schedules.create('alice',{title:'内部等待不要显示',instruction:'稍后继续',dueAt:new Date(+start+60000).toISOString()},start,'internal');
const main=store.main('alice');const runId=crypto.randomUUID();
store.run('INSERT INTO schedule_runs(id,owner,schedule_id,scheduled_at,script,status) VALUES(?,?,?,?,?,?)',runId,'alice',schedule.id,start.toISOString(),'','dispatched');
const command=store.command('alice',main.id,'instruction',{content:'预算核对',contextAttachments:[{id:`schedule:${runId}`,data:{runId,scheduleId:schedule.id},content:'核对'}]});
store.run('UPDATE schedule_runs SET command_id=? WHERE id=?',command,runId);
store.run("UPDATE commands SET status='sent' WHERE id=?",command);
store.run("UPDATE activity_runs SET status='failed',output='未能读取账本',result=? WHERE command_id=?",JSON.stringify({err_msg:'账本暂时不可用'}),command);
store.run("INSERT INTO activity_steps(owner,command_id,tool_id,description,status,created_at,detail) VALUES(?,?,?,?,?,?,?)",'alice',command,'step','读取账本','completed',start.toISOString(),JSON.stringify({name:'Read',arguments:{path:'budget.csv'},result:'无法读取'}));
const attachment=await store.saveFile('alice','定时核对报告.txt','text/plain',Buffer.from('附件验收内容：预算核对报告。'),main.id);
store.ledger.source.run({commandId:command,activityId:store.ledger.run(command).activity_id},()=>store.insertMessage('alice','assistant','',[attachment],{source:main.id}));
store.recordScheduleRun('alice',schedule.id,schedule.title,runId);
const recordMessageId=store.get('SELECT message_id FROM schedule_messages WHERE schedule_id=?',schedule.id).message_id;
for(let i=0;i<110;i++)store.insertMessage('alice','assistant',`后续普通消息 ${i}`,[]);
const base=await app.listen({host:'127.0.0.1',port:0});config.publicUrl=base;
const browser=await chromium.launch({headless:true,channel:'chrome'});
const results={scope:'production UI + real PA HTTP/SQLite, remote BA fixture',scenarios:[]};
try{
 for(const [name,viewport] of [['desktop',{width:1440,height:1000}],['mobile',{width:390,height:844}]]){
  store.run("UPDATE activity_runs SET status='running',result='{}' WHERE command_id=?",command);
  const branch=store.ledger.source.run({commandId:command,activityId:store.ledger.run(command).activity_id},()=>store.command('alice',main.id,'instruction',{content:`后续分支 ${name}`}));
  store.run("UPDATE activity_runs SET status='running' WHERE command_id=?",branch);
  const context=await browser.newContext({viewport});await context.addCookies([{name:'pa_session',value:store.login('alice'),url:base}]);
  const page=await context.newPage();const errors=[],requests=[],recordBatches=[];page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(r.url().includes('/assets/'))requests.push(r.url().split('/').at(-1));if(r.url().includes('schedules.records'))for(const input of Object.values(JSON.parse(new URL(r.url()).searchParams.get('input')??'{}')))if(input.ids)recordBatches.push(input.ids);});
  await page.goto(base);await page.getByRole('button',{name:'查看更早消息',exact:true}).click();await expect(page.getByRole('button',{name:'正在执行：每日预算核对',exact:true})).toBeVisible();
  assert.ok(!requests.some(x=>/^Schedules-/.test(x)),'schedules page stays out of cold startup');
  assert.ok(!requests.some(x=>/^ScheduleExecution-|^BuiltinToolDetails-/.test(x)),'execution/tool details stay out of cold startup');
  await expect(page.getByRole('button',{name:'目标',exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'正在执行：每日预算核对',exact:true}).click();
  await page.getByRole('dialog',{name:'每日预算核对',exact:true}).getByRole('button',{name:/正在执行$/}).click();
  await expect(page.getByRole('heading',{name:'成果与说明',exact:true})).toBeVisible();await expect(page.getByText('未能读取账本',{exact:false})).toBeVisible();await expect(page.getByText('读取账本',{exact:true})).toBeVisible();
  store.run("UPDATE activity_runs SET status='failed',result=? WHERE command_id=?",JSON.stringify({err_msg:'账本暂时不可用'}),command);store.event('alice','state');
  await expect(page.locator('.schedule-run-row')).toHaveText('每日预算核对 · 未完成，点击查看');
  await expect(page.getByRole('dialog',{name:'每日预算核对',exact:true}).getByRole('button',{name:/未完成$/})).toBeVisible();
  // Another branch is still running although the aggregate verdict is incomplete.
  // Disconnect before it produces late steps/files, then verify recovery while open.
  await context.setOffline(true);
  store.run("UPDATE activity_runs SET status='completed',output=? WHERE command_id=?",`${name}分支最终结果`,branch);
  store.run('INSERT INTO activity_steps(owner,command_id,tool_id,description,status,created_at,detail) VALUES(?,?,?,?,?,?,?)','alice',branch,`late-${name}`,`${name}后续分支已完成`,'completed',new Date().toISOString(),JSON.stringify({name:'Read',arguments:{path:'late.csv'},result:'已完成'}));
  const lateFile=await store.saveFile('alice',`分支补充-${name}.txt`,'text/plain',Buffer.from(`${name}分支补充内容`),main.id);
  store.ledger.source.run({commandId:branch,activityId:store.ledger.run(branch).activity_id},()=>store.insertMessage('alice','assistant','',[lateFile],{source:main.id}));store.event('alice','debug');
  await context.setOffline(false);
  await expect(page.getByText(`${name}后续分支已完成`,{exact:true})).toBeVisible({timeout:15000});
  await expect(page.getByRole('dialog',{name:'每日预算核对',exact:true}).getByRole('button',{name:lateFile.name,exact:true})).toBeVisible();
  await expect(page.getByText(`${name}分支最终结果`,{exact:false})).toBeVisible();
  assert.ok(recordBatches.length&&recordBatches.every(ids=>ids.every(id=>id===recordMessageId)),'batch refresh only reads the loaded schedule record, not ordinary history');
  await page.screenshot({path:join(output,`${name}-execution.png`),fullPage:true});
  await page.getByRole('dialog',{name:'每日预算核对',exact:true}).getByRole('button',{name:'定时核对报告.txt',exact:true}).click();
  await expect(page.getByRole('dialog',{name:'每日预算核对',exact:true})).toHaveCount(0);
  await expect(page.getByRole('region',{name:'预览 定时核对报告.txt',exact:true})).toBeVisible();
  await expect(page.getByText('附件验收内容：预算核对报告。',{exact:false})).toBeVisible();
  await page.screenshot({path:join(output,`${name}-attachment.png`),fullPage:true});
  await page.getByRole('button',{name:'关闭预览',exact:true}).click();
  await page.reload();await page.getByRole('button',{name:'查看更早消息',exact:true}).click();await expect(page.getByRole('button',{name:'每日预算核对 · 未完成，点击查看',exact:true})).toBeVisible();
  // Delay the cold schedule chunk and verify the existing shell/timeline survives.
  await page.route('**/assets/Schedules-*.js',async route=>{await new Promise(resolve=>setTimeout(resolve,250));await route.continue();});
  const opening=page.getByRole('button',{name:'定时任务',exact:true}).filter({visible:true}).first().click();
  await expect(page.getByRole('button',{name:'每日预算核对 · 未完成，点击查看',exact:true})).toBeVisible();await opening;
  await expect(page.getByText('上次进展：已核对本周开支，剩余58元',{exact:true})).toBeVisible();await expect(page.getByText('内部等待不要显示',{exact:true})).toHaveCount(0);await expect(page.getByText(/助手调整/)).toBeVisible();
  await page.screenshot({path:join(output,`${name}-schedules.png`),fullPage:true});
  assert.deepEqual(errors,[]);results.scenarios.push({name,requests,recordBatches,errors});await context.close();
 }
 results.result='passed';writeFileSync(join(output,'result.json'),JSON.stringify(results,null,2));
}finally{await browser.close();engine.close();await app.close();rmSync(directory,{recursive:true,force:true});}
