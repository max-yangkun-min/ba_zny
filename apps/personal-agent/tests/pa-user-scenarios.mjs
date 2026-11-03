import {readFileSync,writeFileSync,mkdirSync,createWriteStream} from 'node:fs';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import assert from 'node:assert/strict';
const args=Object.fromEntries(process.argv.slice(2).map(value=>{const i=value.indexOf('=');return [value.slice(2,i),value.slice(i+1)];}));
const session=JSON.parse(readFileSync(args.session)),scenario=JSON.parse(readFileSync(new URL('../benchmarks/user-scenarios.json',import.meta.url))).cases.find(item=>item.id===args.case);assert.ok(scenario);
const output=resolve(args.output);mkdirSync(output,{recursive:true});const {chromium}=await import(pathToFileURL(resolve(args.playwright)).href);const browser=await chromium.launch({headless:true});
try{
 const context=await browser.newContext({viewport:{width:1440,height:1000}});await context.addCookies([{name:'pa_session',value:session.cookie,url:session.base,httpOnly:true,secure:true,sameSite:'Lax'}]);
 const page=await context.newPage();page.setDefaultTimeout(15000);const errors=[];page.on('pageerror',error=>errors.push(String(error)));await page.goto(session.base,{waitUntil:'domcontentloaded'});
 await page.getByRole('button',{name:'切换 Mod',exact:true}).waitFor();
 if(args.mod){await page.getByRole('button',{name:'切换 Mod',exact:true}).click();await page.getByRole('menuitem',{name:args.mod,exact:true}).click();await page.locator('.mod-workspace').waitFor();}
 const input=page.getByRole('textbox',{name:'给助手发消息',exact:true});if(!await input.isVisible()){const chat=page.getByRole('tab',{name:/助手|聊天|对话/}).first();if(await chat.isVisible())await chat.click();else{await page.getByRole('button',{name:'切换 Mod',exact:true}).click();await page.getByRole('menuitem').filter({hasText:'默认助手'}).click();}}await input.waitFor();
 const pending=page.waitForRequest(request=>{if(request.method()!=='POST'||!request.url().includes('/api/trpc/'))return false;try{return Object.values(request.postDataJSON()).some(value=>(value?.json??value)?.content===scenario.input);}catch{return false;}});
 await input.fill(scenario.input);await page.getByRole('button',{name:'发送',exact:true}).click();const request=await pending;const response=await request.response();assert.ok(response?.ok(),'用户输入须实际保存');const body=await response.json();assert.ok(Array.isArray(body)?body.every(item=>!item.error):!body.error,JSON.stringify(body));const sent=Object.values(request.postDataJSON()).map(value=>value?.json??value).find(value=>value?.content===scenario.input);assert.ok(sent?.requestId);await page.locator(`#message-${sent.requestId}`).waitFor();
 writeFileSync(join(output,'user-request.json'),JSON.stringify({scenario:scenario.id,input:scenario.input,requestId:sent.requestId,actualRequest:sent},null,2),{mode:0o600});console.log(JSON.stringify({event:'ordinary-user-input',case:scenario.id,requestId:sent.requestId,input:scenario.input}));
 const log=createWriteStream(join(output,'execution.log'),{mode:0o600});const child=spawn(process.execPath,[new URL('./pa-redesign-real-path.mjs',import.meta.url).pathname,`--session=${resolve(args.session)}`,`--output=${output}`,'--case=resume',`--request=${sent.requestId}`]);
 child.stdout.on('data',bytes=>{log.write(bytes);process.stdout.write(bytes);});child.stderr.on('data',bytes=>log.write(bytes));await new Promise((accept,reject)=>{child.on('error',reject);child.on('exit',code=>code===0?accept():reject(new Error(`原请求验收失败：${code}`)));});log.end();
 const book=page.getByRole('tab',{name:/小本|账本|开支/}).first();if(await book.count())await book.click();
 await page.screenshot({path:join(output,'user-result.png'),fullPage:true});writeFileSync(join(output,'browser.json'),JSON.stringify({errors,text:await page.locator('body').innerText()},null,2),{mode:0o600});assert.deepEqual(errors,[]);
}finally{await browser.close();}
