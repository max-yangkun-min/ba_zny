import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {Link,useNavigate,useParams} from 'react-router-dom';
import type {Research,ResearchMessage,ResearchQuestion,StrategySnapshot} from '../../shared/research';
import {ArtifactContent,ArtifactReference} from '../artifacts/Renderer';
import {api,rid,useResource} from '../v2/api';
import {Modal,Notice} from '../v2/components';
import {Button} from '../components/ui/button';
import {Textarea} from '../components/ui/textarea';
import {InputForm} from '../strategies/InputForm';
import {LoadedDecision} from '../workspace/DecisionPreview';
import ReviewReport from '../evaluation/ReviewReport';
import {ResearchQuestions} from './Questions';
import {ResearchProgress} from './Progress';
import {ExecutionEvents} from './ExecutionEvents';
import {canDiscuss,canRepeat,isActive,resultHeading} from './studio-model';
import './progress.css';
import './research.css';
import './studio.css';

const statuses={queued:'排队中',running:'研究中',completed:'已完成',failed:'未完成',canceled:'已取消'};
const date=(value:string)=>new Date(value).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
function useRecord(id:string){
 const [run,setRun]=useState<Research|null>(null),[messages,setMessages]=useState<ResearchMessage[]>([]),[error,setError]=useState('');
 useEffect(()=>{const controller=new AbortController();let timer:ReturnType<typeof setTimeout>,after=0;setRun(null);setMessages([]);setError('');
  async function load(){try{const current=await api('/api/workspace/research/'+encodeURIComponent(id),'GET',undefined,controller.signal) as Research;if(controller.signal.aborted)return;setRun(current);
   let batch:ResearchMessage[];do{batch=await api(`/api/workspace/research/${encodeURIComponent(id)}/messages?after=${after}`,'GET',undefined,controller.signal);if(controller.signal.aborted)return;if(batch.length){after=batch.at(-1)!.sequence;setMessages(old=>[...old,...batch]);}}while(batch.length===200);
   setError('');if(isActive(current))timer=setTimeout(()=>void load(),2000);
  }catch(e){if(!controller.signal.aborted){setError(e instanceof Error?e.message:'读取失败');timer=setTimeout(()=>void load(),5000);}}}void load();return()=>{controller.abort();clearTimeout(timer);};
 },[id]);return {run,messages,error,setRun};
}
export default function ResearchDetail(){const {id=''}=useParams();return <ResearchStudio key={id} id={id}/>;}
function ResearchStudio({id}:{id:string}){
 const nav=useNavigate(),record=useRecord(id),{run,messages}=record;
 const discussions=useResource<Research[]>('/api/workspace/research/'+encodeURIComponent(id)+'/discussions',2000);
 const activeDiscussion=discussions.data?.find(isActive),target=activeDiscussion||run;
 const questions=useResource<ResearchQuestion[]>('/api/workspace/research/'+encodeURIComponent(target?.id||id)+'/questions',target&&isActive(target)?2000:0);
 const pending=(target&&isActive(target)?questions.data||[]:[]).filter(q=>q.state==='pending'),replyTarget=pending.length===1&&pending[0].questions.length===1?pending[0]:null;
 const active=!!target&&isActive(target),[tab,setTab]=useState<'result'|'settings'>('result'),[pane,setPane]=useState<'chat'|'result'>('chat'),[message,setMessage]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[retry,setRetry]=useState(false),[adjust,setAdjust]=useState(false),[follow,setFollow]=useState(false);
 const log=useRef<HTMLDivElement>(null),content=useRef<HTMLDivElement>(null),requests=useRef(new Map<string,string>()),requestKey=useRef<{text:string;id:string}|null>(null);
 useLayoutEffect(()=>{if(!follow||!log.current||!content.current||pending.length)return;const bottom=()=>{if(log.current)log.current.scrollTop=log.current.scrollHeight;};bottom();const observer=new ResizeObserver(bottom);observer.observe(content.current);observer.observe(log.current);return()=>observer.disconnect();},[follow,pending.length,messages.length,discussions.data?.length]);
 async function send(text=message){if(!run||busy||!text.trim()||active&&!replyTarget)return;setBusy(true);setError('');setFollow(true);try{
  if(replyTarget&&target){const key=target.id+':'+replyTarget.toolCallId;if(!requests.current.has(key))requests.current.set(key,rid());const answer=await api('/api/workspace/research/'+target.id+'/answers','POST',{toolCallId:replyTarget.toolCallId,selections:{0:[]},custom:{0:text},requestId:requests.current.get(key)});if(answer.state!=='answered')throw new Error('回答回执正在核对，请等待更新。');await questions.reload();}
  else{if(requestKey.current?.text!==text)requestKey.current={text,id:rid()};await api('/api/workspace/research/'+id+'/explain','POST',{question:text,requestId:requestKey.current.id});requestKey.current=null;await discussions.reload();}
  setMessage('');
 }catch(e){setError(e instanceof Error?e.message:'发送失败');}finally{setBusy(false);}}
 async function stop(){if(!target||busy)return;setBusy(true);setError('');try{const next=await api('/api/workspace/research/'+target.id+'/cancel','POST',{});if(target.id===id)record.setRun(next);await discussions.reload();}catch(e){setError(e instanceof Error?e.message:'停止失败');}finally{setBusy(false);}}
 const pendingKey=pending.map(q=>q.toolCallId).join(':');
 useEffect(()=>{if(pendingKey){setFollow(false);const question=log.current?.querySelector('.research-question');if(log.current&&question)log.current.scrollTop+=question.getBoundingClientRect().top-log.current.getBoundingClientRect().top-16;}},[pendingKey]);
 return <div className={'research-studio research-pane-'+pane}>
  <nav className="research-pane-switch" aria-label="研究面板"><Button variant={pane==='chat'?'secondary':'ghost'} size="sm" onClick={()=>setPane('chat')}>研究对话</Button><Button variant={pane==='result'?'secondary':'ghost'} size="sm" onClick={()=>setPane('result')}>研究成果</Button></nav>
  <section className="research-chat" aria-label="研究对话"><header className="research-studio-toolbar"><div className="research-studio-identity"><Button asChild variant="ghost" size="icon"><Link to="/" aria-label="返回策略工作台">‹</Link></Button><h1>研究对话</h1></div><span className="research-studio-status" role="status">{pending.length&&active?'等待你的回答':target?statuses[target.status]:'读取中…'}</span></header>
   <div className="research-transcript"><div className="research-chat-log" ref={log} role="log" aria-label="研究消息" tabIndex={0} onScroll={e=>{const el=e.currentTarget;setFollow(el.scrollHeight-el.scrollTop-el.clientHeight<80);}}><div ref={content} className="research-chat-content">
    {record.error&&<Notice error>{record.error}</Notice>}{!run&&!record.error&&<p role="status">正在读取研究记录…</p>}
    {run&&<><div className="research-context-date">{date(run.created)} · 发起研究</div><div className="research-request"><strong>{run.strategyName}</strong><span>{run.explanation?.question||'按本次设置执行策略研究'}</span><Button variant="ghost" size="sm" onClick={()=>{setTab('settings');setPane('result');}}>查看本次设置 ↗</Button></div><ResearchProgress id={id} disclosure/>
    {messages.map(m=><Message key={m.id} id={id} message={m}/>)}
    {target?.id===id&&active?<ResearchQuestions researchId={id} questions={questions.data||[]} active onUpdated={()=>void questions.reload()}/>:<PastQuestions id={id}/>}
    {!isActive(run)&&<div className="research-ending"><small>{date(run.updated)} · 本轮{statuses[run.status]}</small>{run.error&&<p>{run.error}</p>}<button className="research-result-link" onClick={()=>{setTab('result');setPane('result');}}><span><strong>{resultHeading(run)}</strong><small>查看结论与本次成果</small></span><span aria-hidden="true">↗</span></button></div>}
    {discussions.data?.map(turn=><DiscussionTurn key={turn.id} run={turn} questions={target?.id===turn.id?questions.data||[]:[]} onUpdated={()=>void questions.reload()}/>)}
    {discussions.error&&<Notice error>{discussions.error}</Notice>}
    </>}
   </div></div>{!follow&&!!discussions.data?.length&&<button className="research-follow" onClick={()=>setFollow(true)}>回到最新对话 ↓</button>}</div>
   <footer className="research-composer">
    {run&&!active&&canDiscuss(run)&&<div className="research-prompts"><Button variant="outline" size="sm" disabled={busy} onClick={()=>void send(run.delivery?'请解释本次结论的主要依据和成立条件。':'为什么没有生成结果？')}>{run.delivery?'解释判断依据':'为什么没有生成结果？'}</Button><Button variant="outline" size="sm" disabled={busy} onClick={()=>void send('根据本次记录，下一步该怎么做？')}>下一步该怎么做？</Button></div>}
    {active&&<div className="research-composer-state"><span>{pending.length?'请回答问题后继续研究':'正在研究，进展会显示在对话中'}</span><Button variant="ghost" size="sm" disabled={busy} onClick={()=>void stop()}>停止本轮</Button></div>}
    {(error||questions.error)&&<Notice error>{error||questions.error}</Notice>}
    <label className="sr-only" htmlFor="research-message">研究问题或补充回答</label><Textarea id="research-message" rows={3} maxLength={4000} value={message} onChange={e=>setMessage(e.target.value)} disabled={!run||active&&!replyTarget||!active&&!canDiscuss(run)} placeholder={active?(replyTarget?'补充回答，继续当前研究…':pending.length?'请在问题卡片中逐项回答':'研究进行中…'):'询问本次结果，或继续讨论判断依据…'} onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();void send();}}}/>
    <div className="research-composer-actions"><span>Enter 发送 · Shift + Enter 换行</span><Button size="sm" disabled={busy||!message.trim()||!run||active&&!replyTarget||!active&&!canDiscuss(run)} onClick={()=>void send()}>{busy?'发送中…':replyTarget?'发送回答':'发送'}</Button></div>
   </footer>
  </section>
  <section className="research-result-pane" aria-label="研究成果"><header className="research-studio-toolbar"><div className="research-studio-identity"><h2>{run?.strategyName||'研究成果'}</h2><span>{run?date(run.created).split(' ')[0]:''}</span></div>{run&&canRepeat(run)&&<Button onClick={()=>{setAdjust(false);setRetry(true);}}>重新研究</Button>}</header>
   <div className="research-result-tabs" role="tablist" aria-label="研究视图">{(['result','settings'] as const).map(key=><button key={key} role="tab" id={'research-tab-'+key} aria-controls={'research-panel-'+key} aria-selected={tab===key} onClick={()=>setTab(key)}>{key==='result'?'研究结果':'本次设置'}</button>)}</div>
   <div className="research-result-scroll">{run?<article className="research-paper" role="tabpanel" id={'research-panel-'+tab} aria-labelledby={'research-tab-'+tab}>{tab==='result'?<Result run={run} lastMessage={messages.filter(m=>m.kind!=='user').at(-1)?.text} onAdjust={()=>{setAdjust(true);setRetry(true);}} onAsk={()=>{setPane('chat');document.getElementById('research-message')?.focus();}}/>:<Settings run={run}/>}</article>:<p role="status">{record.error||'正在读取成果…'}</p>}</div>
  </section>
  {retry&&run&&<RepeatDialog run={run} adjust={adjust} onClose={()=>setRetry(false)} onStarted={next=>nav('/workspace/research/'+next)}/>}
 </div>;
}
function Message({id,message}:{id:string;message:ResearchMessage}){return <article className={'research-chat-message '+(message.kind==='user'?'user':'assistant')}><p>{message.text}</p>{message.blocks.map((block,i)=><ArtifactContent key={i} researchId={id} content={block}/>)}</article>;}
function PastQuestions({id}:{id:string}){const data=useResource<ResearchQuestion[]>('/api/workspace/research/'+id+'/questions');return data.data?.length?<details className="research-past-questions"><summary>本轮确认记录 · 已结束</summary>{data.data.map(q=><div key={q.toolCallId}>{q.questions.map((item,i)=><p key={i}><strong>{item.question}</strong><br/>{q.state==='answered'?[...(q.answer?.selections[i]||[]).map(n=>item.options[n]?.label),q.answer?.custom[i]].filter(Boolean).join('；'):q.state==='pending'?'本轮结束前未收到确认。':'回答回执未确认。'}</p>)}</div>)}</details>:null;}
function DiscussionTurn({run,questions,onUpdated}:{run:Research;questions:ResearchQuestion[];onUpdated:()=>void}){
 const data=useRecord(run.id);return <section className="research-discussion-turn" aria-label="后续讨论"><div className="research-chat-message user">{run.explanation?.question}</div><ResearchProgress id={run.id} disclosure/>{data.messages.map(m=><Message key={m.id} id={run.id} message={m}/>)}{isActive(run)?<ResearchQuestions researchId={run.id} questions={questions} active onUpdated={onUpdated}/>:<PastQuestions id={run.id}/>}{run.delivery&&<><p className="research-discussion-conclusion">{run.delivery.summary}</p>{run.delivery.artifacts.map(a=><ArtifactReference key={a.id+':'+a.revision} researchId={run.id} id={a.id} revision={a.revision}/>)}</>}{(run.error||data.error)&&<p role="alert" className="research-discussion-error">{run.error||data.error}</p>}</section>;
}
function Result({run,lastMessage,onAdjust,onAsk}:{run:Research;lastMessage?:string;onAdjust:()=>void;onAsk:()=>void}){
 const delivery=run.delivery,active=isActive(run);return <><div className="research-paper-eyebrow"><span>{run.kind==='review'?'研究复盘':run.kind==='explanation'?'结果解释':'研究结果'}</span><span className="research-paper-badge">{statuses[run.status]}</span></div><h1>{resultHeading(run)}</h1>
 {run.explanation&&<p className="research-original-link">解释问题：{run.explanation.question} · <Link to={'/workspace/research/'+run.explanation.originalResearchId}>查看原研究 ↗</Link></p>}
 {run.review&&<p className="research-original-link">评估日：{run.review.asOf} · <Link to={'/workspace/research/'+run.review.originalResearchId}>查看原研究 ↗</Link></p>}
 {delivery?<>{run.kind==='review'&&run.review?<ReviewReport run={run}/>:<><p className="research-paper-lead">{delivery.summary}</p>{delivery.outcome==='insufficient_data'&&<p className="research-result-note">资料不足，尚不能形成完整操作建议。</p>}{[...(delivery.decisionArtifact?[delivery.decisionArtifact]:[]),...delivery.artifacts.filter(a=>a.id!==delivery.decisionArtifact?.id||a.revision!==delivery.decisionArtifact.revision)].map(a=>a.id===delivery.decisionArtifact?.id&&a.revision===delivery.decisionArtifact.revision?<LoadedDecision key={a.id+':'+a.revision} run={run} id={a.id} revision={a.revision}/>:<ArtifactReference key={a.id+':'+a.revision} researchId={run.id} id={a.id} revision={a.revision}/>)}</>}</>:<><p className="research-paper-lead">{active?'研究进展与需要确认的问题会显示在左侧，正式结论保存在这里。':run.error||'本轮已经结束，尚未保存正式研究结论。'}</p><div className="research-result-note"><strong>{active?'等待研究成果':'当前如何操作'}</strong><p>{active?'尚未生成正式结果。':'本次没有可供执行的正式建议。请先查看结束原因，再决定是否重新研究。'}</p></div></>}
 {!delivery&&lastMessage&&<section className="research-last-finding"><h3>本轮最后进展</h3><p>{lastMessage}</p></section>}
 <section className="research-next"><h3>{active?'本轮研究':'下一步'}</h3><div className="research-paper-actions">{canRepeat(run)&&<Button variant="outline" onClick={onAdjust}>调整设置后重新研究</Button>}{canDiscuss(run)&&<Button variant="ghost" onClick={onAsk}>询问结果原因 ↗</Button>}{active&&<p>可以在左侧查看最新进展或停止本轮研究。</p>}</div></section>
 <details className="research-paper-details"><summary>查看执行详情与结束原因</summary><dl><dt>开始时间</dt><dd>{date(run.started||run.created)}</dd><dt>最后更新</dt><dd>{date(run.updated)}</dd><dt>分析模型</dt><dd>{run.model}</dd><dt>状态</dt><dd>{statuses[run.status]}</dd></dl>{run.error&&<p>{run.error}</p>}<ExecutionEvents id={run.id} active={active}/></details><footer className="research-paper-footer">{date(run.updated)} · 北京时间</footer></>;
}
function Settings({run}:{run:Research}){
 const pack=useResource<StrategySnapshot>('/api/workspace/strategies/'+encodeURIComponent(run.strategyVersionId||'')+'?revision='+encodeURIComponent(run.strategyRevision));
 return <><div className="research-paper-eyebrow">本次研究使用的设置</div><h1>{run.strategyName}</h1><p className="research-paper-lead">{run.strategyVersion===null?'草稿修订':'策略版本 v'+run.strategyVersion}</p>{pack.error&&<Notice error>{pack.error}</Notice>}{pack.data?<fieldset disabled className="research-settings"><InputForm schema={pack.data.manifest.inputSchema} value={run.input} onChange={()=>{}}/></fieldset>:<p role="status">正在读取本次设置…</p>}<details className="research-paper-details"><summary>输入与版本依据</summary><pre>{JSON.stringify({strategyVersionId:run.strategyVersionId,revision:run.strategyRevision,hash:run.strategyHash,input:run.input,model:run.model},null,2)}</pre></details></>;
}
function RepeatDialog({run,adjust,onClose,onStarted}:{run:Research;adjust:boolean;onClose:()=>void;onStarted:(id:string)=>void}){
 const [input,setInput]=useState<Record<string,any>>(structuredClone(run.input)),[busy,setBusy]=useState(false),[error,setError]=useState(''),request=useRef<{body:string;id:string}|null>(null);
 const pack=useResource<StrategySnapshot>('/api/workspace/strategies/'+encodeURIComponent(run.strategyVersionId!)+'?revision='+encodeURIComponent(run.strategyRevision));
 async function submit(){if(busy)return;setBusy(true);setError('');try{const body=JSON.stringify(input);if(request.current?.body!==body)request.current={body,id:rid()};const next=await api('/api/workspace/research/'+run.id+'/retry','POST',{input,requestId:request.current.id});onStarted(next.id);}catch(e){setError(e instanceof Error?e.message:'研究启动失败');}finally{setBusy(false);}}
 return <Modal title={adjust?'调整本次研究设置':'重新研究'} onClose={()=>{if(!busy)onClose();}}><form className="research-repeat-form" onSubmit={e=>{e.preventDefault();void submit();}}><p>{adjust?'使用调整后的设置发起新一次研究。':'沿用本次策略修订和参数，开始新的研究。'}</p>{pack.data?<fieldset disabled={busy||!adjust}><InputForm schema={pack.data.manifest.inputSchema} value={input} onChange={setInput}/></fieldset>:<p role="status">正在读取本次设置…</p>}{(error||pack.error)&&<Notice error>{error||pack.error}</Notice>}<div className="research-paper-actions"><Button variant="outline" type="button" disabled={busy} onClick={onClose}>取消</Button><Button type="submit" disabled={busy||!pack.data}>{busy?'启动中…':'开始新研究'}</Button></div></form></Modal>;
}
