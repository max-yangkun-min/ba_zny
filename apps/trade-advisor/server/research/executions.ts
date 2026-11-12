import {createHash,randomBytes,randomUUID} from 'node:crypto';
import type {SendOptions,MessageContent,DeliveryReceipt} from '@blade-hq/agent-client';
import {ApiError,type Store} from '../store.js';
import type {V2Store} from '../v2-store.js';
import type {Research} from '../../shared/research.js';
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
export type ExecutionInput={requestId:string;content:MessageContent;options:SendOptions};
export type Execution={researchId:string;owner:string;epoch:string;authorization:string;providerId:string;secret:string;marketSecret:string;phase:'queued'|'creating'|'connected'|'dispatching'|'running'|'ended';prepared:ExecutionInput|null;receipt:DeliveryReceipt|null;reuseSessionId?:string;previousProviderId?:string;baselineTurnIds?:string[];baselineSequence?:number;created:string;timeout:number;lease:string|null;leaseUntil:number;stop:Record<string,unknown>|null};
/** Private journal. Secrets are encrypted; public readers receive only selected fields. */
export class Executions {
  constructor(private store:Store,private auth:V2Store){store.db.exec(`CREATE TABLE IF NOT EXISTS research_executions(research_id TEXT PRIMARY KEY REFERENCES research_runs(id) ON DELETE CASCADE,owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,market_hash TEXT NOT NULL UNIQUE,body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS research_execution_events(research_id TEXT NOT NULL REFERENCES research_runs(id) ON DELETE CASCADE,sequence INTEGER NOT NULL,event_key TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(research_id,sequence),UNIQUE(research_id,event_key));`);}
  create(owner:string,r:Research){const secret=randomBytes(32).toString('base64url'),marketSecret=randomBytes(32).toString('base64url');
    // Preserve all UUID bytes inside BA's 32-character MCP source ID limit.
    // This is persisted once; recovery must reuse the original source identity.
    const providerId='ta_'+Buffer.from(r.id.replaceAll('-',''),'hex').toString('base64url');
    const value:Execution={researchId:r.id,owner,epoch:this.auth.epoch(owner),authorization:this.auth.authorizationEpoch(owner),providerId,secret:this.auth.encrypt(secret),marketSecret:this.auth.encrypt(marketSecret),phase:'queued',prepared:null,receipt:null,created:new Date().toISOString(),timeout:this.auth.global().timeout,lease:null,leaseUntil:0,stop:null};this.store.db.prepare('INSERT INTO research_executions VALUES(?,?,?,?)').run(r.id,owner,hash(marketSecret),JSON.stringify(value));return value;}
  get(id:string):Execution{const row=this.store.db.prepare('SELECT body FROM research_executions WHERE research_id=?').get(id) as any;if(!row)throw new ApiError('执行记录不存在',404);return JSON.parse(row.body);}
  save(e:Execution){this.store.db.prepare('UPDATE research_executions SET body=? WHERE research_id=? AND owner=?').run(JSON.stringify(e),e.researchId,e.owner);}
  pending():Execution[]{return this.store.db.prepare("SELECT e.body FROM research_executions e JOIN research_runs r ON r.id=e.research_id WHERE json_extract(r.body,'$.status') IN ('queued','running') ORDER BY r.rowid").all().map((r:any)=>JSON.parse(r.body));}
  guard(e:Execution){this.auth.actor(e.owner);if(this.auth.epoch(e.owner)!==e.epoch||this.auth.authorizationEpoch(e.owner)!==e.authorization)throw new ApiError('账号授权已变化，本次执行已停止',401);}
  marketIdentity(secret:string){const row=this.store.db.prepare('SELECT body FROM research_executions WHERE market_hash=?').get(hash(secret)) as any;if(!row)throw new ApiError('市场工具授权无效',401);const e:Execution=JSON.parse(row.body);this.guard(e);const r=this.store.db.prepare('SELECT body FROM research_runs WHERE id=? AND owner=?').get(e.researchId,e.owner) as any;if(!r||JSON.parse(r.body).status!=='running'||e.phase==='ended')throw new ApiError('市场工具授权已结束',401);return {...this.auth.actor(e.owner),role:'user' as const};}
  claim(id:string,worker:string,at=Date.now()){
    this.store.db.exec('BEGIN IMMEDIATE');try{const e=this.get(id);if(e.lease&&e.lease!==worker&&e.leaseUntil>at){this.store.db.exec('COMMIT');return null;}e.lease=worker;e.leaseUntil=at+45000;this.save(e);this.store.db.exec('COMMIT');return e;}catch(e){this.store.db.exec('ROLLBACK');throw e;}
  }
  patch(id:string,worker:string,value:Partial<Execution>){const e=this.get(id);if(e.lease!==worker)throw new ApiError('执行已由其他进程接管',409);Object.assign(e,value);this.save(e);return e;}
  event(id:string,key:string,kind:string,text:string,data:Record<string,unknown>={}){
    const sequence=(this.store.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 n FROM research_execution_events WHERE research_id=?').get(id) as any).n;
    this.store.db.prepare('INSERT OR IGNORE INTO research_execution_events VALUES(?,?,?,?)').run(id,sequence,key,JSON.stringify({sequence,kind,text,data,created:new Date().toISOString()}));
  }
  events(id:string,after=0){if(!Number.isSafeInteger(after)||after<0)throw new ApiError('事件序号无效',422);return this.store.db.prepare('SELECT body FROM research_execution_events WHERE research_id=? AND sequence>? ORDER BY sequence LIMIT 200').all(id,after).map((r:any)=>JSON.parse(r.body));}
  recent(id:string){return this.store.db.prepare(`SELECT body FROM research_execution_events WHERE research_id=? AND (sequence IN (SELECT sequence FROM research_execution_events WHERE research_id=? ORDER BY sequence DESC LIMIT 8) OR sequence=(SELECT MAX(sequence) FROM research_execution_events WHERE research_id=? AND json_extract(body,'$.data.intent') IS NOT NULL)) ORDER BY sequence DESC`).all(id,id,id).map((r:any)=>JSON.parse(r.body)).reverse();}
  workerId(){return randomUUID();}
}
