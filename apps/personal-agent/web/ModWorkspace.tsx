import type { ReactNode, ComponentProps } from 'react';
import { Modal } from './Modal';
import { LayoutMount, LayoutBoundary } from './LayoutSlots';
import { modLayout, resolveModSelection } from '../shared/mod';
import { mapLayout, walkLayout, moveLayout, applyLayoutCommand, layoutInstanceIds } from '../shared/mod-layout';
import type { LayoutNode } from '../shared/mod-layout';
const ModLayout = lazy(() => import('./ModLayout'));
import { TRPCClientError } from '@trpc/client';
import { modViewKey, readModStates } from './mod-state';
import { createRequestId } from './request-id';
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import type { Mod, ModSelection, ModView } from '../shared/mod';
import './mods.css';
import './mod-layout.css';
const ModOrganizations = lazy(() => import('./ModOrganizations'));
const IsolatedMod = lazy(() => import('./IsolatedMod'));

export default function ModWorkspace(props:ComponentProps<typeof Workspace>){return <LayoutBoundary><Workspace {...props}/></LayoutBoundary>;}
function Workspace({ selection, onChange, owner, host }: { host?: (name:string)=>ReactNode; narrow: boolean; owner: string; selection?: ModSelection; onChange: (value?: ModSelection) => void }) {
  const client = useQueryClient();
  const live=useRef(true);useLayoutEffect(()=>{live.current=true;return()=>{live.current=false;};},[]);
  const preferenceWrites=useRef<Promise<void>>(Promise.resolve());
  const mods = useQuery({ queryKey: ['mods'], queryFn: () => api.mods.query() });
  const [editing,setEditing]=useState(false);
  const [settingsOpen,setSettingsOpen]=useState(false);
  const [organizationsOpen, setOrganizationsOpen] = useState(new URLSearchParams(location.hash.slice(1)).has('organizationInvite'));
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false); const [preferencesSaving,setPreferencesSaving]=useState(false); const [search,setSearch]=useState(''); const [showArchived,setShowArchived]=useState(false);
  const drafts = useQuery({ queryKey: ['modDrafts'], queryFn: () => api.modDrafts.query() });
  const previewId = new URLSearchParams(location.search).get('modPreview');
  const linkedDraft = useQuery({ queryKey: ['modDraft', previewId], queryFn: () => api.modDraft.query({ id: previewId! }), enabled: !!previewId });
  const openedPreview = useRef('');
  useEffect(() => {
    if (!linkedDraft.data || openedPreview.current === linkedDraft.data.id) return;
    openedPreview.current = linkedDraft.data.id;
    const draft = linkedDraft.data;
    onChange({ id: draft.modId, revision: draft.baseRevision, draftId: draft.id, states: {} });
  }, [linkedDraft.data, onChange]);
  const base = mods.data?.find(m => m.id === selection?.id);
  useEffect(()=>{if(selection&&!mods.isPending&&!mods.error&&(!base||base.archived))onChange(undefined);},[selection,base,mods.isPending,mods.error,onChange]);
  const preview = selection?.draftId ? (drafts.data?.find(d => d.id === selection.draftId) ?? (linkedDraft.data?.id === selection.draftId ? linkedDraft.data : undefined)) : undefined;
  const active = resolveModSelection(base,selection,preview);
  const viewKey = selection?.draftId ?? selection?.id ?? 'default';
  useEffect(() => {
    if (!active || !selection || active.revision === selection.revision && selection.view && (preview || selection.preferenceRevision === active.preferences.revision)) return;
    const ids = new Set(active.config.instances.map(i => i.id));
    onChange({ ...selection, revision: active.revision, preferenceRevision:preview?undefined:active.preferences.revision, view:preview?(selection.view??{expanded:false,hidden:[],order:[],sizes:{}}):active.preferences.view, states: Object.fromEntries(Object.entries({...states.current[viewKey],...selection.states}).filter(([id]) => ids.has(id))) });
  }, [active, selection, onChange, preview, viewKey]);

  const states = useRef<Record<string, Record<string, unknown>>>({});
  const cacheLoaded=useRef(false);
  if(!cacheLoaded.current){cacheLoaded.current=true;states.current=readModStates(owner);}
  const currentSelection=useRef(selection);currentSelection.current=selection;
  function remember(mod: Mod, instanceId:string, value:unknown) {
    const next={...states.current,[viewKey]:{...states.current[viewKey],[instanceId]:value}};states.current=next;
    try { localStorage.setItem(`pa.modViews.${owner}`,JSON.stringify(next)); } catch { setError('面板状态未保存，刷新前请先保存内容。'); }
    if(modViewKey(currentSelection.current)!==viewKey)return;
    const ids=new Set(mod.config.instances.map(i=>i.id));
    const selected={...currentSelection.current!,id:mod.id,revision:mod.revision,states:Object.fromEntries(Object.entries(next[viewKey]).filter(([id])=>ids.has(id)))};
    currentSelection.current=selected;onChange(selected);
  }
  function select(mod?: Mod) {
    const ids=new Set(mod?.config.instances.map(i=>i.id)??[]);
    const next=mod?{id:mod.id,revision:mod.revision,preferenceRevision:mod.preferences.revision,view:mod.preferences.view,states:Object.fromEntries(Object.entries(states.current[mod.id]??{}).filter(([id])=>ids.has(id)))}:undefined;
    currentSelection.current=next;onChange(next);
  }
  useEffect(()=>{if(!active)return;const previous=document.title;document.title=active.config.name;return()=>{document.title=previous;};},[active?.config.name]);
  const view: ModView = selection?.view ?? (preview?undefined:active?.preferences.view) ?? {expanded:false,hidden:[],order:[],sizes:{}};
  async function saveView(next:ModView){
    if(!active||!selection)return;
    const selected={...currentSelection.current!,view:next};currentSelection.current=selected;onChange(selected);
    if(preview)return;
    setPreferencesSaving(true);
    const write=preferenceWrites.current.catch(()=>undefined).then(async()=>{
      const current=client.getQueryData<Mod[]>(['mods'])?.find(m=>m.id===active.id)??active;
      const preferences=await api.saveModPreferences.mutate({id:active.id,revision:current.preferences.revision,view:next});
      if(live.current&&modViewKey(currentSelection.current)===viewKey){const latest={...currentSelection.current!,preferenceRevision:preferences.revision};currentSelection.current=latest;onChange(latest);}
      client.setQueryData<Mod[]>(['mods'],old=>old?.map(m=>m.id===active.id&&m.preferences.revision<=preferences.revision?{...m,preferences}:m));
    });
    preferenceWrites.current=write;
    try{await write;}catch(e){if(live.current)setError(`${active.config.name}的显示偏好未同步：${(e as Error).message}`);}finally{if(live.current&&preferenceWrites.current===write)setPreferencesSaving(false);}
  }

  const quickSwitch=useRef((step:number)=>{});
  quickSwitch.current=(step)=>{const list=mods.data?.filter(m=>!m.archived)??[];if(!list.length)return;const index=list.findIndex(m=>m.id===selection?.id);select(list[(index+step+list.length)%list.length]);};
  useEffect(()=>{const key=(event:KeyboardEvent)=>{if(event.altKey&&['PageUp','PageDown'].includes(event.code)){event.preventDefault();quickSwitch.current(event.code==='PageUp'?-1:1);}};window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key);},[]);
  async function action(work: () => Promise<unknown>) {
    setBusy(true); setError('');
    try { await work(); await client.invalidateQueries({ queryKey: ['mods'] }); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  const tree=active?modLayout(active.config,view):undefined;
  const windows:{parent:string;id:string;title:string;open:boolean}[]=[];
  const floats:{parent:string;id:string;title:string;hidden:boolean}[]=[];if(tree)walkLayout(tree,n=>{for(const w of n.windows??[])windows.push({parent:n.id,id:w.id,title:w.title??w.node.title??w.id,open:w.open!==false});for(const f of n.floating??[])floats.push({parent:n.id,id:f.id,title:f.node.title??f.id,hidden:!!f.hidden});});
  const unplaced=tree?active?.config.instances.filter(i=>!layoutInstanceIds(tree).includes(i.id))??[]:[];
  const hiddenNodes:LayoutNode[]=[];if(tree)walkLayout(tree,n=>{if(n.hidden)hiddenNodes.push(n);});
  function changeTree(change:LayoutNode|((current:LayoutNode)=>LayoutNode)){if(!active)return;const current=currentSelection.current?.view??view;const layout=typeof change==='function'?change(modLayout(active.config,current)):change;void saveView({...current,layout});}
  function renderHost(name:string){
    if(name==='chat')return <div className="layout-chat"><LayoutMount name="messages"/><LayoutMount name="input"/></div>;
    if(['messages','input','navigation','status','activity'].includes(name))return <LayoutMount name={name}/>;
    return <Suspense fallback={<p>正在加载面板…</p>}>{host?.(name)??<p>正在加载…</p>}</Suspense>;
  }
  return <section className={active?"mod-workspace mod-full-surface":undefined} aria-label={active?"Mod 工作界面":undefined} data-theme={active?.config.theme}>
    {active&&<div className="mod-bar" hidden={tree?.chrome===false&&!editing}><div className="mod-current-name">{active.config.name}</div><div className="mod-bar-actions"><button type="button" aria-pressed={editing} onClick={()=>setEditing(v=>!v)}>{editing?'完成调整':'调整界面'}</button><button type="button" onClick={()=>setSettingsOpen(true)}>更多</button></div></div>}
    {preview&&<div className="mod-preview-banner">正在预览 · 独立测试数据<button type="button" disabled={busy} onClick={()=>{void action(async()=>select(await api.enableMod.mutate({draftId:preview.id})));}}>启用此版本</button></div>}
    {(error||mods.error)&&<p className="error" role="alert">{error||mods.error?.message}</p>}

    {tree&&active&&<Suspense fallback={<p>正在加载工作界面…</p>}><ModLayout root={tree} onChange={changeTree} editing={editing} zoom={view.zoom} onZoom={zoom=>{void saveView({...currentSelection.current?.view??view,zoom});}} host={renderHost} panel={id=>{const instance=active.config.instances.find(i=>i.id===id);return instance?<ComponentPanel key={`${viewKey}:${id}:${instance.version}`} owner={owner} binding={{modId:active.id,revision:active.revision,instanceId:id,...(selection?.draftId?{draftId:selection.draftId}:{})}} instance={instance} state={selection?.states[id]} onChange={state=>remember(active,id,state)} onLayout={command=>changeTree(current=>applyLayoutCommand(current,command))}/>:<p>此面板暂不可用</p>;}}/></Suspense>}
    {editing&&tree&&<div className="mod-edit-tools"><p>拖动面板标题，放到另一面板中央可交换，放到边缘可拆分。也可以用下方选项移动。</p><LayoutMove tree={tree} onChange={changeTree}/>{windows.map(w=><button type="button" key={w.id} onClick={()=>changeTree(mapLayout(tree,n=>n.id===w.parent?{...n,windows:n.windows?.map(v=>v.id===w.id?{...v,open:!w.open}:v)}:n))}>{w.open?'关闭':'打开'}{w.title}</button>)}{floats.map(f=><button type="button" key={f.id} onClick={()=>changeTree(mapLayout(tree,n=>n.id===f.parent?{...n,floating:n.floating?.map(v=>v.id===f.id?{...v,hidden:!f.hidden}:v)}:n))}>{f.hidden?'显示':'隐藏'}{f.title}</button>)}{unplaced.map(i=><button type="button" key={i.id} onClick={()=>changeTree({id:createRequestId(),type:'row',chrome:tree.chrome,look:tree.look,children:[tree,{id:i.id,type:'block',title:i.title,content:{instance:i.id}}]})}>添加{i.title}</button>)}{hiddenNodes.map(n=><button type="button" key={n.id} onClick={()=>changeTree(mapLayout(tree,v=>v.id===n.id?{...v,hidden:false}:v))}>显示{n.title??n.id}</button>)}<button type="button" disabled={preferencesSaving} onClick={()=>{void saveView({...view,layout:undefined,zoom:undefined});}}>恢复布局定义</button></div>}
    {settingsOpen&&<Modal title="界面设置" wide onClose={()=>setSettingsOpen(false)}><div className="mod-settings"><label>搜索界面<input value={search} onChange={e=>setSearch(e.target.value)}/></label><label><input type="checkbox" checked={showArchived} onChange={e=>setShowArchived(e.target.checked)}/>显示已归档</label><ul>{mods.data?.filter(m=>(!m.archived||showArchived)&&m.config.name.includes(search)).map(m=><li key={m.id}><button type="button" onClick={()=>{select(m);setSettingsOpen(false);}}>{m.config.name}</button>{m.archived&&<button type="button" onClick={()=>{void action(()=>api.archiveMod.mutate({id:m.id,archived:false}));}}>恢复</button>}</li>)}</ul>
      {active&&!preview&&<><button type="button" disabled={busy} onClick={()=>{void action(async()=>select(await api.copyMod.mutate({id:active.id})));}}>复制当前界面</button><button type="button" disabled={busy} onClick={()=>{void action(async()=>{await api.archiveMod.mutate({id:active.id,archived:true});select();});}}>归档当前界面</button><button type="button" disabled={busy||active.revision<2} onClick={()=>{void action(async()=>select(await api.restoreMod.mutate({id:active.id,revision:active.revision,target:active.revision-1})));}}>回到上一版本</button></>}
      <button type="button" onClick={()=>{setSettingsOpen(false);setOrganizationsOpen(true);}}>团队共享</button>{!!drafts.data?.length&&<label>待预览版本<select aria-label="预览草稿" value={selection?.draftId??''} onChange={e=>{const d=drafts.data?.find(d=>d.id===e.target.value);if(d){onChange({id:d.modId,revision:d.baseRevision,draftId:d.id,states:states.current[d.id]??{}});setSettingsOpen(false);}}}><option value="">选择草稿</option>{drafts.data.map(d=><option key={d.id} value={d.id}>{d.config.name}</option>)}</select></label>}</div></Modal>}
    {organizationsOpen&&<Modal title="团队共享" wide onClose={()=>setOrganizationsOpen(false)}><Suspense fallback={<p>正在加载团队…</p>}><ModOrganizations owner={owner} active={preview?undefined:active} onInstalled={m=>{select(m);setOrganizationsOpen(false);}}/></Suspense></Modal>}
  </section>;
}
function LayoutMove({tree,onChange}:{tree:LayoutNode;onChange:(change:LayoutNode|((current:LayoutNode)=>LayoutNode))=>void}){
 const [source,setSource]=useState('');
 const [target,setTarget]=useState('');
 const [edge,setEdge]=useState<'center'|'left'|'right'|'top'|'bottom'>('center');const nodes:LayoutNode[]=[];walkLayout(tree,n=>{if(n.type==='block')nodes.push(n);});
 return <div className="mod-toolbar"><label>移动<select aria-label="移动面板" value={source} onChange={e=>setSource(e.target.value)}><option value="">选择面板</option>{nodes.map(n=><option key={n.id} value={n.id}>{n.title??n.id}</option>)}</select></label><label>到<select aria-label="目标面板" value={target} onChange={e=>setTarget(e.target.value)}><option value="">选择目标</option>{nodes.filter(n=>n.id!==source).map(n=><option key={n.id} value={n.id}>{n.title??n.id}</option>)}</select></label><select aria-label="放置位置" value={edge} onChange={e=>setEdge(e.target.value as typeof edge)}>{(['center','left','right','top','bottom'] as const).map((v,i)=><option key={v} value={v}>{['交换','左侧','右侧','上方','下方'][i]}</option>)}</select><button type="button" disabled={!source||!target} onClick={()=>onChange(current=>moveLayout(current,source,target,edge))}>移动</button></div>;
}

export function BuiltinPanel({ component, state, onChange }: { component: string; state: unknown; onChange: (value: unknown) => void }) {
  const value = state && typeof state === 'object' ? state as Record<string, unknown> : {};
  if (component === 'notes') return <textarea maxLength={16000} aria-label="写作草稿" placeholder="在这里写下草稿，切换后仍会保留…" value={String(value.text ?? '')} onChange={e => onChange({ text: e.target.value })} />;
  if (component === 'game') return <div className="mod-game"><p>当前得分：{Number(value.score) || 0}</p><button type="button" onClick={() => onChange({ score: (Number(value.score) || 0) + 1 })}>加一分</button><button type="button" onClick={() => onChange({ score: 0 })}>重新开始</button></div>;
  if (component === 'map') {
    const selected = Array.isArray(value.selected) ? value.selected as string[] : [];
    return <div className="mod-map"><svg viewBox="0 0 600 260" role="img" aria-label="演示地图，点选下方对象"><path d="M0 190 Q100 20 220 110 T450 70 L600 0 V260 H0Z" fill="#c5d7bf" /><path d="M0 210 Q200 140 600 180" stroke="#fff" fill="none" strokeWidth="5" />{[[140, 90], [300, 150], [470, 80]].map(([x,y], n) => <g key={n}><circle cx={x} cy={y} r={selected.includes(`p${n+1}`) ? 13 : 8} fill={selected.includes(`p${n+1}`) ? '#c57230' : '#245e82'} /><text x={x+18} y={y+5}>p{n+1}</text></g>)}</svg><div>{['p1','p2','p3'].map(id => <button type="button" key={id} aria-pressed={selected.includes(id)} onClick={() => onChange({ ...value, selected: selected.includes(id) ? selected.filter(x => x !== id) : [...selected, id] })}>{id}</button>)}<button type="button" onClick={() => onChange({ ...value, selected: [] })}>清空选择</button></div><small>演示坐标 · 已选：{selected.join('、') || '无'}</small></div>;
  }
  return <p role="alert">此组件暂不可用，请让助手修复，或恢复默认界面。</p>;
}

function ComponentPanel({ owner, binding, instance, state, onChange, onLayout }: { binding: import('../shared/mod').ModBinding; owner: string; instance: Mod['config']['instances'][number]; state: unknown; onChange: (value: unknown) => void; onLayout?: (command:import('../shared/mod-layout').LayoutCommand)=>void }) {
  const client = useQueryClient();
  const pendingAction = useRef<{ signature: string; id: string; revision: number } | null>(null);
  const data = useQuery({ queryKey: ['modData', owner, binding, instance.dataSource], queryFn: () => api.modData.query(binding), placeholderData: (previous, query) => {
    const old = query?.queryKey[2] as typeof binding | undefined;
    // A layout revision keeps the same view alive; a different resource must never inherit its data.
    return query?.queryKey[1] === owner && old?.modId === binding.modId && old?.instanceId === binding.instanceId && old?.draftId === binding.draftId && query?.queryKey[3] === instance.dataSource ? previous : undefined;
  } });
  const builtin = ['notes','map','game'].includes(instance.component);
  const component = useQuery({ queryKey: ['modComponent', instance.component, instance.version], queryFn: () => api.modComponent.query({ id: instance.component, version: instance.version }), enabled: !builtin });
  if (builtin) return <BuiltinPanel component={instance.component} state={state} onChange={onChange} />;
  if (component.error || data.error) return <p role="alert">{component.error?.message ?? data.error?.message}</p>;
  if (!component.data || !data.data) return <p>正在加载面板…</p>;
  const demo = data.data?.demo;
  return <>{demo && <p className="mod-demo-label">{demo.label}</p>}<Suspense fallback={<p>正在准备定制面板…</p>}><IsolatedMod onLayout={onLayout} code={component.data.view} actions={component.data.actions} input={{ state: state ?? {}, config: instance.config, data: data.data }} onState={onChange} onAction={async action => { const signature = JSON.stringify({ binding, action }); if (pendingAction.current?.signature !== signature) pendingAction.current = { signature, id: createRequestId(), revision: data.data.revision }; try { const result = await api.modInvoke.mutate({ binding, action: action.name, args: action.args ?? {}, requestId: pendingAction.current.id, expectedRevision: pendingAction.current.revision }); pendingAction.current = null; return result; } catch (error) { if (error instanceof TRPCClientError && error.data) pendingAction.current = null; throw error; } finally { await client.invalidateQueries({ queryKey: ['modData'] }); } }} /></Suspense>{demo && <DemoApprovals plans={demo.plans} onApprove={async (planId, allowed) => { await api.demoApprove.mutate({binding,planId,allowed}); await client.invalidateQueries({queryKey:['modData']}); }} />}</>;
}

export function DemoApprovals({ plans, onApprove }: { plans: import('../shared/mod').DemoPlanView[]; onApprove: (planId:string,allowed:('transfer'|'notify')[])=>Promise<void> }) {
  const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  async function approve(planId: string, allowed: ('transfer'|'notify')[]) {
    setBusy(true); setError('');
    try { await onApprove(planId,allowed); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  return <div className="mod-approvals" aria-label="演示业务审批">{plans.filter(plan => plan.status === 'pending').map(plan => <section key={plan.id}><strong>待你批准 · 演示业务系统</strong><p>从 {plan.from} 调拨 {plan.quantity} 件，并发送演示通知：{plan.notification}</p><p>批准只授予相应动作，助手仍需提交执行。</p><button type="button" disabled={busy} onClick={() => { void approve(plan.id, ['transfer','notify']); }}>批准两项</button><button type="button" disabled={busy} onClick={() => { void approve(plan.id, ['transfer']); }}>仅批准调拨</button><button type="button" disabled={busy} onClick={() => { void approve(plan.id, ['notify']); }}>仅批准通知</button><button type="button" disabled={busy} onClick={() => { void approve(plan.id, []); }}>驳回</button></section>)}{error && <p className="error" role="alert">{error}</p>}</div>;
}
