import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const args=Object.fromEntries(process.argv.slice(2).filter(arg=>arg.startsWith('--')&&arg.includes('=')).map(arg=>{const at=arg.indexOf('=');return [arg.slice(2,at),arg.slice(at+1)];}));
process.argv.push('--no-listen');
const {createApp}=await import(pathToFileURL(resolve(args.module??'dist/server/index.js')).href);
const config=JSON.parse(readFileSync(args.config??'config.local.json','utf8'));
// A running PA already adopted its endpoint directory; this read-only capture uses that same directory.
config.dataDir=args['data-dir'];
const {app,store,engine}=await createApp(config);
try {
 const owner=args.owner??store.get('SELECT id FROM users ORDER BY rowid LIMIT 1')?.id;
 if(!owner)throw new Error('缺少实际登录用户');
 const conversations=store.all('SELECT id,owner,task_id,title,ba_id,role,status,error,created_at FROM conversations WHERE owner=? AND role IN (\'main\',\'worker\') ORDER BY created_at',owner);
 const report={capturedAt:new Date().toISOString(),owner,model:store.modelSettings(),conversations,
   commands:store.all('SELECT c.*,r.activity_id,r.request_id,r.execution_id,r.status AS execution_status,r.output,r.reported,r.result FROM commands c LEFT JOIN activity_runs r ON r.command_id=c.id WHERE c.owner=? ORDER BY c.rowid',owner),
   tasks:store.tasks(owner),schedules:engine.schedules.list(owner),memory:store.memory.read(owner),
   messages:store.messages(owner),events:store.channelEvents(owner),decisions:engine.events.decisions(owner),schedules:engine.schedules.list(owner),recoveries:engine.watchdog.records(owner),sessions:[]};
 if(args.payloads==='true')for(const conversation of conversations.filter(c=>c.ba_id)) {
   const client=engine.blade.client(owner),session={id:conversation.id,baId:conversation.ba_id,role:conversation.role};
   try {
    session.history=await client.json('GET',`/api/sessions/${encodeURIComponent(conversation.ba_id)}/messages`);
    const list=await client.json('GET',`/api/sessions/${encodeURIComponent(conversation.ba_id)}/payloads?include_counts=false`);
    session.payloads=await Promise.all(list.map(item=>client.json('GET',`/api/sessions/${encodeURIComponent(conversation.ba_id)}/payloads/${encodeURIComponent(item.id)}`)));
    const current=await client.sessions.getSessionConfiguration(conversation.ba_id);
    session.configuration={version:current.version,revision:current.revision,bizRoleId:current.configuration.biz_role_id,disableTools:current.configuration.disable_tools,mcpSources:current.configuration.mcp_sources?.map(source=>({id:source.id,includeTools:source.include_tools,exposure:source.exposure}))};
   } catch(error){session.error=String(error.message);}
   report.sessions.push(session);
 }
 if(args.output)writeFileSync(args.output,JSON.stringify(report,null,2)+'\n',{mode:0o600});
 else console.log(JSON.stringify(report));
}finally{await app.close();}
