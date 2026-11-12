import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { pathToFileURL } from 'node:url';

// Run from apps/personal-agent; pass an installed Playwright index.mjs path.
const { chromium } = await import(pathToFileURL(process.argv[2]).href);
const server = await createServer({ server: { port: 0 }, plugins: [{ name: 'mod-isolation-fixture', configureServer(server) {
  server.middlewares.use('/__mod-preview-navigation',async(_req,res)=>{
    res.setHeader('Content-Type','text/html');
    res.end(await server.transformIndexHtml('/__mod-preview-navigation',`<html><body><div id="root"></div><script type="module">
import React from 'react';import{createRoot}from'react-dom/client';import{QueryClient,QueryClientProvider}from'@tanstack/react-query';import Preview from'/web/ModPreview.tsx';
createRoot(document.getElementById('root')).render(React.createElement(QueryClientProvider,{client:new QueryClient()},React.createElement(Preview)));
</script></body></html>`));
  });
  server.middlewares.use('/__mod-zoom',async(_req,res)=>{
    res.setHeader('Content-Type','text/html');
    res.end(await server.transformIndexHtml('/__mod-zoom',`<html><body><div id="root" style="height:700px"></div><script type="module">
import React from 'react';import{createRoot}from'react-dom/client';import{QueryClient,QueryClientProvider}from'@tanstack/react-query';import Layout from'/web/ModLayout.tsx';import{ModSwitchProvider,ModSwitcher}from'/web/ModSwitcher.tsx';import'/web/styles.css';import'/web/mod-layout.css';
function Fixture(){const[zoom,setZoom]=React.useState();window.restoreZoom=setZoom;return React.createElement(ModSwitchProvider,{select:()=>{}},React.createElement(ModSwitcher),React.createElement(Layout,{root:{id:'root',type:'row',children:[{id:'assistant',type:'block',title:'对话',content:{host:'chat'}},{id:'canvas',type:'block',header:{visible:false},content:{host:'files'}}]},zoom,onZoom:setZoom,onChange:()=>{},editing:false,host:name=>React.createElement('p',{},name),panel:()=>null}));}
createRoot(document.getElementById('root')).render(React.createElement(QueryClientProvider,{client:new QueryClient()},React.createElement(Fixture)));
</script></body></html>`));
  });
  server.middlewares.use('/__mod-window-visibility',async(_req,res)=>{
    res.setHeader('Content-Type','text/html');
    res.end(await server.transformIndexHtml('/__mod-window-visibility',`<html><body><div id="root" style="height:700px"></div><script type="module">
import React from 'react';import{createRoot}from'react-dom/client';import Layout from'/web/ModLayout.tsx';import'/web/styles.css';import'/web/mod-layout.css';
function Fixture(){const[root,setRoot]=React.useState({id:'tabs',type:'stack',active:'home',children:[{id:'home',type:'block',title:'首页',content:{host:'files'}},{id:'details',type:'row',title:'详情',children:[{id:'inside',type:'block',content:{host:'schedules'}}],windows:[{id:'details-window',kind:'window',title:'详情窗口',open:true,node:{id:'window-body',type:'block',content:{host:'preview'}}}]}]});return React.createElement(Layout,{root,onChange:setRoot,editing:false,host:name=>React.createElement('p',{},name),panel:()=>null});}
createRoot(document.getElementById('root')).render(React.createElement(Fixture));
</script></body></html>`));
  });
  server.middlewares.use('/__mod-switcher',async(_req,res)=>{
    res.setHeader('Content-Type','text/html');
    res.end(await server.transformIndexHtml('/__mod-switcher',`<html><body><div id="root"></div><script type="module">
import React from 'react';import{createRoot}from'react-dom/client';import{QueryClient,QueryClientProvider}from'@tanstack/react-query';import{ModSwitchProvider,ModSwitcher}from'/web/ModSwitcher.tsx';import{Modal}from'/web/Modal.tsx';import{LayoutProvider}from'/web/LayoutSlots.tsx';import'/web/styles.css';
function Fixture(){const[selected,select]=React.useState(),[dialog,setDialog]=React.useState(false),[locked,setLocked]=React.useState(false);return React.createElement(ModSwitchProvider,{currentId:selected?.id,select},React.createElement(LayoutProvider,{enabled:true},React.createElement(ModSwitcher),React.createElement('p',{id:'selected'},selected?.config.name??'默认助手'),React.createElement('iframe',{title:'外部画布',srcDoc:'<p>点击画布</p><input aria-label=画布输入>'}),React.createElement('button',{onClick:()=>document.getElementById('root').requestFullscreen()},'全屏'),React.createElement('section',{className:'mod-workspace','data-theme':selected?.config.theme},React.createElement('button',{onClick:()=>{setLocked(false);setDialog(true)}},'打开弹窗'),React.createElement('button',{onClick:()=>{setLocked(true);setDialog(true)}},'打开锁定弹窗')),dialog&&React.createElement(Modal,{title:'测试弹窗',dismissible:!locked,onClose:()=>setDialog(false)},React.createElement('input',{'aria-label':'弹窗输入'}))));}
createRoot(document.getElementById('root')).render(React.createElement(QueryClientProvider,{client:new QueryClient({defaultOptions:{queries:{retry:false}}})},React.createElement(Fixture)));
</script></body></html>`));
  });
  server.middlewares.use('/__mod-data-continuity',async(_req,res)=>{
    res.setHeader('Content-Type','text/html');
    res.end(await server.transformIndexHtml('/__mod-data-continuity',`<html><body><div id="root"></div><script type="module">
import React from 'react';import{createRoot}from'react-dom/client';import{QueryClient,QueryClientProvider}from'@tanstack/react-query';import Workspace from'/web/ModWorkspace.tsx';
const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
window.updateBinding=(revision,dataSource)=>client.setQueryData(['mods'],old=>old.map(mod=>({...mod,revision,config:{...mod.config,instances:mod.config.instances.map(i=>({...i,dataSource}))}})));
window.fixtureFetching=()=>client.isFetching({queryKey:['modData']});
function Fixture(){const[selected,setSelected]=React.useState({id:'11111111-1111-4111-8111-111111111111',revision:1,states:{}});window.fixtureSelect=setSelected;window.fixtureDraft=draft=>{client.setQueryData(['mods'],old=>old.map(mod=>({...mod,preferences:{revision:1,view:{expanded:false,hidden:[],order:[],sizes:{},layout:{id:'formal-root',type:'block',content:{instance:mod.config.instances[0].id}}}}})));client.setQueryData(['modDrafts'],[draft]);setSelected({id:draft.modId,revision:draft.baseRevision,draftId:draft.id,states:{}});};return React.createElement(Workspace,{owner:'fixture',selection:selected,onChange:setSelected,narrow:false});}
createRoot(document.getElementById('root')).render(React.createElement(QueryClientProvider,{client},React.createElement(Fixture)));
</script></body></html>`));
  });
  server.middlewares.use('/__mod-isolation', async (_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(await server.transformIndexHtml('/__mod-isolation', `<html><head><meta charset="utf-8"></head><body><button id="recovery">恢复入口</button><div id="root"></div><script type="module">
import React from 'react'; import {createRoot} from 'react-dom/client';import{flushSync}from'react-dom'; import Panel from '/web/IsolatedMod.tsx';
const root=createRoot(document.getElementById('root')); window.states=[];
window.show=(code)=>root.render(React.createElement(Panel,{key:code,code,actions:{save:{write:true},read:{write:false}},input:{state:{},config:{},data:{}},onState:s=>window.states.push(s),onAction:async()=>({ok:true})}));
function RefreshFixture(){const[data,setData]=React.useState({count:0});window.setFixtureData=count=>flushSync(()=>setData({count}));return React.createElement(Panel,{code:'({data,event})=>({html:\\'<button data-action="save">计数\\'+data.count+\\'</button>\\',state:{},...(["click","result"].includes(event.type)?{action:{name:"save",args:{}}}:{})})',actions:{save:{write:true}},input:{state:{},config:{},data},onState:()=>{},onAction:()=>new Promise(resolve=>window.finishFixtureAction=resolve)});}
window.showRefresh=()=>root.render(React.createElement(RefreshFixture));
window.ready=true;
</script></body></html>`));
  });
} }] });
await server.listen();
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const page = await browser.newPage({hasTouch:true}); page.setDefaultTimeout(10000); const leaks=[];
  page.on('requestfinished', req => { if (req.url().includes('exfil.invalid')) leaks.push(req.url()); });
  const blocked=[]; page.on('requestfailed',req=>{if(req.url().includes('exfil.invalid')) blocked.push(req.failure()?.errorText)});
  const errors=[];page.on('pageerror',e=>{errors.push(e.message);console.error(e.message)});page.on('console',m=>{if(m.type()==='error')console.error(m.text())});
  await page.goto(server.resolvedUrls.local[0]+'__mod-isolation');
  await page.waitForFunction(() => window.ready, undefined, {timeout:10000});
  await page.evaluate(() => window.show(`(input)=>({html:'<button id="counter" data-action="add">Count '+(input.state.count||0)+'</button>',state:{count:input.event.type==='click'?1:0}})`));
  const panel=page.frameLocator('iframe');
  await panel.locator('#counter').waitFor();
  await panel.locator('#counter').click();
  await page.waitForFunction(() => window.states.some(s=>s.count===1), undefined, {timeout:5000});
  await page.evaluate(() => window.show(`({event})=>({html:'<button id="object" data-action="pick" data-value="B"><span>对象 B</span></button>',state:{selected:event.value??null}})`));
  await panel.locator('#object span').click();
  await page.waitForFunction(()=>window.states.some(s=>s.selected==='B'),undefined,{timeout:5000});
  await page.evaluate(() => window.show(`({state,event})=>{const done=event.type==='change'?event.checked:!!state.done;return{html:'<input type="checkbox" id="done" data-action="toggle" '+(done?'checked':'')+'>',state:{done}}}`));
  await panel.locator('#done').waitFor(); await panel.locator('#done').check();
  await page.waitForFunction(()=>window.states.some(s=>s.done===true),undefined,{timeout:5000});
  await page.evaluate(() => window.show(`()=>({html:'<style>#styled{color:rgb(12, 34, 56)}</style><p id="styled">styled</p>',state:{}})`));
  await panel.locator('#styled').waitFor();
  assert.equal(await panel.locator('#styled').evaluate(el=>getComputedStyle(el).color),'rgb(12, 34, 56)');
  for (const id of ['id="draft"','']) {
    await page.evaluate(id => window.show(`({state,event})=>{const text=event.type==='input'?event.value:(state.text??'abcd');return{html:'<textarea ${id} data-action="edit">'+text+'</textarea>',state:{text}}}`),id);
    if (!id) await panel.locator('#draft').waitFor({state:'detached'});
    const draft=panel.locator('[data-action="edit"]');
    await draft.waitFor();
    await draft.evaluate(el=>{el.focus();el.setSelectionRange(1,3);});
    await draft.press('X');
    await page.waitForFunction(()=>window.states.at(-1).text==='aXd');
    assert.deepEqual(await draft.evaluate(el=>[el.selectionStart,el.selectionEnd]),[2,2]);
  }
  await page.evaluate(()=>window.showRefresh());
  await panel.getByRole('button',{name:'计数0',exact:true}).click();
  await page.waitForFunction(()=>typeof window.finishFixtureAction==='function');
  await page.evaluate(()=>window.setFixtureData(1));
  await page.evaluate(async()=>{window.finishFixtureAction({ok:true});await Promise.resolve();window.setFixtureData(2);});
  await panel.getByRole('button',{name:'计数2',exact:true}).waitFor();
  await page.getByRole('alert').filter({hasText:'结果刷新不重复执行动作'}).waitFor();
  await page.evaluate(() => window.show(`()=>({html:'<script>parent.hacked=true</scr'+'ipt><img src="https://exfil.invalid/image"><a href="https://exfil.invalid/nav">go</a><iframe src="https://exfil.invalid/frame"></iframe><div id="safe">safe</div>',state:{globals:[typeof process,typeof fetch,typeof document,typeof Worker]}})`));
  await panel.locator('#safe').waitFor();
  assert.deepEqual(await page.evaluate(()=>window.states.at(-1).globals), ['undefined','undefined','undefined','undefined']);
  assert.equal(await panel.locator('script,a,iframe').count(),0);
  assert.equal(await page.evaluate(()=>window.hacked),undefined);
  await page.evaluate(() => window.show('()=>{while(true){}}'));
  await page.getByRole('alert').waitFor();
  await page.locator('#recovery').click({timeout:1500});
  assert.deepEqual(leaks,[]);
  assert.ok(blocked.length && blocked.every(reason=>['csp','net::ERR_BLOCKED_BY_CSP'].includes(reason)), JSON.stringify(blocked));
  await page.route('**/api/mod-preview',async route=>{
    const ticket=route.request().headers().authorization?.slice(7);
    const instance={id:'same-instance',component:'notes',version:1,title:'草稿文字',config:{}};
    await route.fulfill({json:{draft:{id:ticket,modId:ticket,baseRevision:1,config:{name:ticket,layout:ticket==='preview-row'?{id:'row',type:'row',children:[{id:'notes',type:'block',content:{instance:instance.id}},{id:'chat',type:'block',content:{host:'chat'}}]}:'columns',theme:'light',instances:[instance]}},panels:[{instance,component:null,data:{id:null,revision:0,records:{}}}]}});
  });
  await page.goto(server.resolvedUrls.local[0]+'__mod-preview-navigation#ticket=preview-a');
  await page.getByRole('heading',{name:'preview-a',exact:true}).waitFor();
  await page.getByRole('textbox',{name:'写作草稿',exact:true}).fill('only draft A');
  await page.evaluate(()=>location.hash='ticket=preview-b');
  await page.getByRole('heading',{name:'preview-b',exact:true}).waitFor();
  assert.equal(await page.getByRole('textbox',{name:'写作草稿',exact:true}).inputValue(),'','same-tab preview navigation must not carry another draft state');
  assert.equal(await page.evaluate(()=>location.hash),'');
  await page.setViewportSize({width:390,height:844});
  await page.goto(server.resolvedUrls.local[0]+'__mod-preview-navigation#ticket=preview-row');
  await page.getByRole('heading',{name:'preview-row',exact:true}).waitFor();
  const preview=await page.locator('main.mod-preview-page').boundingBox();
  const layout=await page.locator('.layout-tree').boundingBox();
  assert.ok(preview.height>=840&&layout.height>400,JSON.stringify({preview,layout}));
  await page.getByRole('textbox',{name:'写作草稿',exact:true}).fill('窄屏预览可用');
  await page.setViewportSize({width:1280,height:900});

  await page.goto(server.resolvedUrls.local[0]+'__mod-zoom');
  await page.getByRole('button',{name:'放大对话',exact:true}).click();
  const exit=page.getByRole('button',{name:'退出放大',exact:true});
  await exit.waitFor();
  let exitBox=await exit.boundingBox(),switchBox=await page.getByRole('button',{name:'切换 Mod',exact:true}).boundingBox();
  assert.ok(exitBox.x+exitBox.width<switchBox.x,'zoom exit must not be covered by the fixed Mod switcher');
  await page.evaluate(()=>document.documentElement.style.setProperty('--window-titlebar-height','36px'));
  exitBox=await exit.boundingBox();switchBox=await page.getByRole('button',{name:'切换 Mod',exact:true}).boundingBox();assert.ok(exitBox.y>=46&&Math.abs(exitBox.y-switchBox.y)<1,'zoom exit and switcher must share the native titlebar offset');
  await page.evaluate(()=>document.documentElement.style.removeProperty('--window-titlebar-height'));
  await exit.click();await page.locator('[data-layout-node=canvas]').waitFor();
  await page.evaluate(()=>window.restoreZoom('canvas'));
  await exit.waitFor();
  await page.setViewportSize({width:390,height:844});
  exitBox=await exit.boundingBox();switchBox=await page.getByRole('button',{name:'切换 Mod',exact:true}).boundingBox();
  assert.ok(exitBox.x>=0&&exitBox.x+exitBox.width<switchBox.x,'headerless zoom recovery remains reachable on narrow screens');
  await exit.click();await page.locator('[data-layout-node=assistant]').waitFor();
  await page.getByRole('button',{name:'放大对话',exact:true}).tap();await exit.waitFor();await exit.tap();await page.locator('[data-layout-node=canvas]').waitFor();
  await page.setViewportSize({width:1280,height:720});

  await page.goto(server.resolvedUrls.local[0]+'__mod-window-visibility');
  await page.getByRole('tab',{name:'首页',exact:true}).waitFor();
  assert.equal(await page.getByRole('dialog',{name:'详情窗口'}).count(),0,'inactive pages must not expose portal windows');
  await page.getByRole('tab',{name:'详情',exact:true}).click();
  await page.getByRole('dialog',{name:'详情窗口'}).waitFor();
  await page.evaluate(()=>document.documentElement.style.setProperty('--window-titlebar-height','36px'));
  const windowPanel=page.getByRole('dialog',{name:'详情窗口'}),handle=windowPanel.locator('header').first();
  await page.waitForFunction(()=>{const el=document.querySelector('.layout-window');return el&&Math.abs(el.getBoundingClientRect().top-88)<0.01;});
  const origin=await windowPanel.boundingBox();assert.ok(origin.y>=87.99);
  await handle.focus();await page.keyboard.press('ArrowDown');await page.waitForFunction(y=>Math.abs(document.querySelector('.layout-window').getBoundingClientRect().top-y)<0.01,origin.y+10);assert.equal((await windowPanel.boundingBox()).y,origin.y+10,'keyboard starts from visible window position');
  const moved=await handle.boundingBox();await page.mouse.move(moved.x+90,moved.y+12);await page.mouse.down();await page.mouse.move(moved.x+90,moved.y+32);await page.mouse.up();await page.waitForFunction(y=>Math.abs(document.querySelector('.layout-window').getBoundingClientRect().top-y)<0.01,origin.y+30);assert.equal((await windowPanel.boundingBox()).y,origin.y+30,'drag starts from visible window position');
  await page.mouse.move(moved.x+90,moved.y+32);await page.mouse.down();await page.mouse.move(moved.x+90,0);assert.ok((await windowPanel.boundingBox()).y>=88,'drag preserves platform controls');await page.mouse.up();
  await page.evaluate(()=>document.documentElement.style.removeProperty('--window-titlebar-height'));
  await page.getByRole('tab',{name:'首页',exact:true}).click();
  await page.getByRole('dialog',{name:'详情窗口'}).waitFor({state:'detached'});

  const dataA='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',dataB='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const instance={id:'22222222-2222-4222-8222-222222222222',component:'33333333-3333-4333-8333-333333333333',version:1,title:'资料',config:{},dataSource:dataA};
  const fixtureMod={id:'11111111-1111-4111-8111-111111111111',owner:'fixture',revision:1,archived:false,config:{name:'连续性',layout:'columns',theme:'light',instances:[instance]},preferences:{revision:0,view:{expanded:false,hidden:[],order:[],sizes:{}}}};
  let blockedRevision=0,releaseData,requested;
  await page.route('**/api/trpc/**',async route=>{
    const url=new URL(route.request().url()),names=url.pathname.split('/').at(-1).split(','),inputs=JSON.parse(url.searchParams.get('input')||'{}');
    const values=[];
    for(let index=0;index<names.length;index++){
      const name=names[index],input=inputs[index]?.json??inputs[index];
      if(name==='mods')values.push([fixtureMod]);
      else if(name==='modDrafts')values.push([]);
      else if(name==='modComponent')values.push({id:instance.component,version:1,name:'资料',view:'({data,state})=>({html:"<p>来源 "+data.id+"</p>",state:state||{}})',actions:{}});
      else if(name==='modData'){
        if(input.revision===blockedRevision){requested();await new Promise(resolve=>releaseData=resolve);}
        values.push({id:input.revision>=3?dataB:dataA,revision:0,records:{}});
      }else throw Error('Unexpected fixture request: '+name);
    }
    await route.fulfill({json:values.map(value=>({result:{data:value}}))});
  });
  await page.goto(server.resolvedUrls.local[0]+'__mod-data-continuity');
  await page.frameLocator('iframe').getByText('来源 '+dataA,{exact:true}).waitFor();
  await page.locator('iframe').evaluate(el=>el.dataset.continuity='original');
  blockedRevision=2;let started=new Promise(resolve=>requested=resolve);
  await page.evaluate(a=>window.updateBinding(2,a),dataA);await started;
  assert.equal(await page.locator('iframe').getAttribute('data-continuity'),'original','same-resource revisions retain the displayed frame while fetching');
  assert.equal(await page.frameLocator('iframe').getByText('来源 '+dataA,{exact:true}).count(),1);
  releaseData();await page.waitForFunction(()=>window.fixtureFetching()===0);
  assert.equal(await page.locator('iframe').getAttribute('data-continuity'),'original');
  blockedRevision=3;started=new Promise(resolve=>requested=resolve);
  await page.evaluate(b=>window.updateBinding(3,b),dataB);await started;
  await page.locator('iframe').waitFor({state:'detached'});
  releaseData();await page.frameLocator('iframe').getByText('来源 '+dataB,{exact:true}).waitFor();
  assert.equal(await page.frameLocator('iframe').getByText('来源 '+dataA,{exact:true}).count(),0,'a new resource never inherits another resource display');
  const draftInstance={...instance,id:'44444444-4444-4444-8444-444444444444',component:'notes',title:'新草稿'};
  await page.evaluate(draft=>window.fixtureDraft(draft),{id:'55555555-5555-4555-8555-555555555555',modId:fixtureMod.id,baseRevision:3,config:{...fixtureMod.config,instances:[draftInstance],layout:{id:'draft-root',type:'block',content:{instance:draftInstance.id}}}});
  await page.getByRole('textbox',{name:'写作草稿',exact:true}).waitFor();
  assert.equal(await page.locator('iframe').count(),0,'draft layout must not inherit the formal layout tree');

  let failSwitch=false;
  await page.route('**/api/trpc/mods?*',async route=>{
    if(failSwitch)return route.fulfill({status:500,json:{error:'fixture failure'}});
    await route.fulfill({json:[{result:{data:[fixtureMod,{...fixtureMod,id:'archived-mod',archived:true,config:{...fixtureMod.config,name:'已归档测试'}}]}}]});
  });
  await page.goto(server.resolvedUrls.local[0]+'__mod-switcher');
  await page.getByRole('button',{name:'切换 Mod',exact:true}).click();
  await page.getByRole('menuitem',{name:'连续性',exact:true}).click();
  assert.equal(await page.locator('#selected').textContent(),'连续性');
  await page.getByRole('button',{name:'切换 Mod',exact:true}).click();
  await page.getByRole('menu').waitFor();
  await page.frameLocator('iframe[title=外部画布]').getByText('点击画布',{exact:true}).click();
  await page.getByRole('menu').waitFor({state:'detached'});
  await page.getByRole('button',{name:'切换 Mod',exact:true}).click();
  const canvasInput=page.frameLocator('iframe[title=外部画布]').getByRole('textbox',{name:'画布输入'});await canvasInput.click();await page.getByRole('menu').waitFor({state:'detached'});await page.keyboard.type('first click works');assert.equal(await canvasInput.inputValue(),'first click works','dismissing the menu must not steal iframe focus');
  await page.getByRole('button',{name:'切换 Mod',exact:true}).click();await page.keyboard.press('Escape');await page.getByRole('menu').waitFor({state:'detached'});
  await page.getByRole('button',{name:'打开弹窗',exact:true}).click();
  const dialog=page.getByRole('dialog');
  assert.equal(await dialog.getByRole('button',{name:'切换 Mod',exact:true}).count(),0);
  assert.equal(await page.getByRole('button',{name:'切换 Mod',exact:true}).count(),0,'page controls stay behind the modal');
  for(const theme of ['dark','light']) {
    await page.locator('.mod-workspace').evaluate((node,theme)=>{node.dataset.theme=theme;node.style.setProperty('--popover','0 0% 0% / 0')},theme);
    const expected=theme==='light'?'rgb(255, 255, 255)':'rgb(39, 40, 43)';
    await page.waitForFunction(expected=>getComputedStyle(document.querySelector('[role=dialog]')).backgroundColor===expected,expected);
  }
  await dialog.getByRole('textbox',{name:'弹窗输入'}).focus();await page.keyboard.press('Tab');
  assert.equal(await dialog.evaluate(node=>node.contains(document.activeElement)),true,'Radix traps focus');
  await page.keyboard.press('Escape');await dialog.waitFor({state:'detached'});
  await page.waitForFunction(()=>document.activeElement?.textContent==='打开弹窗');
  await page.getByRole('button',{name:'打开锁定弹窗',exact:true}).click();
  await page.locator('[data-slot=dialog-overlay]').click({position:{x:5,y:5}});await page.keyboard.press('Escape');
  assert.equal(await dialog.count(),1,'non-dismissible dialogs survive outside click and Escape');
  assert.equal(await dialog.getByRole('button',{name:'关闭',exact:true}).isDisabled(),true);
  await page.reload();
  await page.getByRole('button',{name:'打开弹窗',exact:true}).click();
  await page.locator('[data-slot=dialog-overlay]').click({position:{x:5,y:5}});await dialog.waitFor({state:'detached'});
  await page.getByRole('button',{name:'全屏',exact:true}).click();
  await page.getByRole('button',{name:'切换 Mod',exact:true}).click();
  await page.getByRole('menu').waitFor();
  assert.equal(await page.evaluate(()=>document.fullscreenElement?.contains(document.querySelector('[role=menu]'))),true,'switching menu must live inside the fullscreen top layer');
  await page.getByRole('menuitem').filter({hasText:'默认助手'}).click();
  await page.evaluate(()=>document.exitFullscreen());
  failSwitch=true;
  await page.reload();await page.getByRole('button',{name:'切换 Mod',exact:true}).click();
  await page.getByRole('alert').waitFor();
  await page.getByRole('menuitem').filter({hasText:'默认助手'}).click();
  assert.equal(await page.locator('#selected').textContent(),'默认助手','failed list loading still offers default recovery');

  console.log(JSON.stringify({passed:true, checks:['interaction','no host globals','no markup scripts/navigation','network denied','CPU interrupted','recovery responsive','inactive stack windows','window drag/keyboard and reserved controls','independent draft layout','opaque modal themes, focus and dismissal','default recovery after list failure'], errors}));
} finally { await browser.close(); await server.close(); }
