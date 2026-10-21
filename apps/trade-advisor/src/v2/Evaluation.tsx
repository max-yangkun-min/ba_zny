import {useNavigate} from 'react-router-dom';
import {useResource} from './api';
import {Heading,Notice} from './components';

export default function Evaluation({review=false}:{review?:boolean}){return review?<Review/>:<><Heading title="旧版回测记录" sub="保留原任务和原证据，只读查看，不触发旧执行入口。"/><TaskHistory path="/api/backtests"/></>;}

function Review(){
  return <><Heading title="旧版复盘记录" sub="保留原任务和原证据，只读查看，不触发旧执行入口。"/><TaskHistory path="/api/reviews"/><TaskHistory path="/api/reviews/analyses"/></>;
}

function TaskHistory({path}:{path:string}){
  const nav=useNavigate(),results=useResource<any[]>(`${path}?view=summary`);
  return <><div className="spacer"/><section className="panel"><div className="panel-head"><h2>{path.endsWith("analyses")?"智能跟踪历史":"历史任务与评估记录"}</h2></div>{results.error&&<Notice error>历史记录读取失败：{results.error}<button className="text-button" onClick={results.reload}>重试</button></Notice>}{results.data?.map(j=><div className="run-row" key={j.id}><div><strong>{j.input.package?.name||'推荐收益评估'}</strong><small>{new Date(j.created).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})}</small></div><span className="tag">{({queued:'排队中',running:'运行中',completed:'已完成',failed:'失败',canceled:'已取消'} as Record<string,string>)[j.status]||j.status}</span><button className="text-button" onClick={()=>nav(`/runs/${j.id}`)}>查看结果与证据 ↗</button></div>)}{results.loading?<div className="empty"><p>正在读取历史记录…</p></div>:!results.error&&!results.data?.length&&<div className="empty"><p>尚无新版评估记录。</p></div>}</section></>;
}
