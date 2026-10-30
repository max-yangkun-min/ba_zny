import {useState} from 'react';
import {useNavigate} from 'react-router-dom';
import {useResource} from './api';
import {Heading,Notice} from './components';
import type {Job,Strategy} from '../../shared/v2';
export default function Workbench(){
  const nav=useNavigate();
  const list=useResource<Strategy[]>('/api/strategies');
  const jobs=useResource<Job[]>('/api/runs?kind=recommend&view=summary',4000);
  const [filter,setFilter]=useState('all');
  const [query,setQuery]=useState('');
  const strategies=list.data||[];
  return <><Heading title="旧版策略归档" sub="仅供查看历史策略与运行记录。新分析请前往当前工作台。"><button type="button" className="button" onClick={()=>nav('/')}>前往工作台</button></Heading>{list.error&&<Notice error>{list.error}</Notice>}<div className="section-heading"><h2>策略库 <small>{strategies.length} 个</small></h2><div className="actions"><div className="tabs">{[['all','全部'],['private','我的策略'],['builtin','内置策略']].map(([id,label])=><button type="button" key={id} className={`tab ${filter===id?'active':''}`} onClick={()=>setFilter(id)}>{label}</button>)}</div><label className="search"><input placeholder="搜索策略" aria-label="搜索策略" value={query} onChange={e=>setQuery(e.target.value)}/></label></div></div><div className="strategy-grid">{strategies.filter(s=>(filter==='all'||s.source===filter)&&s.name.includes(query)).map(s=><article className="strategy-card" key={s.id}><div className="card-top"><div className="strategy-icon">↗</div><span className="tag blue">{s.source==='builtin'?'内置策略':'仅我可见'}</span></div><h3>{s.name} <small>v{s.latest.number}</small></h3><p>{s.latest.package.description}</p><div className="card-meta">{s.latest.package.requirements.map(r=><span className="tag" key={r}>{r}</span>)}</div><div className="card-footer"><span>{s.latest.package.time} · {s.latest.validated?'已验证':'待沙盒验证'}</span></div></article>)}</div>{!list.loading&&!strategies.length&&<Notice>没有旧版策略记录。</Notice>}<section className="panel"><div className="panel-head"><h2>最近运行</h2><small>固定版本与原始结论</small></div>{jobs.data?.slice(0,6).map(j=><div className="run-row" key={j.id}><span className="run-symbol">{j.status==='completed'?'✓':'◷'}</span><div><strong>{j.input.package.name}</strong><small>{new Date(j.created).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})}</small></div><span className="tag">{j.status}</span><button type="button" className="text-button" onClick={()=>nav(`/runs/${j.id}`)}>查看 ↗</button></div>)}{!jobs.data?.length&&<div className="empty"><p>尚无新版推荐记录。旧记录被保留，但不会作为新版样例显示。</p></div>}</section></>;
}
