import {lazy,Suspense,useCallback,useEffect,useRef,useState} from 'react';
import {useNavigate,useSearchParams} from 'react-router-dom';
import {api,rid,useResource} from './api';
import {Notice} from './components';
import Questions from './Questions';
import {useRun} from './useRun';

const StrategyReply=lazy(()=>import('./StrategyReply'));
type Clarification={question:string;options:string[];multiSelect?:boolean};
type Turn={job_id:string;content:string;reply:string;questions:Clarification[];status:string;error?:string;created:string;model?:string;draft_id?:string;change_summary:string[]};
const answerLine=(question:Clarification,option:string)=>`${question.question.replace(/\s+/g,' ').trim()}：${option.replace(/\s+/g,' ').trim()}`;
const allowsMultiple=(question:Clarification)=>question.multiSelect??/可多选|多项选择|多选/.test(question.question);
const delegated=(option:string)=>/^(你来定|由你|交给你|自行决定|帮我决定)/.test(option.trim());
type Chat={id:string;title:string;draft_id?:string;turns:Turn[];active_job_id:string|null};
const statuses:Record<string,string>={queued:'已排队',running:'正在思考与创作',completed:'已回复',failed:'本轮未完成',canceled:'已停止'};
type Props={draftId?:string;disabled:boolean;saveDraft:()=>Promise<any>;onDraft:(draft:any)=>void;onBusy:(busy:boolean)=>void};

