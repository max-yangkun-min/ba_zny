import {readdir,readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import type {StrategyFile} from '../../shared/research.js';
import type {StrategyService} from './service.js';

const root=fileURLToPath(new URL('../../builtin/strategies/',import.meta.url));
async function files(directory:string,prefix=''):Promise<StrategyFile[]>{
  const result:StrategyFile[]=[];
  for(const entry of await readdir(directory,{withFileTypes:true})){
    if(entry.name==='__pycache__'||entry.name==='.venv'||entry.name.endsWith('.pyc'))continue;
    if(entry.isSymbolicLink())throw new Error('Builtin packages cannot contain symlinks');
    const path=prefix+entry.name;
    if(entry.isDirectory())result.push(...await files(join(directory,entry.name),path+'/'));
    else if(entry.isFile())result.push({path,content:await readFile(join(directory,entry.name),'utf8')});
  }
  return result;
}
export async function installBuiltinStrategies(service:StrategyService){
  const shared=await files(join(root,'_common'));
  for(const slug of ['gap-up','trend-pullback','event-study']){
    const pack=await files(join(root,slug));
    await service.installBuiltin(slug,pack.some(f=>f.path==='python/compute.py')?[...pack,...shared]:pack);
  }
}
