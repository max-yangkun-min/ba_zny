// Real React rendering; Chrome window/group state and shared chat UI are isolated fixtures.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
const require = createRequire(new URL('../../web/e2e-sdk/package.json', import.meta.url));
const { chromium, expect } = require('@playwright/test');
const extRequire = createRequire(new URL('../package.json', import.meta.url));
const { build } = await import(extRequire.resolve('vite'));
const react = (await import(extRequire.resolve('@vitejs/plugin-react'))).default;

test('panel retains its own conversation, clears unrelated pages and ignores late refreshes', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'blade-panel-window-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const mock = path.join(temp, 'chat.jsx'), entry = path.join(temp, 'entry.jsx');
  await writeFile(mock, `
    const state = { sessions: [], activeSessionId: null, setActiveSession: id => {state.activeSessionId=id;} };
    export const useSessionStore = fn => fn(state); useSessionStore.getState=()=>state;
    export const findCachedSession = id => state.sessions.find(s => s.id === id);
    export const upsertKnownSession = s => { state.sessions=[s]; };
    export const registerCreatedSession = s => { state.sessions=[s]; };
    export const ChatInput = () => <div>New message</div>;
    export const ChatView = ({sessionId,onBeforeSend}) => <div data-testid="chat">Chat {sessionId}<button onClick={()=>onBeforeSend('test')}>Send test</button></div>;
  `);
  await writeFile(entry, `import {createRoot} from '${extRequire.resolve('react-dom/client')}'; import {SidePanelApp} from '${path.resolve('browser-extension/src/sidepanel/SidePanelApp.tsx')}'; createRoot(document.getElementById('root')).render(<SidePanelApp initialSessionId="task-a"/>);`);
  const built = await build({ configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': JSON.stringify('production') }, plugins: [react()], resolve: { alias: [
    {find: /^#blade-agent-ui(?:\/.*)?$/, replacement: mock},
    {find: 'react', replacement: path.dirname(extRequire.resolve('react/package.json'))},
  ] }, build: { write: false, minify: false, lib: {entry, name:'PanelFixture',formats:['iife']} } });
  const script = (Array.isArray(built) ? built[0] : built).output.find(x=>x.type==='chunk').code;
  const browser = await chromium.launch({headless:true}); t.after(()=>browser.close());
  const errors = [];
  async function panel(ownerWindow) {
    const page = await browser.newPage();
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(({ownerWindow})=>{
      window.fixture = { ownerWindow, focusedWindow:20, activeTab:1, messages:[], listeners:[], hold:false };
      const ctx={groupId:100,tabIds:[1,3],activeTabId:1,sessionId:'task-a',title:'工作网页',url:'https://work.test',openedAt:new Date().toISOString()};
      window.changed=()=>window.fixture.listeners.forEach(fn=>fn({type:'sidepanel:stateChanged'}));
      window.chrome = { tabs: { query: async(q)=> {
        const id=(q.currentWindow ? window.fixture.ownerWindow : window.fixture.focusedWindow)===10 ? window.fixture.activeTab : 2;
        return [{id,windowId:id===2?20:10,title:id===2?'视频':'工作网页',url:id===2?'https://video.test':'https://work.test'}];
      } }, runtime: {
        onMessage:{addListener:fn=>window.fixture.listeners.push(fn),removeListener:fn=>{window.fixture.listeners=window.fixture.listeners.filter(x=>x!==fn);}},
        sendMessage:async(msg)=>{
          window.fixture.messages.push(msg);
          if(msg.type==='popup:getState')return {hasAuth:true,serverUrl:'http://ba.test',bindings:{1:'task-a'},wsState:'connected'};
          if(msg.type==='sidepanel:getGroupAssistantContext') {
            const result=msg.tabId===1||msg.tabId===3?{...ctx,activeTabId:msg.tabId}:null;
            if(window.fixture.hold){ window.fixture.hold=false; await new Promise(resolve=>{window.releaseContext=resolve;}); }
            return {success:true,context:result};
          }
          return {success:true};
        }
      } };
    },{ownerWindow});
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
  // Same group, new tab: explicit continue remains available and targets this window.
  await a.evaluate(()=>{window.fixture.activeTab=3;window.changed();});
  await expect(a.getByText('这个对话关联的是其他网页')).toBeVisible();
  await a.getByRole('button',{name:'在当前网页继续',exact:true}).click();
  await expect.poll(()=>a.evaluate(()=>window.fixture.messages.filter(m=>m.type==='sidepanel:bindCurrentTab').at(-1))).toMatchObject({tabId:3,windowId:10});
  // A slow old group refresh must not restore the chat after switching to an unrelated tab.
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
  assert.deepEqual(errors, []);
});
