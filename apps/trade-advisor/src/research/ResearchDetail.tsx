import '../research/progress.css';
import {ResearchProgress} from './Progress';
import {ResearchQuestionPanel} from './Questions';
import {useEffect,useState} from 'react';
import {Link,useParams,useNavigate} from 'react-router-dom';
import type {Research,ResearchMessage} from '../../shared/research';
import {dataClient} from '../data-client';
import {ArtifactContent,ArtifactReference} from '../artifacts/Renderer';
import {api,rid,useResource} from '../v2/api';
import './research.css';
import ReviewReport from '../evaluation/ReviewReport';
import {LoadedDecision} from '../workspace/DecisionPreview';

const statuses={queued:'排队中',running:'研究中',completed:'已完成',failed:'未完成',canceled:'已取消'};
const kinds={progress:'研究进展',finding:'阶段发现',question:'待确认',delivery:'交付说明',reply:'研究说明',user:'补充信息'};
const clock=(date:string)=>new Date(date).toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
const dateTime=(date:string)=>new Date(date).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});

export default function ResearchDetail(){
  const nav=useNavigate(),{id=''}=useParams(),[run,setRun]=useState<Research|null>(null),[messages,setMessages]=useState<ResearchMessage[]>([]),[error,setError]=useState(''),[tick,setTick]=useState(Date.now());
  const [canceling,setCanceling]=useState(false),[action,setAction]=useState(''),[showExplain,setShowExplain]=useState(false),[question,setQuestion]=useState('请解释本次判断的主要依据、成立条件和资料缺口。'),[actionError,setActionError]=useState('');
  async function followup(kind:'explain'|'improve'){if(action)return;setAction(kind);setActionError('');try{const result=await api('/api/workspace/research/'+encodeURIComponent(id)+'/'+kind,'POST',{requestId:rid(),...(kind==='explain'?{question}:{})});nav(kind==='explain'?'/workspace/research/'+result.id:'/workspace/create/'+result.id);}catch(e){setActionError(e instanceof Error?e.message:'操作未完成');}finally{setAction('');}}
  useEffect(()=>{
    const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;let after=0;
    setRun(null);setMessages([]);setError('');
    async function load(){try{
      const current:Research=await dataClient.send('/api/workspace/research/'+encodeURIComponent(id),{signal:controller.signal});
      if(controller.signal.aborted)return;setRun(current);
      let batch:ResearchMessage[];do{
        batch=await dataClient.send(`/api/workspace/research/${encodeURIComponent(id)}/messages?after=${after}`,{signal:controller.signal});
        if(controller.signal.aborted)return;if(batch.length){after=batch.at(-1)!.sequence;setMessages(previous=>[...previous,...batch]);}
      }while(batch.length===200);
      setError('');if(['queued','running'].includes(current.status))timer=setTimeout(()=>void load(),2000);
    }catch(e){if(!controller.signal.aborted){setError(e instanceof Error?e.message:'读取失败');timer=setTimeout(()=>void load(),5000);}}}
    void load();return()=>{controller.abort();clearTimeout(timer);};
  },[id]);
  const active=run?.status==='running'||run?.status==='queued';
  useEffect(()=>{if(!active)return;const timer=setInterval(()=>setTick(Date.now()),1000);return()=>clearInterval(timer);},[active]);
  const elapsed=run?.started?Math.max(0,Math.floor(((active?tick:Date.parse(run.updated))-Date.parse(run.started))/1000)):0;
  const progress=messages.filter(m=>m.kind==='progress'),findings=messages.filter(m=>m.kind!=='progress'),latest=messages.at(-1);
  async function cancel(){setCanceling(true);try{setRun(await api('/api/workspace/research/'+encodeURIComponent(id)+'/cancel','POST',{}));}catch(e){setError(e instanceof Error?e.message:'取消失败');}finally{setCanceling(false);}}
  return <div className="research-detail">
    <header className="page-heading research-heading"><div><span className="eyebrow">BLADE / TRADE ADVISOR</span><h1>{run?.kind==='review'?'研究复盘报告':'推荐详情'}</h1><p>{run?.kind==='review'?'对照原判断，先看结论，再核对条件变化、评估产物与证据。':'查看操作建议与判断条件。'}</p></div><Link className="button" to="/">返回工作台 ↗</Link></header>
    {error&&<p className="notice red" role="alert">{error} · 正在尝试恢复连接</p>}
    {!run&&!error&&<div className="research-loading" role="status"><span className="research-pulse"/>正在恢复研究记录…</div>}
    {run&&<>
      {run.explanation&&<p className="notice">解释问题：{run.explanation.question} · <Link to={'/workspace/research/'+run.explanation.originalResearchId}>查看原判断与固定证据 ↗</Link></p>}
      {run.review&&<p className="notice">复盘评估日：{run.review.asOf} · <Link to={'/workspace/research/'+run.review.originalResearchId}>查看原判断与证据 ↗</Link></p>}
      {run.kind==='review'&&run.delivery&&run.review?<ReviewReport key={"review-report:"+id} run={run}/>:run.delivery&&<details key={'delivery:'+id} className="research-delivery research-disclosure is-delivery" open><summary className="research-disclosure-heading"><span className="research-disclosure-mark" aria-hidden="true">✓</span><div><span className="research-section-kicker">RESEARCH RESULT</span><h2>操作建议</h2><p>操作建议、行动条件与分析依据</p></div><span className="research-count">{run.delivery.outcome==='insufficient_data'?'资料不足':active?'生成中':'结果已保存'} · {run.delivery.artifacts.length} 份产物</span><span className="research-fold-label" aria-hidden="true"/></summary><div className="research-disclosure-body"><p className="research-conclusion">{run.delivery.summary}</p>{run.delivery.outcome==='insufficient_data'&&<p className="notice">资料不足，暂无法形成操作建议。</p>}{run.delivery.outcome==='no_recommendation'&&<p className="notice">本次没有符合策略条件的推荐。</p>}{[...(run.delivery.decisionArtifact?[run.delivery.decisionArtifact]:[]),...run.delivery.artifacts.filter(a=>a.id!==run.delivery?.decisionArtifact?.id||a.revision!==run.delivery.decisionArtifact.revision)].map(a=>a.id===run.delivery?.decisionArtifact?.id&&a.revision===run.delivery.decisionArtifact.revision?<LoadedDecision key={`${a.id}:${a.revision}`} run={run} id={a.id} revision={a.revision}/>:<ArtifactReference key={`${a.id}:${a.revision}`} researchId={id} id={a.id} revision={a.revision}/>)}
        {run.kind==='research'&&run.status==='completed'&&<div className="research-result-actions"><button className="button" disabled={!!action} aria-expanded={showExplain} onClick={()=>setShowExplain(v=>!v)}>解释此结果</button><button className="button" disabled={!!action} onClick={()=>void followup('improve')}>{action==='improve'?'正在创建草稿…':'据此改进策略 ↗'}</button></div>}
        {run.kind==='research'&&run.status==='completed'&&showExplain&&<div className="panel-body"><label className="field">你想了解什么？<textarea rows={3} value={question} onChange={e=>setQuestion(e.target.value)} maxLength={4000}/></label><p className="form-help"></p><button className="button primary" disabled={!!action||!question.trim()} onClick={()=>void followup('explain')}>{action==='explain'?'正在启动…':'开始解释'}</button></div>}{actionError&&<p role="alert" className="notice red">{actionError}</p>}
      </div></details>}
      <section className={'research-overview is-'+run.status} aria-label="本次研究概览">
        <div className="research-overview-top"><div className="research-overview-title"><span className="research-status-symbol" aria-hidden="true">{active?'↗':run.status==='completed'?'✓':run.status==='failed'?'!':'−'}</span><div><span className="research-type">{run.kind==='explanation'?'结果解释':run.kind==='review'?'推荐复盘':run.kind==='trial'?'策略试跑':run.kind==='creation'?'策略创作':'策略研究'}</span><h2>{run.strategyName}</h2></div></div><span className={'research-status is-'+run.status} role="status"><span/>{statuses[run.status]}</span></div>
        <dl className="research-metadata"><div><dt>运行用时</dt><dd className="research-elapsed">{Math.floor(elapsed/60)}<small>分</small>{elapsed%60}<small>秒</small></dd></div><div><dt>策略版本</dt><dd>{run.strategyVersion===null?'草稿修订':'v'+run.strategyVersion}</dd></div><div><dt>分析模型</dt><dd>{run.model}</dd></div><div><dt>{active?'开始时间':'最后更新'}</dt><dd>{dateTime(active?run.started||run.created:run.updated)}<small>北京时间</small></dd></div></dl>
        <div className="research-overview-footer"><p>{active?'任务在后台执行，离开页面后可返回继续查看。':run.status==='canceled'?'本次执行已取消。':run.status==='failed'?'本次执行未完成。':run.kind==='creation'?'本轮创作已结束。':run.kind==='trial'?'本次试跑已结束。':run.kind==='research'&&run.delivery?'研究结果已保存。':'本次执行已结束。'}</p>{active&&<button className="button research-cancel" disabled={canceling} onClick={()=>void cancel()}>{canceling?'正在取消…':'取消本次研究'}</button>}</div>
      </section>
      {run.kind==='review'?<details key={id} className="review-fold review-execution" open={active}><summary><span>复盘执行过程<small>{active?'后台运行中，可折叠后继续浏览':'本次执行记录已保存，按需查看'}</small></span><em>{active?'正在执行':'展开记录'}</em></summary><div className="review-fold-body"><ResearchProgress id={id} compact/></div></details>:<details className="research-process" open={active}><summary>生成进度</summary><ResearchProgress key={id} id={id}/></details>}
      <ResearchQuestionPanel researchId={id} active={active}/><div className="spacer"/>
      {run.error&&<div className="research-error" role="alert"><span aria-hidden="true">!</span><div><strong>本次研究未完成</strong><p>{run.error}</p></div></div>}
      {active&&<section className="research-live" aria-label="最新研究进展"><span className="research-pulse" aria-hidden="true"/><div><div className="research-live-label"><strong>{latest?kinds[latest.kind]:run.status==='queued'?'等待后台执行':'正在研究'}</strong>{latest&&<time dateTime={latest.created}>{clock(latest.created)}</time>}</div><p aria-live="polite">{latest?.text||'正在生成推荐，完成后将展示操作建议。'}</p></div></section>}
      <details key={'journal:'+id} className="research-findings research-disclosure is-journal" open={active}><summary className="research-disclosure-heading"><span className="research-disclosure-mark" aria-hidden="true">≋</span><div><span className="research-section-kicker">RESEARCH JOURNAL</span><h2>研究过程与阶段发现</h2><p>查看分析过程与补充信息</p></div><span className="research-count">{messages.length} 条记录</span><span className="research-fold-label" aria-hidden="true"/></summary><div className="research-disclosure-body">

        {findings.map(m=><MessageCard key={m.id} researchId={id} message={m}/>)}
        {!messages.length&&<p className="research-empty">{active?'等待第一条研究进展，后续消息会自动出现在这里。':'本次没有保存业务消息。'}</p>}
        <details className="research-process"><summary><span className="research-disclosure-icon" aria-hidden="true">↗</span><span>运行过程<small>查看各阶段进展</small></span><span className="research-count">{progress.length} 条</span></summary>
          {progress.length?<ol className="research-timeline">{progress.map(m=><li key={m.id}><time dateTime={m.created}>{clock(m.created)}</time><div className="research-timeline-body"><MessageBody researchId={id} message={m}/></div></li>)}</ol>:<p className="research-empty">暂无阶段进展记录。</p>}
        </details>
      </div></details>
      <div className="research-records"><ExecutionEvents key={id} id={id} active={["queued","running"].includes(run.status)}/><details className="research-process"><summary><span className="research-disclosure-icon" aria-hidden="true">≡</span><span>输入与版本依据<small>查看本次使用的参数和策略</small></span></summary><pre className="research-input">{JSON.stringify({strategyVersionId:run.strategyVersionId,revision:run.strategyRevision,hash:run.strategyHash,input:run.input,model:run.model},null,2)}</pre></details></div>
    </>}
  </div>;
}

