import {useEffect,useRef,useState} from 'react';
import {api,useResource} from '../v2/api';
import {Heading,Notice} from '../v2/components';
import {VerificationCells} from './Verification';
import DataHealth from '../v2/DataHealth';
import {isAdmin} from '../security';
import type {MarketCapability,MarketCapabilityInfo,MarketDataset,MarketQuery} from '../../shared/market';

export default function Market(){
  const catalog=useResource<MarketCapabilityInfo[]>('/api/market/capabilities'),[refreshing,setRefreshing]=useState(false),[refreshed,setRefreshed]=useState('');
  const [capability,setCapability]=useState<MarketCapability>('industries'),[source,setSource]=useState<MarketQuery['source']>('tdx');
  const [codes,setCodes]=useState(''),[names,setNames]=useState(''),[start,setStart]=useState(''),[end,setEnd]=useState('');
  const [result,setResult]=useState<MarketDataset|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const active=useRef<AbortController|null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  const chosen=catalog.data?.find(row=>row.capability===capability);
  const change=(next:MarketCapability)=>{active.current?.abort();setBusy(false);setResult(null);setError('');setCapability(next);setSource(next==='news'?'sse':next==='securities'?'baostock':['announcements','financials','corporate_actions'].includes(next)?'cninfo':'tdx');};
  async function query(){
    active.current?.abort();const controller=new AbortController();active.current=controller;setBusy(true);setError('');setResult(null);
    const params:MarketQuery['params']={};
    if(capability==='securities'){params.search=codes.trim();params.limit=20;}
    if(['quotes','daily'].includes(capability))params.codes=codes.split(/[,，\s]+/).filter(Boolean);
    if(['minute','announcements','news','financials','corporate_actions'].includes(capability)){if(codes.trim())params.code=codes.trim();}
    if(capability==='members')params.names=names.split(/[,，]+/).map(s=>s.trim()).filter(Boolean);
    if(capability==='minute'&&start)params.date=start;
    if(['daily','calendar','announcements','news','financials','corporate_actions'].includes(capability)){if(start)params.start=start;if(end)params.end=end;}
    try{const data=await api('/api/market/query','POST',{capability,source,params},controller.signal);if(!controller.signal.aborted){setResult(data);await catalog.reload();}}
    catch(e){if(!controller.signal.aborted)setError((e as Error).message);}
    finally{if(active.current===controller)setBusy(false);}
  }
  const columns=[...new Set((result?.rows||[]).slice(0,20).flatMap(row=>Object.keys(row)))].slice(0,9);
  return <><Heading title="市场资料" sub="行情与研究共用同一数据入口，每次获取和复用均保留来源与证据。"/>
    {(error||catalog.error)&&<Notice error>{error||catalog.error}</Notice>}
    <section className="panel"><div className="panel-head"><h2>选择数据与来源</h2><span className="tag">实际查询核验</span></div><div className="panel-body">
      <div className="form-row"><label className="field">数据能力<select value={capability} onChange={e=>change(e.target.value as MarketCapability)}>{catalog.data?.map(row=><option key={row.capability} value={row.capability}>{row.name}</option>)}</select></label>
      <label className="field">来源<select value={source} onChange={e=>{active.current?.abort();setBusy(false);setResult(null);if(capability==='members')setNames('');setSource(e.target.value as MarketQuery['source']);}}>{chosen?.sources.map(row=><option value={row.id} key={row.id}>{row.name} · {row.state==='not_connected'?'尚未接通':'以查询结果为准'}</option>)}</select></label></div>
      {['securities','quotes','daily','minute','announcements','news','financials','corporate_actions'].includes(capability)&&<label className="field">证券代码<input value={codes} onChange={e=>setCodes(e.target.value)} placeholder={capability==='securities'?'证券代码或名称':['quotes','daily'].includes(capability)?'600000.SH, 000001.SZ':'600000.SH'}/><small>报价与日K支持多只证券，以逗号分隔；其余能力单只查询；新闻留空查看市场动态，填写代码仅筛选标题含该代码的新闻。</small></label>}
      {capability==='members'&&<label className="field">{source==='sw'?'申万行业代码或名称':'通达信行业名称'}<input value={names} onChange={e=>setNames(e.target.value)} placeholder={source==='sw'?'从申万目录选择，如 850111.SI；每批最多3项':'使用通达信目录中的原始名称，多项以逗号分隔'}/><small>两套分类独立查询，不按名称转换成分。</small></label>}
      {capability==='minute'&&<label className="field">行情日期<input type="date" value={start} onChange={e=>setStart(e.target.value)}/></label>}
      {['daily','calendar','announcements','news','financials','corporate_actions'].includes(capability)&&<div className="form-row"><label className="field">开始日期<input type="date" value={start} onChange={e=>setStart(e.target.value)}/></label><label className="field">结束日期<input type="date" value={end} onChange={e=>setEnd(e.target.value)}/></label></div>}
      <Notice>{chosen?.sources.find(s=>s.id===source)?.reason||'正在加载能力目录'}。历史可得时点单独核验；当前行业成员不能用于倒推历史。</Notice>
      <button className="button primary" disabled={busy||catalog.loading} onClick={()=>void query()}>{busy?'正在获取真实资料…':'查询并保存证据'}</button>
    </div></section>
    {result&&<section className="panel"><div className="panel-head"><h2>{result.status==='unavailable'?'本次资料不可用':`已获取 ${result.coverage.returned} 条资料`}</h2><span className="tag">{result.access.cache==='miss'?'新请求':result.access.cache==='hit'?'复用缓存':'合并同一请求'}</span></div><div className="panel-body">
      <p>来源：{result.source} · 市场时点：{result.provenance.marketTime||'来源未提供'} · 获取时间：{result.provenance.fetchedAt?new Date(result.provenance.fetchedAt).toLocaleString('zh-CN'):'未取得资料'}</p>
      <p className="form-help">供应商网关请求 {result.access.providerRequests} 次 · SDK 调用 {result.access.sdkInvocations??'未取得计数'} 次 · {result.access.elapsedMs}ms。SDK 调用数不等同网络计费次数。</p>
      {result.missing.map((m,i)=><Notice key={i} error>{m.code?m.code+'：':''}{m.reason}</Notice>)}
      {!!result.rows.length&&<div className="table-scroll"><table><thead><tr>{columns.map(c=><th key={c}>{c}</th>)}</tr></thead><tbody>{result.rows.slice(0,100).map((row,i)=><tr key={i}>{columns.map(c=><td key={c}>{typeof row[c]==='object'?JSON.stringify(row[c]):String(row[c]??'—')}</td>)}</tr>)}</tbody></table>{result.rows.length>100&&<p>预览前100条；完整数据已保存于当前账号的证据记录。</p>}</div>}
      <details><summary>查看来源、单位与证据</summary><pre>{JSON.stringify({...result,rows:undefined},null,2)}</pre></details>
    </div></section>}
    <section className="panel"><div className="panel-head"><h2>全部能力与当前边界</h2><button className="button" disabled={refreshing} onClick={async()=>{setRefreshing(true);try{await catalog.reload();setRefreshed(new Date().toLocaleTimeString('zh-CN'));}finally{setRefreshing(false);}}}>{refreshing?'正在刷新…':'刷新已保存结果'}</button></div><div className="panel-body"><p className="form-help">刷新仅重新读取保存记录，不会调用供应商。尚未核验时，请点击“开始核验全部来源”；历史覆盖仍单独判断。</p>{refreshed&&<p className="form-help" role="status">已刷新保存结果 · {refreshed}</p>}{isAdmin()?<DataHealth inline onUpdate={catalog.reload}/>:<p className="form-help">完整来源核验由管理员发起；你的单项数据查询也会自动保存对应样本状态。</p>}</div><div className="table-scroll verification-table"><table><thead><tr><th>能力</th><th>来源</th><th>适配入口</th><th>接口响应</th><th>字段完整</th><th>业务可用</th><th>历史覆盖</th><th>核验时间与证据</th></tr></thead><tbody>{catalog.data?.flatMap(row=>row.sources.map(s=><tr key={row.capability+s.id}><td>{row.name}</td><td>{s.name}</td><td>{s.state==='not_connected'?'尚未接通':'已接适配入口'}</td><VerificationCells check={s.verification} connected={s.state!=='not_connected'}/></tr>))}</tbody></table></div></section>
  </>;
}
