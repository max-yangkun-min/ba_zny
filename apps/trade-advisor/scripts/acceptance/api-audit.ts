/** Isolated HTTP contract audit. Never use a production data directory. */
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../../server/index.js';

const [reportFile]=process.argv.slice(2);
if(!reportFile)throw new Error('Usage: tsx api-audit.ts PRIVATE_REPORT_FILE');
const directory=await mkdtemp(join(tmpdir(),'trade-api-audit-'));
const originalFetch=globalThis.fetch;
globalThis.fetch=async()=>new Response(JSON.stringify({error:'Controlled upstream unavailable; no network requests made'}),{status:503,headers:{'Content-Type':'application/json'}});
const state=await createApp(directory,{startWorkers:false,marketProviders:[]});
try{
  await state.store.bootstrap({username:'audit_admin',password:'isolated-audit-password-123',secret:await readFile(state.store.secretFile,'utf8')});
  const login=await state.store.login('audit_admin','isolated-audit-password-123');
  const tree=state.app.printRoutes({commonPrefix:false});
  const routes: {method:string;path:string}[]=[];
  const parents:string[]=[];
  for(const line of tree.split('\n')){
    const branch=Math.max(line.indexOf('├──'),line.indexOf('└──'));if(branch<0)continue;
    const depth=branch/4,matched=line.slice(branch+4).match(/^(\S+)(?: \(([A-Z, ]+)\))?$/);if(!matched)throw new Error('Unknown route tree row');
    const path=(depth?parents[depth-1]:'')+matched[1];parents[depth]=path;
    if(path.startsWith('/api/')&&matched[2])for(const method of matched[2].split(', ').filter(m=>m!=='HEAD')){
      if(!state.app.hasRoute({method:method as any,url:path}))throw new Error('Unresolved route '+path);
      routes.push({method,path});
    }
  }
  if(routes.length<80)throw new Error('Route inventory incomplete: '+routes.length+'\n'+tree);
  const results=[];
  for(const route of routes){
    const url=route.path.replace(/:name\b/g,'holdings').replace(/:[A-Za-z_]+/g,'missing-audit-object').replace('*','missing-audit-route');
    const payload=['POST','PATCH','PUT'].includes(route.method)?route.path==='/api/auth/login'?{username:'unknown_audit_user',password:'invalid-audit-password'}:{}:undefined;
    const anonymous=await state.app.inject({method:route.method as any,url,payload});
    let authenticated:number|null=null;
    if(route.path!=='/api/auth/logout')authenticated=(await state.app.inject({method:route.method as any,url,payload,headers:{authorization:'Bearer '+login.token}})).statusCode;
    const publicPaths=['/api/health','/api/app/bootstrap-status','/api/app/bootstrap','/api/auth/login','/api/auth/logout'];
    results.push({...route,anonymous:anonymous.statusCode,authenticated,authGuard:route.path==='/api/mcp'&&anonymous.statusCode===410?'retired-by-design':publicPaths.includes(route.path)?'public-by-design':anonymous.statusCode===401||anonymous.statusCode===403?'passed':'needs-review',serverError:anonymous.statusCode>=500||authenticated!==null&&authenticated>=500});
  }
  const report={createdAt:new Date().toISOString(),mode:'isolated-real-application-controlled-upstreams',productionChanged:false,modelCalls:0,routeCount:routes.length,results,serverErrors:results.filter(r=>r.serverError),authReview:results.filter(r=>r.authGuard==='needs-review'),routeTree:tree};
  await writeFile(reportFile,JSON.stringify(report,null,2),{mode:0o600});
  console.log(JSON.stringify({routes:routes.length,serverErrors:report.serverErrors,authReview:report.authReview}));
  if(report.authReview.length||report.serverErrors.some(r=>r.path!=='/api/backtests/data'||r.authenticated!==503))throw new Error('Unexpected HTTP failures; see the private audit report');
}finally{await state.app.close();globalThis.fetch=originalFetch;await rm(directory,{recursive:true,force:true});}
