import {Worker} from 'node:worker_threads';
import {ApiError} from '../store.js';
import {createRequire} from 'node:module';
const resolve=createRequire(import.meta.url).resolve;
const ajv=resolve('ajv');
// Run author-provided JSON Schema patterns and compilation outside the HTTP loop.
const program=`const {workerData,parentPort}=require('node:worker_threads');
try { const Ajv=require(workerData.ajv); const validator=new Ajv({strict:false,allErrors:false,useDefaults:true,validateFormats:false});
if(!validator.validateSchema(workerData.schema))throw new Error(validator.errorsText());
const validate=validator.compile(workerData.schema); if(validate.$async)throw new Error('Asynchronous schemas are not supported');
if(workerData.checkOnly)parentPort.postMessage({ok:true});
else {const ok=validate(workerData.value); if(ok&&typeof ok.then==='function')throw new Error('Asynchronous schemas are not supported');parentPort.postMessage({ok:!!ok,value:workerData.value,error:ok?null:validator.errorsText(validate.errors)});}
} catch(e){parentPort.postMessage({ok:false,error:String(e.message)});}`;

/** Optional strategy-owned signal count contract, frozen with validated inputs. */
export function signalLimits(schema:Record<string,unknown>,input?:Record<string,unknown>):{action:string;limit:number;parameter:string}[]{
  const result:{action:string;limit:number;parameter:string}[]=[];
  for(const [parameter,field] of Object.entries((schema.properties||{}) as Record<string,any>)){
    if(!field||field['x-signal-limit']===undefined)continue;
    const action=field['x-signal-limit'];
    if(!['buy','sell','observe','avoid'].includes(action)||field.type!=='integer'||typeof field.minimum!=='number'||field.minimum<0)throw new ApiError('x-signal-limit须在非负整数参数上声明有效动作',422);
    if(input){const limit=input[parameter];if(!Number.isSafeInteger(limit)||Number(limit)<0)throw new ApiError('信号数量参数缺失或无效：'+parameter,422);result.push({action,limit:Number(limit),parameter});}
  }
  return result;
}

export async function validateSchema(schema:Record<string,unknown>,value?:unknown,checkOnly=false):Promise<any>{
  if(!schema||schema.type!=='object'||JSON.stringify(schema).length>100000)throw new ApiError('运行输入须声明大小受限的 object JSON Schema',422);
  signalLimits(schema);
  const worker=new Worker(program,{eval:true,workerData:{ajv,schema,value,checkOnly},resourceLimits:{maxOldGenerationSizeMb:64}});
  try{return await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new ApiError('参数契约校验超时，请简化 Schema 或参数',422)),3000);
    worker.once('message',result=>{clearTimeout(timer);if(result.ok)resolve(result.value);else reject(new ApiError('参数契约校验失败：'+String(result.error).slice(0,600),422));});
    worker.once('error',()=>{clearTimeout(timer);reject(new ApiError('参数契约无法校验',422));});
    worker.once('exit',()=>{clearTimeout(timer);reject(new ApiError('参数契约校验进程未返回结果',422));});
  });}finally{await worker.terminate();}
}
