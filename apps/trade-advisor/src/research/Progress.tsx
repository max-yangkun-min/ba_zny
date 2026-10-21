import {useEffect,useState} from 'react';
import {Link} from 'react-router-dom';
import type {BacktestJob} from '../../shared/evaluation';
import {backtestProgress,researchStage,researchBudget,type ResearchActivity} from '../../shared/progress';
import {api} from '../v2/api';

const time=(value:string)=>new Date(value).toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
function Budget({run}:{run:ResearchActivity['run']}){
 const [now,setNow]=useState(Date.now());
 useEffect(()=>{setNow(Date.now());if(run.status!=='running')return;const timer=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(timer);},[run.id,run.status]);
 const budget=researchBudget(run,now);if(!budget)return null;
 const duration=(seconds:number)=>`${Math.floor(seconds/60)}分${Math.ceil(seconds%60)}秒`;
 return <div className={'task-budget '+(run.status==='running'&&budget.remaining<=60?'is-near-limit':'')} aria-label="本次分析时限"><strong>{budget.waiting?'等待执行，时限尚未开始':run.status==='running'?`本次分析剩余 ${duration(budget.remaining)}`:'本次分析已结束'}</strong><span>分析时限 {duration(budget.limit)} · {budget.waiting?'排队不占分析时间':'已用 '+duration(budget.elapsed)}</span></div>;
}
function Elapsed({start,end,active}:{start:string;end:string;active:boolean}){
  const [now,setNow]=useState(Date.now());
  useEffect(()=>{setNow(Date.now());if(!active)return;const timer=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(timer);},[start,active]);
  const seconds=Math.max(0,Math.floor(((active?now:Date.parse(end))-Date.parse(start))/1000));
  return <span>已用 {Math.floor(seconds/60)} 分 {seconds%60} 秒</span>;
}
export function ResearchProgress({id,link=false,compact=false,disclosure=false}:{id:string;link?:boolean;compact?:boolean;disclosure?:boolean}){
  const [data,setData]=useState<ResearchActivity|null>(null),[error,setError]=useState('');
  useEffect(()=>{const abort=new AbortController();let timer:ReturnType<typeof setTimeout>;
    setData(null);setError('');
    async function load(){try{const next=await api('/api/workspace/research/'+encodeURIComponent(id)+'/progress','GET',undefined,abort.signal) as ResearchActivity;if(abort.signal.aborted)return;setData(next);setError('');if(['queued','running'].includes(next.run.status))timer=setTimeout(()=>void load(),2000);}catch(e){if(!abort.signal.aborted){setError(e instanceof Error?e.message:'读取进度失败');timer=setTimeout(()=>void load(),5000);}}}
    void load();return()=>{abort.abort();clearTimeout(timer);};
  },[id]);
  if(!data)return <div className="task-activity" role="status">{error||'正在读取分析进度…'}</div>;
  const active=['queued','running'].includes(data.run.status),event=data.events.at(-1),message=data.messages.at(-1),lastIntent=[...data.events].reverse().find(e=>e.kind==='tool'&&typeof e.data?.intent==='string')?.data?.intent,visibleEvents=data.events.filter(e=>e.kind!=='tool'||typeof e.data?.intent==='string');
  if(disclosure)return <details className="creation-tool-disclosure"><summary>{String(lastIntent||(active?'正在思考…':'执行记录'))}</summary><ol>{visibleEvents.map(e=><li key={e.sequence}><time>{time(e.created)}</time><span>{e.text}</span></li>)}</ol><Link to={'/workspace/research/'+id}>查看完整记录 ↗</Link></details>;
  return <section className={'task-activity is-'+data.run.status} aria-label="分析进度">
    <div className="task-progress-heading"><strong><span className={active?'task-dot active':'task-dot'}/>{researchStage(data)}</strong><Elapsed start={data.run.started||data.run.created} end={data.run.updated} active={active}/></div>
    {active&&<div className="task-indeterminate" role="progressbar" aria-label="模型分析进行中，尚无可测量的百分比"><span/></div>}
    <Budget run={data.run}/>
    {!compact&&<p className="task-progress-description" aria-live="polite">{data.run.error||message?.text||event?.text||'任务已接收，正在准备分析。'}</p>}
    {event&&<p className="task-last-event"><time>{time(event.created)}</time><span>{String(lastIntent||event.text)}</span></p>}
    {error&&<p role="alert" className="notice red">进度连接中断，正在重试；任务仍在后台执行。{error}</p>}
    {link&&<Link className="task-detail-link" to={'/workspace/research/'+id}>查看操作建议与分析记录 ↗</Link>}
    {data.events.length>0&&<details className="task-recent-events"><summary>{String(lastIntent||'执行记录')}</summary><ol>{visibleEvents.map(e=><li key={e.sequence}><time>{time(e.created)}</time><span>{e.text}</span></li>)}</ol></details>}
  </section>;
}
export function BacktestProgress({job}:{job:BacktestJob}){
  const p=backtestProgress(job),steps=['等待执行','逐时点分析','成交与收益核算','结果已保存'];
  return <section className={'task-progress-card is-'+job.status} aria-label="回测进度">
    <div className="task-progress-heading"><div><span className="task-eyebrow">BACKTEST PROGRESS</span><h2>{p.stage}</h2></div><Elapsed start={job.created} end={job.updated} active={p.active}/></div>
    <div className="task-progress-caption"><strong>历史分析进度</strong><span>{p.completed} / {p.total} 个截点 · {p.percent}%</span></div>
    <progress className="task-progress-bar" max={Math.max(1,p.total)} value={p.completed} aria-label="已完成历史分析截点"/>
    <ol className="task-steps">{steps.map((label,i)=><li key={label} className={i<p.step?'done':i===p.step?'current':''} aria-current={i===p.step?'step':undefined}><span>{i<p.step?'✓':i+1}</span>{label}</li>)}</ol>
    {p.date&&p.active&&<p className="task-progress-date">当前历史截点 <strong>{p.date}</strong> · 第 {p.completed+1} / {p.total} 个</p>}
    <p className="task-progress-note">每个历史截点单独使用冻结的分析时限；总用时随截点数量和数据量变化，已完成的判断不会因刷新而重复运行。</p>
    {p.accounting&&<div className="task-activity"><strong>历史判断已完成，正在核算成交、持仓、现金、费用和基准。</strong><div className="task-indeterminate" role="progressbar" aria-label="收益核算进行中"><span/></div></div>}
    {p.researchId&&<ResearchProgress key={p.researchId} id={p.researchId} link/>}
    {p.active&&<p className="task-progress-note">任务在后台执行，离开或刷新页面后可继续查看。百分比按已完成截点计算，单次模型分析不预估完成比例。</p>}
    {!p.active&&job.status!=='completed'&&<p className="task-progress-note">已保留实际完成进度与研究记录；{job.status==='canceled'?'本次任务已停止。':'请查看失败原因和对应研究。'}</p>}
  </section>;
}