export default function CreationChat({disabled,saveDraft,onDraft,onBusy}:Props){
  const nav=useNavigate(),[search]=useSearchParams(),chatId=search.get('chat'),list=useResource<any[]>('/api/creation-chats',10000),catalog=useResource<any>('/api/integrations/ba/models'),settings=useResource<any>('/api/settings');
  const [selectedModel,setSelectedModel]=useState('');
  const [chat,setChat]=useState<Chat|null>(null),[content,setContent]=useState(''),[pending,setPending]=useState(false),[loading,setLoading]=useState(false),[syncing,setSyncing]=useState(false),[error,setError]=useState(''),[fetchError,setFetchError]=useState(''),[stopping,setStopping]=useState(false);
  const epoch=useRef(0),appliedDraft=useRef(''),sending=useRef(false),request=useRef<{key:string;id:string}|null>(null),composer=useRef<HTMLTextAreaElement>(null),onDraftRef=useRef(onDraft),navRef=useRef(nav),transcript=useRef<HTMLDivElement>(null);
  onDraftRef.current=onDraft;navRef.current=nav;
  const active=Boolean(chat?.active_job_id),locked=disabled||pending||active||loading||syncing||Boolean(chatId&&!chat);
  const models=(Array.isArray(catalog.data?.models)?catalog.data.models:[]).filter((m:any)=>typeof m.id==='string'&&m.id.trim());
  const configuredModel=settings.data?.user.model||settings.data?.defaultModel||catalog.data?.default||'';
  const unavailable=(model:string)=>!models.some((m:any)=>m.id===model)||catalog.data?.unavailableModelIds?.includes(model)||catalog.data?.unavailableProviderIds?.includes(model.split('::')[0]);
  const configuredUnavailable=Boolean(catalog.data&&settings.data&&configuredModel&&unavailable(configuredModel));
  const modelLoading=catalog.loading||settings.loading,modelError=catalog.error||settings.error;
  const modelBlocked=modelLoading||Boolean(modelError)||Boolean(selectedModel?unavailable(selectedModel):configuredUnavailable);
  const selectedLines=new Set((chat?.turns||[]).flatMap(turn=>(turn.questions||[]).flatMap(question=>question.options.map(option=>answerLine(question,option)))).filter(line=>content.split(/\r?\n/).includes(line)));
  useEffect(()=>{onBusy(pending||active||loading||syncing);return()=>onBusy(false);},[pending,active,loading,syncing,onBusy]);
  const apply=useCallback(async(next:Chat,version:number)=>{
    if(epoch.current!==version)return;setChat(next);
    if(next.draft_id&&appliedDraft.current!==next.draft_id){
      setSyncing(true);try{
      const draft=await api(`/api/strategies/drafts/${next.draft_id}`);
      if(epoch.current!==version)return;appliedDraft.current=next.draft_id;onDraftRef.current(draft);
      navRef.current(`/editor/${draft.id}?chat=${encodeURIComponent(next.id)}`,{replace:true});
      }finally{if(epoch.current===version)setSyncing(false);}
    }
  },[]);
  useEffect(()=>{
    const version=++epoch.current;appliedDraft.current='';setChat(null);setError('');setFetchError('');setSyncing(false);setLoading(Boolean(chatId));let live=true,inFlight=false;
    const load=async()=>{if(!chatId||inFlight)return;inFlight=true;try{const next=await api(`/api/creation-chats/${chatId}`);if(live)await apply(next,version);if(live)setFetchError('');}catch(e){if(live)setFetchError((e as Error).message);}finally{inFlight=false;if(live)setLoading(false);}};
    void load();const timer=chatId?setInterval(()=>void load(),1500):null;return()=>{live=false;if(timer)clearInterval(timer);};
  },[chatId,apply]);
  useEffect(()=>{if(transcript.current)transcript.current.scrollTop=transcript.current.scrollHeight;},[chat?.turns.length]);
  async function send(){
    if(sending.current||locked||modelBlocked||!content.trim())return;sending.current=true;setPending(true);setError('');const message=content.trim();
    try{
      const saved=await saveDraft();let current=chat;
      if(!current){current=await api('/api/creation-chats','POST',{draft_id:saved?.id});setChat(current);appliedDraft.current=saved?.id||'';nav(`/editor${saved?.id?`/${saved.id}`:''}?chat=${encodeURIComponent(current!.id)}`,{replace:true});}
      const key=JSON.stringify([current!.id,message,saved?.id,selectedModel]);if(request.current?.key!==key)request.current={key,id:rid()};
      const job=await api(`/api/creation-chats/${current!.id}/messages`,'POST',{content:message,draft_id:saved?.id,model:selectedModel||undefined,request_id:request.current!.id});
      request.current=null;setContent('');setChat(c=>({...current!,...c,active_job_id:job.id}));await list.reload();
      const version=epoch.current;await apply(await api(`/api/creation-chats/${current!.id}`),version);
    }catch(e){setError((e as Error).message);}finally{sending.current=false;setPending(false);}
  }
  async function stop(){if(!chat?.active_job_id||stopping)return;setStopping(true);setError('');try{await api(`/api/runs/${chat.active_job_id}/cancel`,'POST',{});await apply(await api(`/api/creation-chats/${chat.id}`),epoch.current);}catch(e){setError((e as Error).message);}finally{setStopping(false);}}
  function choose(question:Clarification,option:string){setContent(previous=>{
    const lines=previous.split(/\r?\n/),options=question.options,known=options.map(value=>answerLine(question,value));
    const wasSelected=lines.includes(answerLine(question,option));
    let next=allowsMultiple(question)?options.filter(value=>lines.includes(answerLine(question,value))):[];
    if(wasSelected)next=next.filter(value=>value!==option);
    else if(!allowsMultiple(question)||delegated(option))next=[option];
    else next=[...next.filter(value=>!delegated(value)),option];
    const remainder=lines.filter(line=>!known.includes(line)).join('\n');return [remainder,...options.filter(value=>next.includes(value)).map(value=>answerLine(question,value))].filter(Boolean).join('\n');
  });}
  function clearChoices(){setContent(previous=>previous.split(/\r?\n/).filter(line=>!selectedLines.has(line)).join('\n'));}
  function switchChat(next:string){setContent('');request.current=null;nav(next?`/editor?chat=${encodeURIComponent(next)}`:'/editor');}
  return <section className="panel chat creation-chat"><div className="panel-head"><div><h2>✦ 策略创作助手</h2><small>讨论 · 澄清 · 生成 · 迭代</small></div><button className="button" disabled={disabled||pending||active||loading} onClick={()=>switchChat('')}>新对话</button></div>
    <div className="creation-chat-history"><label className="field">恢复历史对话<select aria-label="恢复历史对话" value={chatId||''} disabled={locked} onChange={e=>switchChat(e.target.value)}><option value="">新的策略讨论</option>{chatId&&!list.data?.some(c=>c.id===chatId)&&<option value={chatId}>{chat?.title||'当前对话'}</option>}{list.data?.map(c=><option key={c.id} value={c.id}>{c.title||'策略讨论'}</option>)}</select></label>{list.error&&<p role="alert" className="creation-inline-error">对话列表加载失败：{list.error}</p>}</div>
    <div className="chat-body creation-chat-body" ref={transcript} aria-label="策略创作对话记录">
      {!chat?.turns.length&&<div className="creation-welcome"><h3>想找怎样的股票机会？</h3><p>可以先说一个想法。条件不清楚时，助手会与你确认；已有草稿也可以继续讨论修改。</p><p className="form-help">当前支持日 K、报价、交易日历、行业目录和当前成员。未核实的历史新闻、财务与历史行业成员不能作为已具备能力。</p></div>}
      {loading&&<p className="form-help" role="status">正在恢复完整对话与草稿…</p>}
      {chat?.turns.map((turn,index)=><div className="creation-turn" key={turn.job_id}><article className="chat-message user"><small>你 · {new Date(turn.created).toLocaleString('zh-CN')}</small><div>{turn.content}</div></article><article className="chat-message assistant"><small>策略助手 · {statuses[turn.status]||turn.status}{turn.model?` · ${turn.model}`:''}</small>{turn.reply?<Suspense fallback={<div className="strategy-reply-loading" role="status">正在整理回复格式…</div>}><StrategyReply text={turn.reply}/></Suspense>:['queued','running'].includes(turn.status)?<p role="status">{turn.status==='queued'?'本轮已排队，等待智能体处理。':'正在阅读你的要求与当前草稿，真实回复将在保存后显示。'}</p>:!turn.error&&<p>本轮没有保存回复，可补充要求后继续。</p>}{turn.change_summary?.length>0&&<div className="creation-change-summary"><strong>本轮策略变更</strong><ul>{turn.change_summary.map((text,i)=><li key={i}>{text}</li>)}</ul>{turn.draft_id&&<span className="tag green">已生成新草稿 · 仍需验证</span>}</div>}{turn.questions?.map((question,q)=><ClarificationCard key={q} question={question} content={content} disabled={locked} onChoose={choose}/>)}{turn.questions?.length>0&&<p className="form-help">选中后会立即标记，并加入待发送内容；确认后再发送，也可以直接自由回答。</p>}{turn.error&&<div role="alert" className="creation-inline-error">{turn.error}</div>}{['failed','canceled'].includes(turn.status)&&<button className="text-button" disabled={locked} onClick={()=>{setContent(turn.content);composer.current?.focus();}}>将本轮要求填回输入框</button>}{index===chat.turns.length-1&&chat.active_job_id===turn.job_id&&<Questions jobId={turn.job_id}/>}</article></div>)}
    </div>
    {(chat?.active_job_id||chat?.turns.at(-1)?.job_id)&&<CreationProgress key={chat.active_job_id||chat.turns.at(-1)!.job_id} jobId={chat.active_job_id||chat.turns.at(-1)!.job_id}/>}
    {(error||fetchError)&&<div className="creation-chat-error"><Notice error>{error||fetchError}</Notice></div>}
    <div className="creation-chat-history"><label className="field">本轮模型<select aria-label="本轮模型" value={selectedModel} disabled={locked||modelLoading||Boolean(modelError)} onChange={e=>setSelectedModel(e.target.value)}><option value="">沿用配置{configuredModel?` · ${configuredModel}`:''}</option>{models.map((model:any)=><option key={model.id} value={model.id} disabled={Boolean(unavailable(model.id))}>{model.label||model.name||model.id}{unavailable(model.id)?'（不可用）':''}</option>)}</select></label><p className="form-help">仅影响随后发送的新轮次，不修改你的默认模型或已有任务。</p>{modelLoading&&<p className="form-help" role="status">正在核验授权账号的模型目录…</p>}{configuredUnavailable&&!selectedModel&&<p className="creation-inline-error" role="alert">配置中的默认模型 {configuredModel} 当前不可用。请手动选择本轮模型后发送；系统不会自动切换。</p>}{modelError&&<p className="creation-inline-error" role="alert">模型配置或目录读取失败：{modelError}。历史对话仍可查看。<button type="button" className="text-button" disabled={locked} onClick={()=>{void catalog.reload();void settings.reload();}}>重新读取模型</button></p>}</div>
    <form className="chat-input creation-composer" onSubmit={e=>{e.preventDefault();void send();}}>{selectedLines.size>0&&<div className="creation-selection-summary"><span role="status" aria-live="polite">✓ 已选择 {selectedLines.size} 项，尚未发送</span><div><button className="text-button" type="button" onClick={()=>composer.current?.focus()}>查看待发送内容</button><button className="text-button" type="button" disabled={locked} onClick={clearChoices}>清空选项</button></div></div>}<label className="field" htmlFor="creation-message">{chat?.turns.length?'继续讨论或修改策略':'你的策略想法'}<textarea id="creation-message" ref={composer} value={content} maxLength={12000} disabled={disabled||pending||active||loading} onChange={e=>setContent(e.target.value)} placeholder="例如：我想找上升趋势中的缩量回踩。请先帮我确认判断条件，再生成草稿。"/></label><div className="actions"><small>{active?'本轮运行中，可以停止后继续讨论。':'发送前会保存当前草稿，不消耗推荐额度。'}</small>{active?<button className="button" type="button" disabled={stopping} onClick={()=>void stop()}>{stopping?'正在停止…':'停止本轮'}</button>:<button className="button primary" disabled={locked||modelBlocked||!content.trim()}>{pending?'正在发送…':'发送给助手 ↗'}</button>}</div><p className="form-help creation-context-note">完整对话持续保存；每轮模型读取最近 8 轮与当前草稿。</p></form>
  </section>;
}

