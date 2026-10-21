import type {ObservationOrigin} from '../../shared/research.js';
import {periodStart} from '../evaluation/schedule.js';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import type {Store} from '../store.js';
import {ApiError} from '../store.js';
import type {V2Store} from '../v2-store.js';
import type {StrategyService} from '../strategies/service.js';
import {validateSchema} from '../strategies/schema.js';
import type {MarketService} from '../market/service.js';
import type {ResearchService} from '../research/service.js';
import type {ResearchRuntime} from '../ba/runtime.js';
import {stable} from '../market/contracts.js';
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const stamp=()=>new Date().toISOString();
export type Observation={id:string;revision:string;versionId:string;strategyName:string;input:Record<string,unknown>;model:string;time:string;frequency?:'daily'|'weekly';origin?:ObservationOrigin;enabled:boolean;created:string;updated:string};
export class ObservationService {
  private timer:ReturnType<typeof setInterval>|null=null;private pumping:Promise<void>|null=null;private closed=false;
  constructor(private store:Store,private auth:V2Store,private strategies:StrategyService,private market:MarketService,private research:ResearchService,private runtime:ResearchRuntime,private clock=()=>new Date()){
    store.db.exec(`CREATE TABLE IF NOT EXISTS research_observations(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,epoch TEXT NOT NULL,authorization TEXT NOT NULL,secret TEXT NOT NULL,secret_hash TEXT NOT NULL UNIQUE,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS research_observation_ticks(id TEXT PRIMARY KEY,observation_id TEXT NOT NULL REFERENCES research_observations(id) ON DELETE CASCADE,day TEXT NOT NULL,state TEXT NOT NULL,run_id TEXT,reason TEXT,created TEXT NOT NULL,snapshot TEXT,UNIQUE(observation_id,day));
      CREATE TABLE IF NOT EXISTS research_observation_attempts(tick_id TEXT NOT NULL REFERENCES research_observation_ticks(id) ON DELETE CASCADE,request_id TEXT NOT NULL,run_id TEXT NOT NULL REFERENCES research_runs(id) ON DELETE CASCADE,created TEXT NOT NULL,PRIMARY KEY(tick_id,request_id));
      CREATE TABLE IF NOT EXISTS research_notifications(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,tick_id TEXT NOT NULL UNIQUE REFERENCES research_observation_ticks(id) ON DELETE CASCADE,body TEXT NOT NULL,is_read INTEGER NOT NULL DEFAULT 0,created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS research_notification_delivery(tick_id TEXT PRIMARY KEY REFERENCES research_observation_ticks(id) ON DELETE CASCADE,state TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,error TEXT);
      CREATE TABLE IF NOT EXISTS research_observation_receipts(owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,request_id TEXT NOT NULL,digest TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(owner,request_id));`);
    if(!(store.db.prepare('PRAGMA table_info(research_observation_ticks)').all() as any[]).some(c=>c.name==='snapshot'))store.db.exec('ALTER TABLE research_observation_ticks ADD COLUMN snapshot TEXT');
    if(!(store.db.prepare('PRAGMA table_info(research_observation_ticks)').all() as any[]).some(c=>c.name==='retry_started'))store.db.exec('ALTER TABLE research_observation_ticks ADD COLUMN retry_started INTEGER');
  }
  list(owner:string):Observation[]{this.auth.actor(owner);return this.store.db.prepare('SELECT body FROM research_observations WHERE owner=? ORDER BY rowid DESC').all(owner).map((r:any)=>JSON.parse(r.body));}
  private row(owner:string,id:string){this.auth.actor(owner);const row=this.store.db.prepare('SELECT * FROM research_observations WHERE id=? AND owner=?').get(id,owner) as any;if(!row)throw new ApiError('观察安排不存在',404);return row;}
  async save(owner:string,b:any,id?:string,guard:()=>void=()=>{this.auth.actor(owner);}){
    guard();if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['versionId','input','model','time','enabled','expectedRevision','requestId','frequency','origin'].includes(k))||typeof b.requestId!=='string'||! /^[a-zA-Z0-9_.:-]{8,160}$/.test(b.requestId)||typeof b.versionId!=='string'||typeof b.model!=='string'||!b.model||!/^([01]\d|2[0-3]):[0-5]\d$/.test(b.time)||typeof b.enabled!=='boolean')throw new ApiError('请选择版本、模型、北京时间及启用状态',422);
    const frequency=b.frequency||'daily';if(!['daily','weekly'].includes(frequency))throw new ApiError('观察频率无效',422);
    const origin:ObservationOrigin|undefined=b.origin;if(origin){if(typeof origin!=='object'||Array.isArray(origin)||Object.keys(origin).some(k=>!['originalResearchId','objects','conditions','goal'].includes(k))||typeof origin.originalResearchId!=='string'||!Array.isArray(origin.objects)||!origin.objects.length||origin.objects.length>100||origin.objects.some(v=>typeof v!=='string'||!v.trim()||v.length>200)||typeof origin.conditions!=='string'||!origin.conditions.trim()||origin.conditions.length>8000||typeof origin.goal!=='string'||!origin.goal.trim()||origin.goal.length>2000)throw new ApiError('请明确原研究、观察对象、条件与目标',422);const original=this.research.get(owner,origin.originalResearchId);if(original.status!=='completed'||!original.delivery)throw new ApiError('原研究尚未完成，不能建立结果观察',422);}
    const epoch=this.auth.epoch(owner),authorization=this.auth.authorizationEpoch(owner),version=await this.strategies.get(owner,b.versionId);if(version.version===null)throw new ApiError('观察必须固定已发布策略版本',422);const input=await validateSchema(version.manifest.inputSchema,b.input);guard();if(epoch!==this.auth.epoch(owner)||authorization!==this.auth.authorizationEpoch(owner))throw new ApiError('保存期间账号或授权变化',401);
    const fingerprint=hash(stable({id:id||null,versionId:b.versionId,input,model:b.model,time:b.time,frequency,origin:origin||null,enabled:b.enabled,expectedRevision:b.expectedRevision||null}));
    this.store.db.exec('BEGIN IMMEDIATE');try{const receipt=this.store.db.prepare('SELECT * FROM research_observation_receipts WHERE owner=? AND request_id=?').get(owner,b.requestId) as any;if(receipt){if(receipt.digest!==fingerprint)throw new ApiError('请求标识已用于其他观察内容',409);this.store.db.exec('COMMIT');return JSON.parse(receipt.body) as Observation;}
      const old=id?JSON.parse(this.row(owner,id).body) as Observation:null;if(old&&old.revision!==b.expectedRevision)throw new ApiError('观察安排已修改，请刷新后重试',409);
      const at=stamp(),observation:Observation={id:old?.id||randomUUID(),revision:randomUUID(),versionId:version.id,strategyName:version.manifest.name,input,model:b.model,time:b.time,frequency,...(origin?{origin}:{}),enabled:b.enabled,created:old?.created||at,updated:at},secret=randomBytes(32).toString('base64url');
      this.store.db.prepare('INSERT INTO research_observations VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET epoch=excluded.epoch,authorization=excluded.authorization,secret=excluded.secret,secret_hash=excluded.secret_hash,body=excluded.body').run(observation.id,owner,epoch,authorization,this.auth.encrypt(secret),hash(secret),JSON.stringify(observation));
      this.store.db.prepare('INSERT INTO research_observation_receipts VALUES(?,?,?,?)').run(owner,b.requestId,fingerprint,JSON.stringify(observation));guard();this.store.db.exec('COMMIT');return observation;
    }catch(e){this.store.db.exec('ROLLBACK');throw e;}
  }
  identity(secret:string){const row=this.store.db.prepare('SELECT * FROM research_observations WHERE secret_hash=?').get(hash(secret)) as any;if(!row)throw new ApiError('观察市场授权无效',401);this.guard(row);return {...this.auth.actor(row.owner),role:'user' as const};}
  private guard(row:any){this.auth.actor(row.owner);if(!JSON.parse(this.row(row.owner,row.id).body).enabled||row.epoch!==this.auth.epoch(row.owner)||row.authorization!==this.auth.authorizationEpoch(row.owner))throw new ApiError('观察已暂停或账号授权变化',401);}
  history(owner:string,id:string){this.row(owner,id);return this.store.db.prepare('SELECT t.*,d.state delivery,d.attempts,d.error delivery_error FROM research_observation_ticks t LEFT JOIN research_notification_delivery d ON d.tick_id=t.id WHERE observation_id=? ORDER BY day DESC LIMIT 100').all(id);}
  notifications(owner:string){this.auth.actor(owner);return this.store.db.prepare('SELECT * FROM research_notifications WHERE owner=? ORDER BY rowid DESC LIMIT 100').all(owner).map((r:any)=>({id:r.id,read:!!r.is_read,created:r.created,...JSON.parse(r.body)}));}
  read(owner:string,id:string){this.auth.actor(owner);if(!this.store.db.prepare('UPDATE research_notifications SET is_read=1 WHERE id=? AND owner=?').run(id,owner).changes)throw new ApiError('通知不存在',404);return {ok:true};}
  retry(owner:string,tickId:string){this.auth.actor(owner);const tick=this.store.db.prepare('SELECT t.id FROM research_observation_ticks t JOIN research_observations o ON o.id=t.observation_id WHERE t.id=? AND o.owner=? AND t.state=\'completed\'').get(tickId,owner);if(!tick)throw new ApiError('可投递的观察结果不存在',404);this.store.db.prepare("UPDATE research_notification_delivery SET state='pending',attempts=0,error=NULL WHERE tick_id=? AND state='failed'").run(tickId);return {ok:true};}
  async retryExecution(owner:string,tickId:string,requestId:string,guard:()=>void=()=>{this.auth.actor(owner);}){
    guard();if(typeof requestId!=='string'||! /^[a-zA-Z0-9_.:-]{8,60}$/.test(requestId))throw new ApiError('重试需要有效请求标识',422);
    const tick=this.store.db.prepare('SELECT t.* FROM research_observation_ticks t JOIN research_observations o ON o.id=t.observation_id WHERE t.id=? AND o.owner=?').get(tickId,owner) as any;if(!tick)throw new ApiError('观察执行记录不存在',404);
    const receipt=this.store.db.prepare('SELECT run_id FROM research_observation_attempts WHERE tick_id=? AND request_id=?').get(tickId,requestId) as any;if(receipt)return this.research.get(owner,receipt.run_id);
    if(!tick.snapshot||!['failed','canceled'].includes(tick.state))throw new ApiError('只能单独重试已失败或取消的执行；错过时段不补发',409);
    if(!this.store.db.prepare("UPDATE research_observation_ticks SET state='retrying',reason=?,retry_started=? WHERE id=? AND state IN ('failed','canceled')").run(requestId,Date.now(),tickId).changes)throw new ApiError('已有重试正在提交',409);
    const frozen:Observation=JSON.parse(tick.snapshot);try{const run=await this.runtime.enqueue(owner,{versionId:frozen.versionId,input:frozen.input,model:frozen.model,requestId:`obs-retry:${tickId}:${requestId}`},()=>{guard();const current=this.store.db.prepare('SELECT state,reason FROM research_observation_ticks WHERE id=?').get(tickId) as any;if(current.state!=='retrying'||current.reason!==requestId)throw new ApiError('重试提交已结束或被接管',409);},{observation:frozen.origin});this.store.db.exec('BEGIN IMMEDIATE');try{this.store.db.prepare('INSERT OR IGNORE INTO research_observation_attempts VALUES(?,?,?,?)').run(tickId,requestId,run.id,stamp());this.store.db.prepare("UPDATE research_observation_ticks SET state='started',run_id=?,reason=NULL WHERE id=?").run(run.id,tickId);this.store.db.exec('COMMIT');}catch(error){this.store.db.exec('ROLLBACK');throw error;}return run;
    }catch(error){this.store.db.prepare("UPDATE research_observation_ticks SET state='failed',reason=? WHERE id=? AND state='retrying'").run(error instanceof ApiError?error.message:'重试提交未完成',tickId);throw error;}
  }
  start(){if(this.timer)return;this.timer=setInterval(()=>{void this.pump();},1000);this.timer.unref();void this.pump();}
  pump(){if(this.closed)return Promise.resolve();if(this.pumping)return this.pumping;this.pumping=this.tick().finally(()=>{this.pumping=null;});return this.pumping;}
  private async tick(){
    const now=this.clock(),day=now.toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'}),time=now.toLocaleTimeString('en-GB',{timeZone:'Asia/Shanghai',hour12:false}).slice(0,5);
    for(const row of this.store.db.prepare('SELECT * FROM research_observations').all() as any[]){if(this.closed)break;const observation:Observation=JSON.parse(row.body);if(!observation.enabled||time<observation.time)continue;
      let tick=this.store.db.prepare('SELECT * FROM research_observation_ticks WHERE observation_id=? AND day=?').get(row.id,day) as any;
      if(!tick){const id=randomUUID();this.store.db.prepare('INSERT OR IGNORE INTO research_observation_ticks(id,observation_id,day,state,run_id,reason,created,snapshot) VALUES(?,?,?,?,NULL,NULL,?,?)').run(id,row.id,day,'checking',stamp(),JSON.stringify(observation));tick=this.store.db.prepare('SELECT * FROM research_observation_ticks WHERE observation_id=? AND day=?').get(row.id,day) as any;}
      if(tick.state!=='checking')continue;
      const skip=(reason:string)=>this.store.db.prepare("UPDATE research_observation_ticks SET state='skipped',reason=? WHERE id=? AND state='checking'").run(reason,tick.id);
      if(time!==observation.time){skip('错过北京时间计划时段，不自动补发');continue;}
      try{this.guard(row);const revision=observation.revision;
        const calendar=await this.market.query({owner:row.owner,credential:this.auth.decrypt(row.secret),assertActive:()=>{this.guard(row);}}, {capability:'calendar',source:'baostock',params:{start:periodStart(day,observation.frequency||'daily'),end:day}});
        if(calendar.status!=='available'){skip('交易日历不可用，未启动研究');continue;}if(!calendar.rows.some(r=>r.date===day)){skip('来源日历显示非交易日');continue;}if(observation.frequency==='weekly'&&calendar.rows.map(r=>String(r.date)).sort()[0]!==day){skip('本周首个交易日之外不触发');continue;}
        if(this.closed)break;if(this.clock().toLocaleTimeString('en-GB',{timeZone:'Asia/Shanghai',hour12:false}).slice(0,5)!==observation.time){skip('日历核验后已错过计划时段，不补发');continue;}
        this.guard(row);if(JSON.parse(this.row(row.owner,row.id).body).revision!==revision){skip('观察安排已修改，本次不采用旧设置');continue;}
        const run=await this.runtime.enqueue(row.owner,{versionId:observation.versionId,input:observation.input,model:observation.model,requestId:'observation:'+tick.id},()=>{this.guard(row);if(JSON.parse(this.row(row.owner,row.id).body).revision!==revision)throw new ApiError('观察安排已修改',409);},{observation:observation.origin});
        this.store.db.prepare("UPDATE research_observation_ticks SET state='started',run_id=? WHERE id=? AND state='checking'").run(run.id,tick.id);
        this.store.db.prepare('INSERT OR IGNORE INTO research_observation_attempts VALUES(?,?,?,?)').run(tick.id,'initial',run.id,stamp());
      }catch(error){skip(error instanceof ApiError?error.message:'观察触发失败，未自动补发');}
    }
    for(const pending of this.store.db.prepare("SELECT t.*,o.owner FROM research_observation_ticks t JOIN research_observations o ON o.id=t.observation_id WHERE t.state='retrying' AND COALESCE(retry_started,0)<?").all(Date.now()-45000) as any[]){const receipt=this.store.db.prepare('SELECT result FROM research_write_receipts WHERE owner=? AND request_id=?').get(pending.owner,`obs-retry:${pending.id}:${pending.reason}`) as any;if(receipt){const runId=JSON.parse(receipt.result).id;this.store.db.prepare('INSERT OR IGNORE INTO research_observation_attempts VALUES(?,?,?,?)').run(pending.id,pending.reason,runId,stamp());this.store.db.prepare("UPDATE research_observation_ticks SET state='started',run_id=?,reason=NULL WHERE id=?").run(runId,pending.id);}else this.store.db.prepare("UPDATE research_observation_ticks SET state='failed',reason='上次重试未完成提交，未重复发起，可手动重试' WHERE id=?").run(pending.id);}
    const ticks=this.store.db.prepare("SELECT t.*,o.owner FROM research_observation_ticks t JOIN research_observations o ON o.id=t.observation_id LEFT JOIN research_notification_delivery d ON d.tick_id=t.id WHERE t.state='started' OR t.state='completed' AND (d.tick_id IS NULL OR d.state!='delivered' AND d.attempts<3)").all() as any[];
    for(const tick of ticks){if(this.closed)break;try{const run=this.research.get(tick.owner,tick.run_id);if(['failed','canceled'].includes(run.status)){this.store.db.prepare('UPDATE research_observation_ticks SET state=?,reason=? WHERE id=?').run(run.status,run.error,tick.id);continue;}if(run.status!=='completed')continue;
      this.store.db.prepare("UPDATE research_observation_ticks SET state='completed' WHERE id=?").run(tick.id);this.store.db.prepare("INSERT OR IGNORE INTO research_notification_delivery VALUES(?,'pending',0,NULL)").run(tick.id);
      const delivery=this.store.db.prepare('SELECT * FROM research_notification_delivery WHERE tick_id=?').get(tick.id) as any;if(delivery.state==='delivered'||delivery.attempts>=3)continue;
      this.store.db.exec('BEGIN IMMEDIATE');try{this.auth.actor(tick.owner);this.auth.binding(tick.owner);this.store.db.prepare('INSERT OR IGNORE INTO research_notifications VALUES(?,?,?,?,0,?)').run(randomUUID(),tick.owner,tick.id,JSON.stringify({researchId:run.id,title:run.strategyName,summary:run.delivery!.summary,artifacts:run.delivery!.artifacts}),stamp());this.store.db.prepare("UPDATE research_notification_delivery SET state='delivered',attempts=attempts+1,error=NULL WHERE tick_id=?").run(tick.id);this.store.db.exec('COMMIT');}catch(error){this.store.db.exec('ROLLBACK');this.store.db.prepare("UPDATE research_notification_delivery SET state='failed',attempts=attempts+1,error='账号授权失效或站内投递失败' WHERE tick_id=?").run(tick.id);}
    }catch{/* Disabled/deleted accounts never receive a notification. */}}
  }
  async close(){this.closed=true;if(this.timer)clearInterval(this.timer);await this.pumping;}
}
