import {compareEvidence} from './comparison.js';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {ApiError,type Store} from '../store.js';
import type {StrategyFile,StrategyManifest,StrategySnapshot} from '../../shared/research.js';
import {stable} from '../market/contracts.js';
import {validateSchema} from './schema.js';
const hash=(v:string)=>createHash('sha256').update(v).digest('hex');
const stamp=()=>new Date().toISOString();
class SavedReceipt extends Error {constructor(readonly result:{id:string;revision?:string}){super('saved receipt');}}
export async function checkFiles(value:unknown):Promise<{files:StrategyFile[];manifest:StrategyManifest;hash:string}>{
  if(!Array.isArray(value)||!value.length||value.length>80)throw new ApiError('策略包须包含1至80个文本文件',422);
  const seen=new Set<string>();let size=0;
  const files=value.map(f=>{
    if(!f||typeof f.path!=='string'||!f.path||f.path.length>180||f.path.includes('\\')||f.path.includes('\0')||f.path.startsWith('/')||/^[a-zA-Z]:/.test(f.path)||f.path.split('/').some((v:string)=>!v||v==='.'||v==='..')||seen.has(f.path)||typeof f.content!=='string')throw new ApiError('策略文件路径、重复文件或内容无效',422);
    seen.add(f.path);size+=Buffer.byteLength(f.content);if(size>2*1024*1024)throw new ApiError('策略包超过2 MiB',413);
    return {path:f.path,content:f.content};
  }).sort((a,b)=>a.path.localeCompare(b.path));
  if(!files.some(f=>f.path==='SKILL.md'&&f.content.trim()))throw new ApiError('策略包需要非空 SKILL.md',422);
  let manifest:StrategyManifest;
  try{manifest=JSON.parse(files.find(f=>f.path==='strategy.json')!.content);}catch{throw new ApiError('策略包需要有效的 strategy.json',422);}
  if(!manifest||manifest.format!==1||typeof manifest.name!=='string'||!manifest.name.trim()||manifest.name.length>80||typeof manifest.description!=='string'||!manifest.description.trim()||!['conditions','dataRequirements','flow','deliveries'].every(k=>Array.isArray((manifest as any)[k])))throw new ApiError('策略说明、流程、数据需求或交付声明不完整',422);
  for(const key of ['conditions','dataRequirements','flow'] as const)if(manifest[key].some(v=>typeof v!=='string'||v.length>4000))throw new ApiError('策略说明列表格式无效',422);
  if(!manifest.deliveries.length||manifest.deliveries.some(v=>!['table','chart','markdown','file'].includes(v)))throw new ApiError('请选择支持的交付形式',422);
  if(manifest.recommendedTime&&!/^([01]\d|2[0-3]):[0-5]\d$/.test(manifest.recommendedTime))throw new ApiError('推荐时点须为北京时间 HH:MM',422);
  await validateSchema(manifest.inputSchema,undefined,true);
  return {files,manifest,hash:hash(stable(files))};
}

