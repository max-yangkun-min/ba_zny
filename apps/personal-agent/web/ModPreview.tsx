import { LayoutProvider } from './LayoutSlots';
import ModLayout from './ModLayout';
import { modLayout } from '../shared/mod';
import { applyLayoutCommand, type LayoutNode } from '../shared/mod-layout';
import './mod-layout.css';
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ModDraft, ModConfig, ModComponent, ModDataSnapshot } from '../shared/mod';
import IsolatedMod from './IsolatedMod';
import { BuiltinPanel, DemoApprovals } from './ModWorkspace';
import { createRequestId } from './request-id';
import './mods.css';

type Preview = {draft:ModDraft;panels:{instance:ModConfig['instances'][number];component:ModComponent|null;data:ModDataSnapshot}[]};
function readTicket(){
  const value=new URLSearchParams(location.hash.slice(1)).get('ticket') ?? '';
  if(value) {sessionStorage.setItem('pa.previewTicket',value);history.replaceState(null,'',location.pathname);}
  return value || sessionStorage.getItem('pa.previewTicket') || '';
}
export default function ModPreview() {
  const [ticket,setTicket]=useState(readTicket);
  useEffect(()=>{const changed=()=>setTicket(readTicket());window.addEventListener('hashchange',changed);return()=>window.removeEventListener('hashchange',changed);},[]);
  return <PreviewContent key={ticket} ticket={ticket}/>;
}
function PreviewContent({ticket}:{ticket:string}) {
  const client=useQueryClient();
  async function call<T>(path:string,body?:unknown):Promise<T>{
    const response=await fetch(path,{method:body===undefined?'GET':'POST',headers:{Authorization:`Bearer ${ticket}`,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
    const result=await response.json();if(!response.ok)throw Object.assign(new Error(result.error||'预览未完成'),{status:response.status});return result;
  }
  const query=useQuery({queryKey:['modPreview',ticket],queryFn:()=>call<Preview>('/api/mod-preview'),retry:false});
  const [states,setStates]=useState<Record<string,unknown>>({});
  const [layout,setLayout]=useState<LayoutNode>();
  const pending=useRef(new Map<string,{signature:string;id:string;revision:number}>());
  if(query.error)return <main><h1>草稿预览不可用</h1><p role="alert">{query.error.message}</p><p>请让助手重新获取预览链接。正式 Mod 和业务数据未改变。</p></main>;
  if(!query.data)return <p>正在加载草稿…</p>;
  const {draft,panels}=query.data;
  function panel(id:string){const found=panels.find(p=>p.instance.id===id);if(!found)return null;const {instance,component,data}=found;return <article className="mod-panel" key={`${instance.id}:${instance.version}`}><h2>{instance.title}</h2>{component?<IsolatedMod onLayout={command=>setLayout(current=>applyLayoutCommand(current??modLayout(draft.config),command))} code={component.view} actions={component.actions} input={{state:states[instance.id]??{},config:instance.config,data}} onState={state=>setStates(previous=>({...previous,[instance.id]:state}))} onAction={async action=>{
    const signature=JSON.stringify(action);let receipt=pending.current.get(instance.id);if(receipt?.signature!==signature){receipt={signature,id:createRequestId(),revision:data.revision};pending.current.set(instance.id,receipt);}
    try{const result=await call('/api/mod-preview/action',{instanceId:instance.id,action:action.name,args:action.args??{},requestId:receipt.id,expectedRevision:receipt.revision});pending.current.delete(instance.id);return result;}catch(error){if(error instanceof Error&&'status' in error)pending.current.delete(instance.id);throw error;}finally{await client.invalidateQueries({queryKey:['modPreview',ticket]});}
  }}/>:<BuiltinPanel component={instance.component} state={states[instance.id]} onChange={state=>setStates(previous=>({...previous,[instance.id]:state}))}/ >}{data.demo&&<DemoApprovals plans={data.demo.plans} onApprove={async(planId,allowed)=>{await call('/api/mod-preview/approve',{instanceId:instance.id,planId,allowed});await client.invalidateQueries({queryKey:['modPreview',ticket]});}}/>}</article>;}
  return <LayoutProvider enabled><main className="mod-workspace mod-full-surface mod-preview-page" data-theme={draft.config.theme}><header className="mod-bar"><h1>{draft.config.name}</h1><strong>草稿预览 · 独立测试数据 · 未启用</strong></header><ModLayout root={layout??modLayout(draft.config)} onChange={change=>setLayout(current=>typeof change==='function'?change(current??modLayout(draft.config)):change)} panel={panel} host={name=><div className="layout-host-preview"><strong>{({chat:'助手对话',messages:'对话消息',input:'给助手发消息',activity:'活动',files:'文件',goals:'目标',navigation:'导航',status:'助手状态',preview:'文件预览',browser:'浏览器',schedules:'定时任务'} as Record<string,string>)[name]}</strong><p>启用后显示你的真实内容</p>{['chat','input'].includes(name)&&<textarea aria-label="预览输入区" placeholder="启用后在这里与助手对话" disabled/>}</div>}/></main></LayoutProvider>;
}
