import {useState} from 'react';
import {useNavigate} from 'react-router-dom';
import {api,rid,useResource} from './api';
import {Heading,Notice} from './components';
import ComingSoon from './ComingSoon';

export default function Evaluation({review=false}:{review?:boolean}){return review?<Review/>:<ComingSoon title="历史回测"/>;}

function Review(){
  const nav=useNavigate(),recs=useResource<any[]>('/api/runs?kind=recommend&view=summary'),[recId,setRecId]=useState(''),[asOf,setAsOf]=useState(new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'})),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  async function run(){setBusy(true);setError('');try{const j=await api('/api/reviews','POST',{recommendation_id:recId,as_of:asOf,request_id:rid()});nav(`/runs/${j.id}`);}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
  async function analyze(){setBusy(true);setError('');try{const j=await api('/api/reviews/analyze','POST',{recommendation_id:recId,request_id:rid()});nav(`/runs/${j.id}`);}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
  return <><Heading title="推荐复盘" sub="核算模拟收益，检验原判断，跟踪量价变化与下一交易日观察条件。"/>{(error||recs.error)&&<Notice error>{error||recs.error}</Notice>}<Notice>原策略版本、推荐范围、建议动作和执行假设保持冻结。未成交保持现金，缺价不补零。</Notice><section className="panel"><div className="panel-head"><h2>选择原始推荐</h2></div><div className="panel-body"><label className="field">已保存的推荐<select value={recId} onChange={e=>setRecId(e.target.value)}><option value="">请选择</option>{recs.data?.filter(j=>j.status==='completed').map(j=><option key={j.id} value={j.id}>{j.input.package.name} · {new Date(j.created).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})}</option>)}</select></label><label className="field">评估截至日期<input type="date" value={asOf} max={new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'})} onChange={e=>setAsOf(e.target.value)}/></label><div className="spacer"/><p className="form-help">智能跟踪分析使用最新已接入日K和当前模型，不占推荐额度；模拟收益按所选日期确定性核算。</p><button className="button primary" disabled={busy||!recId} onClick={analyze}>智能跟踪分析</button> <button className="button" disabled={busy||!recId} onClick={run}>{busy?'提交中…':'核算模拟收益'}</button></div></section><TaskHistory path="/api/reviews"/><TaskHistory path="/api/reviews/analyses"/></>;
}

function TaskHistory({path}:{path:string}){
  const nav=useNavigate(),results=useResource<any[]>(`${path}?view=summary`);
  return <><div className="spacer"/><section className="panel"><div className="panel-head"><h2>{path.endsWith("analyses")?"智能跟踪历史":"历史任务与评估记录"}</h2></div>{results.error&&<Notice error>历史记录读取失败：{results.error}<button className="text-button" onClick={results.reload}>重试</button></Notice>}{results.data?.map(j=><div className="run-row" key={j.id}><div><strong>{j.input.package?.name||'推荐收益评估'}</strong><small>{new Date(j.created).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})}</small></div><span className="tag">{({queued:'排队中',running:'运行中',completed:'已完成',failed:'失败',canceled:'已取消'} as Record<string,string>)[j.status]||j.status}</span><button className="text-button" onClick={()=>nav(`/runs/${j.id}`)}>查看结果与证据 ↗</button></div>)}{results.loading?<div className="empty"><p>正在读取历史记录…</p></div>:!results.error&&!results.data?.length&&<div className="empty"><p>尚无新版评估记录。</p></div>}</section></>;
}
