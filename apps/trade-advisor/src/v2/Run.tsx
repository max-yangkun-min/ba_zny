import {useEffect,useState} from 'react';
import {useNavigate,useParams} from 'react-router-dom';
import {api,useResource} from './api';
import {Heading,Notice} from './components';
import Questions from './Questions';
import ReviewResult from './ReviewResult';
import ReviewAnalysisResult from './ReviewAnalysisResult';
import {useRun,type RunEvent} from './useRun';

const kindLabels:Record<string,string>={validate:'策略验证',recommend:'策略推荐',generate:'策略生成',backtest:'历史回测',review:'推荐复盘',review_analysis:'智能推荐复盘',probe:'数据探测'};
const statusLabels:Record<string,string>={queued:'排队中',running:'运行中',completed:'已完成',failed:'失败',canceled:'已取消'};
const phases=[['prepare','准备会话'],['data','读取数据'],['compute','执行计算'],['analyze','形成判断'],['save','保存结果']];
const clock=(value:string)=>new Date(value).toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
function duration(seconds:number){return seconds<60?`${seconds}秒`:`${Math.floor(seconds/60)}分${seconds%60}秒`;}

export default function Run(){
  const {id}=useParams(),nav=useNavigate(),{job:j,events,error:readError,reload}=useRun(id);
  const [error,setError]=useState(''),[stopping,setStopping]=useState(false),[now,setNow]=useState(Date.now());
  const active=!!j&&['queued','running'].includes(j.status);
  useEffect(()=>{if(!active)return;setNow(Date.now());const timer=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(timer);},[active,id]);
  const elapsed=j?Math.max(0,Math.floor(((active?now:Date.parse(j.updated))-Date.parse(j.started||j.created))/1000)):0;
  const latest=events.filter(e=>e.stage!=='tool').at(-1),seen=new Set(events.map(e=>e.stage));
  if(seen.has('session')||seen.has('connect'))seen.add('prepare');
  if(j?.status==='completed')seen.add('save');
  const currentPhase=latest?.stage||'queued';
  const headline=j?.status==='completed'?(j.kind==='generate'?'策略草稿已生成':j.kind==='probe'?'数据检查已结束':'本次研究已完成'):j?.status==='failed'?'本次运行未完成':j?.status==='canceled'?'本次运行已停止':currentPhase==='question'?'等待你补充信息':({prepare:'正在准备研究环境',session:'策略内容已就绪',connect:'正在连接研究助手',dispatch:'研究助手正在执行',data:'正在读取与核对行情',compute:'正在执行策略计算',analyze:'正在形成研究结论',save:'正在保存本次结果',data_error:'正在处理取数问题',save_error:'正在核对结果格式'} as Record<string,string>)[currentPhase]||'排队等待执行';
  async function stop(){if(!id||!confirm('停止本次运行？已完成步骤会保留，不再保存新推荐。'))return;setStopping(true);try{await api(`/api/runs/${id}/cancel`,'POST',{});reload();}catch(e){setError((e as Error).message);}finally{setStopping(false);}}
  return <>
    <Heading title="策略运行" sub="每一步都有记录，每个结论都有依据。"><button className="button" onClick={()=>nav('/')}>返回工作台</button>{active&&<button className="button" disabled={stopping} onClick={stop}>{stopping?'正在停止…':'停止运行'}</button>}</Heading>
    {(error||readError)&&<Notice error>{error||readError}</Notice>}
    {!j?<Notice>正在读取任务…</Notice>:<>
      <section className={`run-overview run-state-${j.status}`}>
        <div className="run-overview-top"><div><span className="run-eyebrow">{kindLabels[j.kind]||j.kind}</span><h2>{j.input.package?.name||(j.kind==='probe'?(j.input.history?'历史数据接入':j.input.snapshot?'通达信行业快照':'数据能力检查'):'推荐收益评估')}</h2></div><span className="run-status"><i/>{statusLabels[j.status]||j.status}</span></div>
        <div className="run-meta"><div><small>策略版本</small><strong>{j.kind==='probe'?(j.input.start?j.input.start+' 至 '+j.input.end:'真实来源资料'):j.kind==='generate'?'待验证的策略草稿':j.input.version_id||'原推荐快照'}</strong></div><div><small>分析模型</small><strong>{j.model||'确定性计算'}</strong></div><div><small>研究范围</small><strong>{j.kind==='probe'&&j.input.code?j.input.code:j.kind==='generate'?'不适用（策略创作）':j.input.scope?.mode==='industry'?j.input.scope.industries.join('、'):j.input.scope?'全部已接入行业':'原始推荐范围'}</strong></div></div>
        <div className="run-live"><div className={`run-orbit ${active?'is-active':''}`} aria-hidden="true"><span>{j.status==='completed'?'✓':j.status==='failed'?'!':j.status==='canceled'?'Ⅱ':'↗'}</span></div><div className="run-live-copy"><h3 aria-live="polite">{headline}</h3><p>{active?latest?.message||'任务已接收，即将开始研究。':j.status==='completed'?'结论与原始证据已保存，可随时返回查看。':j.error||'已保留停止前的真实过程。'}</p>{active&&<small>可离开此页面，回来继续查看本次运行。</small>}</div><div className="run-duration"><small>{active?'已用时间':'运行用时'}</small><strong>{duration(elapsed)}</strong></div></div>
        {['recommend','validate'].includes(j.kind)&&<div className="run-phases" aria-label="已记录的研究阶段">{phases.map(([key,label],index)=><div key={key} className={`${seen.has(key)?'observed':''} ${active&&currentPhase===key?'current':''}`}><span>{seen.has(key)?'✓':String(index+1).padStart(2,'0')}</span><strong>{label}</strong></div>)}</div>}
      </section>
      {active&&<Questions jobId={j.id}/>}
      {j.result&&<section className="panel run-result"><div className="panel-body"><Result job={j}/></div></section>}
      <RunHistory key={j.id} jobId={j.id} events={events} active={active}/>
    </>}
  </>;
}

