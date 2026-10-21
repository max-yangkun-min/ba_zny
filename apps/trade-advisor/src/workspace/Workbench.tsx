import {lazy,Suspense,useRef,useState} from 'react';
import {Link,useLocation,useNavigate,useSearchParams} from 'react-router-dom';
import type {Research} from '../../shared/research';
import {api,rid,useResource} from '../v2/api';
import {Modal,Notice} from '../v2/components';
import {Button} from '../components/ui/button';
import {Input} from '../components/ui/input';
import {Textarea} from '../components/ui/textarea';
import {Select,SelectContent,SelectItem,SelectTrigger,SelectValue} from '../components/ui/select';
import {InputForm,inputDefaults} from '../strategies/InputForm';
import {belongsTo,groupStrategies,type Strategy} from './model';

const ResultDialog=lazy(()=>import('./Results'));
const DecisionPreview=lazy(()=>import('./DecisionPreview').then(m=>({default:m.DecisionPreview})));
const date=(value:string)=>new Date(value).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
const statuses={queued:'排队中',running:'正在生成推荐',completed:'已完成',failed:'未完成',canceled:'已取消'};
export default function Workbench(){
  const nav=useNavigate(),location=useLocation(),[search,setSearch]=useSearchParams(),list=useResource<Strategy[]>('/api/workspace/strategies'),runs=useResource<Research[]>('/api/workspace/research',3000);
  const selected=search.get('strategy')||'all';
  const [query,setQuery]=useState(''),[error,setError]=useState(''),[editing,setEditing]=useState(false);
  const [launch,setLaunch]=useState<{strategy:Strategy;input?:Record<string,unknown>}|null>(null),[detail,setDetail]=useState<Research|null>(null),[limit,setLimit]=useState(10);
  const groups=groupStrategies(list.data||[]),group=groups.find(g=>g.id===selected),strategy=group?.strategy;
  const recommendations=(runs.data||[]).filter(r=>r.kind==='research'),scope=group?recommendations.filter(r=>belongsTo(r,group.versions)):recommendations;
  const results=scope.filter(r=>r.delivery),visible=results.filter(r=>[r.strategyName,r.delivery?.summary,JSON.stringify(r.input)].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const published=group?.versions.find(s=>s.version!==null),allPublished=groups.flatMap(g=>g.versions.filter(s=>s.version!==null));
  function select(id:string){setSearch(id==='all'?{}:{strategy:id});setQuery('');setLimit(10);}
  async function edit(s:Strategy){if(editing)return;setEditing(true);setError('');try{
    const draft=s.version!==null?await api('/api/workspace/strategies/'+s.id+(s.source==='builtin'?'/copy':'/edit'),'POST',{requestId:rid()}):s;
    const conversation=await api('/api/workspace/conversations','POST',{draftId:draft.id,requestId:rid()});nav('/workspace/create/'+conversation.id);
  }catch(e){setError(e instanceof Error?e.message:'创作未能打开，请重试');}finally{setEditing(false);}}
  function repeat(r:Research){const original=list.data?.find(s=>s.id===r.strategyVersionId);if(original){setDetail(null);setLaunch({strategy:original,input:structuredClone(r.input)});}else setError('该推荐的策略版本已不可用，请选择其他版本。');}
  const item=(id:string,name:string,count:number)=><Button variant={id===selected?'secondary':'ghost'} type="button" key={id} className={'strategy-choice '+(id===selected?'active':'')} aria-pressed={id===selected} onClick={()=>select(id)}><span>{name}</span><small>{count}</small></Button>;
  return <div className="strategy-workbench">
    <aside className="strategy-navigation" aria-label="策略导航"><h2>策略工作台</h2>
      {item('all','全部推荐',recommendations.filter(r=>r.delivery).length)}
      {(['private','builtin'] as const).map(source=><div key={source} className="strategy-choice-group"><h3>{source==='private'?'我的策略':'平台内置'}</h3>{groups.filter(g=>source==='builtin'?g.strategy.source==='builtin':g.strategy.source!=='builtin').map(g=>item(g.id,g.strategy.manifest.name,recommendations.filter(r=>r.delivery&&belongsTo(r,g.versions)).length))}</div>)}
      <Button asChild variant="outline" className="mt-5 w-full"><Link to="/workspace/create">＋ 创作策略</Link></Button>
    </aside>
    <div className="strategy-workspace">{location.state?.published?.strategyId===selected&&<p className="notice" role="status">策略已发布 · v{location.state.published.version}</p>}
      <header className="strategy-overview"><div className="strategy-overview-top"><div><h1>{strategy?.manifest.name||'全部推荐'}</h1>{strategy?.source==='builtin'&&<span className="strategy-origin">平台内置</span>}</div><div className="actions">
        {strategy&&<Button variant="ghost" disabled={editing} onClick={()=>void edit(strategy)}>{editing?'正在打开…':strategy.source==='builtin'?'创建私有副本':'继续创作'}</Button>}
        <Button className="recommend-button" disabled={list.loading||!(published||(!group&&allPublished[0]))} onClick={()=>setLaunch({strategy:(published||allPublished[0])!})}>获取推荐</Button>
      </div></div><p>{strategy?.manifest.description||'查看操作建议、行动条件与退出计划。'}</p>{strategy&&!published&&<p>继续完善并发布策略后，即可获取推荐。</p>}</header>
      {(error||list.error||runs.error)&&<Notice error>{error||list.error||runs.error}</Notice>}
      <section aria-labelledby="recommendations-title"><div className="section-heading"><h2 id="recommendations-title">操作建议 <small>{visible.length} 份</small></h2><Input className="max-w-xs" aria-label="搜索推荐" placeholder="搜索结论、行业或证券" value={query} onChange={e=>{setQuery(e.target.value);setLimit(10);}}/></div>
        {runs.loading||list.loading?<p role="status">正在读取推荐…</p>:visible.slice(0,limit).map(r=><article className="recommendation-card" key={r.id}><header><h3>{r.strategyName}</h3><time dateTime={r.updated}>{date(r.updated)}</time></header><p className="result-conclusion">{r.delivery!.summary}</p>{r.status!=='completed'&&<p className="text-xs text-muted-foreground">{statuses[r.status]}{r.delivery?.outcome==='insufficient_data'?' · 资料不足，尚未形成操作建议':''}</p>}
          {r.delivery?.decisionArtifact&&<Suspense fallback={<p role="status">正在读取操作建议…</p>}><DecisionPreview run={r}/></Suspense>}
          <footer><span>生成时间 {date(r.updated)}{typeof r.input.asOf==='string'?' · 资料日期 '+r.input.asOf:''}</span><div className="actions"><Button variant="outline" disabled={!list.data?.some(s=>s.id===r.strategyVersionId)} onClick={()=>repeat(r)}>更新推荐</Button><Button  onClick={()=>setDetail(r)}>查看操作建议 →</Button></div></footer>
        </article>)}
        {!runs.loading&&!list.loading&&!visible.length&&<div className="recommendation-empty"><h3>{query?'没有找到匹配的推荐':'还没有操作建议'}</h3><p>{query?'试试其他关键词。':strategy&&!published?'继续创作并发布策略，开始第一次推荐。':'选择策略并获取推荐，操作建议将保存在这里。'}</p>{query?<Button variant="outline" onClick={()=>setQuery('')}>清空搜索</Button>:strategy&&!published?<Button  disabled={editing} onClick={()=>void edit(strategy)}>继续创作</Button>:<Button  disabled={!allPublished.length} onClick={()=>setLaunch({strategy:published||allPublished[0]})}>获取第一份推荐</Button>}</div>}
        {visible.length>limit&&<Button variant="outline" onClick={()=>setLimit(v=>v+10)}>加载更多推荐</Button>}
      </section>
      <details className="workbench-activity"><summary>运行记录</summary>{scope.filter(r=>r.status!=='completed'||!r.delivery).map(r=><div className="run-row" key={r.id}><div><strong>{r.strategyName}</strong><small>{date(r.created)}</small></div><span>{statuses[r.status]}</span><Button asChild variant="ghost"><Link to={'/workspace/research/'+r.id}>查看进展 →</Link></Button></div>)}<Button asChild variant="ghost"><Link to="/archive/workbench">查看旧版记录</Link></Button></details>
    </div>
    {launch&&<LaunchDialog key={launch.strategy.id} initial={launch} versions={allPublished} onClose={()=>setLaunch(null)} onStarted={id=>nav('/workspace/research/'+id)}/>}
    {detail&&<Suspense fallback={<Notice>正在打开推荐…</Notice>}><ResultDialog run={detail} onClose={()=>setDetail(null)} onRepeat={list.data?.some(s=>s.id===detail.strategyVersionId)?()=>repeat(detail):undefined}/></Suspense>}
  </div>;
}
function LaunchDialog({initial,versions,onClose,onStarted}:{initial:{strategy:Strategy;input?:Record<string,unknown>};versions:Strategy[];onClose:()=>void;onStarted:(id:string)=>void}){
  const settings=useResource<any>('/api/settings'),catalog=useResource<{models:{id:string;label?:string}[];default?:string}>('/api/models');
  const [strategy,setStrategy]=useState(initial.strategy),[input,setInput]=useState<Record<string,unknown>>(initial.input||inputDefaults(initial.strategy.manifest.inputSchema));
  const [raw,setRaw]=useState(()=>JSON.stringify(input,null,2)),[model,setModel]=useState<string|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const receipt=useRef<{body:string;id:string}|null>(null),chosenModel=model??(settings.data?.user.model||settings.data?.defaultModel||catalog.data?.default||'');
  const validModel=catalog.data?.models.some(m=>m.id===chosenModel);
  function change(next:Record<string,unknown>){setInput(next);setRaw(JSON.stringify(next,null,2));setError('');}
  function choose(id:string){const s=versions.find(s=>s.id===id)!;setStrategy(s);change(inputDefaults(s.manifest.inputSchema));}
  async function submit(){if(busy)return;setError('');try{
    const parameters=JSON.parse(raw);if(!parameters||typeof parameters!=='object'||Array.isArray(parameters))throw new Error('请填写有效的参数对象。');
    const body={versionId:strategy.id,input:parameters,model:chosenModel},serialized=JSON.stringify(body);if(receipt.current?.body!==serialized)receipt.current={body:serialized,id:rid()};
    setBusy(true);const run=await api('/api/workspace/research','POST',{...body,requestId:receipt.current!.id});onStarted(run.id);
  }catch(e){setError(e instanceof Error?e.message:'推荐未能启动，请重试');}finally{setBusy(false);}}
  return <Modal title="获取推荐" className="workbench-launch-modal" onClose={()=>{if(!busy)onClose();}}><form onSubmit={e=>{e.preventDefault();void submit();}}>
    <fieldset disabled={busy} className="recommendation-fields"><label className="field">策略版本<Select value={strategy.id} onValueChange={choose}><SelectTrigger><SelectValue/></SelectTrigger><SelectContent>{versions.map(s=><SelectItem value={s.id} key={s.id}>{s.manifest.name} · v{s.version}</SelectItem>)}</SelectContent></Select></label>
      <InputForm schema={strategy.manifest.inputSchema} value={input} onChange={change}/>
      <label className="field">分析模型<Select value={validModel?chosenModel:undefined} onValueChange={setModel}><SelectTrigger><SelectValue placeholder="请选择可用模型"/></SelectTrigger><SelectContent>{catalog.data?.models.map(m=><SelectItem key={m.id} value={m.id}>{m.label||m.id}</SelectItem>)}</SelectContent></Select></label>
      <details className="strategy-advanced"><summary>高级参数</summary><Textarea aria-label="高级参数" rows={5} value={raw} onChange={e=>setRaw(e.target.value)}/></details>
    </fieldset>
    {(error||settings.error||catalog.error)&&<Notice error>{error||settings.error||catalog.error}</Notice>}
    <div className="workbench-modal-actions"><span className="form-help">今日剩余 {settings.data?.quota.remaining??'—'} 次</span><Button type="button" variant="outline" disabled={busy} onClick={onClose}>取消</Button><Button type="submit"  disabled={busy||settings.loading||catalog.loading||!validModel}>{busy?'正在启动…':'生成推荐'}</Button></div>
  </form></Modal>;
}