function CreationProgress({jobId}:{jobId:string}){
  const {job,events,error}=useRun(jobId),[now,setNow]=useState(Date.now()),[count,setCount]=useState(50);
  const active=job&&['queued','running'].includes(job.status),latest=events.at(-1);
  useEffect(()=>{if(!active)return;setNow(Date.now());const timer=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(timer);},[active]);
  const seconds=job?Math.max(0,Math.floor(((active?now:Date.parse(job.updated))-Date.parse(job.started||job.created))/1000)):0;
  return <div className="creation-progress"><div className="creation-progress-caption"><span>{active?'本轮真实进展':'本轮运行记录'}</span><strong>{seconds>=60?`${Math.floor(seconds/60)}分${seconds%60}秒`:`${seconds}秒`}</strong></div>{latest&&<p className="form-help" role="status">{latest.message}</p>}{error&&<p className="creation-inline-error" role="alert">过程读取失败：{error}</p>}<details><summary>查看运行过程 · {events.length} 条</summary>{events.length>count&&<button type="button" className="text-button" onClick={()=>setCount(n=>n+50)}>加载更早记录（还有 {events.length-count} 条）</button>}<ol className="creation-event-list">{events.slice(-count).map(event=><li key={event.sequence}><time>{new Date(event.created).toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})}</time><span>{event.message}</span></li>)}</ol>{!events.length&&<p className="form-help">正在读取已保存的业务事件…</p>}</details></div>;
}

function ClarificationCard({question,content,disabled,onChoose}:{question:Clarification;content:string;disabled:boolean;onChoose:(q:Clarification,option:string)=>void}){
 const multi=allowsMultiple(question),selected=question.options.filter(option=>content.split(/\r?\n/).includes(answerLine(question,option)));
 return <div className="creation-clarification"><div className="clarification-heading"><strong>{question.question}</strong><span className="clarification-mode">{multi?'可多选':'单选'}</span></div><div className="clarification-options" role="group" aria-label={question.question}>{question.options.map((option,i)=>{const checked=selected.includes(option);return <button type="button" key={i} className={`clarification-option ${checked?'is-selected':''}`} aria-pressed={checked} disabled={disabled} onClick={()=>onChoose(question,option)}><span className="clarification-indicator" aria-hidden="true">{checked?'✓':''}</span><span>{option}</span>{checked&&<em>已选</em>}</button>;})}</div><div className={`clarification-feedback ${selected.length?'has-selection':''}`} role="status" aria-live="polite">{selected.length?`✓ 已选 ${selected.length} 项，已加入待发送内容；再次点击可取消`:(multi?'可选择多项；选择“你来定”会替换具体选项':'选择一项，可随时更换或再次点击取消')}</div></div>;
}
