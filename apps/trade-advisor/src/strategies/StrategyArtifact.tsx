import {useEffect,useState} from 'react';
import {useNavigate} from 'react-router-dom';
import Ajv from 'ajv';
import type {StrategySnapshot} from '../../shared/research';
import {api,rid,useResource} from '../v2/api';
import {Modal,Notice} from '../v2/components';
import {Button} from '../components/ui/button';
import {InputForm,inputDefaults} from './InputForm';
import {withParameterDefaults} from './parameter-defaults';

const validator=new Ajv({strict:false,validateFormats:false});
export function StrategyArtifact({id,active}:{id:string;active:boolean}){
 const resource=useResource<StrategySnapshot>('/api/workspace/strategies/'+encodeURIComponent(id),2000),nav=useNavigate();
 const [tab,setTab]=useState<'strategy'|'settings'>('strategy'),[source,setSource]=useState<StrategySnapshot|null>(null),[values,setValues]=useState<Record<string,any>>({}),[dirty,setDirty]=useState(false),[busy,setBusy]=useState(false),[publishing,setPublishing]=useState(false),[confirm,setConfirm]=useState<StrategySnapshot|null>(null),[error,setError]=useState(''),[notice,setNotice]=useState('');
 useEffect(()=>{if(resource.data&&!dirty){setSource(resource.data);setValues(inputDefaults(resource.data.manifest.inputSchema));}},[resource.data?.revision,dirty]);
 const pack=resource.data,manifest=pack?.manifest;
 async function save(){if(!source)return;setBusy(true);setError('');setNotice('');try{
   const validate=validator.compile<Record<string,unknown>>(source.manifest.inputSchema),input=JSON.parse(JSON.stringify(values));
   if(!validate(input))throw new Error('请检查运行设置：'+(validate.errors?.[0]?.instancePath||validate.errors?.[0]?.params.missingProperty||'参数')+' '+validate.errors?.[0]?.message);
   await api('/api/workspace/strategies/'+id,'PATCH',{files:withParameterDefaults(source.files,input),expectedRevision:source.revision,requestId:rid()});
   setDirty(false);await resource.reload();setNotice('运行设置已保存。');
 }catch(e){setError(e instanceof Error?e.message:'保存失败');}finally{setBusy(false);}}
 async function publish(){if(!confirm)return;setPublishing(true);setError('');try{
   const result=await api('/api/workspace/strategies/'+id+'/publish','POST',{revision:confirm.revision,requestId:'publish-'+id+'-'+confirm.revision});
   nav('/?strategy='+encodeURIComponent(result.strategyId),{state:{published:{strategyId:result.strategyId,name:result.manifest.name,version:result.version}}});
 }catch(e){setConfirm(null);setError(e instanceof Error?e.message:'发布失败');}finally{setPublishing(false);}}
 return <section className="strategy-artifact" aria-label="策略产物"><header className="creation-toolbar"><div className="artifact-identity"><h2>{manifest?.name||'策略草稿'}</h2><span>{active?'正在修改':dirty?'设置待保存':'草稿 · 已保存'}</span></div><Button disabled={!pack||active||busy||dirty} onClick={()=>setConfirm(pack!)}>发布策略</Button></header>
 <div className="artifact-tabs" role="tablist" aria-label="策略视图">{(['strategy','settings'] as const).map(key=><button key={key} type="button" role="tab" aria-selected={tab===key} id={'artifact-tab-'+key} aria-controls={'artifact-panel-'+key} onClick={()=>{setTab(key);setNotice('');}}>{key==='strategy'?'策略说明':'运行设置'}</button>)}</div>
 <div className="artifact-scroll">{(error||resource.error)&&<Notice error>{error||resource.error}</Notice>}{notice&&<p role="status" className="artifact-feedback">{notice}</p>}
 {!manifest?<p role="status">正在读取策略草稿…</p>:<article className="artifact-document" role="tabpanel" id={'artifact-panel-'+tab} aria-labelledby={'artifact-tab-'+tab}>
 {tab==='strategy'?<><header className="artifact-document-heading"><p>策略草稿</p><h1>{manifest.name}</h1><div>{manifest.description}</div></header>
 {manifest.conditions.length>0&&<section><h3>适用条件</h3><ul>{manifest.conditions.map((s,i)=><li key={i}>{s}</li>)}</ul></section>}
 <section><h3>研究流程</h3>{manifest.flow.length?<ol>{manifest.flow.map((s,i)=><li key={i}>{s}</li>)}</ol>:<p>描述你的判断规则，助手会在对话中完善策略。</p>}</section>
 {manifest.dataRequirements.length>0&&<section><h3>所需资料</h3><ul>{manifest.dataRequirements.map((s,i)=><li key={i}>{s}</li>)}</ul></section>}
 <footer className="artifact-document-footer">已保存到草稿 · 在左侧对话中继续修改</footer></>:<><header className="artifact-document-heading"><p>运行设置</p><h1>调整研究条件</h1></header>
 {Object.keys(manifest.inputSchema.properties||{}).length?<form onSubmit={e=>{e.preventDefault();void save();}}><fieldset disabled={active||busy} className="artifact-settings-fields"><InputForm schema={source?.manifest.inputSchema||manifest.inputSchema} value={values} onChange={next=>{setValues(next);setDirty(true);setNotice('');}}/></fieldset><div className="artifact-settings-actions"><Button type="submit" disabled={!dirty||active||busy}>{busy?'保存中…':'保存设置'}</Button>{dirty&&<Button type="button" variant="ghost" disabled={busy} onClick={()=>{setDirty(false);setError('');}}>取消修改</Button>}<Button type="button" variant="outline" disabled={dirty||active||busy} onClick={async()=>{setBusy(true);setError('');try{const r=await api('/api/workspace/strategies/'+id+'/trial','POST',{input:values,requestId:rid()});nav('/workspace/research/'+r.id);}catch(e){setError(e instanceof Error?e.message:'试跑启动失败');}finally{setBusy(false);}}}>试跑策略</Button></div></form>:<p>当前策略没有可调整的运行参数。</p>}</>}
 </article>}</div>
 {confirm&&<Modal title="发布策略" onClose={()=>{if(!publishing)setConfirm(null);}}><p>将「{confirm.manifest.name}」发布为可使用的策略，返回工作台后即可获取推荐。</p><div className="artifact-settings-actions"><Button variant="outline" disabled={publishing} onClick={()=>setConfirm(null)}>取消</Button><Button disabled={publishing} onClick={()=>void publish()}>{publishing?'发布中…':'确认发布'}</Button></div></Modal>}
 </section>;
}