function RunHistory({jobId,events,active}:{jobId:string;events:RunEvent[];active:boolean}){
  const storageKey=`trade-advisor:process:${jobId}`;
  const [open,setOpen]=useState(()=>{try{return sessionStorage.getItem(storageKey)==='open';}catch{return false;}}),[count,setCount]=useState(100);
  const latest=events.at(-1),visible=events.slice(-count);
  return <details className="run-process panel" open={open} onToggle={e=>{const value=e.currentTarget.open;setOpen(value);try{sessionStorage.setItem(storageKey,value?'open':'closed');}catch{}}}>
    <summary><span className="run-process-icon">≡</span><span className="run-process-heading"><strong>运行过程 <em>{events.length}条记录</em></strong><small>{latest?`${clock(latest.created)} · ${latest.message}`:'等待第一条业务事件'}</small></span><span className="run-process-toggle">{open?'收起':'展开'} <i/></span></summary>
    {open&&<div className="run-process-body"><div className="run-process-caption"><span>真实事件 · 按发生顺序记录</span><span>{active?'持续更新':'记录已保存'}</span></div>{events.length>count&&<button className="text-button" onClick={()=>setCount(n=>n+100)}>加载更早记录（还有{events.length-count}条）</button>}<ol className="run-timeline">{visible.map(e=><li key={e.sequence} className={['failed','data_error','save_error'].includes(e.stage)?'event-error':e.stage==='completed'?'event-success':''}><time>{clock(e.created)}</time><span className="timeline-dot"/><div>{e.message}</div></li>)}</ol>{!events.length&&<p className="form-help">正在等待运行反馈…</p>}</div>}
  </details>;
}

