import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readFile,writeFile,stat} from 'node:fs/promises';
import {basename,dirname,join,posix} from 'node:path';
import type {BladeClient} from '@blade-hq/agent-client';
import {ApiError,type Store} from '../store.js';
import type {ResearchActor} from '../research/service.js';
import type {ArtifactBlock} from '../../shared/research.js';
export type FileBlock=Extract<ArtifactBlock,{type:'file'}>;
const MAX_BYTES=20*1024*1024;
const hash=(bytes:Uint8Array|string)=>createHash('sha256').update(bytes).digest('hex');

/** Immutable private copies; callers never select another BA identity or session. */
export class ArtifactFiles{
  private root:string;
  constructor(private store:Store){
    this.root=join(dirname(store.secretFile),'artifact-files');
    store.db.exec(`CREATE TABLE IF NOT EXISTS research_files(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,research_id TEXT NOT NULL,session_id TEXT NOT NULL,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS research_file_captures(owner TEXT NOT NULL,research_id TEXT NOT NULL,request_id TEXT NOT NULL,path TEXT NOT NULL,file_id TEXT NOT NULL REFERENCES research_files(id),PRIMARY KEY(owner,research_id,request_id));`);
  }
  metadata(owner:string,researchId:string,id:string):FileBlock{
    const r=this.store.db.prepare('SELECT body FROM research_files WHERE id=? AND owner=? AND research_id=?').get(id,owner,researchId) as any;
    if(!r)throw new ApiError('文件不存在',404);return JSON.parse(r.body);
  }
  private path(owner:string,researchId:string,sha256:string){return join(this.root,hash(owner),hash(researchId),sha256);}
  async capture(actor:ResearchActor,path:string,requestId:string,client:Pick<BladeClient,'responseFromInit'>,signal:AbortSignal):Promise<FileBlock>{
    actor.assertActive();
    if(typeof path!=='string'||!path||path.length>1000||/[\x00-\x1f\\]/.test(path)||path.split('/').some(p=>p==='..')||posix.basename(path)==='.'||path.endsWith('/')||!/^[-a-zA-Z0-9_.:]{8,160}$/.test(requestId))throw new ApiError('请提供当前研究沙盒中的明确文件路径与请求标识',422);
    const receipt=()=>this.store.db.prepare('SELECT path,file_id FROM research_file_captures WHERE owner=? AND research_id=? AND request_id=?').get(actor.owner,actor.researchId,requestId) as any;
    const replay=(r:any)=>{if(r.path!==path)throw new ApiError('请求标识已用于其他文件',409);return this.metadata(actor.owner,actor.researchId,r.file_id);};
    const old=receipt();if(old)return replay(old);
    let bytes:Buffer;
    try{
      const response=await client.responseFromInit(`/api/sessions/${encodeURIComponent(actor.sessionId)}/files/${encodeURIComponent(path)}`,{method:'GET',signal:AbortSignal.any([signal,AbortSignal.timeout(30000)])});
      if(!response.ok||!response.body)throw new ApiError('当前研究文件读取失败',422);
      const reader=response.body.getReader(),chunks:Uint8Array[]=[];let size=0;
      try{while(true){const next=await reader.read();if(next.done)break;size+=next.value.byteLength;if(size>MAX_BYTES)throw new ApiError('文件超过20 MiB，请拆分产物',413);chunks.push(next.value);}}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
      bytes=Buffer.concat(chunks);
    }catch(e){if(e instanceof ApiError)throw e;throw new ApiError(signal.aborted?'文件保存已取消':'当前研究文件读取失败或超时',422);}
    actor.assertActive();if(signal.aborted)throw new ApiError('文件保存已取消',409);
    const sha256=hash(bytes),file:FileBlock={type:'file',fileId:randomUUID(),name:basename(path).slice(0,200),size:bytes.length,sha256,mime:'application/octet-stream'};
    const target=this.path(actor.owner,actor.researchId,sha256);await mkdir(dirname(target),{recursive:true,mode:0o700});
    try{await writeFile(target,bytes,{flag:'wx',mode:0o600});}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
    actor.assertActive();if(signal.aborted)throw new ApiError('文件保存已取消',409);
    this.store.db.exec('BEGIN IMMEDIATE');try{
      const concurrent=receipt();if(concurrent){const result=replay(concurrent);this.store.db.exec('COMMIT');return result;}
      this.store.db.prepare('INSERT INTO research_files VALUES(?,?,?,?,?)').run(file.fileId,actor.owner,actor.researchId,actor.sessionId,JSON.stringify(file));
      this.store.db.prepare('INSERT INTO research_file_captures VALUES(?,?,?,?,?)').run(actor.owner,actor.researchId,requestId,path,file.fileId);
      this.store.db.exec('COMMIT');return file;
    }catch(e){this.store.db.exec('ROLLBACK');throw e;}
  }
  async read(owner:string,researchId:string,id:string){
    const file=this.metadata(owner,researchId,id),path=this.path(owner,researchId,file.sha256);
    if((await stat(path)).size!==file.size||file.size>MAX_BYTES)throw new ApiError('产物文件完整性检查失败',409);
    const bytes=await readFile(path);if(hash(bytes)!==file.sha256)throw new ApiError('产物文件完整性检查失败',409);
    return {file,bytes};
  }
}
