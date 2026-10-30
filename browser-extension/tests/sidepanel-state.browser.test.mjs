import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
const require = createRequire(new URL('../../web/e2e-sdk/package.json', import.meta.url));
const { chromium, expect } = require('@playwright/test');
const extRequire = createRequire(new URL('../package.json', import.meta.url));
const { build } = await import(extRequire.resolve('vite'));
const react = (await import(extRequire.resolve('@vitejs/plugin-react'))).default;
const background = await readFile(path.resolve('browser-extension/background.js'), 'utf8');
const ownerFunction = background.match(/async function reconcileAssistantContextOwner\([^]*?\n\}/m)[0];

test('panel retains its own conversation, clears unrelated pages and ignores late refreshes', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'blade-panel-window-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const mock = path.join(temp, 'chat.jsx'), entry = path.join(temp, 'entry.jsx');
  await writeFile(mock, `
    const client = {hub:{connect:async id=>({send:async content=>{window.fixture.sent.push({id,content,user:window.fixture.user});return true;},dispose(){}})}};
    export const useBladeClient = () => client;
    export const ExtensionComposer = ({onSubmit,isBusy}) => <button disabled={isBusy} onClick={()=>onSubmit('请查看当前页面')}>Send new task</button>;
    export const ExtensionChat = ({sessionId,onBeforeSend}) => <div data-testid="chat">Chat {sessionId}<button onClick={()=>onBeforeSend('test')}>Send test</button></div>;
  `);
  await writeFile(entry, `import {createRoot} from '${extRequire.resolve('react-dom/client')}'; import {SidePanelApp} from '${path.resolve('browser-extension/src/sidepanel/SidePanelApp.tsx')}'; createRoot(document.getElementById('root')).render(<SidePanelApp initialSessionId="task-a"/>);`);
  const built = await build({ configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': JSON.stringify('production') }, plugins: [react()], resolve: { alias: [
    {find: /^\.\/chat-surface$/, replacement: mock},
    {find: /^@blade-hq\/agent-react$/, replacement: mock},
    {find: 'react', replacement: path.dirname(extRequire.resolve('react/package.json'))},
  ] }, build: { write: false, minify: false, lib: {entry, name:'PanelFixture',formats:['iife']} } });
  const script = (Array.isArray(built) ? built[0] : built).output.find(x=>x.type==='chunk').code;
  const browser = await chromium.launch({headless:true}); t.after(()=>browser.close());
  const errors = [];
  async function panel(ownerWindow) {
    const page = await browser.newPage();
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(({ownerWindow,ownerFunction})=>{
      window.fixture = { ownerWindow, focusedWindow:20, activeTab:1, messages:[], listeners:[], hold:false, user:'alice',nextUser:'alice',loggedIn:true,serverUrl:'http://ba.test',bindings:{1:'task-a'},owner:JSON.stringify(['http://ba.test','alice']),sent:[],requests:[] };
      const ctx={groupId:100,tabIds:[1,3],activeTabId:1,sessionId:'task-a',title:'工作网页',url:'https://work.test',openedAt:new Date().toISOString()};
      window.fixture.context=ctx;
      window.changed=()=>window.fixture.listeners.forEach(fn=>fn({type:'sidepanel:stateChanged'}));
      window.fetch=async(url,init)=>{window.fixture.requests.push({url,token:new Headers(init?.headers).get('Authorization')});return Response.json(url.endsWith('/api/sessions')?{session_id:'task-'+window.fixture.user}:{});};
      window.chrome = { storage:{session:{get:async()=>({assistantContextOwner:window.fixture.owner}),set:async s=>{window.fixture.owner=s.assistantContextOwner},remove:async()=>{window.fixture.owner=null}}}, tabs: { query: async(q)=> {
        const id=(q.currentWindow ? window.fixture.ownerWindow : window.fixture.focusedWindow)===10 ? window.fixture.activeTab : 2;
        return [{id,windowId:id===2?20:10,title:id===2?'视频':'工作网页',url:id===2?'https://video.test':'https://work.test'}];
      } }, runtime: {
        onMessage:{addListener:fn=>window.fixture.listeners.push(fn),removeListener:fn=>{window.fixture.listeners=window.fixture.listeners.filter(x=>x!==fn);}},
        sendMessage:async(msg)=>{
          window.fixture.messages.push(msg);
          if(msg.type==='popup:getState')return {hasAuth:window.fixture.loggedIn,serverUrl:window.fixture.serverUrl,bindings:window.fixture.bindings,wsState:'connected',authUser:{id:window.fixture.user}};
          if(msg.type==='sidepanel:getAuthToken')return {accessToken:'token-'+window.fixture.user};
          if(msg.type==='sidepanel:logout'){window.fixture.loggedIn=false;window.fixture.bindings={};return {success:true};}
          if(msg.type==='sidepanel:login'){await window.reconcileOwner(window.fixture.serverUrl,window.fixture.nextUser);window.fixture.user=window.fixture.nextUser;window.fixture.loggedIn=true;return {success:true};}
          if(msg.type==='sidepanel:bindCurrentTab'){window.fixture.bindings[msg.tabId]=msg.sessionId;if(window.fixture.context)window.fixture.context.sessionId=msg.sessionId;return {success:true};}
          if(msg.type==='sidepanel:getGroupAssistantContext') {
            const result=window.fixture.context&&(msg.tabId===1||msg.tabId===3)?{...window.fixture.context,activeTabId:msg.tabId}:null;
            if(window.fixture.hold){ window.fixture.hold=false; await new Promise(resolve=>{window.releaseContext=resolve;}); }
            return {success:true,context:result};
          }
          return {success:true};
        }
      } };
      window.reconcileOwner=new Function('chrome','normServerUrl','fixture',`
        let groupAssistantContexts={},tabToAssistantGroup={};
        const loadGroupAssistantContexts=async()=>{groupAssistantContexts=fixture.context?{[fixture.context.groupId]:fixture.context}:{};};
        const clearServerScopedSessionState=async()=>{fixture.context=null;fixture.bindings={};groupAssistantContexts={};tabToAssistantGroup={};};
        const saveGroupAssistantContexts=async()=>{fixture.context=Object.values(groupAssistantContexts)[0]||null;};
        const setControlPaused=()=>{};
        ${ownerFunction};return reconcileAssistantContextOwner;
      `)(window.chrome,s=>s.replace(/\/+$/,''),window.fixture);
    },{ownerWindow,ownerFunction});
    await page.route('http://panel.test/**',r=>r.fulfill({contentType:'text/html',body:'<div id="root"></div>'}));
    await page.goto('http://panel.test'); await page.addScriptTag({content:script});
    return page;
  }
  const a=await panel(10), b=await panel(20);
  await expect(a.getByTestId('chat')).toContainText('task-a');
  await expect(b.getByText('打开当前网页助手',{exact:true})).toBeVisible();
  await expect(b.getByText('这个对话关联的是其他网页')).toHaveCount(0);
  await a.evaluate(()=>{window.fixture.focusedWindow=20;window.changed();});
  await expect(a.getByTestId('chat')).toContainText('task-a');
  await a.getByRole('button',{name:'Send test',exact:true}).click();
  await expect.poll(()=>a.evaluate(()=>window.fixture.messages.filter(m=>m.type==='sidepanel:bindCurrentTab').at(-1))).toMatchObject({tabId:1,windowId:10,sessionId:'task-a'});
  await a.evaluate(()=>{window.fixture.activeTab=3;window.changed();});
  await expect(a.getByText('这个对话关联的是其他网页')).toBeVisible();
  await a.getByRole('button',{name:'在当前网页继续',exact:true}).click();
  await expect.poll(()=>a.evaluate(()=>window.fixture.messages.filter(m=>m.type==='sidepanel:bindCurrentTab').at(-1))).toMatchObject({tabId:3,windowId:10});
  await a.evaluate(()=>{window.fixture.activeTab=1;window.fixture.hold=true;window.changed();});
  await expect.poll(()=>a.evaluate(()=>typeof window.releaseContext)).toBe('function');
  await a.evaluate(()=>{window.fixture.activeTab=4;window.changed();});
  await expect(a.getByText('打开当前网页助手',{exact:true})).toBeVisible();
  await a.evaluate(()=>window.releaseContext());
  await expect(a.getByTestId('chat')).toHaveCount(0);
  await expect(a.getByText('这个对话关联的是其他网页')).toHaveCount(0);
  await a.evaluate(()=>{window.fixture.activeTab=1;window.changed();});
  await expect(a.getByTestId('chat')).toContainText('task-a');
  assert.equal(await b.getByTestId('chat').count(),0);
  // Same-account re-login restores its task; another account starts clean.
  await a.getByRole('button',{name:'设置',exact:true}).first().click();
  await a.getByRole('button',{name:'退出登录',exact:true}).click();
  await a.getByRole('button',{name:'登录 Blade Agent',exact:true}).click();
  await expect(a.getByTestId('chat')).toContainText('task-a');
  await a.evaluate(()=>{window.fixture.nextUser='bob'});
  await a.getByRole('button',{name:'设置',exact:true}).first().click();
  await a.getByRole('button',{name:'退出登录',exact:true}).click();
  await a.getByRole('button',{name:'登录 Blade Agent',exact:true}).click();
  await expect(a.getByTestId('chat')).toHaveCount(0);
  await expect(a.getByText('打开当前网页助手',{exact:true})).toBeVisible();
  await a.evaluate(()=>{window.fixture.context={groupId:101,tabIds:[1],activeTabId:1,title:'工作网页',url:'https://work.test',openedAt:new Date().toISOString()};window.changed()});
  await a.getByRole('button',{name:'Send new task'}).click();
  await expect(a.getByTestId('chat')).toContainText('task-bob');
  assert.deepEqual(await a.evaluate(()=>window.fixture.sent),[{id:'task-bob',content:'请查看当前页面',user:'bob'}]);
  assert.ok((await a.evaluate(()=>window.fixture.requests)).every(r=>r.token==='Bearer token-bob'));
  await a.evaluate(async()=>{window.fixture.serverUrl='http://other.test';await window.reconcileOwner(window.fixture.serverUrl,'bob');window.changed()});
  await expect(a.getByTestId('chat')).toHaveCount(0);
  await expect(a.getByText('打开当前网页助手',{exact:true})).toBeVisible();
  await expect(a.getByText('Access denied for session',{exact:false})).toHaveCount(0);
  assert.deepEqual(errors, []);
});
