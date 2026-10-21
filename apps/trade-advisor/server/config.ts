import {existsSync,readFileSync} from 'node:fs';
import {resolve} from 'node:path';
export type Config = {publicUrl:string;baUrl:string;adminUserIds:string[];dataDir:string};
export const defaultConfig:Config = {publicUrl:'http://127.0.0.1:21030',baUrl:'https://agent.preview.bladeai.com.cn',adminUserIds:[],dataDir:resolve('data')};
export function loadConfig():Config {
  const filename=process.argv.find(a=>a.startsWith('--config='))?.slice(9)||'config.local.json';
  const value=existsSync(filename)?JSON.parse(readFileSync(filename,'utf8')):{};
  const config={...defaultConfig,...value};
  for(const key of ['publicUrl','baUrl'] as const){
    const url=new URL(config[key]);
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw new Error(`${key} must be a server origin`);
    config[key]=url.origin;
  }
  if(!Array.isArray(config.adminUserIds)||config.adminUserIds.some((id:unknown)=>typeof id!=='string'||!id.trim()))throw new Error('adminUserIds must contain user IDs');
  if(typeof config.dataDir!=='string'||!config.dataDir.trim())throw new Error('dataDir is required');
  return {...config,dataDir:resolve(config.dataDir)};
}
