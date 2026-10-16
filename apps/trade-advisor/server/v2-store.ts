import { randomBytes,randomUUID,createHash,createCipheriv,createDecipheriv } from 'node:crypto';
import {existsSync,readFileSync,writeFileSync,chmodSync} from 'node:fs';
import {join} from 'node:path';
import {ApiError,Store,type User} from './store.js';
import {DEFAULT_ASSUMPTIONS,DATA_CAPABILITIES,type Job,type JobKind,type StrategyPackage,type StrategyVersion,type Strategy,type Scope,type Subscription,type Assumptions} from '../shared/v2.js';
const now=()=>new Date().toISOString();
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const json=(s:any)=>JSON.parse(s);
export function checkPackage(p:any): StrategyPackage {
  if(!p||typeof p!=='object'||!['name','description','principles','conditions','time'].every(k=>typeof p[k]==='string'&&p[k].trim())||p.name.length>80||!/^([01]\d|2[0-3]):[0-5]\d$/.test(p.time))throw new ApiError('策略名称、说明、原则、条件与时间不完整');
  if(!Array.isArray(p.requirements)||!p.requirements.length||!p.requirements.every((r:any)=>DATA_CAPABILITIES.includes(r)))throw new ApiError('策略声明了尚未接入的数据能力');
  if(!Array.isArray(p.files)||p.files.length>20||!p.files.some((f:any)=>f.path==='SKILL.md')||!p.files.some((f:any)=>f.path==='compute.py'))throw new ApiError('策略包须包含 SKILL.md 和 compute.py');
  const seen=new Set<string>();
  for(const f of p.files){if(typeof f.path!=='string'||typeof f.content!=='string'||f.path.startsWith('/')||f.path.includes('\\')||f.path.split('/').some((x:string)=>!x||x==='.'||x==='..')||!/^[a-zA-Z0-9_.\/-]+$/.test(f.path)||seen.has(f.path)||f.content.length>100000)throw new ApiError('策略文件路径或内容无效');seen.add(f.path);}
  return {name:p.name.trim(),description:p.description,principles:p.principles,conditions:p.conditions,requirements:[...new Set<string>(p.requirements)],time:p.time,files:p.files.map((f:any)=>({path:f.path,content:f.content}))};
}
export function checkScope(s:any): Scope {
  if(!s||!['all','industry'].includes(s.mode)||!Array.isArray(s.industries)||s.industries.length>100||!s.industries.every((n:any)=>typeof n==='string'&&n.length>0&&n.length<100)||s.mode==='industry'&&!s.industries.length)throw new ApiError('请选择有效的研究范围');
  return {mode:s.mode,industries:s.mode==='all'?[]:[...new Set<string>(s.industries)]};
}
export function checkAssumptions(a:any): Assumptions {
  if(!a||!['open','close'].includes(a.entry)||!Number.isInteger(a.holdDays)||a.holdDays<1||a.holdDays>120||!Number.isFinite(a.position)||a.position<=0||a.position>100||!Number.isFinite(a.cost)||a.cost<0||a.cost>5||!['000300.SH','000905.SH'].includes(a.benchmark)||a.adjustment!=='point-in-time')throw new ApiError('执行假设无效');return {...a};
}
export class V2Store {
  key:Buffer;
  private transactionDepth=0;
  constructor(public legacy:Store,public directory:string){
    const keyFile=join(directory,'v2-encryption.key');if(!existsSync(keyFile))writeFileSync(keyFile,randomBytes(32),{mode:0o600,flag:'wx'});this.key=readFileSync(keyFile);chmodSync(keyFile,0o600);
    this.db.exec(`CREATE TABLE IF NOT EXISTS v2_strategies(id TEXT PRIMARY KEY,owner TEXT REFERENCES users(id),source TEXT NOT NULL,name TEXT NOT NULL,created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS v2_versions(id TEXT PRIMARY KEY,strategy_id TEXT NOT NULL REFERENCES v2_strategies(id),number INTEGER NOT NULL,hash TEXT NOT NULL,body TEXT NOT NULL,created TEXT NOT NULL,validated INTEGER NOT NULL,UNIQUE(strategy_id,number));
      CREATE TABLE IF NOT EXISTS v2_drafts(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id),strategy_id TEXT,body TEXT NOT NULL,validation_id TEXT,updated TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS v2_bindings(owner TEXT PRIMARY KEY REFERENCES users(id),url TEXT NOT NULL,token TEXT NOT NULL,ba_user TEXT NOT NULL,workspace TEXT,epoch TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS v2_settings(owner TEXT PRIMARY KEY,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS v2_jobs(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id),kind TEXT NOT NULL,status TEXT NOT NULL,input TEXT NOT NULL,result TEXT,error TEXT,ba_id TEXT,model TEXT,created TEXT NOT NULL,updated TEXT NOT NULL,started TEXT,epoch TEXT NOT NULL,request_id TEXT NOT NULL,notified INTEGER NOT NULL DEFAULT 0,UNIQUE(owner,request_id));
      CREATE TABLE IF NOT EXISTS v2_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,job_id TEXT NOT NULL REFERENCES v2_jobs(id),stage TEXT NOT NULL,message TEXT NOT NULL,created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS v2_capabilities(hash TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES v2_jobs(id),secret TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS v2_quota(job_id TEXT PRIMARY KEY REFERENCES v2_jobs(id),owner TEXT NOT NULL,day TEXT NOT NULL,state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS v2_subscriptions(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id),version_id TEXT NOT NULL REFERENCES v2_versions(id),time TEXT NOT NULL,enabled INTEGER NOT NULL,body TEXT NOT NULL,created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS v2_ticks(subscription_id TEXT NOT NULL,day TEXT NOT NULL,status TEXT NOT NULL,job_id TEXT,reason TEXT,PRIMARY KEY(subscription_id,day));
      CREATE TABLE IF NOT EXISTS v2_notifications(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id),job_id TEXT NOT NULL UNIQUE,body TEXT NOT NULL,read INTEGER NOT NULL DEFAULT 0,created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS v2_delivery(job_id TEXT PRIMARY KEY,owner TEXT NOT NULL,status TEXT NOT NULL,error TEXT,attempts INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS v2_receipts(job_id TEXT NOT NULL,request_id TEXT NOT NULL,digest TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(job_id,request_id));
      CREATE TABLE IF NOT EXISTS v2_evidence(job_id TEXT NOT NULL,request_id TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(job_id,request_id));
      CREATE TABLE IF NOT EXISTS v2_tool_events(job_id TEXT NOT NULL,tool_id TEXT NOT NULL,stage TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(job_id,tool_id,stage));
      CREATE TABLE IF NOT EXISTS v2_questions(job_id TEXT NOT NULL REFERENCES v2_jobs(id) ON DELETE CASCADE,tool_id TEXT NOT NULL,body TEXT NOT NULL,answered INTEGER NOT NULL DEFAULT 0,request_id TEXT,PRIMARY KEY(job_id,tool_id));
      CREATE INDEX IF NOT EXISTS v2_jobs_owner_created ON v2_jobs(owner,created);
      CREATE INDEX IF NOT EXISTS v2_jobs_status_created ON v2_jobs(status,created);
      CREATE INDEX IF NOT EXISTS v2_events_job_sequence ON v2_events(job_id,sequence);
      CREATE TRIGGER IF NOT EXISTS v2_remove_user BEFORE DELETE ON users BEGIN
        DELETE FROM v2_events WHERE job_id IN (SELECT id FROM v2_jobs WHERE owner=OLD.id);
        DELETE FROM v2_capabilities WHERE job_id IN (SELECT id FROM v2_jobs WHERE owner=OLD.id);
        DELETE FROM v2_quota WHERE owner=OLD.id;
        DELETE FROM v2_receipts WHERE job_id IN (SELECT id FROM v2_jobs WHERE owner=OLD.id);
        DELETE FROM v2_evidence WHERE job_id IN (SELECT id FROM v2_jobs WHERE owner=OLD.id);
        DELETE FROM v2_tool_events WHERE job_id IN (SELECT id FROM v2_jobs WHERE owner=OLD.id);
        DELETE FROM v2_ticks WHERE subscription_id IN (SELECT id FROM v2_subscriptions WHERE owner=OLD.id);
        DELETE FROM v2_notifications WHERE owner=OLD.id;
        DELETE FROM v2_delivery WHERE owner=OLD.id;
        DELETE FROM v2_subscriptions WHERE owner=OLD.id;
        DELETE FROM v2_jobs WHERE owner=OLD.id;
        DELETE FROM v2_drafts WHERE owner=OLD.id;
        DELETE FROM v2_bindings WHERE owner=OLD.id;
        DELETE FROM v2_settings WHERE owner=OLD.id;
        DELETE FROM v2_versions WHERE strategy_id IN (SELECT id FROM v2_strategies WHERE owner=OLD.id);
        DELETE FROM v2_strategies WHERE owner=OLD.id;
      END;`);
    this.seed();
  }
  get db(){return this.legacy.db;}
  tx<T>(fn:()=>T):T {const nested=this.transactionDepth>0,savepoint='tx_'+randomUUID().replaceAll('-','');this.db.exec(nested?`SAVEPOINT ${savepoint}`:'BEGIN IMMEDIATE');this.transactionDepth++;try{const v=fn();this.db.exec(nested?`RELEASE ${savepoint}`:'COMMIT');return v;}catch(e){this.db.exec(nested?`ROLLBACK TO ${savepoint}`:'ROLLBACK');if(nested)this.db.exec(`RELEASE ${savepoint}`);throw e;}finally{this.transactionDepth--;}}
  encrypt(value:string){const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',this.key,iv);const body=Buffer.concat([c.update(value,'utf8'),c.final()]);return Buffer.concat([iv,c.getAuthTag(),body]).toString('base64');}
  decrypt(value:string){const b=Buffer.from(value,'base64'),c=createDecipheriv('aes-256-gcm',this.key,b.subarray(0,12));c.setAuthTag(b.subarray(12,28));return Buffer.concat([c.update(b.subarray(28)),c.final()]).toString('utf8');}
  actor(owner:string){const u=this.legacy.user(owner);if(!u||u.disabled)throw new ApiError('账号已失效',401);return u;}
  epoch(owner:string){const row=this.db.prepare('SELECT salt,password_hash FROM users WHERE id=?').get(owner) as any;return row?hash(row.salt+row.password_hash):'';}
  requireJob(owner:string,id:string):Job {this.actor(owner);const row=this.db.prepare('SELECT * FROM v2_jobs WHERE id=? AND owner=?').get(id,owner) as any;if(!row)throw new ApiError('任务不存在',404);return this.jobRow(row);}
  jobRow(row:any):Job {return {...row,input:json(row.input),result:row.result?json(row.result):null,notified:!!row.notified};}
  jobs(owner:string,kind?:string){return (this.db.prepare('SELECT * FROM v2_jobs WHERE owner=? ORDER BY created DESC LIMIT 150').all(owner) as any[]).filter(r=>!kind||r.kind===kind).map(r=>this.jobRow(r));}
  version(owner:string,id:string):StrategyVersion {const r=this.db.prepare('SELECT v.* FROM v2_versions v JOIN v2_strategies s ON s.id=v.strategy_id WHERE v.id=? AND (s.owner=? OR s.owner IS NULL)').get(id,owner) as any;if(!r)throw new ApiError('策略版本不存在',404);return {...r,package:json(r.body),validated:!!r.validated};}
  strategies(owner:string):Strategy[]{return (this.db.prepare('SELECT * FROM v2_strategies WHERE owner=? OR owner IS NULL ORDER BY created DESC').all(owner) as any[]).map(s=>({...s,latest:this.version(owner,(this.db.prepare('SELECT id FROM v2_versions WHERE strategy_id=? ORDER BY number DESC LIMIT 1').get(s.id) as any).id)}));}
  draft(owner:string,id:string){this.actor(owner);const d=this.db.prepare('SELECT * FROM v2_drafts WHERE id=? AND owner=?').get(id,owner) as any;if(!d)throw new ApiError('草稿不存在',404);return {...d,package:json(d.body)};}
  saveDraft(owner:string,p:StrategyPackage,strategyId?:string,id?:string){this.actor(owner);p=checkPackage(p);if(strategyId){const s=this.strategies(owner).find(s=>s.id===strategyId);if(!s||s.owner!==owner)throw new ApiError('内置策略请先创建私有副本',403);}if(id)this.draft(owner,id);const draftId=id||randomUUID();this.db.prepare('INSERT INTO v2_drafts VALUES(?,?,?,?,NULL,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,validation_id=NULL,updated=excluded.updated').run(draftId,owner,strategyId||null,JSON.stringify(p),now());return this.draft(owner,draftId);}
  publish(owner:string,id:string){const d=this.draft(owner,id);const j=d.validation_id?this.requireJob(owner,d.validation_id):null;if(!j||j.status!=='completed'||j.result?.package_hash!==hash(d.body)||!j.result?.validated)throw new ApiError('须先通过当前草稿的真实沙盒验证');return this.tx(()=>{const sid=d.strategy_id||randomUUID();if(!d.strategy_id)this.db.prepare('INSERT INTO v2_strategies VALUES(?,?,?,?,?)').run(sid,owner,'private',d.package.name,now());const n=(this.db.prepare('SELECT COALESCE(MAX(number),0)+1 n FROM v2_versions WHERE strategy_id=?').get(sid) as any).n;const vid=randomUUID();this.db.prepare('INSERT INTO v2_versions VALUES(?,?,?,?,?,?,1)').run(vid,sid,n,hash(d.body),d.body,now());this.db.prepare('UPDATE v2_strategies SET name=? WHERE id=?').run(d.package.name,sid);this.db.prepare('UPDATE v2_drafts SET strategy_id=? WHERE id=?').run(sid,id);return this.version(owner,vid);});}
  binding(owner:string){this.actor(owner);const b=this.db.prepare('SELECT * FROM v2_bindings WHERE owner=?').get(owner) as any;if(!b||b.epoch!==this.epoch(owner))throw new ApiError('请先授权 Blade Agent',409);return b;}
  authorizationEpoch(owner:string){const b=this.binding(owner);return hash(b.url+':'+b.token);}
  settings(owner:string){const r=this.db.prepare('SELECT body FROM v2_settings WHERE owner=?').get(owner) as any;return r?json(r.body):{};}
  putSettings(owner:string,body:any){this.db.prepare('INSERT INTO v2_settings VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET body=excluded.body').run(owner,JSON.stringify(body));return body;}
  global(){return {publicUrl:'http://192.168.130.216:21031',baUrl:'https://agent.bladeai.com.cn',concurrency:2,timeout:600,defaultLimit:20,defaultModel:'',...this.settings('@system')};}
  quota(owner:string,includeDisabled=false){const user=includeDisabled?this.legacy.user(owner):this.actor(owner);if(!user)throw new ApiError('账号不存在',404);const day=new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'});const r=this.db.prepare("SELECT COALESCE(SUM(state='done'),0) used,COALESCE(SUM(state='pending'),0) pending FROM v2_quota WHERE owner=? AND day=?").get(owner,day) as any;return {...r,day,limit:user.daily_limit,remaining:Math.max(0,user.daily_limit-r.used-r.pending)};}
  createJob(owner:string,kind:JobKind,input:any,requestId:string,model:string|null){this.actor(owner);if(kind!=='probe')input={...input,authorization_epoch:this.authorizationEpoch(owner)};if(!/^[a-zA-Z0-9_.:-]{8,160}$/.test(requestId))throw new ApiError('请求标识无效');return this.tx(()=>{const old=this.db.prepare('SELECT * FROM v2_jobs WHERE owner=? AND request_id=?').get(owner,requestId) as any;if(old){if(old.kind!==kind||old.input!==JSON.stringify(input))throw new ApiError('请求标识已用于其他操作',409);return this.jobRow(old);}const q=this.quota(owner);if(kind==='recommend'&&q.remaining<1)throw new ApiError('今日推荐额度已用完',429);const id=randomUUID(),date=now();this.db.prepare('INSERT INTO v2_jobs(id,owner,kind,status,input,model,created,updated,epoch,request_id) VALUES(?,?,?,\'queued\',?,?,?,?,?,?)').run(id,owner,kind,JSON.stringify(input),model,date,date,this.epoch(owner),requestId);if(kind==='recommend')this.db.prepare('INSERT INTO v2_quota VALUES(?,?,?,\'pending\')').run(id,owner,q.day);this.event(id,'queued','运行请求已接收');return this.requireJob(owner,id);});}
  event(id:string,stage:string,message:string){this.db.prepare('INSERT INTO v2_events(job_id,stage,message,created) VALUES(?,?,?,?)').run(id,stage,message.slice(0,2000),now());}
  events(owner:string,id:string,after=0){this.requireJob(owner,id);return this.db.prepare('SELECT * FROM v2_events WHERE job_id=? AND sequence>? ORDER BY sequence LIMIT 500').all(id,after);}
  finish(id:string,status:'completed'|'failed'|'canceled',result:any,error:string|null){
    const row=this.db.prepare('SELECT * FROM v2_jobs WHERE id=?').get(id) as any;
    if(!row||!['queued','running'].includes(row.status))return false;
    const actor=this.legacy.user(row.owner);
    let valid=!!actor&&!actor.disabled&&row.epoch===this.epoch(row.owner);
    if(status==='completed'&&row.kind!=='probe')try{const frozen=json(row.input).authorization_epoch;if(frozen&&frozen!==this.authorizationEpoch(row.owner))valid=false;}catch{valid=false;}
    if(status==='completed'&&!valid){status='failed';result=null;error='账号或授权已失效';}
    return this.tx(()=>{
      this.db.prepare('UPDATE v2_jobs SET status=?,result=?,error=?,updated=? WHERE id=?').run(status,result?JSON.stringify(result):null,error,now(),id);
      this.db.prepare('UPDATE v2_quota SET state=? WHERE job_id=?').run(status==='completed'?'done':'refunded',id);
      this.db.prepare('DELETE FROM v2_capabilities WHERE job_id=?').run(id);
      this.db.prepare('UPDATE v2_ticks SET status=?,reason=? WHERE job_id=?').run(status,error,id);
      this.event(id,status,error||'结果及原始运行记录已保存');return true;
    });
  }
  capability(id:string){const r=this.db.prepare('SELECT secret FROM v2_capabilities WHERE job_id=?').get(id) as any;if(r)return this.decrypt(r.secret);const secret=randomBytes(32).toString('base64url');this.db.prepare('INSERT INTO v2_capabilities VALUES(?,?,?)').run(hash(secret),id,this.encrypt(secret));return secret;}
  resolveCapability(secret:string):Job {const r=this.db.prepare('SELECT j.* FROM v2_capabilities c JOIN v2_jobs j ON j.id=c.job_id WHERE c.hash=?').get(hash(secret)) as any;if(!r||!['queued','running'].includes(r.status)||r.epoch!==this.epoch(r.owner))throw new ApiError('工具授权无效',401);if(r.kind==='probe'){if(this.actor(r.owner).role!=='admin')throw new ApiError('仅管理员可以探测数据',403);}else {this.binding(r.owner);const input=json(r.input);if(input.authorization_epoch&&input.authorization_epoch!==this.authorizationEpoch(r.owner))throw new ApiError('工具授权已变化',401);}return this.requireJob(r.owner,r.id);}
  subscriptions(owner:string):Subscription[]{return (this.db.prepare('SELECT * FROM v2_subscriptions WHERE owner=? ORDER BY created DESC').all(owner) as any[]).map(r=>({...r,...json(r.body),enabled:!!r.enabled}));}
  subscription(owner:string,body:any,id?:string){const scope=checkScope(body.scope),assumptions=checkAssumptions(body.assumptions);this.version(owner,body.version_id);if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(body.time)||typeof body.model!=='string')throw new ApiError('订阅时间或模型无效');if(id&&!this.subscriptions(owner).some(s=>s.id===id))throw new ApiError('订阅不存在',404);const sid=id||randomUUID();this.db.prepare('INSERT INTO v2_subscriptions VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET version_id=excluded.version_id,time=excluded.time,enabled=excluded.enabled,body=excluded.body').run(sid,owner,body.version_id,body.time,body.enabled===false?0:1,JSON.stringify({scope,assumptions,model:body.model}),now());return this.subscriptions(owner).find(s=>s.id===sid);}
  deliver(job:Job){if((this.db.prepare('SELECT notified FROM v2_jobs WHERE id=?').get(job.id) as any)?.notified)return;if(job.kind!=='recommend'||job.status!=='completed'||!job.input.subscription_id)return;this.actor(job.owner);this.tx(()=>{this.db.prepare('INSERT OR IGNORE INTO v2_notifications VALUES(?,?,?,?,0,?)').run(randomUUID(),job.owner,job.id,JSON.stringify({title:job.input.package.name,summary:job.result?.summary||'本次无推荐'}),now());this.db.prepare("INSERT INTO v2_delivery VALUES(?,?,'delivered',NULL,1) ON CONFLICT(job_id) DO UPDATE SET status='delivered',error=NULL,attempts=attempts+1").run(job.id,job.owner);this.db.prepare('UPDATE v2_jobs SET notified=1 WHERE id=?').run(job.id);});}
  seed(){if(this.db.prepare('SELECT id FROM v2_strategies WHERE id=?').get('builtin-trend'))return;
    const script=`import json,sys\ndata=json.load(sys.stdin)\nbars=data.get('bars',[])\nif len(bars)<20: raise ValueError('至少需要20条日K')\ncloses=[b['close'] for b in bars[-20:]]\nvolumes=[b['volume'] for b in bars[-20:]]\navg=sum(volumes)/20\nprint(json.dumps({'above_ma20':closes[-1]>sum(closes)/20,'volume_ratio':volumes[-1]/avg if avg else None,'market_time':bars[-1]['date']}))\n`;
    const p:StrategyPackage={name:'趋势回踩观察',description:'以日K的趋势和量能特征识别观察候选，由智能体解释机会与风险。',principles:'关注均线趋势和缩量回踩。结合价格结构判断，不强制推荐数量。数据不足时不产生推荐，不承诺收益。',conditions:'沪深A股，至少20条完整日K。',requirements:['daily','calendar','industry_members'],time:'14:30',files:[{path:'SKILL.md',content:'# 趋势回踩观察\n读取数据，运行 compute.py，再结合策略原则形成判断。不得将计算特征直接等同买入或收益。保存来源、时点与证据。'},{path:'compute.py',content:script}]};const text=JSON.stringify(p);this.db.prepare('INSERT INTO v2_strategies VALUES(?,NULL,?,?,?)').run('builtin-trend','builtin',p.name,now());this.db.prepare('INSERT INTO v2_versions VALUES(?,?,?,?,?,?,0)').run('builtin-trend-v1','builtin-trend',1,hash(text),text,now());
  }
}
