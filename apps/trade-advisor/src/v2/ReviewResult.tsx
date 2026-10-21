import {useState} from 'react';
import {useNavigate} from 'react-router-dom';
import {api,rid} from './api';
import {Notice} from './components';
const number=(v:any,digits=2)=>Number.isFinite(v)?v.toFixed(digits):'—';
const actions:Record<string,string>={buy:'关注买入',observe:'观察',avoid:'规避'};
const statuses:Record<string,string>={waiting:'等待参考成交',holding:'持有中',exited:'已退出',unfilled:'未成交',exit_unfilled:'退出未成交',observing:'观察跟踪',avoided:'规避跟踪'};
export default function ReviewResult({job}:{job:any}){
 const r=job.result,nav=useNavigate(),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const waiting=!!r.counts&&r.counts.buy>0&&r.counts.filled===0;
 async function analyze(){setBusy(true);setError('');try{const j=await api('/api/reviews/analyze','POST',{recommendation_id:r.recommendation_id,request_id:rid()});nav('/runs/'+j.id);}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
 async function refresh(){setBusy(true);setError('');try{const j=await api('/api/reviews','POST',{recommendation_id:r.recommendation_id,request_id:rid()});nav('/runs/'+j.id);}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
 return <>
  <div className="section-heading"><h2>推荐复盘结果</h2><button className="button primary" disabled={busy||!r.positions?.length} onClick={analyze}>智能跟踪分析 ↗</button><button className="button" disabled={busy} onClick={refresh}>{busy?'提交中…':'按最新时点评估'}</button></div>
  {error&&<Notice error>{error}</Notice>}
  <div className="evidence"><span>原推荐 {r.recommended_at?new Date(r.recommended_at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'}):'保留原始快照'}</span><span>评估截至 {r.evaluated_at}</span><button className="text-button" onClick={()=>nav('/runs/'+r.recommendation_id)}>查看原推荐 ↗</button></div>
  <Notice>{r.explanation||'这是旧版评估记录。请按最新时点重新评估，查看逐标的跟踪与完整核算信息。'}</Notice>
  <div className="mini-metrics"><div><small>模拟组合净收益</small><strong className={!waiting&&r.return_pct>=0?'gain':''}>{waiting?'尚不可评估':number(r.return_pct)+'%'}</strong></div><div><small>组合净值</small><strong>{waiting?'等待模拟成交':number(r.nav,4)}</strong></div><div><small>现金占净值</small><strong>{number(r.cash_pct??(r.nav?r.cash/r.nav*100:null))}%</strong></div></div>
  <div className="mini-metrics"><div><small>同期基准 · {r.assumptions?.benchmark}</small><strong>{number(r.benchmark?.return_pct)}{r.benchmark?'%':''}</strong></div><div><small>超额收益</small><strong>{number(r.excess_return_pct)}{Number.isFinite(r.excess_return_pct)?'%':''}</strong></div><div><small>费用 / 初始资金</small><strong>{Number.isFinite(r.fees)?number(r.fees*100,4)+'%':'—'}</strong></div></div>
  {r.counts&&<p className="form-help">原推荐 {r.counts.total} 只 · 买入建议 {r.counts.buy} · 观察 {r.counts.observe} · 规避 {r.counts.avoid} · 模拟成交 {r.counts.filled} · 等待 {r.counts.waiting} · 已退出 {r.counts.exited}</p>}
  <div className="table-scroll"><table><thead><tr><th>标的 / 原建议</th><th>状态与原因</th><th>参考成交 / 原参考价</th><th>评估价格</th><th>模拟净收益</th><th>观察价格变化</th></tr></thead><tbody>{r.positions?.map((p:any,i:number)=><tr key={p.code+':'+i}><td><strong>{p.name}</strong><small>{p.code} · {actions[p.action]||'原建议'}</small></td><td>{statuses[p.status]||p.status}<small>{p.reason}</small></td><td>{number(p.entry_price??p.reference_price)}<small>{p.entry_day||p.reference_day||'—'}</small></td><td>{number(p.evaluated_price)}<small>{p.evaluated_day||'—'}</small></td><td>{Number.isFinite(p.return_pct)?number(p.return_pct)+'%':'—'}</td><td>{Number.isFinite(p.price_change_pct)?number(p.price_change_pct)+'%':'—'}<small>{p.price_change_note}</small></td></tr>)}</tbody></table>{!r.positions?.length&&<Notice>{r.counts?.total===0?'原推荐没有标的，保持现金。':'此记录未保存逐标的信息，请重新评估。'}</Notice>}</div>
  {r.positions?.map((p:any,i:number)=><details key={p.code+':'+i} className="run-evidence"><summary>{p.name} · 原判断与核算依据</summary><p>原判断：{p.reasons?.join('；')||'请查看原推荐快照'}</p><p>原风险：{p.risks?.join('；')||'请查看原推荐快照'}</p>{p.budget&&<p>初始资金占比 {number(p.budget*100)}% · 模拟数量 {number(p.units,6)} · 买入成本 {number(p.buy_fee*100,4)}% · 退出成本 {number(p.sell_fee*100,4)}% · 约定退出日 {p.exit_day||'尚未到完整持有窗口'}</p>}</details>)}
  <Notice>{r.method}。观察价格变化不代表可实现收益；没有建仓时不显示基准比较。</Notice>
  {r.limitations?.length>0&&<Notice error>{r.limitations.join('；')}</Notice>}
 </>;
}
