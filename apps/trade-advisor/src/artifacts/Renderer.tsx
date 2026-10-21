import {chartBounds} from '../../shared/chart';
import {useEffect,useState} from 'react';
import {MarkdownContent} from '@blade-hq/agent-react';
import type {ArtifactBlock,ArtifactRevision} from '../../shared/research';
import {dataClient} from '../data-client';
import './artifacts.css';

const display=(value:unknown)=>value===null||value===undefined?'—':typeof value==='object'?JSON.stringify(value):String(value);
export function ArtifactReference({researchId,id,revision,foldable=false}:{researchId:string;id:string;revision:number;foldable?:boolean}){
  const [artifact,setArtifact]=useState<ArtifactRevision|null>(null),[error,setError]=useState('');
  const [open,setOpen]=useState(false);
  useEffect(()=>{const controller=new AbortController();setArtifact(null);setError('');
    void dataClient.send(`/api/workspace/research/${encodeURIComponent(researchId)}/artifacts/${encodeURIComponent(id)}/${revision}`,{signal:controller.signal}).then(a=>{if(!controller.signal.aborted)setArtifact(a);},e=>{if(!controller.signal.aborted)setError(e.message);});return()=>controller.abort();
  },[researchId,id,revision]);
  if(error)return <p className="notice red" role="alert">{error}</p>;
  if(!artifact)return <p role="status">正在读取产物版本…</p>;
  if(foldable)return <details className="review-fold review-artifact-fold" onToggle={e=>setOpen(e.currentTarget.open)}><summary><span>{artifact.title}<small>{({table:'数据表格',chart:'分析图表',markdown:'分析报告',file:'文件'})[artifact.kind]} · 固定版本 {artifact.revision} · {artifact.datasetIds.length} 份数据引用</small></span><em>展开查看</em></summary>{open&&<div className="review-fold-body"><ArtifactContent researchId={researchId} content={artifact.content}/>{artifact.datasetIds.length>0&&<details className="review-fold"><summary>查看来源、时点与原始资料</summary>{artifact.datasetIds.map(datasetId=><DatasetEvidence key={datasetId} id={datasetId}/>)}</details>}</div>}</details>;
  return <section className="research-artifact"><header><h3>{artifact.title}</h3><small>版本 {artifact.revision}</small></header><ArtifactContent researchId={researchId} content={artifact.content}/>{artifact.datasetIds.length>0&&<details><summary>数据依据 · {artifact.datasetIds.length} 份</summary>{artifact.datasetIds.map(datasetId=><DatasetEvidence key={datasetId} id={datasetId}/>)}</details>}</section>;
}
export function DatasetEvidence({id}:{id:string}){
  const [data,setData]=useState<any>(null),[error,setError]=useState(''),[loading,setLoading]=useState(false);
  async function load(){setLoading(true);try{setData(await dataClient.send('/api/market/datasets/'+encodeURIComponent(id)));setError('');}catch(e){setError(e instanceof Error?e.message:'读取失败');}finally{setLoading(false);}}
  return <div className="research-dataset"><button type="button" className="text-button" onClick={()=>void load()} disabled={loading}>{loading?'正在读取…':data?'重新读取证据':'查看来源与时点'}</button>{error&&<p role="alert">{error}</p>}{data&&<><p>{data.source} · {data.coverage.returned} 条 · {data.access.cache==='miss'?'本次取得':'复用资料'}</p><dl><dt>市场时点</dt><dd>{data.provenance.marketTime||'来源未提供'}</dd><dt>实际获取</dt><dd>{data.provenance.fetchedAt||'未取得资料'}</dd><dt>历史可得性</dt><dd>{data.coverage.historicalPointInTimeVerified?'已核验':'尚未核验'}</dd></dl>{data.missing.map((m:any,i:number)=><p key={i}>{m.code} {m.reason}</p>)}<p className="form-help">复权：{data.provenance.adjustment||'未声明'} · 单位：{JSON.stringify(data.provenance.units||{})} · 当时可得时间：{data.provenance.availableAt||'未核验'}</p><button className="button" onClick={()=>{const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'})),a=document.createElement('a');a.href=url;a.download='dataset-'+id+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}}>下载本份原始资料</button><RawDataset data={data}/></>}</div>;
}
function RawDataset({data}:{data:any}){const [open,setOpen]=useState(false);return <details onToggle={e=>setOpen(e.currentTarget.open)}><summary>原始数据明细 · {data.rows.length} 行</summary>{open&&<DataTable columns={[...new Set<string>(data.rows.flatMap((r:Record<string,unknown>)=>Object.keys(r)))].map(key=>({key,label:key}))} rows={data.rows}/>}</details>;}
export function ArtifactContent({researchId,content,onChoice}:{researchId:string;content:ArtifactBlock;onChoice?:(question:string,selected:string[])=>void}){
  if(content.type==='artifact')return <ArtifactReference researchId={researchId} id={content.artifactId} revision={content.revision}/>;
  if(content.type==='markdown')return <MarkdownContent className="strategy-reply-markdown">{content.text}</MarkdownContent>;
  if(content.type==='file')return <FileDownload researchId={researchId} content={content}/>;
  if(content.type==='choices')return <Choices content={content} onChoice={onChoice}/>;
  const columns=content.type==='table'?content.columns:[{key:content.x,label:content.x},...content.series];
  return <>{content.type==='chart'&&<DataChart content={content}/>}<DataTable columns={columns} rows={content.rows}/></>;
}
function FileDownload({researchId,content}:{researchId:string;content:Extract<ArtifactBlock,{type:'file'}>}){
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  async function download(){setBusy(true);setError('');try{
    const response=await fetch(`/api/workspace/research/${encodeURIComponent(researchId)}/files/${encodeURIComponent(content.fileId)}`,{headers:{Authorization:'Bearer '+dataClient.authStore.token}});
    if(!response.ok)throw new Error((await response.json()).error||'下载失败');
    const url=URL.createObjectURL(await response.blob()),a=document.createElement('a');a.href=url;a.download=content.name;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }catch(e){setError(e instanceof Error?e.message:'下载失败');}finally{setBusy(false);}}
  return <div className="research-file"><strong>{content.name}</strong><p>{content.size.toLocaleString('zh-CN')} 字节 · 私有文件 · SHA-256 {content.sha256}</p><button className="button" type="button" disabled={busy} onClick={()=>void download()}>{busy?'正在下载…':'下载固定版本'}</button>{error&&<p role="alert">{error}</p>}</div>;
}
function Choices({content,onChoice}:{content:Extract<ArtifactBlock,{type:'choices'}>;onChoice?:(question:string,selected:string[])=>void}){
  const [selected,setSelected]=useState<string[]>([]);
  return <fieldset className="research-choices"><legend>{content.question}{content.multiple?'（可多选）':''}</legend><div>{content.options.map(option=><button type="button" key={option} className={'button '+(selected.includes(option)?'primary':'')} aria-pressed={selected.includes(option)} disabled={!onChoice} onClick={()=>{const next=selected.includes(option)?selected.filter(v=>v!==option):content.multiple?[...selected,option]:[option];setSelected(next);onChoice?.(content.question,next);}}>{selected.includes(option)?'✓ ':''}{option}</button>)}</div>{onChoice&&<p className="form-help" aria-live="polite">{selected.length?'已选择 '+selected.length+' 项，已加入待发送答复，可取消或补充后发送。':'请选择或直接在输入框自由回答。'}</p>}</fieldset>;
}
export function DataTable({columns,rows}:{columns:{key:string;label:string}[];rows:Record<string,unknown>[]}){
  const [page,setPage]=useState(0),pages=Math.max(1,Math.ceil(rows.length/100)),current=Math.min(page,pages-1);
  return <><div className="table-scroll"><table><caption className="research-table-caption">原始数值 · {rows.length} 行</caption><thead><tr>{columns.map(c=><th key={c.key} scope="col">{c.label}</th>)}</tr></thead><tbody>{rows.slice(current*100,(current+1)*100).map((row,i)=><tr key={i}>{columns.map(c=><td key={c.key}>{display(row[c.key])}</td>)}</tr>)}</tbody></table></div>{pages>1&&<div className="research-pagination"><button className="button" type="button" disabled={!current} onClick={()=>setPage(current-1)}>上一页</button><span>第 {current+1} / {pages} 页</span><button className="button" type="button" disabled={current+1===pages} onClick={()=>setPage(current+1)}>下一页</button></div>}</>;
}
export function DataChart({content}:{content:Extract<ArtifactBlock,{type:'chart'}>}){
  const rows=content.rows.slice(0,1000),width=720,height=250,pad=30,values=rows.flatMap(r=>content.series.map(s=>r[s.key]).filter((v):v is number=>typeof v==='number'&&Number.isFinite(v)));
  if(!values.length)return <p>当前图表没有可绘制的数值。</p>;
  const {low,high,range}=chartBounds(values,content.chart==='bar')!;
  const x=(i:number)=>pad+(i+.5)*(width-2*pad)/Math.max(1,rows.length),y=(n:number)=>height-pad-(n-low)*(height-2*pad)/range;
  const colors=['#c52b3a','#21856c','#496ea4','#9b5d24'];
  return <figure className="research-chart"><svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${content.chart==='line'?'折线':'柱状'}图：${content.series.map(s=>s.label).join('、')}`}>{Array.from({length:5},(_,i)=>{const value=low+(high-low)*i/4;return <g key={i}><line x1={pad} x2={width-pad} y1={y(value)} y2={y(value)} stroke="#e8eaf0"/><text x={pad+2} y={y(value)-5} fontSize="10" fill="#8c92a1">{value.toLocaleString('zh-CN',{maximumFractionDigits:4})}</text></g>;})}{content.series.map((s,k)=>{
    const points=rows.map((r,i)=>typeof r[s.key]==='number'&&Number.isFinite(r[s.key])?{x:x(i),y:y(r[s.key] as number),v:r[s.key]}:null);
    // Separate segments preserve gaps instead of implying a continuous price series.
    const path=points.map((p,i)=>p?`${i===0||!points[i-1]?'M':'L'}${p.x},${p.y}`:'').join(' ');
    return <g key={s.key} stroke={colors[k%colors.length]} fill={colors[k%colors.length]}>{content.chart==='line'?<path d={path} fill="none" strokeWidth="2"/>:points.map((p,i)=>p&&<rect key={i} x={p.x-10+k*5} width={Math.max(1,20/content.series.length)} y={Math.min(p.y,y(0))} height={Math.max(1,Math.abs(y(0)-p.y))}><title>{display(content.rows[i][content.x])} · {s.label}：{display(p.v)}</title></rect>)}{content.chart==='line'&&points.map((p,i)=>p&&<circle key={i} cx={p.x} cy={p.y} r="3"><title>{display(content.rows[i][content.x])} · {s.label}：{display(p.v)}</title></circle>)}</g>;
  })}{[...new Set([0,Math.floor((rows.length-1)/2),rows.length-1])].map(i=><text key={i} x={x(i)} y={height-7} textAnchor={i===0?'start':i===rows.length-1?'end':'middle'} fontSize="10" fill="#8c92a1">{display(rows[i]?.[content.x]).slice(0,16)}</text>)}</svg><figcaption>{content.series.map((s,i)=><span key={s.key} style={{color:colors[i%colors.length]}}>{s.label}</span>)}{content.chart==='line'&&<span>纵轴按实际数值自动缩放</span>}{content.rows.length>1000&&<span>图中展示前 1000 行，完整数值见下表。</span>}</figcaption></figure>;
}