function MessageBody({researchId,message}:{researchId:string;message:ResearchMessage}){
  return <><p className="research-message-text">{message.text}</p>{message.blocks.length>0&&<div className="research-message-blocks">{message.blocks.map((block,index)=><ArtifactContent key={index} researchId={researchId} content={block}/>)}</div>}</>;
}
function MessageCard({researchId,message}:{researchId:string;message:ResearchMessage}){
  return <article className={'research-message kind-'+message.kind}><header><strong><span aria-hidden="true"/>{kinds[message.kind]}</strong><time dateTime={message.created}>{clock(message.created)}</time></header><MessageBody researchId={researchId} message={message}/></article>;
}
export function ExecutionEvents({id,active=true}:{id:string;active?:boolean}){
  const [open,setOpen]=useState(false);
  return <details className="research-process" onToggle={e=>setOpen(e.currentTarget.open)}><summary><span className="research-disclosure-icon" aria-hidden="true">≋</span><span>取数与计算记录<small>需要时展开查看执行明细</small></span></summary>{open&&<EventPage id={id} active={active}/>}</details>;
}
function EventPage({id,active}:{id:string;active:boolean}){
  const [cursors,setCursors]=useState([0]),after=cursors.at(-1)!,events=useResource<any[]>('/api/workspace/research/'+encodeURIComponent(id)+'/events?after='+after,active?3000:0);
  return <div className="research-event-page">{events.error&&<p role="alert">{events.error}</p>}<p className="form-help">第 {cursors.length} 页 · 每页最多 200 条记录 · 北京时间</p><ol className="research-timeline research-event-list">{events.data?.map(event=><li key={event.sequence}><time dateTime={event.created}>{clock(event.created)}</time><p>{event.text}</p></li>)}</ol>{events.data?.length===0&&<p className="research-empty">当前没有执行记录。</p>}<div className="research-pagination"><button className="button" disabled={cursors.length===1||events.loading} onClick={()=>setCursors(old=>old.slice(0,-1))}>上一页记录</button><span>第 {cursors.length} 页</span><button className="button" disabled={events.data?.length!==200||events.loading} onClick={()=>setCursors(old=>[...old,events.data!.at(-1).sequence])}>加载后续记录</button></div></div>;
}