function Evidence({id,label}:{id:string;label:string}){
  const [open,setOpen]=useState(false);
  return <details className="run-evidence" onToggle={e=>setOpen(e.currentTarget.open)}><summary>{label}<span>原始记录 ↗</span></summary>{open&&<EvidenceBody id={id}/>}</details>;
}
function EvidenceBody({id}:{id:string}){const resource=useResource(`/api/runs/${id}`);return resource.error?<Notice error>{resource.error}</Notice>:resource.loading?<p className="form-help">正在加载原始证据…</p>:<pre>{JSON.stringify({input:resource.data.input,result:resource.data.result},null,2)}</pre>;}
function Result({job}:{job:any}){
  const result=job.result,nav=useNavigate();
  if(job.kind==='probe')return <><h2>{result.snapshot?'行业快照采集结果':result.history?'历史资料接入检查':'数据能力检查'}</h2><Notice>{result.message||result.note}</Notice>{result.industries&&<p>已采集行业：{result.industries.join('、')||'无'}</p>}{result.checks&&<div className="table-scroll"><table><thead><tr><th>数据能力</th><th>来源</th><th>结果</th><th>记录数 / 原因</th></tr></thead><tbody>{result.checks.map((c:any)=><tr key={c.key}><td>{({daily:'历史日K',calendar:'交易日历',tencent:'价格交叉校验',actions:'公司行动补充'} as Record<string,string>)[c.key]||c.key}</td><td>{c.source||'—'}</td><td>{c.status==='cached'?(c.reused?'复用缓存':'已保存资料'):c.status==='available'?'样本可用':'不可用'}{c.complete_for_returns===false&&<small>完整覆盖尚未核验</small>}</td><td>{c.returned_count??c.reason??'—'}{c.fetched_at&&<small>{new Date(c.fetched_at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})}</small>}</td></tr>)}</tbody></table></div>}{result.comparison&&<Notice error={!result.comparison.ohlc_match}>{result.comparison.checked_days}个交易日价格校验：{result.comparison.ohlc_match?'开高低收一致':'存在不一致或缺失'}。{result.comparison.policy}</Notice>}<Evidence id={job.id} label="查看原始来源与覆盖证据"/><button className="button" onClick={()=>nav('/backtest')}>返回历史资料面板</button></>;
  if(job.kind==='review_analysis')return <><ReviewAnalysisResult job={job}/><Evidence id={job.id} label="查看原判断、行情及智能分析证据"/></>;
  if(job.kind==='review')return <><ReviewResult job={job}/><Evidence id={job.id} label="查看行情来源、获取时点与核算证据"/></>;
  if(job.kind==='generate'&&job.input.conversation_id)return <><h2>本轮创作回复</h2><p className="run-conclusion" style={{whiteSpace:'pre-wrap'}}>{result.reply}</p>{result.change_summary?.map((s:string,i:number)=><p key={i}>{s}</p>)}<button className="button primary" onClick={()=>nav(`/editor${result.draft_id?'/'+result.draft_id:''}?chat=${encodeURIComponent(job.input.conversation_id)}`)}>继续策略对话</button></>;
  if(job.kind==='generate')return <><Notice>完整策略草稿已生成，尚需真实沙盒验证。</Notice><button className="button primary" onClick={()=>nav(`/editor/${result.draft_id}`)}>打开生成草稿</button></>;
  if(job.kind==='validate')return <><Notice>当前策略包已通过此次真实沙盒验证。数据与计算证据已保存。</Notice><button className="button primary" onClick={()=>nav(job.input.draft_id?`/editor/${job.input.draft_id}`:'/')}>返回策略</button><Evidence id={job.id} label="查看验证证据"/></>;
  if(job.kind==='recommend')return <><div className="section-heading"><h2>本次结论</h2><span className="tag green">已保存</span></div><p className="run-conclusion">{result.summary}</p><div className="evidence"><span>来源 {result.source}</span><span>市场时间 {result.market_time}</span></div>{!result.picks.length&&<Notice>本次没有符合条件的推荐，不强制补足数量。</Notice>}<div className="table-scroll"><table><thead><tr><th>标的</th><th>建议动作</th><th>判断依据</th><th>风险</th></tr></thead><tbody>{result.picks.map((p:any)=><tr key={p.code}><td><strong>{p.name}</strong><small>{p.code}</small></td><td><span className={`run-action action-${p.action}`}>{({observe:'观察',buy:'关注买入',avoid:'规避'} as Record<string,string>)[p.action]||p.action}</span></td><td>{p.reasons.join('；')}</td><td>{p.risks.join('；')}</td></tr>)}</tbody></table></div>{result.limitations?.length>0&&<Notice>{result.limitations.join('；')}</Notice>}<Evidence id={job.id} label="查看原始快照与数据证据"/><button className="text-button" onClick={()=>nav('/review')}>查看推荐复盘 ↗</button></>;
  return <><h2>收益评估结果</h2><div className="mini-metrics"><div><small>假设净收益</small><strong className={result.return_pct>=0?'gain':'loss'}>{result.return_pct?.toFixed(2)}%</strong></div><div><small>组合净值</small><strong>{result.nav?.toFixed(4)}</strong></div><div><small>现金占比</small><strong>{(result.cash*100).toFixed(2)}%</strong></div></div><Notice>{result.method}</Notice><div className="table-scroll"><table><thead><tr><th>标的</th><th>状态</th><th>参考成交</th><th>评估价格</th><th>收益</th></tr></thead><tbody>{result.positions?.map((p:any)=><tr key={p.code}><td>{p.name}<small>{p.code}</small></td><td>{p.status}<small>{p.reason}</small></td><td>{p.entry_price??'—'}</td><td>{p.evaluated_price??'—'}</td><td>{p.return_pct===null?'—':p.return_pct?.toFixed(2)+'%'}</td></tr>)}</tbody></table></div><Evidence id={job.id} label="查看评估证据"/></>;
}
