import {useState} from 'react';
import {useNavigate} from 'react-router-dom';
import {api,rid,useResource} from './api';
import {Notice,ScopePicker} from './components';
import type {Scope} from '../../shared/v2';
export default function HistoricalData(){
 const nav=useNavigate(),state=useResource<any>('/api/backtests/data'),[code,setCode]=useState('600000.SH'),[start,setStart]=useState('2024-01-02'),[end,setEnd]=useState('2024-01-08'),[scope,setScope]=useState<Scope>({mode:'industry',industries:[]}),[busy,setBusy]=useState(false),[error,setError]=useState('');
 async function submit(snapshot=false){setBusy(true);setError('');try{const j=await api(snapshot?'/api/backtests/snapshot':'/api/backtests/data-check','POST',{...(snapshot?{scope}:{code,start,end}),request_id:rid()});nav('/runs/'+j.id);}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
 return <section className="panel"><div className="panel-head"><h2>历史资料与行业快照</h2><button className="text-button" onClick={state.reload}>刷新状态</button></div><div className="panel-body">
  {(error||state.error)&&<Notice error>{error||state.error}</Notice>}
  <Notice>BaoStock 提供不复权历史行情与交易日历，腾讯校验价格，巨潮补公司行动。缓存保留原始来源和获取时间；资料接入不代表回测已开放。</Notice>
  <div className="form-row"><label className="field">历史证券代码<input value={code} onChange={e=>setCode(e.target.value)} placeholder="600000.SH"/></label><label className="field">资料开始日期<input type="date" value={start} onChange={e=>setStart(e.target.value)}/></label><label className="field">资料结束日期<input type="date" value={end} max={new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'})} onChange={e=>setEnd(e.target.value)}/></label></div>
  <button className="button primary" disabled={busy||!code||!start||!end} onClick={()=>submit()}>{busy?'提交中…':'检查并缓存历史资料'}</button>
  <div className="spacer"/><h3>保存通达信真实行业快照</h3><p className="form-help">最多10个行业进入每日观察列表。只记录实际取得的成员与采集时间，不能反推采集前的历史。</p>
  <ScopePicker value={scope} onChange={setScope}/><button className="button" disabled={busy||scope.mode!=='industry'||!scope.industries.length||scope.industries.length>10} onClick={()=>submit(true)}>保存当前快照</button>
  <p className="form-help">{state.data?.schedule}</p>
  <div className="table-scroll"><table><thead><tr><th>行业</th><th>首次采集</th><th>最近采集</th><th>观察状态</th></tr></thead><tbody>{state.data?.snapshots.map((s:any)=><tr key={s.industry}><td>{s.industry}<small>{s.code}</small></td><td>{new Date(s.first_observed_at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})}</td><td>{new Date(s.last_observed_at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})}</td><td>{({pending:'待采集',checking:'正在采集',saved:'已采集',failed:'失败',skipped:'本日已跳过'} as Record<string,string>)[state.data.watches.find((w:any)=>w.industry===s.industry)?.status]||'未进入自动列表'}</td></tr>)}</tbody></table></div>
  {!state.data?.snapshots.length&&<p className="form-help">尚无真实行业快照，过去的行业回测仍受数据覆盖限制。</p>}
  <details className="run-evidence"><summary>查看缓存范围与来源</summary>{state.data?.sources.map((s:any)=><p key={JSON.stringify(s.cache_key)}>{({daily:'BaoStock日K',calendar:'BaoStock交易日历',tencent:'腾讯价格校验',actions:'巨潮公司行动'} as Record<string,string>)[s.cache_key[0]]} · {s.cache_key[1].code||'交易日历'} · {s.cache_key[1].start} 至 {s.cache_key[1].end} · 获取于 {new Date(s.fetched_at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})}</p>)}</details>
 </div></section>;
}
