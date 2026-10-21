import {createHash,randomUUID} from 'node:crypto';
import type {Store} from '../store.js';
import {ApiError} from '../store.js';
import type {V2Store} from '../v2-store.js';
import type {StrategyService} from '../strategies/service.js';
import {validateSchema} from '../strategies/schema.js';
import type {MarketService} from '../market/service.js';
import type {ResearchService} from '../research/service.js';
import type {ResearchRuntime} from '../ba/runtime.js';
import {stable} from '../market/contracts.js';
import type {BacktestJob,BacktestPreflight,BacktestRequest} from '../../shared/evaluation.js';
import type {MarketDataset} from '../../shared/market.js';
import {DEFAULT_ASSUMPTIONS} from '../../shared/v2.js';
import {checkAssumptions} from './policy.js';
import {validDay,historicalDecision,type HistoryPrepared} from './coverage.js';
import {evaluationCompute} from './compute.js';
import type {HistoricalDecision} from './historical.js';
import {SNAPSHOT_LIMITATIONS} from './snapshot.js';
const now=()=>new Date().toISOString();
const fingerprint=(v:unknown)=>createHash('sha256').update(stable(v)).digest('hex');
export function backtestRequest(value:any):BacktestRequest{
  const today=new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'});
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!['mode','versionId','input','start','end','scope','model','assumptions','initialCapital','slippageBps','signal','frequency'].includes(k))||value.mode!==undefined&&!['strict-pit','snapshot-price'].includes(value.mode)||typeof value.versionId!=='string'||!validDay(value.start)||!validDay(value.end)||value.start>value.end||value.end>today||Date.parse(value.end)-Date.parse(value.start)>3660*86400000)throw new ApiError('请选择已发布策略及不晚于今天、最长十年的历史区间',422);
  if(value.frequency!==undefined&&!['daily','weekly','monthly'].includes(value.frequency))throw new ApiError('决策频率无效',422);
  const scope=value.scope;if(!scope||!['sw','tdx'].includes(scope.classification)||typeof scope.version!=='string'||!scope.version.trim()||!Array.isArray(scope.industries)||!scope.industries.length||scope.industries.length>20||scope.industries.some((x:unknown)=>typeof x!=='string'||!x||x.length>80))throw new ApiError('请选择明确的行业分类、版本和行业代码；不按名称转换成分',422);
  const initialCapital=value.initialCapital??1000000,slippageBps=value.slippageBps??0,signal=value.signal||{title:'历史决策',codeField:'code',actionField:'action'};
  if(typeof initialCapital!=='number'||!Number.isFinite(initialCapital)||initialCapital<=0||initialCapital>1e12||typeof slippageBps!=='number'||!Number.isFinite(slippageBps)||slippageBps<0||slippageBps>500||['title','codeField','actionField'].some(k=>typeof signal[k]!=='string'||!signal[k].trim()||signal[k].length>120)||value.model!==undefined&&(typeof value.model!=='string'||value.model.length>200))throw new ApiError('资金、滑点、模型或决策表映射无效',422);
  return {...(value.mode?{mode:value.mode}:{}),versionId:value.versionId,input:value.input||{},start:value.start,end:value.end,frequency:value.frequency||'daily',scope:{classification:scope.classification,version:scope.version,industries:[...new Set<string>(scope.industries)].sort()},model:value.model||'deepseek-4.1-flash',assumptions:checkAssumptions(value.mode==='snapshot-price'?{...(value.assumptions||DEFAULT_ASSUMPTIONS),adjustment:'none'}:value.assumptions||DEFAULT_ASSUMPTIONS,value.mode==='snapshot-price'),initialCapital,slippageBps,signal:{title:signal.title,codeField:signal.codeField,actionField:signal.actionField}};
}
export class EvaluationService {
  private worker=randomUUID();private timer:ReturnType<typeof setInterval>|null=null;private active=new Map<string,{promise:Promise<void>;abort:AbortController}>();private closed=false;
  private preparations=new Map<string,Promise<void>>();
  constructor(private store:Store,private auth:V2Store,private strategies:StrategyService,private market:MarketService,private research:ResearchService,private runtime:ResearchRuntime,private compute= evaluationCompute){
    store.db.exec(`CREATE TABLE IF NOT EXISTS research_backtest_preflights(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,epoch TEXT NOT NULL,body TEXT NOT NULL,prepared TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS research_backtests(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,request_id TEXT NOT NULL,epoch TEXT NOT NULL,authorization TEXT NOT NULL,body TEXT NOT NULL,decisions TEXT NOT NULL,lease TEXT,lease_until INTEGER NOT NULL DEFAULT 0,UNIQUE(owner,request_id));`);
  }
  async preflight(owner:string,value:unknown,guard:()=>void=()=>{this.auth.actor(owner);},credential=''){
    guard();const epoch=this.auth.epoch(owner),request=backtestRequest(value),strategy=await this.strategies.get(owner,request.versionId);if(strategy.version===null)throw new ApiError('请选择已发布版本',422);
    request.input=await validateSchema(strategy.manifest.inputSchema,request.input);
    if(request.mode==='snapshot-price'){
      if(this.closed)throw new ApiError('回测服务正在关闭',503);
      if(this.preparations.size>=2)throw new ApiError('已有两项行情准备正在进行，请稍后重试',429);
      if(!credential)throw new ApiError('准备行情需要当前应用登录身份',401);
      const report:BacktestPreflight={id:randomUUID(),status:'preparing',ready:false,request,strategyHash:strategy.hash,datasetIds:[],days:[],issues:[],warnings:SNAPSHOT_LIMITATIONS,progress:'开始准备行业、日历和历史价格',created:now(),expires:new Date(Date.now()+15*60000).toISOString()};
      this.store.db.prepare('INSERT INTO research_backtest_preflights VALUES(?,?,?,?,?)').run(report.id,owner,epoch,JSON.stringify(report),'null');
      const task=this.prepareSnapshot(owner,report,credential,()=>{if(this.closed)throw new ApiError('准备已停止，请重新预检',409);guard();if(epoch!==this.auth.epoch(owner))throw new ApiError('登录身份已变化',401);}).finally(()=>this.preparations.delete(report.id));this.preparations.set(report.id,task);return report;
    }
    const metadata=this.store.db.prepare("SELECT id,body FROM research_datasets WHERE owner=? AND json_extract(body,'$.coverage.historicalPointInTimeVerified')=1 AND json_extract(body,'$.capability') IN ('calendar','daily','members','corporate_actions') ORDER BY created DESC LIMIT 201").all(owner) as any[];const datasets:MarketDataset[]=[];let bytes=0;
    for(const row of metadata.slice(0,200)){const meta=JSON.parse(row.body);if(!['calendar','daily','members','corporate_actions'].includes(meta.capability)||!meta.coverage.historicalPointInTimeVerified)continue;const data=await this.market.dataset({owner,credential:'',assertActive:guard},row.id);bytes+=Buffer.byteLength(JSON.stringify(data));if(bytes>64*1024*1024)throw new ApiError('历史资料超过本次64 MiB处理预算，请缩小研究范围',413);datasets.push(data);}
    const prepared=await this.compute<HistoryPrepared>('coverage',{request,datasets});guard();if(epoch!==this.auth.epoch(owner))throw new ApiError('预检期间账号凭据已变化',401);
    if(metadata.length>200)prepared.issues.push({capability:'data_index',reason:'资料索引超过单次200份预算，当前结果不宣称覆盖完整，请缩小范围后重新整理资料'});
    const created=now(),report:BacktestPreflight={id:randomUUID(),ready:prepared.issues.length===0,request,strategyHash:strategy.hash,datasetIds:datasets.map(d=>d.id),days:prepared.days,issues:prepared.issues,created,expires:new Date(Date.now()+15*60000).toISOString()};
    this.store.db.prepare('INSERT INTO research_backtest_preflights VALUES(?,?,?,?,?)').run(report.id,owner,epoch,JSON.stringify(report),JSON.stringify(prepared));return report;
  }
  preflightResult(owner:string,id:string):BacktestPreflight{this.auth.actor(owner);const row=this.store.db.prepare('SELECT body FROM research_backtest_preflights WHERE id=? AND owner=?').get(id,owner) as any;if(!row)throw new ApiError('预检不存在',404);const report:BacktestPreflight=JSON.parse(row.body);if(report.status==='preparing'&&!this.preparations.has(id)){report.status='failed';report.issues=[{capability:'data_index',reason:'服务重启中断了准备，请重新预检；未启动模型或扣推荐额度'}];this.store.db.prepare('UPDATE research_backtest_preflights SET body=? WHERE id=?').run(JSON.stringify(report),id);}return report;}
  private async prepareSnapshot(owner:string,report:BacktestPreflight,credential:string,guard:()=>void){
    const datasets:MarketDataset[]=[],request=report.request;
    const save=()=>this.store.db.prepare('UPDATE research_backtest_preflights SET body=? WHERE id=? AND owner=?').run(JSON.stringify(report),report.id,owner);
    const query=async(capability:MarketDataset['capability'],source:'baostock'|'sw'|'tdx',params:Record<string,any>,progress:string)=>{guard();report.progress=progress;save();const result=await this.market.query({owner,credential,assertActive:guard},{capability,source,params});guard();datasets.push(result);report.datasetIds.push(result.id);if(report.datasetIds.length>190)throw new ApiError('本次资料超过190份处理预算，请缩小区间或行业范围',413);return result;};
    try{
      const directory=await query('industries',request.scope.classification,{},'读取本次行业目录');
      if(!directory.rows.length)throw new ApiError(directory.missing[0]?.reason||'行业目录不可用',422);
      const names=request.scope.industries.map(code=>{const matches=directory.rows.filter(r=>r.code===code||r.name===code);if(matches.length!==1)throw new ApiError('请从所选分类目录选择明确行业代码',422);return String(request.scope.classification==='tdx'?matches[0].name:matches[0].code);});
      for(let i=0;i<names.length;i+=3)await query('members',request.scope.classification,{names:names.slice(i,i+3)},'冻结当前行业成员');
      const codes=[...new Set(datasets.filter(d=>d.capability==='members').flatMap(d=>d.rows.map(r=>r.code).filter((v):v is string=>typeof v==='string'&&/^\d{6}\.(SH|SZ)$/.test(v))))];
      if(!codes.length||codes.length>200)throw new ApiError('本次需要1至200只沪深行业成员，请缩小行业范围；不会截断股票池',422);
      const begin=new Date(Date.parse(request.start)-400*86400000).toISOString().slice(0,10),allCodes=[...new Set([...codes,request.assumptions.benchmark])];
      for(let start=begin;start<=request.end;){const end=new Date(Math.min(Date.parse(start)+365*86400000,Date.parse(request.end))).toISOString().slice(0,10);
        await query('calendar','baostock',{start,end},`获取交易日历 ${start} 至 ${end}`);
        for(let i=0;i<allCodes.length;i+=10)await query('daily','baostock',{codes:allCodes.slice(i,i+10),start,end},`读取历史价格 ${start} 至 ${end} · ${i+1}—${Math.min(i+10,allCodes.length)}/${allCodes.length}`);
        start=new Date(Date.parse(end)+86400000).toISOString().slice(0,10);
      }
      const prepared=await this.compute<HistoryPrepared>('coverage',{request,datasets});guard();report.days=prepared.days;report.issues=prepared.issues;report.ready=prepared.issues.length===0;report.status=report.ready?'ready':'blocked';report.progress='价格与范围准备完成';report.expires=new Date(Date.now()+15*60000).toISOString();
      this.store.db.prepare('UPDATE research_backtest_preflights SET body=?,prepared=? WHERE id=? AND owner=?').run(JSON.stringify(report),JSON.stringify(prepared),report.id,owner);
    }catch(error){report.ready=false;report.status='failed';report.issues=[{capability:'data_index',reason:error instanceof ApiError?error.message:'行情准备失败，请检查真实数据来源后重新预检'}];save();}
  }
  get(owner:string,id:string):BacktestJob{this.auth.actor(owner);const row=this.store.db.prepare('SELECT body FROM research_backtests WHERE id=? AND owner=?').get(id,owner) as any;if(!row)throw new ApiError('回测不存在',404);return JSON.parse(row.body);}
  list(owner:string):BacktestJob[]{this.auth.actor(owner);return this.store.db.prepare('SELECT body FROM research_backtests WHERE owner=? ORDER BY rowid DESC LIMIT 100').all(owner).map((r:any)=>JSON.parse(r.body));}
  async start(owner:string,preflightId:string,requestId:string,guard:()=>void=()=>{this.auth.actor(owner);}){
    guard();if(!/^[a-zA-Z0-9_.:-]{8,160}$/.test(requestId))throw new ApiError('启动需要请求标识',422);
    const old=this.store.db.prepare('SELECT body FROM research_backtests WHERE owner=? AND request_id=?').get(owner,requestId) as any;if(old){const job:BacktestJob=JSON.parse(old.body);if(job.preflightId!==preflightId)throw new ApiError('请求标识已用于其他回测',409);return job;}
    const row=this.store.db.prepare('SELECT * FROM research_backtest_preflights WHERE id=? AND owner=?').get(preflightId,owner) as any;if(!row)throw new ApiError('预检不存在',404);const report:BacktestPreflight=JSON.parse(row.body);
    if(row.epoch!==this.auth.epoch(owner)||!report.ready||Date.parse(report.expires)<Date.now())throw new ApiError('历史预检未通过或已过期，请查看逐项数据缺口',422);
    const strategy=await this.strategies.get(owner,report.request.versionId);if(strategy.hash!==report.strategyHash)throw new ApiError('策略版本与预检不符',409);
    const epoch=this.auth.epoch(owner),authorization=this.auth.authorizationEpoch(owner);for(const id of report.datasetIds)await this.market.dataset({owner,credential:'',assertActive:()=>{this.auth.actor(owner);}},id);
    guard();if(row.epoch!==this.auth.epoch(owner)||epoch!==this.auth.epoch(owner)||authorization!==this.auth.authorizationEpoch(owner))throw new ApiError('启动期间账号或授权变化',401);
    const stamp=now(),job:BacktestJob={id:randomUUID(),status:'queued',preflightId,request:report.request,strategyHash:report.strategyHash,datasetIds:report.datasetIds,days:report.days,researchIds:{},completedDays:0,result:null,error:null,created:stamp,updated:stamp};
    this.store.db.prepare('INSERT OR IGNORE INTO research_backtests(id,owner,request_id,epoch,authorization,body,decisions) VALUES(?,?,?,?,?,?,?)').run(job.id,owner,requestId,epoch,authorization,JSON.stringify(job),'[]');const saved=this.store.db.prepare('SELECT body FROM research_backtests WHERE owner=? AND request_id=?').get(owner,requestId) as any;const result:BacktestJob=JSON.parse(saved.body);if(result.preflightId!==preflightId)throw new ApiError('请求标识冲突',409);return result;
  }
  private put(job:BacktestJob){job.updated=now();this.store.db.prepare('UPDATE research_backtests SET body=? WHERE id=?').run(JSON.stringify(job),job.id);}
  startWorker(){if(this.timer)return;this.timer=setInterval(()=>this.pump(),1000);this.timer.unref();this.pump();}
  pump(){if(this.closed||this.active.size)return;const row=this.store.db.prepare("SELECT * FROM research_backtests WHERE json_extract(body,'$.status') IN ('queued','running') AND (lease IS NULL OR lease_until<?) ORDER BY rowid LIMIT 1").get(Date.now()) as any;if(!row)return;
    const lease=this.store.db.prepare('UPDATE research_backtests SET lease=?,lease_until=? WHERE id=? AND (lease IS NULL OR lease_until<?)').run(this.worker,Date.now()+45000,row.id,Date.now());if(!lease.changes)return;
    const abort=new AbortController(),promise=this.execute(row,abort.signal).finally(()=>this.active.delete(row.id));this.active.set(row.id,{promise,abort});
  }
  private async execute(row:any,signal:AbortSignal){let job:BacktestJob=JSON.parse(row.body),decisions:HistoricalDecision[]=JSON.parse(row.decisions);const heartbeat=setInterval(()=>this.store.db.prepare('UPDATE research_backtests SET lease_until=? WHERE id=? AND lease=?').run(Date.now()+45000,job.id,this.worker),10000);heartbeat.unref();
    const guard=()=>{if(this.closed||signal.aborted)throw new ApiError('回测执行已停止',409);this.auth.actor(row.owner);if(row.epoch!==this.auth.epoch(row.owner)||row.authorization!==this.auth.authorizationEpoch(row.owner))throw new ApiError('账号或授权已变化',401);const current=this.get(row.owner,job.id);if(current.status==='canceled')throw new ApiError('回测已取消',409);job=current;};
    try{
      guard();job.status='running';this.put(job);const preflight=this.store.db.prepare('SELECT prepared FROM research_backtest_preflights WHERE id=? AND owner=?').get(job.preflightId,row.owner) as any;const prepared:HistoryPrepared=JSON.parse(preflight.prepared);
      for(const date of job.days){guard();if(decisions.some(d=>d.date===date))continue;
        let researchId=job.researchIds[date];if(!researchId){const child=await this.runtime.enqueue(row.owner,{versionId:job.request.versionId,input:job.request.input,model:job.request.model,kind:'backtest',requestId:`${job.id}:${date}`},guard,{history:{cutoff:date+'T23:59:59+08:00',datasetIds:job.datasetIds,decisionTable:job.request.signal,backtestUniverse:{classification:job.request.scope.classification,industries:job.request.scope.industries,codes:prepared.members[date].codes},...(job.request.mode==='snapshot-price'?{dataMode:'snapshot-price' as const}:{})}});guard();researchId=child.id;job.researchIds[date]=researchId;this.put(job);}
        let child=this.research.get(row.owner,researchId);while(['queued','running'].includes(child.status)){guard();await new Promise(r=>setTimeout(r,500));child=this.research.get(row.owner,researchId);}
        if(child.status!=='completed'||!child.delivery)throw new ApiError(`${date} 历史研究未完成：${child.error||child.status}`,422);
        const picks:HistoricalDecision['picks']=[];
        if(child.delivery.outcome!=='no_recommendation'){
          const selected=child.delivery.decisionArtifact;if(!selected||!child.delivery.artifacts.some(a=>a.id===selected.id&&a.revision===selected.revision))throw new ApiError(`${date} 没有正式绑定的信号表版本，请重新运行；不根据标题或文字猜测交易`,422);const table=this.research.artifact(row.owner,researchId,selected.id,selected.revision);if(table.content.type!=='table')throw new ApiError(`${date} 绑定的信号产物不是表格`,422);
          for(const record of table.content.rows){const code=record[job.request.signal.codeField],action=record[job.request.signal.actionField];if(typeof code!=='string'||!/^\d{6}\.(SH|SZ)$/.test(code)||!['buy','observe','avoid','sell'].includes(String(action)))throw new ApiError(`${date} 决策表代码或动作无效`,422);picks.push({code,action:action as HistoricalDecision['picks'][number]['action']});}
        }
        decisions.push(historicalDecision(date,prepared.members[date],picks));guard();job.completedDays=decisions.length;this.store.db.exec('BEGIN IMMEDIATE');try{this.put(job);this.store.db.prepare('UPDATE research_backtests SET decisions=? WHERE id=?').run(JSON.stringify(decisions),job.id);this.store.db.exec('COMMIT');}catch(e){this.store.db.exec('ROLLBACK');throw e;}
      }
      const result=await this.compute<Record<string,any>>('ledger',{...prepared.input,decisions},signal);guard();job.result={...result,strategyVersionId:job.request.versionId,strategyHash:job.strategyHash,datasetIds:job.datasetIds,researchIds:job.researchIds,inputHash:fingerprint({...prepared.input,decisions})};job.status='completed';this.put(job);
    }catch(error){if(!this.closed){const current=this.store.db.prepare('SELECT body FROM research_backtests WHERE id=?').get(job.id) as any;if(current){job=JSON.parse(current.body);if(job.status!=='canceled'){job.status='failed';job.error=error instanceof ApiError?error.message:'回测执行失败，请查看历史研究及数据证据';this.put(job);}}}}
    finally{clearInterval(heartbeat);this.store.db.prepare('UPDATE research_backtests SET lease=NULL,lease_until=0 WHERE id=? AND lease=?').run(job.id,this.worker);}
  }
  cancel(owner:string,id:string){const job=this.get(owner,id);if(['completed','failed','canceled'].includes(job.status))return job;job.status='canceled';this.put(job);this.active.get(id)?.abort.abort();for(const researchId of Object.values(job.researchIds)){const child=this.research.get(owner,researchId);if(['queued','running'].includes(child.status))this.runtime.cancel(owner,researchId);}return job;}
  async close(){this.closed=true;if(this.timer)clearInterval(this.timer);for(const task of this.active.values())task.abort.abort();await Promise.allSettled([...this.active.values()].map(t=>t.promise).concat([...this.preparations.values()]));}
}
