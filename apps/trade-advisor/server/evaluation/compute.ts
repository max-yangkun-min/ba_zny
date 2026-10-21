import {Worker} from 'node:worker_threads';
import {resolve} from 'node:path';
import {existsSync} from 'node:fs';
import {ApiError} from '../store.js';
/** CPU-bound coverage and ledger work never run on the HTTP event loop. */
export async function evaluationCompute<T>(kind:'coverage'|'ledger',input:unknown,signal?:AbortSignal):Promise<T>{
  const module=resolve('dist/server/evaluation-worker.mjs');if(!existsSync(module))throw new ApiError('回测计算模块尚未构建，请执行应用构建后重试',503);
  const worker=new Worker(module,{workerData:{kind,input},resourceLimits:{maxOldGenerationSizeMb:512}});
  try{return await new Promise<T>((resolve,reject)=>{const abort=()=>reject(new ApiError('评估计算已取消',409)),timer=setTimeout(()=>reject(new ApiError('评估计算超时，请缩小历史范围',504)),60000);
    signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
    const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);};
    worker.once('message',r=>{cleanup();r.ok?resolve(r.result):reject(new ApiError(r.error,422));});worker.once('error',()=>{cleanup();reject(new ApiError('评估计算进程失败或资源不足',503));});worker.once('exit',()=>{cleanup();reject(new ApiError('评估计算未返回结果',503));});
  });}finally{await worker.terminate();}
}