export class StrategyService {
  constructor(private store:Store,private directory:string){
    store.db.exec(`CREATE TABLE IF NOT EXISTS research_strategies(id TEXT PRIMARY KEY,owner TEXT REFERENCES users(id) ON DELETE CASCADE,source TEXT NOT NULL,created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS research_strategy_packages(id TEXT PRIMARY KEY,strategy_id TEXT NOT NULL REFERENCES research_strategies(id) ON DELETE CASCADE,owner TEXT REFERENCES users(id) ON DELETE CASCADE,revision TEXT NOT NULL,version INTEGER,hash TEXT NOT NULL,index_body TEXT NOT NULL,paths TEXT NOT NULL,created TEXT NOT NULL,UNIQUE(strategy_id,version));
      CREATE INDEX IF NOT EXISTS research_strategy_owner ON research_strategy_packages(owner,created);
      CREATE TABLE IF NOT EXISTS research_strategy_revisions(package_id TEXT NOT NULL REFERENCES research_strategy_packages(id) ON DELETE CASCADE,revision TEXT NOT NULL,hash TEXT NOT NULL,index_body TEXT NOT NULL,paths TEXT NOT NULL,created TEXT NOT NULL,PRIMARY KEY(package_id,revision));
      CREATE TABLE IF NOT EXISTS research_strategy_receipts(owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,request_id TEXT NOT NULL,digest TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(owner,request_id));`);
  }
  private actor(owner:string){const u=this.store.user(owner);if(!u||u.disabled)throw new ApiError('账号不可用',401);}
  private row(owner:string,id:string){this.actor(owner);const row=this.store.db.prepare('SELECT p.*,s.source FROM research_strategy_packages p JOIN research_strategies s ON s.id=p.strategy_id WHERE p.id=? AND (p.owner=? OR p.owner IS NULL)').get(id,owner) as any;if(!row)throw new ApiError('策略包不存在',404);return row;}
  private folder(owner:string|null,id:string,revision:string){return join(this.directory,'research','strategies',owner||'builtin',id,revision);}
  list(owner:string){this.actor(owner);return this.store.db.prepare('SELECT p.id,p.strategy_id strategyId,p.revision,p.version,p.hash,p.index_body,p.created,s.source FROM research_strategy_packages p JOIN research_strategies s ON s.id=p.strategy_id WHERE p.owner=? OR p.owner IS NULL ORDER BY p.created DESC,p.version DESC').all(owner).map((r:any)=>({id:r.id,strategyId:r.strategyId,revision:r.revision,version:r.version,hash:r.hash,created:r.created,source:r.source,manifest:JSON.parse(r.index_body)}));}
  async get(owner:string,id:string,revision?:string):Promise<StrategySnapshot>{let r=this.row(owner,id);if(revision&&r.revision!==revision){const old=this.store.db.prepare('SELECT * FROM research_strategy_revisions WHERE package_id=? AND revision=?').get(id,revision) as any;if(!old)throw new ApiError('策略修订不存在',404);r={...r,...old};}const paths:string[]=JSON.parse(r.paths);const files=await Promise.all(paths.map(async path=>({path,content:await readFile(join(this.folder(r.owner,r.id,r.revision),path),'utf8')})));this.actor(owner);if(hash(stable(files))!==r.hash)throw new ApiError('策略包文件与版本 hash 不符',409);return {id:r.id,strategyId:r.strategy_id,revision:r.revision,version:r.version,hash:r.hash,created:r.created,source:r.source,manifest:JSON.parse(r.index_body),files};}
  revisions(owner:string,id:string){this.row(owner,id);return this.store.db.prepare('SELECT revision,hash,created FROM research_strategy_revisions WHERE package_id=? ORDER BY created DESC').all(id);}
  async compare(owner:string,leftId:string,rightId:string){
    const [left,right]=await Promise.all([this.get(owner,leftId),this.get(owner,rightId)]);
    const paths=[...new Set([...left.files,...right.files].map(f=>f.path))].sort();
    return {evidence:compareEvidence(this.store,owner,left,right),left:{id:left.id,hash:left.hash,manifest:left.manifest},right:{id:right.id,hash:right.hash,manifest:right.manifest},changes:paths.flatMap(path=>{
      const before=left.files.find(f=>f.path===path)?.content,after=right.files.find(f=>f.path===path)?.content;
      return before===after?[]:[{path,kind:before===undefined?'added':after===undefined?'removed':'modified',before:before??null,after:after??null}];
    })};
  }
  async save(owner:string,input:{files:unknown;id?:string;expectedRevision?:string;strategyId?:string;requestId?:string;operation?:string},guard:()=>void=()=>this.actor(owner)):Promise<StrategySnapshot>{
    this.actor(owner);guard();const checked=await checkFiles(input.files);guard();
    if(input.requestId&&!/^[a-zA-Z0-9_.:-]{8,160}$/.test(input.requestId))throw new ApiError('请求标识无效',422);
    const digest=hash(stable({operation:input.operation||'save',id:input.id||null,strategyId:input.strategyId||null,expectedRevision:input.expectedRevision||null,hash:checked.hash}));
    if(input.requestId){const receipt=this.store.db.prepare('SELECT * FROM research_strategy_receipts WHERE owner=? AND request_id=?').get(owner,input.requestId) as any;if(receipt){if(receipt.digest!==digest)throw new ApiError('保存请求标识已用于其他内容',409);const result=JSON.parse(receipt.result);return this.get(owner,result.id,result.revision);}}
    const previous=input.id?this.row(owner,input.id):null;
    if(previous&&(previous.owner!==owner||previous.version!==null))throw new ApiError('已发布版本不可编辑，请创建私有副本',409);
    if(previous&&previous.revision!==input.expectedRevision)throw new ApiError('草稿已被其他操作修改，请加载最新修订',409);
    if(input.strategyId){const s=this.store.db.prepare('SELECT 1 FROM research_strategies WHERE id=? AND owner=?').get(input.strategyId,owner);if(!s)throw new ApiError('策略不存在',404);}
    const id=previous?.id||randomUUID(),revision=randomUUID(),strategyId=previous?.strategy_id||input.strategyId||randomUUID(),folder=this.folder(owner,id,revision),created=stamp();
    await mkdir(folder,{recursive:true,mode:0o700});
    try{
      for(const file of checked.files){await mkdir(join(folder,...file.path.split('/').slice(0,-1)),{recursive:true,mode:0o700});await writeFile(join(folder,file.path),file.content,{mode:0o600,flag:'wx'});}
      this.actor(owner);guard();this.store.db.exec('BEGIN IMMEDIATE');
      try{
        if(input.requestId){const receipt=this.store.db.prepare('SELECT * FROM research_strategy_receipts WHERE owner=? AND request_id=?').get(owner,input.requestId) as any;if(receipt){if(receipt.digest!==digest)throw new ApiError('保存请求冲突',409);throw new SavedReceipt(JSON.parse(receipt.result));}}
        if(previous){const current=this.row(owner,id);if(current.revision!==input.expectedRevision)throw new ApiError('草稿修订冲突，请加载最新版本',409);this.store.db.prepare('UPDATE research_strategy_packages SET revision=?,hash=?,index_body=?,paths=?,created=? WHERE id=? AND owner=? AND version IS NULL').run(revision,checked.hash,JSON.stringify(checked.manifest),JSON.stringify(checked.files.map(f=>f.path)),created,id,owner);}
        else{this.store.db.prepare('INSERT OR IGNORE INTO research_strategies VALUES(?,?,?,?)').run(strategyId,owner,'private',created);this.store.db.prepare('INSERT INTO research_strategy_packages VALUES(?,?,?,?,NULL,?,?,?,?)').run(id,strategyId,owner,revision,checked.hash,JSON.stringify(checked.manifest),JSON.stringify(checked.files.map(f=>f.path)),created);}
        this.store.db.prepare('INSERT INTO research_strategy_revisions VALUES(?,?,?,?,?,?)').run(id,revision,checked.hash,JSON.stringify(checked.manifest),JSON.stringify(checked.files.map(f=>f.path)),created);
        if(input.requestId)this.store.db.prepare('INSERT INTO research_strategy_receipts VALUES(?,?,?,?)').run(owner,input.requestId,digest,JSON.stringify({id,revision}));
        this.store.db.exec('COMMIT');
      }catch(error){this.store.db.exec('ROLLBACK');throw error;}
    }catch(error){await rm(folder,{recursive:true,force:true});if(error instanceof SavedReceipt)return this.get(owner,error.result.id,error.result.revision);throw error;}
    return this.get(owner,id);
  }
  async copy(owner:string,id:string,requestId:string,guard:()=>void=()=>this.actor(owner)){const original=await this.get(owner,id);return this.save(owner,{files:original.files,requestId,operation:'copy:'+id},guard);}
  async editVersion(owner:string,id:string,requestId:string,guard:()=>void=()=>this.actor(owner)){
    const original=await this.get(owner,id),row=this.row(owner,id);
    if(original.version===null)return original;
    if(row.owner!==owner)return this.copy(owner,id,requestId,guard);
    return this.save(owner,{files:original.files,strategyId:original.strategyId,requestId,operation:'edit-version:'+id},guard);
  }
  /** Install content-addressed builtins, never changing an existing publication. */
  async installBuiltin(slug:string,files:StrategyFile[]){
    if(!/^[a-z][a-z0-9-]{0,60}$/.test(slug))throw new Error('Invalid builtin strategy name');
    const checked=await checkFiles(files),strategyId='builtin-'+slug,id=strategyId+'-'+checked.hash;
    if(this.store.db.prepare('SELECT 1 FROM research_strategy_packages WHERE id=? AND owner IS NULL AND hash=?').get(id,checked.hash))return id;
    const revision=checked.hash,folder=this.folder(null,id,revision);await mkdir(folder,{recursive:true,mode:0o700});
    for(const file of checked.files){await mkdir(join(folder,...file.path.split('/').slice(0,-1)),{recursive:true,mode:0o700});await writeFile(join(folder,file.path),file.content,{mode:0o600});}
    this.store.db.exec('BEGIN IMMEDIATE');try{
      const version=(this.store.db.prepare('SELECT COALESCE(MAX(version),0)+1 n FROM research_strategy_packages WHERE strategy_id=?').get(strategyId) as any).n;
      this.store.db.prepare('INSERT OR IGNORE INTO research_strategies VALUES(?,NULL,?,?)').run(strategyId,'builtin',stamp());
      this.store.db.prepare('INSERT OR IGNORE INTO research_strategy_packages VALUES(?,?,NULL,?,?,?,?,?,?)').run(id,strategyId,revision,version,checked.hash,JSON.stringify(checked.manifest),JSON.stringify(checked.files.map(f=>f.path)),stamp());
      this.store.db.prepare('INSERT OR IGNORE INTO research_strategy_revisions VALUES(?,?,?,?,?,?)').run(id,revision,checked.hash,JSON.stringify(checked.manifest),JSON.stringify(checked.files.map(f=>f.path)),stamp());
      this.store.db.exec('COMMIT');return id;
    }catch(error){this.store.db.exec('ROLLBACK');throw error;}
  }
  async publish(owner:string,id:string,revision:string,requestId:string,guard:()=>void=()=>this.actor(owner)){
    this.actor(owner);guard();if(typeof requestId!=='string'||!/^[a-zA-Z0-9_.:-]{8,160}$/.test(requestId))throw new ApiError('发布需要请求标识',422);
    const digest=hash(stable({id,revision}));const old=this.store.db.prepare('SELECT * FROM research_strategy_receipts WHERE owner=? AND request_id=?').get(owner,requestId) as any;
    if(old){if(old.digest!==digest)throw new ApiError('发布请求标识已用于其他内容',409);return this.get(owner,JSON.parse(old.result).id);}
    const draft=await this.get(owner,id);if(draft.version!==null||draft.revision!==revision||draft.source==='builtin')throw new ApiError('请发布当前用户最新草稿',409);
    await checkFiles(draft.files);this.actor(owner);guard();const versionId=randomUUID(),folder=this.folder(owner,versionId,revision);
    await mkdir(folder,{recursive:true,mode:0o700});
    try{
      for(const file of draft.files){await mkdir(join(folder,...file.path.split('/').slice(0,-1)),{recursive:true,mode:0o700});await writeFile(join(folder,file.path),file.content,{mode:0o400,flag:'wx'});}
      this.actor(owner);guard();this.store.db.exec('BEGIN IMMEDIATE');
      try{
        const receipt=this.store.db.prepare('SELECT * FROM research_strategy_receipts WHERE owner=? AND request_id=?').get(owner,requestId) as any;
        if(receipt){if(receipt.digest!==digest)throw new ApiError('发布请求冲突',409);throw new SavedReceipt(JSON.parse(receipt.result));}
        if(this.row(owner,id).revision!==revision)throw new ApiError('发布期间草稿已修改，请重新确认',409);
        const number=(this.store.db.prepare('SELECT COALESCE(MAX(version),0)+1 n FROM research_strategy_packages WHERE strategy_id=?').get(draft.strategyId) as any).n;
        this.store.db.prepare('INSERT INTO research_strategy_packages VALUES(?,?,?,?,?,?,?,?,?)').run(versionId,draft.strategyId,owner,revision,number,draft.hash,JSON.stringify(draft.manifest),JSON.stringify(draft.files.map(f=>f.path)),stamp());
        this.store.db.prepare('INSERT INTO research_strategy_receipts VALUES(?,?,?,?)').run(owner,requestId,digest,JSON.stringify({id:versionId}));this.store.db.exec('COMMIT');
      }catch(error){this.store.db.exec('ROLLBACK');throw error;}
    }catch(error){await rm(folder,{recursive:true,force:true});if(error instanceof SavedReceipt)return this.get(owner,error.result.id,error.result.revision);throw error;}
    return this.get(owner,versionId);
  }
}
