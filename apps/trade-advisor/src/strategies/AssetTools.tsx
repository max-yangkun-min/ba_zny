import {useState} from 'react';
import {Link,useNavigate} from 'react-router-dom';
import {api,rid,useResource} from '../v2/api';
import {Notice} from '../v2/components';
import {ArtifactReference} from '../artifacts/Renderer';
import type {StrategySnapshot,Research} from '../../shared/research';

export function LegacyImport(){
  const nav=useNavigate(),[open,setOpen]=useState(false);
  return <details onToggle={e=>setOpen(e.currentTarget.open)}><summary>从旧版导入策略草稿</summary>{open&&<LegacyChoices onImported={id=>nav('/workspace/create/'+id)}/>}</details>;
}
function LegacyChoices({onImported}:{onImported:(id:string)=>void}){
  const list=useResource<any[]>('/api/strategies'),[version,setVersion]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
  return <div className="panel-body"><p>保留旧版本、原始原则和脚本；导入为未验证草稿，核对并试跑后再发布。</p><select aria-label="旧版策略" value={version} onChange={e=>setVersion(e.target.value)}><option value="">请选择旧策略版本</option>{list.data?.map(s=><option key={s.latest.id} value={s.latest.id}>{s.name} · v{s.latest.number}</option>)}</select><button className="button" disabled={!version||busy} onClick={async()=>{setBusy(true);setError('');try{const draft=await api('/api/workspace/strategies/import-legacy','POST',{versionId:version,requestId:rid()});const conversation=await api('/api/workspace/conversations','POST',{draftId:draft.id,requestId:rid()});onImported(conversation.id);}catch(e){setError(e instanceof Error?e.message:'导入失败');}finally{setBusy(false);}}}>导入并核对草稿</button>{(error||list.error)&&<Notice error>{error||list.error}</Notice>}</div>;
}

export function TrialEvidence({strategyId}:{strategyId:string}){
  const trials=useResource<Research[]>('/api/workspace/strategies/'+encodeURIComponent(strategyId)+'/trials',5000);
  return <details><summary>真实试跑与样例证据</summary><p className="form-help">按实际草稿修订保存；运行成功不等于策略有效，缺口与失败也保留。</p>{trials.error&&<Notice error>{trials.error}</Notice>}{trials.data?.map(r=><section key={r.id}><strong>{new Date(r.created).toLocaleString('zh-CN')} · {r.status}</strong><p>修订 {r.strategyRevision} · {r.delivery?.summary||r.error||'等待结果'}</p>{r.delivery?.artifacts.map(a=><ArtifactReference key={a.id+':'+a.revision} researchId={r.id} id={a.id} revision={a.revision}/>)}</section>)}{!trials.loading&&!trials.data?.length&&<p>尚无真实试跑记录；不会以结构示例充当实测。</p>}</details>;
}

export function VersionComparison({current}:{current:StrategySnapshot}){
  const list=useResource<Omit<StrategySnapshot,'files'>[]>('/api/workspace/strategies'),[left,setLeft]=useState(''),[comparison,setComparison]=useState<any>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  return <details><summary>对比已发布版本与当前草稿</summary><select aria-label="对比版本" value={left} onChange={e=>{setLeft(e.target.value);setComparison(null);}}><option value="">请选择版本</option>{list.data?.filter(p=>p.strategyId===current.strategyId&&p.version!==null&&p.id!==current.id).map(p=><option key={p.id} value={p.id}>v{p.version} · {p.manifest.name}</option>)}</select><button className="button" disabled={!left||busy} onClick={async()=>{setBusy(true);setError('');try{setComparison(await api('/api/workspace/strategies/'+encodeURIComponent(left)+'/compare/'+encodeURIComponent(current.id)));}catch(e){setError(e instanceof Error?e.message:'比较失败');}finally{setBusy(false);}}}>比较方法、判断与表现</button>{(error||list.error)&&<Notice error>{error||list.error}</Notice>}{comparison&&<><p>左侧 {comparison.left.hash.slice(0,12)} → 右侧 {comparison.right.hash.slice(0,12)}</p>{comparison.evidence&&<EvidenceComparison evidence={comparison.evidence}/>}<h3>方法与文件差异</h3>{comparison.changes.length===0&&<p>两个版本的文件内容相同。</p>}{comparison.changes.map((c:any)=><details key={c.path}><summary>{c.path} · {({added:'新增',removed:'删除',modified:'修改'} as any)[c.kind]}</summary><div className="form-grid"><div><strong>原版本</strong><pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{c.before??'此版本无该文件'}</pre></div><div><strong>当前版本</strong><pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{c.after??'此版本无该文件'}</pre></div></div></details>)}</>}</details>;
}

function EvidenceComparison({evidence:e}:{evidence:any}){
  return <section><h3>真实研究与数据覆盖</h3><div className="form-grid">{['left','right'].map(side=>{const s=e[side];return <div key={side}><strong>{side==='left'?'原版本':'当前版本'}</strong><p>{s.completed} 次完成 / {s.runCount} 次运行 · {s.coverage.length} 份交付证据</p>{!s.runCount&&<p className="form-help">该内容版本尚无运行记录；不从旧修订推断表现。</p>}{s.coverage.map((d:any)=><p className="form-help" key={d.id}>{d.source} · {d.capability} · {d.rows} 条 · {d.marketTime||'时点未知'} · {d.status}{d.pointInTime?' · 历史时点已核验':' · 非严格历史资料'}</p>)}{s.evaluations.map((j:any)=><p key={j.id}><Link to={'/workspace/backtests/'+j.id}>{j.start} — {j.end} · {j.status}</Link> · 收益 {typeof j.returnPct==='number'?j.returnPct.toFixed(2)+'%':'尚不可评估'} · 最大回撤 {typeof j.drawdownPct==='number'?j.drawdownPct.toFixed(2)+'%':'—'}</p>)}</div>;})}</div><h3>判断差异</h3>{!e.decisions.length&&<p className="form-help">尚无相同输入与截点的完成记录，不能生成判断比较。</p>}{e.decisions.map((d:any,i:number)=><div className="notice" key={i}><p>{d.reason} · {d.outcomeChanged?'结论类型变化':'结论类型一致'} · {d.artifactsChanged?'产物内容有变化':'产物内容一致'}</p><div className="form-grid"><p><Link to={'/workspace/research/'+d.leftResearchId}>原研究 ↗</Link><br/>{d.leftSummary}</p><p><Link to={'/workspace/research/'+d.rightResearchId}>当前研究 ↗</Link><br/>{d.rightSummary}</p></div></div>)}<h3>评估可比性</h3>{!e.performance.length&&<p className="form-help">两侧尚无完整回测组合，暂无收益差异。</p>}{e.performance.map((p:any,i:number)=><p key={i}>{p.reason}{p.returnDifference!==null?' · 收益差 '+p.returnDifference.toFixed(2)+' 个百分点':''} · <Link to={'/workspace/backtests/'+p.leftId}>原评估</Link> / <Link to={'/workspace/backtests/'+p.rightId}>当前评估</Link></p>)}</section>;
}
