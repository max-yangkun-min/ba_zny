import {useEffect,useState} from 'react';
import DataHealth from '../v2/DataHealth';
import {api} from '../v2/api';
import {Heading,Notice} from '../v2/components';
export default function DatasourcePage(){
 const [tdx,setTdx]=useState<any>(null),[token,setToken]=useState(''),[busy,setBusy]=useState(false),[message,setMessage]=useState(''),[error,setError]=useState('');
 useEffect(()=>{void api('/api/gap-up/tdx/config').then(setTdx).catch(()=>setError('通达信配置状态读取失败'));},[]);
 async function action(kind:'config'|'test'){setBusy(true);setError('');setMessage('');try{const result=await api('/api/gap-up/tdx/'+kind,'POST',kind==='config'?{token}:{});setTdx(result);setToken('');setMessage(result.message||'操作完成，请按能力分别核验。');}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
 return <><Heading title="数据能力" sub="接口响应、字段完整、业务用途与历史覆盖分别核验，每次查询保留来源与样本证据。"/><DataHealth/>
 <section className="panel"><div className="panel-head"><h2>通达信授权</h2><span className="tag">仅服务端保存</span></div><div className="panel-body">
 {error&&<Notice error>{error}</Notice>}{message&&<Notice>{message}</Notice>}
 <p>{tdx?tdx.configured?'已保存授权配置':'尚未保存授权配置':'正在读取配置状态…'}</p>
 <label className="field">通达信 Token<input type="password" autoComplete="new-password" value={token} onChange={e=>setToken(e.target.value)} placeholder="输入新 Token；保存后不回显"/></label>
 <div className="row-actions"><button className="button primary" disabled={busy||!token.trim()} onClick={()=>void action('config')}>保存授权</button><button className="button" disabled={busy||!tdx?.configured} onClick={()=>void action('test')}>{busy?'处理中…':'测试授权连接'}</button></div>
 <p className="form-help">授权测试仅核对连接样本。各能力是否可用于研究，以上方逐来源核验为准；通达信与申万分类独立，不按名称替换成员。</p>
 </div></section></>;
}
