import {createHash} from 'node:crypto';
import {ApiError,type Store} from '../store.js';
import type {V2Store} from '../v2-store.js';
import type {StrategyService} from './service.js';

/** Explicit, one-way draft conversion. Original records and validation remain untouched. */
export class LegacyStrategyImport {
  constructor(private store:Store,private legacy:V2Store,private strategies:StrategyService){
    store.db.exec(`CREATE TABLE IF NOT EXISTS research_strategy_imports(owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,version_id TEXT NOT NULL,draft_id TEXT NOT NULL REFERENCES research_strategy_packages(id) ON DELETE CASCADE,original_hash TEXT NOT NULL,created TEXT NOT NULL,PRIMARY KEY(owner,version_id));`);
    store.db.exec(`CREATE TABLE IF NOT EXISTS research_strategy_import_requests(owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,request_id TEXT NOT NULL,version_id TEXT NOT NULL,PRIMARY KEY(owner,request_id));`);
  }
  async import(owner:string,versionId:string,requestId:string,guard:()=>void){
    guard();const original=this.legacy.version(owner,versionId);
    if(!/^[a-zA-Z0-9_.:-]{8,160}$/.test(requestId))throw new ApiError('导入需要有效请求标识',422);
    this.store.db.prepare('INSERT OR IGNORE INTO research_strategy_import_requests VALUES(?,?,?)').run(owner,requestId,versionId);
    const receipt=this.store.db.prepare('SELECT version_id FROM research_strategy_import_requests WHERE owner=? AND request_id=?').get(owner,requestId) as {version_id:string};
    if(receipt.version_id!==versionId)throw new ApiError('请求标识已用于其他旧版本',409);
    const existing=this.store.db.prepare('SELECT draft_id FROM research_strategy_imports WHERE owner=? AND version_id=?').get(owner,versionId) as {draft_id:string}|undefined;
    if(existing)return this.strategies.get(owner,existing.draft_id);
    const p=original.package,manifest={format:1,name:p.name,description:p.description,conditions:[p.conditions],dataRequirements:p.requirements,flow:['核对迁移资料与方法','改造实际输入、计算和交付','用真实资料试跑后确认发布'],inputSchema:{type:'object',properties:{scope:{type:'object',title:'研究行业','x-market-classification':'tdx',properties:{mode:{type:'string',enum:['all','industry'],default:'industry'},industries:{type:'array',items:{type:'string'},default:[]}},required:['mode','industries'],additionalProperties:false}},additionalProperties:false},deliveries:['table','markdown'],recommendedTime:p.time};
    const migrated=p.files.filter(f=>f.path!=='strategy.json').map(f=>f.path==='SKILL.md'?{...f,content:f.content+'\n\n## 旧版本迁移资料\n\n'+p.principles+'\n\n条件：'+p.conditions+'\n\n本草稿来自旧版，仅保留原始研究资料与脚本。旧验证状态不代表新版已验证；须在创作态核对输入、Skill MCP 和产物交付后再发布。\n'}:f);
    const draft=await this.strategies.save(owner,{files:[...migrated,{path:'strategy.json',content:JSON.stringify(manifest,null,2)}],requestId:'legacy-import:'+createHash('sha256').update(versionId).digest('hex'),operation:'import-legacy:'+versionId},guard);guard();
    this.store.db.exec('BEGIN IMMEDIATE');try{
      this.store.db.prepare("UPDATE research_strategies SET source='legacy' WHERE id=? AND owner=?").run(draft.strategyId,owner);
      this.store.db.prepare('INSERT OR IGNORE INTO research_strategy_imports VALUES(?,?,?,?,?)').run(owner,versionId,draft.id,original.hash,new Date().toISOString());
      this.store.db.exec('COMMIT');
    }catch(error){this.store.db.exec('ROLLBACK');throw error;}
    const saved=this.store.db.prepare('SELECT draft_id FROM research_strategy_imports WHERE owner=? AND version_id=?').get(owner,versionId) as {draft_id:string};
    return this.strategies.get(owner,saved.draft_id);
  }
}
