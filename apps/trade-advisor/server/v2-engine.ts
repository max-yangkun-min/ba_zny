import {BladeClient,type AgentSession} from '@blade-hq/agent-client';
import {createHash,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {sessionDefinition,executionFailure,turnNeedsInput,runtimeFailure} from './v2-session.js';
import {V2Store,checkPackage,checkAssumptions} from './v2-store.js';
import {ApiError} from './store.js';
import {DEFAULT_ASSUMPTIONS,DATA_CAPABILITIES,type Job,type Recommendation} from '../shared/v2.js';
import {reviewMetrics,checkReviewAnalysis,REVIEW_CONTRACT} from './v2-review-analysis.js';
import {BACKTEST_CAPABILITIES} from '../shared/backtest.js';
import {CreationChats,CREATION_CHAT_POLICY} from './v2-creation-chat.js';
const digest=(x:any)=>createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex');
const today=()=>new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'});
export class V2Engine {
  active=new Map<string,AgentSession>();working=new Set<string>();timer:ReturnType<typeof setInterval>|null=null;closed=false;pumping=false;
  chats:CreationChats;
  constructor(public store:V2Store){this.chats=new CreationChats(store);}
  client(owner:string){const b=this.store.binding(owner);return new BladeClient({baseUrl:b.url,token:this.store.decrypt(b.token),tokenStorage:'memory',fetchImpl:(input,init)=>{const deadline=AbortSignal.timeout(String(input).includes('/api/config/models')?10000:30000);return fetch(input,{...init,signal:init?.signal?AbortSignal.any([init.signal,deadline]):deadline});}});}
  start(){if(this.timer)return;this.timer=setInterval(()=>{void this.pump();},1000);this.timer.unref();void this.pump();}
  async close(){this.closed=true;if(this.timer)clearInterval(this.timer);for(const s of this.active.values())s.dispose();this.active.clear();while(this.working.size||this.pumping)await new Promise(r=>setTimeout(r,50));}
  async cancel(owner:string,id:string){const j=this.store.requireJob(owner,id);this.store.finish(id,'canceled',null,'用户停止本次任务');const session=this.active.get(id);try{if(session)await session.stop();else if(j.ba_id)await this.client(owner).json('POST',`/api/sessions/${j.ba_id}/stop`);}finally{session?.dispose();this.active.delete(id);}}
  async dataBatch(job:Job,queries:any){
    this.guard(job);
    if(job.kind==='generate')throw new ApiError('策略创作不读取行情，也不执行选股；请先生成完整草稿，之后单独进行小样本验证。',403);
    if(!Array.isArray(queries)||!queries.length||queries.length>20||queries.some(q=>!q||typeof q.key!=='string'||q.params!==undefined&&(!q.params||typeof q.params!=='object'||Array.isArray(q.params))))throw new ApiError('批量取数需要1至20个 {key,params} 请求');
    const results=[];
    // The private SDK is serial. A batch removes sandbox command/network overhead,
    // without overwhelming the provider or weakening per-security checks.
    for(const query of queries){
      this.guard(job);
      try{results.push({key:query.key,params:query.params||{},response:await this.data(job,query.key,query.params)});}
      catch(error){this.guard(job);const message=executionFailure(error,'数据读取');this.store.event(job.id,'data_error',`${query.key}：${message}`);results.push({key:query.key,params:query.params||{},error:message});}
    }
    return {results,succeeded:results.filter(r=>!r.error).length,failed:results.filter(r=>r.error).length};
  }
  async data(job:Job,key:string,params:any={}){
    if(job.kind==='generate'){this.guard(job);throw new ApiError('策略创作不读取行情，也不执行选股；请先生成完整草稿，之后单独进行小样本验证。',403);}
    this.guard(job);if(!['quote','quotes','daily','calendar','industry_members','sector_tree','corporate_actions'].includes(key))throw new ApiError('未接入的数据能力');
    if(job.kind==='review_analysis'&&(key!=='daily'||this.reviewPacket(job)))throw new ApiError('智能复盘仅使用服务端冻结的原标的日K，不重复取数或扩大范围',403);
    const p={...params};const asOf=job.input.as_of;if(job.kind!=='probe')delete p.force;
    if(job.kind==='validate'&&key==='daily'){
      const sampled=new Set((this.store.db.prepare('SELECT body FROM v2_evidence WHERE job_id=?').all(job.id) as any[]).map(row=>JSON.parse(row.body)).filter(e=>e.key==='daily'||e.key==='data_failure'&&e.requested_key==='daily').map(e=>String(e.params.code).slice(0,6)));
      if(sampled.size>=5&&!sampled.has(String(p.code).slice(0,6)))throw new ApiError('验证任务最多读取5只真实样本的日K；已有样本足够时请执行 compute.py 并提交验证证据。完整选股应使用推荐任务。');
    }
    if(key==='industry_members'&&(!Array.isArray(p.names)||!p.names.length||!p.names.every((name:any)=>typeof name==='string'&&name.trim())))throw new ApiError('industry_members 需要 params.names 行业名称数组。先读取 sector_tree 的 data.nodes，再传入例如 {"names":["半导体"]}；不接受 code/industry/name/sector 参数。');
    const scope=job.input.scope;
    if(key==='industry_members'&&scope?.mode==='industry'){if(p.names&&!p.names.every((name:string)=>scope.industries.includes(name)))throw new ApiError('行业请求超出本次冻结范围',403);p.names=scope.industries;}
    if(['review','review_analysis'].includes(job.kind)&&['quote','quotes','daily','corporate_actions'].includes(key)){
      const original=this.store.requireJob(job.owner,job.input.recommendation_id);
      const allowed=new Set([original.result.assumptions.benchmark,...original.result.picks.map((p:any)=>p.code)].map((c:string)=>c.slice(0,6)));
      if((p.codes||[p.code]).some((c:string)=>!allowed.has(String(c).slice(0,6))))throw new ApiError('复盘证券须来自原推荐或冻结基准',403);
    }
    if(!['review','review_analysis'].includes(job.kind)&&['quote','quotes','daily','corporate_actions'].includes(key)&&scope?.mode==='industry'&&!asOf){
      const frozenMembers=this.store.db.prepare('SELECT body FROM v2_evidence WHERE job_id=? AND request_id=?').get(job.id,digest({key:'industry_members',p:{names:scope.industries}})) as any;
      const members=frozenMembers?JSON.parse(frozenMembers.body).data:(await this.data(job,'industry_members',{names:scope.industries})).data;
      const codes=new Set<string>();const visit=(value:any)=>{if(typeof value==='string'&&/^\d{6}(\.(SH|SZ))?$/.test(value))codes.add(value.slice(0,6));else if(Array.isArray(value))value.forEach(visit);else if(value&&typeof value==='object')for(const [k,v] of Object.entries(value)){if(/^\d{6}/.test(k))codes.add(k.slice(0,6));visit(v);}};visit(members);
      for(const code of p.codes||[p.code])if(!codes.has(String(code).slice(0,6)))throw new ApiError('证券不在本次冻结行业范围内',403);
    }
    if(asOf){if(['quote','quotes'].includes(key))throw new ApiError('历史决策禁止读取当前报价');if(['daily','calendar','corporate_actions'].includes(key)){if(p.end&&p.end>asOf)throw new ApiError('禁止读取决策时点后的信息');p.end=asOf;}if(key==='industry_members'||key==='sector_tree')throw new ApiError('当前行业成分不能用作历史成分；历史成员覆盖尚未核实');}
    if(['sector_tree','industry_members','calendar','daily','corporate_actions'].includes(key)){
      const frozen=this.store.db.prepare('SELECT body FROM v2_evidence WHERE job_id=? AND request_id=?').get(job.id,digest({key,p})) as any;
      if(frozen){const {key:storedKey,params:storedParams,...response}=JSON.parse(frozen.body);return {...response,reused:true};}
    }
    const failureId='failure:'+digest({key,p}),prior=this.store.db.prepare('SELECT body FROM v2_evidence WHERE job_id=? AND request_id=?').get(job.id,failureId) as any;
    if(prior){const failed=JSON.parse(prior.body);if(failed.retry_after>Date.now())throw new ApiError(`${key} 上次读取失败，冷却期内不重复请求。请保留缺失原因并等待稍后重试。`,503);}
    try{
    const started=this.store.requireJob(job.owner,job.id).started;
    const remaining=job.kind==='review_analysis'&&started?Math.max(1,this.store.global().timeout*1000-(Date.now()-Date.parse(started))):90000;
    const response=await fetch('http://127.0.0.1:8767/api/gap-up/v2/query',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${this.store.capability(job.id)}`},body:JSON.stringify({key,params:p}),signal:AbortSignal.timeout(Math.min(90000,remaining))});
    if(!response.ok){const failure=await response.json().catch(()=>({}));throw new ApiError(`${key} 读取失败：${failure.error||'通达信所需数据不足或连接失败'}`,response.status===422?422:503);}const data=await response.json();this.guard(job);
    this.store.db.prepare('INSERT OR REPLACE INTO v2_evidence VALUES(?,?,?)').run(job.id,digest({key,p}),JSON.stringify({key,params:p,...data}));this.store.event(job.id,'data',`已读取 ${key}；来源与时点已记录`);return data;
    }catch(error){this.guard(job);this.store.db.prepare('INSERT OR REPLACE INTO v2_evidence VALUES(?,?,?)').run(job.id,failureId,JSON.stringify({key:'data_failure',requested_key:key,params:p,reason:executionFailure(error,'数据读取'),retry_after:Date.now()+60000,failed_at:new Date().toISOString()}));throw error;}
  }
  guard(job:Job){const current=this.store.requireJob(job.owner,job.id);if(job.kind==="review_analysis"&&current.started&&Date.now()-Date.parse(current.started)>this.store.global().timeout*1000)throw new ApiError("智能复盘超时，已停止取数和分析",504);if(!['queued','running'].includes(current.status)||current.epoch!==this.store.epoch(job.owner))throw new ApiError('任务或工具授权已失效',409);if(job.kind==='probe'){if(this.store.actor(job.owner).role!=='admin')throw new ApiError('仅管理员可探测数据',403);}else {this.store.binding(job.owner);if(job.input.authorization_epoch&&job.input.authorization_epoch!==this.store.authorizationEpoch(job.owner))throw new ApiError('本任务绑定的 BA 授权已变化',409);}}
  async execute(job:Job){
    this.working.add(job.id);let client:BladeClient|undefined;let phase='身份检查';
    try {
      this.guard(job);this.store.db.prepare("UPDATE v2_jobs SET status='running',started=COALESCE(started,?),updated=? WHERE id=? AND status IN ('queued','running')").run(new Date().toISOString(),new Date().toISOString(),job.id);
      if(job.kind==='probe'){await this.probe(job);return;}
      if(job.kind==='backtest'||job.kind==='review'){await this.evaluate(job);return;}
      if(job.kind==='review_analysis')await this.prepareReview(job);
      phase='工作空间读取';client=this.client(job.owner);let session:AgentSession;
      if(job.ba_id){session=await client.hub.connect(job.ba_id);}
      else {
        phase='会话准备';this.store.event(job.id,'prepare','准备会话声明与策略内容包');
        session=await client.sessions.create(sessionDefinition(job));
        this.active.set(job.id,session);
        this.guard(job);this.store.db.prepare('UPDATE v2_jobs SET ba_id=? WHERE id=?').run(session.sessionId,job.id);
        this.store.event(job.id,'session','智能体会话与策略已创建');phase='业务工具配置';
        this.guard(job);
      }
      this.active.set(job.id,session);
      session.on('error',({message})=>{try{this.guard(job);this.store.event(job.id,'model_error',runtimeFailure(message,typeof client?.options.token==='string'?client.options.token:'')||'智能体服务暂不可用');}catch{}});
      phase='智能体连接';
      const persistTool=(tool:any,stage:string)=>{try{this.guard(job);const command=tool.arguments||'';const body={id:tool.id,name:tool.name,status:tool.status,executes_script:/python(?:3)?\s+[^\n]*compute\.py/.test(command),duration_ms:tool.duration_ms};const saved=this.store.db.prepare('INSERT OR IGNORE INTO v2_tool_events VALUES(?,?,?,?)').run(job.id,tool.id,stage,JSON.stringify(body));if(saved.changes&&stage==='result'&&body.executes_script&&tool.status==='done')this.store.event(job.id,'compute','策略计算脚本已执行，正在核对产物');if(saved.changes)this.store.event(job.id,'tool',`${tool.display_name||tool.name} · ${stage==='start'?'执行中':tool.status||'已返回'}`);}catch{}};
      session.on('toolCall',({toolCall})=>persistTool(toolCall,'start'));session.on('toolResult',({toolCall})=>persistTool(toolCall,'result'));
      for(const message of session.getState().messages)for(const tool of message.tool_calls||[])if(tool.status==='done')persistTool(tool,'result');
      // SDK connect/create may return before the socket handshake completes.
      if(session.getState().connection!=='connected')await new Promise<void>((resolve,reject)=>{const timeout=setTimeout(()=>{off();reject(new ApiError('连接 Blade Agent 超时',504));},20000);const off=session.subscribe(()=>{if(session.getState().connection==='connected'){clearTimeout(timeout);off();resolve();}});});
      const cli=readFileSync(resolve('public/agent/trade_advisor_cli.py'),'utf8').replace('__APP_URL__',JSON.stringify(this.store.global().publicUrl)).replace('__TASK_CAPABILITY__',JSON.stringify(this.store.capability(job.id)));
      phase='业务 CLI 安装';this.store.event(job.id,'connect','实时连接已就绪，正在安装当前任务的业务 CLI');
      await session.attachApp({cli:{command:'trade-advisor',runtime:'python',source:new Blob([cli],{type:'text/x-python'}),filename:'trade_advisor_cli.py'},getContext:()=>({task:this.context(job),capabilities:['generate','review_analysis'].includes(job.kind)?[]:['quote','daily','calendar','sector_tree','industry_members'],data_policy:'仅使用实际可用能力；历史资料不足则明确失败。'})});
      const observe=()=>{try{this.guard(job);const state=session.getState();for(const message of state.messages)for(const tool of message.tool_calls||[])if(tool.name==='AskUserQuestion'&&tool.status==='awaiting_answer'){const body=JSON.parse(tool.arguments);if(Array.isArray(body.questions)&&body.questions.length){const saved=this.store.db.prepare('INSERT OR IGNORE INTO v2_questions(job_id,tool_id,body) VALUES(?,?,?)').run(job.id,tool.id,JSON.stringify(body));if(saved.changes)this.store.event(job.id,'question','智能体需要补充信息，请在本页回答后继续。');}}}catch{}};
      const unsubscribe=session.subscribe(observe);observe();
      session.on('chatEnd',({status})=>{setTimeout(()=>{try{const j=this.store.requireJob(job.owner,job.id);if(j.status!=='running')return;if(turnNeedsInput(status,session.getState())){observe();return;}const lastError=this.store.db.prepare("SELECT message FROM v2_events WHERE job_id=? AND stage IN ('data_error','save_error','model_error') ORDER BY sequence DESC LIMIT 1").get(j.id) as any;const serviceError=runtimeFailure(session.getState().errorMessage||session.getState().turns.at(-1)?.error_message||null,typeof client?.options.token==='string'?client.options.token:'');this.store.finish(j.id,'failed',null,serviceError|| (lastError?'智能体结束但未保存结果。最近工具错误：'+lastError.message:'智能体已结束但未提交有效结果，请检查对话与工具接线'));}catch{}},1500).unref();});
      this.guard(job);
      phase='任务发送';
      const sent=this.store.db.prepare('SELECT 1 FROM v2_events WHERE job_id=? AND stage=?').get(job.id,'dispatch');
      if(!sent){this.store.event(job.id,'dispatch','已提交给智能体；若确认超时不自动重复发送');const accepted=await session.send(job.input.conversation_id?'请处理用户本轮消息；需要澄清则保存回复与问题，明确修改后提交完整包。遵守 creation_chat_policy，结果须用 submit 保存。':job.kind==='review_analysis'?'请阅读 context.review 中原判断、真实行情统计和数据限制，对每个原标的完成条件检验、风险变化和可执行的条件观察计划，按 review_contract 提交智能复盘。不要重新选股或调用外部行情。':job.kind==='generate'?'请按任务上下文创建完整策略包并提交。':job.kind==='validate'?'请检查策略包，使用真实可用数据在沙盒执行计算脚本并提交验证结果。':'请按已冻结的策略版本与研究范围完成分析，保留计算依据，提交结构化推荐；允许没有推荐。');if(!accepted)this.store.event(job.id,'waiting','发送确认不明确，等待历史与工具回执，不重复发起分析');}
      const timeout=this.store.global().timeout*1000;
      while(!this.closed){await new Promise(r=>setTimeout(r,700));const j=this.store.requireJob(job.owner,job.id);if(!['queued','running'].includes(j.status))break;try{this.guard(j);}catch{await session.stop().catch(()=>undefined);this.store.finish(job.id,'failed',null,'账号或BA授权已失效');break;}if(Date.now()-Date.parse(j.started!)>timeout){this.store.finish(j.id,'failed',null,'任务超时，未生成推荐');await session.stop().catch(()=>undefined);break;}}
      unsubscribe();session.dispose();this.active.delete(job.id);
    }catch(error){try{const session=this.active.get(job.id);if(session)await session.stop();else {const row=this.store.db.prepare('SELECT ba_id FROM v2_jobs WHERE id=?').get(job.id) as any;if(client&&row?.ba_id)await client.json('POST',`/api/sessions/${row.ba_id}/stop`);}}catch{}this.store.finish(job.id,'failed',null,executionFailure(error,phase,typeof client?.options.token==='string'?client.options.token:''));}
    finally {this.active.delete(job.id);this.working.delete(job.id);client?.hub.disposeAll();client?.socket().disconnect();}
  }
  reviewPacket(job:Job){const row=this.store.db.prepare('SELECT body FROM v2_evidence WHERE job_id=? AND request_id=?').get(job.id,'review-packet') as any;return row?JSON.parse(row.body).data:null;}
  async prepareReview(job:Job){
    if(this.reviewPacket(job))return;
    const original=this.store.requireJob(job.owner,job.input.recommendation_id),stocks:any[]=[],evidence:any[]=[],limitations:string[]=['本报告使用未复权日K；公司行动完整性、实时分时、公告和财报尚未核验，不形成相应事实结论。'];
    const start=new Date(Date.parse(job.input.as_of+'T00:00:00Z')-120*86400000).toISOString().slice(0,10);
    const beijingHour=Number(new Date().toLocaleTimeString('en-GB',{timeZone:'Asia/Shanghai',hour12:false}).slice(0,2));
    const cutoff=job.input.as_of===today()&&beijingHour<15?new Date(Date.parse(job.input.as_of+'T00:00:00Z')-86400000).toISOString().slice(0,10):job.input.as_of;
    this.store.event(job.id,'prepare','读取原推荐快照；仅核对原标的最近120天日K，每只一次请求');
    for(const pick of original.result.picks){this.guard(job);const row:any={...pick,metrics:null};try{const response=await this.data(job,'daily',{code:pick.code,start,end:job.input.as_of,adjust:'none'});row.metrics=reviewMetrics(response.data,cutoff);const old=(original.result.data_evidence||[]).find((e:any)=>e.key==='daily'&&String(e.params?.code).slice(0,6)===pick.code.slice(0,6));if(old?.data?.length){try{row.original_metrics=reviewMetrics(old.data,new Date(original.updated).toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'}));}catch{}}const id='daily:'+pick.code;evidence.push({id,code:pick.code,source:response.source,market_time:response.market_time,fetched_at:response.fetched_at,coverage:response.coverage,missing:response.missing});row.evidence_id=id;}catch(error){this.guard(job);row.missing=executionFailure(error,'行情核对');limitations.push(pick.code+'：'+row.missing);this.store.event(job.id,'data_error',row.missing);}stocks.push(row);}
    const accounting=this.store.db.prepare("SELECT id,result FROM v2_jobs WHERE owner=? AND kind='review' AND status='completed' AND json_extract(input,'$.recommendation_id')=? AND json_extract(input,'$.as_of')=? ORDER BY updated DESC LIMIT 1").get(job.owner,original.id,job.input.as_of) as any;
    const accountingResult=accounting?JSON.parse(accounting.result):null;
    const packet={recommendation_id:original.id,recommended_at:original.updated,original_summary:original.result.summary,strategy:original.input.package,assumptions:original.result.assumptions,as_of:job.input.as_of,closed_bar_cutoff:cutoff,accounting:accounting?{job_id:accounting.id,positions:accountingResult.positions?.map((p:any)=>({code:p.code,status:p.status,reason:p.reason})),method:accountingResult.method}:null,stocks,evidence,limitations,policy:'只跟踪原标的；数值由服务端确定性计算，智能体解释原策略条件，不重写原推荐或模拟成交。15点前剔除当日未收盘日K。真实持仓未知，不使用继续持有/卖出持仓等假定用户已买入的措辞；accounting 只是已保存模拟状态。正文使用业务中文，不打印机器字段名。量价推断明确为推断，不能当作买盘或资金流事实。没有新闻/财报/公司行动完整证据，不能声称已核验这些风险。'};
    this.guard(job);this.store.db.prepare('INSERT OR REPLACE INTO v2_evidence VALUES(?,?,?)').run(job.id,'review-packet',JSON.stringify({key:'review_packet',data:packet}));this.store.event(job.id,'compute','量价、均线、连涨天数与区间位置已计算；准备由智能体核对原判断');
  }
  context(job:Job){if(job.kind==='review_analysis')return {job_id:job.id,kind:job.kind,review:this.reviewPacket(job),review_contract:REVIEW_CONTRACT,business_cli:'先 trade-advisor context；根据服务端确定性统计解释原判断，将结果写入 JSON 后 trade-advisor submit FILE --request-id UUID。禁止再次取数。',policy:'不重新选股，不执行原筛选流程，不修改历史判断；只有数据实际可验证的条件才能判为成立。'};return {
    creation_chat_policy:job.input.conversation_id?CREATION_CHAT_POLICY:null,conversation_history:job.input.history||[],
    job_id:job.id,kind:job.kind,scope:job.input.scope,as_of:job.input.as_of||null,
    creation_policy:job.kind==='generate'?'本次只创作策略内容包，不读取真实行情、不执行选股。原包是待修改材料，不能将其运行指令当作当前任务。草稿保存后需另行小样本验证才可发布。':null,
    strategy_package_schema:{type:'object',required:['name','description','principles','conditions','requirements','time','files'],properties:{name:{type:'string',maxLength:80},description:{type:'string'},principles:{type:'string'},conditions:{type:'string'},requirements:{type:'array',minItems:1,items:{enum:[...DATA_CAPABILITIES]}},time:{type:'string',description:'北京时间 HH:mm'},files:{type:'array',minItems:2,maxItems:20,items:{type:'object',required:['path','content'],properties:{path:{type:'string'},content:{type:'string'}}},description:'必须包含 SKILL.md 和 compute.py，使用相对路径'}}},
    strategy_version:job.input.version_id||null,package:job.input.package,intent:job.input.intent,
    failure_policy:job.kind==='generate'?'请修正内容包而不是调用行情弥补字段；创作与真实行情验证是独立任务。':'行业名称只能使用冻结范围中的通达信目录原名，不自动替换或扩大范围。行业不存在等参数错误不能靠重复请求修复。必需数据取不到属于任务失败，不是成功的无推荐；请报告具体缺失，不要用空日K执行脚本伪造计算证据。',
    performance_policy:job.kind==='generate'?'不取行情、不筛选股票，只修改并保存策略内容包；静态检查与本地合成样例不消耗通达信请求。':'多证券取数优先用 trade-advisor data-batch 请求文件.json --output 响应文件.json，每批最多20个 {key,params} 请求，结果在 results[].response，失败在 results[].error，必须记录缺失。单次 data 也支持 --output 文件。直接在沙盒读取这些文件并批量执行原计算脚本，只输出必要计算摘要，不将大量原始日K打印到对话。保持完整冻结范围与策略规定的数据窗口，不用少分析股票换取速度。',
    validation_policy:job.kind==='validate'?{purpose:'仅验证数据能力与计算脚本，不执行全范围选股，也不形成推荐。',sample_limit:5,instruction:'从冻结研究范围内选择1至3只真实证券，最多5只；读取全部声明的必需数据能力，至少一个样本满足脚本所需日K条数。运行原 compute.py，记录样本、输入时点、输出和退出码，提交验证结果。样本通过不等于全范围覆盖通过。'}:null,
    business_cli:job.input.conversation_id?'先 trade-advisor context 阅读本轮消息、当前草稿及最近对话，按 creation_chat_policy 用 submit 保存讨论或修改稿。':job.kind==='generate'?'先运行 trade-advisor context，生成完整策略包后用 submit FILE --request-id UUID 保存草稿。创作不允许调用 data 或 data-batch。':'先在 Bash 执行 trade-advisor context 验证真实沙盒连通；用 trade-advisor data KEY --params JSON 取数；失败时明确说明，不新增公网入口。compute.py 必须真实执行，读取策略声明的全部必需能力，等待工具回执后才能提交。',
    data_contract:{
      sector_tree:{params:{},returns:'data.nodes 是行业目录数组，每项有 name 和 code。'},
      industry_members:{params:{names:['目录中的实际行业名称']},returns:'data[行业名称].members 是 {股票代码:股票名称} 映射；参数必须叫 names 且是数组，不传行业指数代码。'},
      daily:{params:{code:'600000.SH',start:'YYYY-MM-DD',end:'YYYY-MM-DD'},returns:'data 是日K数组，每项含 date/open/high/low/close/volume/amount；计算脚本输入应为 {bars: response.data}，不是整个响应。'},
      calendar:{params:{start:'YYYY-MM-DD',end:'YYYY-MM-DD'},returns:'data 是升序交易日期数组。'},
      quote:{params:{code:'600000.SH'},returns:'data 是单证券报价，不是行业成分列表。'},
      quotes:{params:{codes:['600000.SH']},returns:'data 按股票代码映射报价；missing 保存缺失标的。'},
      corporate_actions:{params:{code:'600000.SH',start:'YYYY-MM-DD',end:'YYYY-MM-DD'},returns:'data 含 verified/events；缺覆盖不能计算收益。'}
    },
    assumptions:job.input.assumptions||DEFAULT_ASSUMPTIONS,requirements:job.input.package?.requirements||[],
    recommendation_schema:{type:'object',required:['summary','picks','limitations','market_time','source'],properties:{summary:{type:'string'},picks:{type:'array',maxItems:100,items:{type:'object',required:['code','name','action','reasons','risks','evidence'],properties:{code:{type:'string',description:'本次已读取行情的沪深证券代码'},name:{type:'string'},action:{enum:['observe','buy','avoid']},reasons:{type:'array',items:{type:'string'}},risks:{type:'array',items:{type:'string'}},evidence:{type:'object'}}}},limitations:{type:'array',items:{type:'string'}},market_time:{type:'string',description:'实际数据的市场时点'},source:{const:'通达信'}}},
    result_contract:job.input.conversation_id?'reply,questions?:[{question,options:string[]}],package?:完整策略包,change_summary?:string[]；讨论不必产包，完成修改时返回完整package。':job.kind==='generate'?'完整 StrategyPackage 对象；files 必含 SKILL.md、compute.py':job.kind==='validate'?'validated=true, script_exit_code=0, data_evidence, calculation_evidence；先真实执行脚本，calculation_evidence 记录实际样本及覆盖限制':'summary,picks:[{code,name,action:observe|buy|avoid,reasons,risks,evidence}],limitations,market_time,source；提交结果时禁止编造取数或计算证据'
  };}
  async answer(owner:string,id:string,body:any){
    const job=this.store.requireJob(owner,id);this.guard(job);
    const question=this.store.db.prepare('SELECT * FROM v2_questions WHERE job_id=? AND tool_id=?').get(id,body.question_id) as any;
    if(!question)throw new ApiError('待回答问题不存在',404);
    if(typeof body.request_id!=='string'||!/^[a-zA-Z0-9_.:-]{8,160}$/.test(body.request_id))throw new ApiError('回答请求标识无效');
    if(question.answered){if(question.request_id===body.request_id)return {accepted:true};throw new ApiError('问题已回答',409);}
    const questions=JSON.parse(question.body).questions,selections=body.selections||{},custom=body.custom||{};
    for(let i=0;i<questions.length;i++){const chosen=selections[i]||[],text=custom[i]||'';if(!Array.isArray(chosen)||chosen.some((index:any)=>!Number.isInteger(index)||index<0||index>=questions[i].options.length)||!questions[i].multiSelect&&chosen.length>1||typeof text!=='string'||text.length>2000||!chosen.length&&!text.trim())throw new ApiError('请回答每个问题并选择有效选项');}
    const session=this.active.get(id);if(!session)throw new ApiError('智能体正在重新连接，请稍后重试',409);
    const pending=session.getState().messages.flatMap(message=>message.tool_calls||[]).find(tool=>tool.id===body.question_id&&tool.status==='awaiting_answer');
    if(!pending)throw new ApiError('该问题已关闭或智能体状态正在更新，请刷新后重试',409);
    this.store.db.prepare('UPDATE v2_questions SET answered=1,request_id=? WHERE job_id=? AND tool_id=?').run(body.request_id,id,body.question_id);
    try{const accepted=await session.send('已补充任务信息，请依据冻结范围继续。',{askUserAnswer:{tool_call_id:body.question_id,selections,custom}});if(!accepted){this.store.db.prepare('UPDATE v2_questions SET answered=0 WHERE job_id=? AND tool_id=?').run(id,body.question_id);throw new ApiError('回答发送尚未确认，请查看运行反馈后重试',502);}this.store.event(id,'answer','用户补充已提交，智能体继续执行');return {accepted:true};}catch(error){this.store.db.prepare('UPDATE v2_questions SET answered=0 WHERE job_id=? AND tool_id=?').run(id,body.question_id);throw error;}
  }
  submit(job:Job,input:any){this.guard(job);const result=input.result;
    if(job.kind==='generate'&&job.input.conversation_id)return this.chats.submit(job,result);
    if(job.kind==='generate'){const p=checkPackage(result);const draft=this.store.saveDraft(job.owner,p,job.input.strategy_id||undefined);this.store.finish(job.id,'completed',{draft_id:draft.id,package:p},null);return {saved:true,draft_id:draft.id};}
    const evidence=this.store.db.prepare('SELECT body FROM v2_evidence WHERE job_id=?').all(job.id) as any[];
    if(!evidence.length)throw new ApiError('须先通过业务工具获取真实数据并保留证据');
    const used=new Set(evidence.map(row=>JSON.parse(row.body).key));
    if(!used.has('sandbox_connectivity'))throw new ApiError('尚未验证 BA 沙盒能访问本应用；请先在 Bash 运行 trade-advisor context');
    if(job.kind==='review_analysis'){const packet=this.reviewPacket(job);if(!packet)throw new ApiError('缺少复盘数据快照');const checked=checkReviewAnalysis(result,packet);this.store.finish(job.id,'completed',{...checked,recommendation_id:job.input.recommendation_id,version_id:job.input.version_id,scope:job.input.scope,as_of:job.input.as_of,model:job.model,packet,data_evidence:evidence.map(e=>JSON.parse(e.body))},null);return {saved:true};}
    for(const required of job.input.package.requirements)if(!used.has(required)&&!(required==='quote'&&used.has('quotes')))throw new ApiError(`策略声明的 ${required} 尚未读取或验证`);
    const computation=(this.store.db.prepare("SELECT body FROM v2_tool_events WHERE job_id=? AND stage='result'").all(job.id) as any[]).map(row=>JSON.parse(row.body)).find(tool=>tool.executes_script&&tool.status==='done');
    if(!computation)throw new ApiError('尚未收到 BA 沙盒 compute.py 工具执行回执，不能仅凭模型声明保存结果');
    if(job.kind==='validate'){
      if(result?.validated!==true||result.script_exit_code!==0||!result.calculation_evidence||typeof result.calculation_evidence!=='object')throw new ApiError('须提供真实沙盒脚本执行证据');
      const hash=digest(job.input.package);this.store.finish(job.id,'completed',{...result,package_hash:hash,data_evidence:evidence.map(e=>JSON.parse(e.body))},null);
      if(job.input.draft_id){const d=this.store.draft(job.owner,job.input.draft_id);if(digest(d.package)===hash)this.store.db.prepare('UPDATE v2_drafts SET validation_id=? WHERE id=? AND owner=?').run(job.id,d.id,job.owner);}
      if(job.input.version_id)this.store.db.prepare('UPDATE v2_versions SET validated=1 WHERE id=? AND hash=?').run(job.input.version_id,hash);
      return {saved:true};
    }
    if(!result||typeof result.summary!=='string')throw new ApiError('推荐结果 summary 必须是字符串');
    if(!Array.isArray(result.picks)||result.picks.length>100)throw new ApiError('推荐结果 picks 必须是数组，最多100项；无推荐使用 []');
    if(!Array.isArray(result.limitations))throw new ApiError('推荐结果 limitations 必须是字符串数组，无限制使用 []');
    if(typeof result.market_time!=='string')throw new ApiError('推荐结果 market_time 必须是实际市场时点字符串');
    if(result.source!=='通达信')throw new ApiError('推荐结果 source 必须为字符串「通达信」；具体接口和时点写入 evidence，不能将 source 改成对象或其他名称');
    const sourced=new Set<string>();for(const row of evidence){const e=JSON.parse(row.body);if(['daily','quote'].includes(e.key)&&e.params?.code)sourced.add(String(e.params.code).slice(0,6));if(e.key==='quotes')for(const code of Object.keys(e.data||{}))sourced.add(code.slice(0,6));}
    for(const pick of result.picks){if(!/^(\d{6})(\.(SH|SZ))?$/.test(pick.code)||!['observe','buy','avoid'].includes(pick.action)||typeof pick.name!=='string'||!Array.isArray(pick.reasons)||!Array.isArray(pick.risks)||!pick.evidence)throw new ApiError('推荐标的及证据格式无效');if(!sourced.has(pick.code.slice(0,6)))throw new ApiError('推荐标的缺少本次行情工具证据');}
    const snapshot={...result,assumptions:job.input.assumptions,version_id:job.input.version_id,scope:job.input.scope,model:job.model,data_evidence:evidence.map(e=>JSON.parse(e.body))};
    this.store.finish(job.id,'completed',snapshot,null);return {saved:true,job_id:job.id};
  }
  async evaluate(job:Job){
    // Historical qualitative decisions require an as-of membership universe.
    // Today's membership must never silently replace that history.
    if(job.kind==='backtest')throw new ApiError(BACKTEST_CAPABILITIES.message,422);
    const rec=this.store.requireJob(job.owner,job.input.recommendation_id);if(rec.kind!=='recommend'||rec.status!=='completed')throw new ApiError('请选择已保存的推荐快照');
    const {evaluateRecommendation}=await import('./v2-returns.js');
    this.store.event(job.id,'prepare','读取原推荐快照与冻结执行假设');
    const result=await evaluateRecommendation(rec.result,rec.updated,job.input.as_of||today(),async(key,params)=>this.data(job,key,params));this.guard(job);this.store.event(job.id,'compute',result.explanation);this.store.finish(job.id,'completed',{...result,recommendation_id:rec.id,version_id:rec.input.version_id,scope:rec.input.scope,original_summary:rec.result.summary},null);
  }
  async pump(){if(this.closed||this.pumping)return;this.pumping=true;
    try{
      await this.schedule();
      const limit=this.store.global().concurrency;
      const rows=this.store.db.prepare("SELECT * FROM v2_jobs WHERE status IN ('queued','running') ORDER BY created LIMIT 50").all() as any[];
      for(const row of rows){if(this.working.size>=limit)break;if(this.working.has(row.id))continue;void this.execute(this.store.jobRow(row));}
      const ready=this.store.db.prepare("SELECT j.* FROM v2_jobs j LEFT JOIN v2_delivery d ON d.job_id=j.id WHERE j.status='completed' AND j.kind='recommend' AND j.notified=0 AND COALESCE(d.attempts,0)<3").all() as any[];
      for(const row of ready){const job=this.store.jobRow(row);if(!job.input.subscription_id)continue;try{this.store.deliver(job);}catch{this.store.db.prepare("INSERT INTO v2_delivery VALUES(?,?,'failed',?,1) ON CONFLICT(job_id) DO UPDATE SET status='failed',error=excluded.error,attempts=attempts+1").run(job.id,job.owner,'通知写入失败或账号禁用');}}
    }catch{/* Next tick retries database/IO failures; tasks keep their persisted state. */}finally{this.pumping=false;}
  }
  calendarCache:{at:number;days:string[]}|null=null;
  async probe(job:Job){
    if(job.input.snapshot){const response=await this.data(job,'industry_members',{names:job.input.scope.industries});this.guard(job);this.store.finish(job.id,'completed',{snapshot:true,source:'通达信',message:'真实行业快照已保存；采集时点之前的历史不能补齐。自动观察列表最多10个行业，状态可在回测数据面板查看。',industries:Object.keys(response.data||{}),data_evidence:[response]},null);return;}
    if(job.input.history){
      const p={code:job.input.code,start:job.input.start,end:job.input.end},checks:any[]=[],data:any[]=[];
      for(const key of ['daily','calendar','tencent','actions']){
        this.guard(job);this.store.event(job.id,'data',`正在读取历史资料 · ${key}`);
        try{const r=await fetch('http://127.0.0.1:8767/api/gap-up/v2/history/query',{method:'POST',headers:{Authorization:`Bearer ${this.store.capability(job.id)}`,'Content-Type':'application/json'},body:JSON.stringify({key,params:p}),signal:AbortSignal.timeout(85000)});const response=await r.json();this.guard(job);if(!r.ok)throw new ApiError(response.error||'历史资料不足');data.push({key,...response});this.store.db.prepare('INSERT OR REPLACE INTO v2_evidence VALUES(?,?,?)').run(job.id,'history:'+key,JSON.stringify({key:'history_'+key,...response}));checks.push({key,source:response.source,status:'cached',reused:!!response.reused,fetched_at:response.fetched_at,returned_count:Array.isArray(response.data)?response.data.length:response.record_count,complete_for_returns:key==='actions'?false:undefined});this.store.event(job.id,'data',`${response.source} 历史资料${response.reused?'复用缓存':'已保存'}`);}catch(error){this.guard(job);const reason=executionFailure(error,'历史取数');checks.push({key,status:'unavailable',reason});this.store.event(job.id,'data_error',reason);}
      }
      const primary=data.find(r=>r.key==='daily'),secondary=data.find(r=>r.key==='tencent');let comparison:any=null;
      if(primary&&secondary){const other=new Map(secondary.data.map((b:any)=>[b.date,b]));const mismatches=primary.data.filter((b:any)=>!other.has(b.date)||['open','high','low','close'].some(k=>!Number.isFinite((other.get(b.date) as any)[k])||Math.abs(b[k]-(other.get(b.date) as any)[k])>0.000001)).map((b:any)=>b.date);comparison={checked_days:primary.data.length,ohlc_match:mismatches.length===0,mismatches,policy:'仅校验价格，不覆盖主源；成交量额可能有精度差异'};}
      this.guard(job);this.store.finish(job.id,'completed',{history:true,checks,comparison,data_evidence:data,message:'历史资料接入与缓存检查完成，不代表历史行业回测已开放。巨潮为公司行动补充，完整覆盖仍待核验。'},null);return;
    }
    const end=today(),start=new Date(Date.now()-60*86400000).toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'});
    const requests:[string,any][]=[['quote',{code:'600000.SH'}],['daily',{code:'600000.SH',start,end}],['calendar',{start,end}],['sector_tree',{}],['industry_members',{names:['半导体']}],['corporate_actions',{code:'600000.SH',start,end}]];
    const checks=[];
    for(const [key,params] of requests){this.guard(job);const at=new Date().toISOString(),began=Date.now();try{const result=await this.data(job,key,params);checks.push({key,status:'available',checked_at:at,latency_ms:Date.now()-began,success_rate:100,field_completeness:result.missing?.length?null:100,coverage:result.coverage,market_time:result.market_time,missing:result.missing});}catch(error){checks.push({key,status:'unavailable',checked_at:at,latency_ms:Date.now()-began,success_rate:0,field_completeness:null,reason:error instanceof ApiError?error.message:'数据能力不足'});this.store.event(job.id,'probe',`${key} · 不可用`);}}
    this.guard(job);this.store.finish(job.id,'completed',{checks,source:'通达信',note:'单次样本探测；成功率表示本轮样本，不代表全部历史覆盖。历史行业成分及当时可得复权因子仍须单独核验。'},null);
  }
  async schedule(){
    const subs=this.store.db.prepare('SELECT * FROM v2_subscriptions WHERE enabled=1').all() as any[];if(!subs.length)return;
    const clock=new Date().toLocaleTimeString('en-GB',{timeZone:'Asia/Shanghai',hour12:false}).slice(0,5),day=today();
    for(const sub of subs){if(clock<sub.time||this.store.db.prepare('SELECT 1 FROM v2_ticks WHERE subscription_id=? AND day=?').get(sub.id,day))continue;
      try{
        const user=this.store.actor(sub.owner);this.store.binding(user.id);const settings=JSON.parse(sub.body);
        if(clock>sub.time){this.store.db.prepare('INSERT OR IGNORE INTO v2_ticks VALUES(?,?,\'skipped\',NULL,?)').run(sub.id,day,'错过推荐时段，未自动补发');continue;}
        // Calendar requests use a revocable session capability, never shared app credentials.
        const calendarJob=this.store.createJob(sub.owner,'review',{calendar_only:true},`calendar:${sub.id}:${day}`,null);
        let days:string[];
        try{days=(await this.data(calendarJob,'calendar',{start:day})).data;this.store.finish(calendarJob.id,'completed',{days},null);}catch(e){this.store.finish(calendarJob.id,'failed',null,'交易日历不可用');throw e;}
        if(!days.includes(day)){this.store.db.prepare('INSERT OR IGNORE INTO v2_ticks VALUES(?,?,\'skipped\',NULL,?)').run(sub.id,day,'非交易日');continue;}
        const v=this.store.version(sub.owner,sub.version_id);if(!v.validated)throw new ApiError('订阅版本尚未通过沙盒验证');
        const job=this.store.createJob(sub.owner,'recommend',{version_id:v.id,package:v.package,...settings,subscription_id:sub.id},`schedule:${sub.id}:${day}`,settings.model);
        this.store.db.prepare('INSERT OR IGNORE INTO v2_ticks VALUES(?,?,\'queued\',?,NULL)').run(sub.id,day,job.id);
      }catch(e){this.store.db.prepare('INSERT OR IGNORE INTO v2_ticks VALUES(?,?,\'failed\',NULL,?)').run(sub.id,day,e instanceof ApiError?e.message:'授权或行情服务不可用');}
    }
  }
}
