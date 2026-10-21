import {useEffect,useState} from 'react';
import {api,rid,useResource} from './api';
import {Notice} from './components';
import {VerificationTable} from '../market/Verification';
export default function DataHealth({inline=false,onUpdate}:{inline?:boolean;onUpdate?:()=>Promise<void>}={}){
 const tasks=useResource<any[]>('/api/market/health',3000),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 const current=tasks.data?.[0],active=current&&['queued','running'].includes(current.status),result=current?.result;
 useEffect(()=>{if(current)void onUpdate?.();},[current?.id,current?.status,result?.completed,onUpdate]);
 const start=async()=>{setError('');setBusy(true);try{await api('/api/market/health','POST',{requestId:rid()});await tasks.reload();}catch(e){setError((e as Error).message);}finally{setBusy(false);}};
 if(inline)return <div className="market-health-actions"><button className="button primary" disabled={busy||active||tasks.loading} onClick={()=>void start()}>{busy||active?'正在逐项核验…':'开始核验全部来源'}</button>{result?.format===2&&<div className="health-progress" role="status"><progress max={result.total} value={result.completed}/><span>{result.completed} / {result.total} 项{active?' · 核验中':' · 已记录'}</span></div>}{(error||tasks.error||current?.error)&&<Notice error>{error||tasks.error||current.error}</Notice>}<p className="form-help">发起真实样本查询并保存本人结果；逐项完成后自动更新下表。复用有效缓存，不调用模型、不扣推荐额度。</p></div>;
 return <section className="panel"><div className="panel-head"><h2>全部数据能力核验</h2><button className="button primary" disabled={busy||active} onClick={()=>void start()}>{busy||active?'正在逐项核验…':'核验全部20项来源'}</button></div><div className="panel-body">
 <p className="form-help">分别检查接口响应、基础字段完整性、业务用途和历史覆盖。使用有限样本、串行请求与已有缓存，不调用模型，不占推荐额度。</p>
 {(error||tasks.error||current?.error)&&<Notice error>{error||tasks.error||current.error}</Notice>}
 {result?.format===2?<><div className="health-progress"><progress max={result.total} value={result.completed}/><span>{result.completed} / {result.total} 项{active?' · 核验中':' · 已记录'}</span></div><VerificationTable checks={result.checks}/><Notice>{result.note}</Notice></>:result?<Notice>此为旧版探测记录，仅保存接口样本结果，未区分四个核验维度。请重新核验全部来源。<details><summary>查看旧记录</summary><pre>{JSON.stringify(result,null,2)}</pre></details></Notice>:<p>{active?'核验正在服务器运行，离开页面不会终止。':'尚未执行新版核验。保存授权或接好适配器不代表数据已可用于业务。'}</p>}
 </div></section>;
}
