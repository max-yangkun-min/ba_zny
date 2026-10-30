const {app,BrowserWindow,ipcMain}=require('electron'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http');
const root=path.resolve(__dirname,'../..'),out=path.join(root,'desktop/release'),dist=path.join(root,'dist/web');
fs.mkdirSync(out,{recursive:true});
let failed=false,settingsOpened=0;ipcMain.on('test:open-settings',()=>{settingsOpened++;});
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'pa-pr-final-'));app.setPath('userData',temp);app.disableHardwareAcceleration();app.on('window-all-closed',()=>{});setTimeout(()=>app.exit(1),60000).unref();
const file={id:'00000000-0000-4000-8000-000000000099',name:'示例图片.png',mime:'image/png',size:68,sequence:1,createdAt:new Date().toISOString()};
let authMode='user',messages=[],snapshots=0,computerRequests=0,streamDown=false;const streams=new Set(),sends=[],results=[];
const server=http.createServer(async(req,res)=>{
 const p=new URL(req.url,'http://localhost').pathname,json=x=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(x));};
 if(p==='/api/auth/me'){if(authMode==='loading')return;if(authMode==='error'){res.statusCode=503;return json({error:'unavailable'});}return json({user:authMode==='guest'?null:{id:'preview',name:'预览',avatar:null}});}
 if(p==='/api/desktop/computers'){computerRequests++;return json({computers:[{id:'local',hostname:'TEST-WIN',os:'windows',label:'测试电脑',online:true}]});}
 if(p==='/api/browser/cards')return json({changed:false});
 if(p.startsWith('/api/files/')){res.setHeader('Content-Type','image/png');return res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXp0AAAAASUVORK5CYII=','base64'));}
 if(p.startsWith('/api/trpc/changes')){if(streamDown){res.statusCode=503;return res.end();}streams.add(res);res.on('close',()=>streams.delete(res));res.setHeader('Content-Type','text/event-stream');res.write('event: connected\ndata: {}\n\n');return;}
 if(p.startsWith('/api/trpc/')){
  let body='';for await(const c of req)body+=c;const input=body?JSON.parse(body):{};
  return json(p.slice(10).split(',').map((n,i)=>{
   if(n==='send'){const draft=input[i]?.json??input[i];sends.push(draft);messages.push({id:draft.requestId,sequence:1,role:'user',content:draft.content,attachments:[],createdAt:new Date().toISOString(),replyTo:null,delivery:'sent'});return {result:{data:{messageId:draft.requestId}}};}
   if(n==='snapshot')snapshots++;return {result:{data:n==='snapshot'?{cursor:messages.length,messages,tasks:[],works:[],conversations:[{id:'00000000-0000-4000-8000-000000000001',taskId:null,title:'我的助手',status:'idle',activeExecutionId:null,baUrl:null,error:null}]}:n==='artifacts'?{items:[file],nextCursor:null}:null}};
  }));
 }
 const local=path.join(dist,p==='/'?'index.html':decodeURIComponent(p));if(!fs.existsSync(local)){res.statusCode=404;return res.end();}
 res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png','.mp4':'video/mp4'})[path.extname(local)]||'application/octet-stream');fs.createReadStream(local).pipe(res);
});
const delay=ms=>new Promise(r=>setTimeout(r,ms)),check=(ok,msg)=>{if(!ok)throw Error(msg)};
app.whenReady().then(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 try{for(const[name,width,height,native]of[['windows',1280,820,true],['narrow',720,650,true],['web',720,650,false]]){
  messages=[];snapshots=0;computerRequests=0;streamDown=false;const preload=path.join(temp,name+'.cjs');fs.writeFileSync(preload,native?`require('electron').contextBridge.exposeInMainWorld('personalAgentDesktop',{isWindows:true,authChanged:async()=>{},prepareExtension:async()=>({state:'prepared'}),openSettings:async()=>{require('electron').ipcRenderer.send('test:open-settings')},status:async()=>({state:'disconnected',paired:true,device:{hostname:'TEST-WIN',os:'windows',arch:'x64'},updates:{state:'ready',available:true,enabled:true,version:'0.1.0',nextVersion:'0.2.0'}}),requestUpdate:async()=>{}});`:'');
  const w=new BrowserWindow({width,height,show:false,frame:false,webPreferences:{preload,partition:`pr-final-${name}`,offscreen:true,backgroundThrottling:false}});await w.loadURL('http://127.0.0.1:'+server.address().port);
  for(let i=0;i<40;i++){if(await w.webContents.executeJavaScript(`!!document.querySelector('.composer textarea')`))break;await delay(100);}await delay(200);
  check(await w.webContents.executeJavaScript(`!document.querySelector('.operation-target-trigger')&&!document.querySelector('.composer-stop-button')`),'Removed controls returned');
  if(native)check(await w.webContents.executeJavaScript(`document.querySelector('.conversation-empty').textContent.includes('打开计算器')&&document.querySelector('.conversation-empty').textContent.includes('停下')`),'Computer-use onboarding missing');
  if(native){const before=settingsOpened;await w.webContents.executeJavaScript(`document.querySelector('.computer-context button').click()`);await delay(100);check(settingsOpened===before+1,'Disconnected computer action did not open connection settings');}
  const before=snapshots;await delay(5400);check(snapshots===before,'Healthy SSE still polls snapshots');check(native?computerRequests>0:computerRequests===0,'Web queried desktop computers');
  if(!native){streamDown=true;for(const stream of streams)stream.destroy();const before=snapshots;await delay(5700);check(snapshots>before,'Broken SSE does not resume snapshot polling');streamDown=false;}
  await w.webContents.executeJavaScript(`document.querySelector('.assistant-profile-trigger').click()`);await delay(100);
  check(await w.webContents.executeJavaScript(`getComputedStyle(document.querySelector('.chat')).display==='none'`)===(native&&width<=960),'Activity breakpoint changed for web');
  await w.webContents.executeJavaScript(`document.querySelector('.assistant-profile-trigger').click()`);await delay(100);
  await w.webContents.executeJavaScript(`document.querySelector('.composer textarea').focus()`);await w.webContents.insertText('你好');await delay(100);await w.webContents.executeJavaScript(`document.querySelector('.send-button').click()`);await delay(250);
  const sent=sends.at(-1);check(sent?.content==='你好'&&!('operationTarget'in sent),'Implicit target still sent');if(native)check(sent.device?.hostname==='TEST-WIN','Device origin missing');
  await w.webContents.executeJavaScript(`document.querySelector('.recent-artifact').click()`);await delay(300);
  const artifact=await w.webContents.executeJavaScript(`(()=>{const e=document.querySelector('.artifact-side');return {exists:!!e,width:e?.getBoundingClientRect().width,top:e?.getBoundingClientRect().top,mode:document.querySelector('.workspace').classList.contains('artifact-open')}})()`);
  check(artifact.exists&&artifact.mode&&artifact.width>100,'Main artifact preview lost in merge');check(await w.webContents.executeJavaScript(`document.querySelector('.chat').hidden`)===(native&&width<=960),'Artifact collapsed web chat above 700px');if(native)check(artifact.top>=35,'Artifact overlaps Windows titlebar');
  fs.writeFileSync(path.join(out,'pr-final-'+name+'.png'),(await w.webContents.capturePage()).toPNG());results.push({name,artifact,sent});w.destroy();
 }
 for(const mode of ['loading','guest','error']){
  authMode=mode;const w=new BrowserWindow({width:720,height:650,show:false,frame:false,webPreferences:{preload:path.join(temp,'windows.cjs'),partition:`pr-auth-${mode}`,offscreen:true,backgroundThrottling:false}});await w.loadURL('http://127.0.0.1:'+server.address().port);
  const selector=mode==='guest'?'.login-screen':mode==='error'?'.loading-screen[role=alert]':'.loading-screen';
  for(let i=0;i<40;i++){if(await w.webContents.executeJavaScript(`!!document.querySelector(${JSON.stringify(selector)})&&document.documentElement.classList.contains('pa-windows')`))break;await delay(100);}
  const drag=await w.webContents.executeJavaScript(`(()=>{const e=document.querySelector('.window-drag-region');return {state:!!document.querySelector(${JSON.stringify(selector)}),height:e?.getBoundingClientRect().height,region:e&&getComputedStyle(e).getPropertyValue('-webkit-app-region')}})()`);
  check(drag.state&&drag.height>=35&&drag.region==='drag',`${mode} has no native drag region`);results.push({name:mode,drag});w.destroy();
 }
 fs.writeFileSync(path.join(out,'pr-final-ui-check.json'),JSON.stringify({checks:'passed',results},null,2));}
 catch(e){failed=true;fs.writeFileSync(path.join(out,'pr-final-ui-check.json'),String(e.stack));console.error(e.stack);}
 server.closeAllConnections();server.close();app.exit(failed?2:0);
});
