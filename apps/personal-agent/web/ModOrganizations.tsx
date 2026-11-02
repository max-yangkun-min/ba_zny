import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Mod } from '../shared/mod';
import { api } from './api';

export default function ModOrganizations({ owner, active, onInstalled }: { owner: string; active?: Mod; onInstalled: (mod: Mod) => void }) {
  const client = useQueryClient(); const groups = useQuery({ queryKey:['organizations'],queryFn:()=>api.organizations.query() });
  const [selected,setSelected]=useState(''); const organization=groups.data?.find(g=>g.id===selected) ?? groups.data?.[0];
  const [name,setName]=useState(''); const [busy,setBusy]=useState(false); const [error,setError]=useState('');
  const [invite,setInvite]=useState<{id:string;token:string}|null>(null);
  const [token,setToken]=useState(()=>new URLSearchParams(location.hash.slice(1)).get('organizationInvite') ?? '');
  const [shared,setShared]=useState<Record<string,string>>({});
  const members=useQuery({queryKey:['organizationMembers',organization?.id],queryFn:()=>api.organizationMembers.query({id:organization!.id}),enabled:!!organization});
  const publications=useQuery({queryKey:['modPublications',organization?.id],queryFn:()=>api.modPublications.query({organizationId:organization!.id}),enabled:!!organization});
  const datasets=useQuery({queryKey:['organizationDatasets',organization?.id],queryFn:()=>api.organizationDatasets.query({id:organization!.id}),enabled:!!organization});
  async function run(work:()=>Promise<unknown>) {
    setBusy(true);setError('');
    try { await work(); for(const queryKey of ['organizations','organizationMembers','modPublications','organizationDatasets','mods','modData']) await client.invalidateQueries({queryKey:[queryKey]}); }
    catch(e){setError((e as Error).message);} finally{setBusy(false);}
  }
  const references=[...new Map(active?.config.instances.filter(i=>i.dataSource).map(i=>[i.dataSource!,{id:i.dataSource!,name:i.title}])).values()];
  return <section className="mod-organizations" aria-label="组织与共享"><h3>组织与共享</h3>
    <div className="mod-toolbar"><label>新组织<input aria-label="新组织名称" value={name} maxLength={100} onChange={e=>setName(e.target.value)} /></label><button type="button" disabled={busy||!name.trim()} onClick={()=>{void run(async()=>{const g=await api.organizationCreate.mutate({name});setSelected(g.id);setName('');});}}>创建</button>
    <label>邀请链接或邀请码<input aria-label="邀请链接或邀请码" value={token} onChange={e=>{const text=e.target.value;try{setToken(new URLSearchParams(new URL(text).hash.slice(1)).get('organizationInvite')??text);}catch{setToken(text);}}} /></label><button type="button" disabled={busy||!token} onClick={()=>{void run(async()=>{const g=await api.organizationAccept.mutate({token});setSelected(g.id);setToken('');history.replaceState(null,'',location.pathname+location.search);});}}>接受邀请</button></div>
    {organization&&<><label>当前组织<select aria-label="当前组织" value={organization.id} onChange={e=>{setSelected(e.target.value);setInvite(null);}}>{groups.data?.map(g=><option key={g.id} value={g.id}>{g.name} · {g.role==='admin'?'管理员':'成员'}</option>)}</select></label>
      <div className="mod-toolbar">{organization.role==='admin'&&<button type="button" disabled={busy} onClick={()=>{void run(async()=>setInvite(await api.organizationInvite.mutate({id:organization.id})));}}>生成邀请链接</button>}<button type="button" disabled={busy} onClick={()=>{void run(()=>api.organizationMembership.mutate({id:organization.id,userId:owner,role:null}));}}>退出组织</button></div>
      {invite&&<div><p>邀请三天内有效，只能使用一次。请自行复制发给对方。</p><textarea aria-label="组织邀请链接" readOnly value={`${location.origin}/#organizationInvite=${invite.token}`} onFocus={e=>e.target.select()} /><button type="button" disabled={busy} onClick={()=>{void run(async()=>{await api.organizationRevokeInvite.mutate({id:organization.id,invitationId:invite.id});setInvite(null);});}}>撤销此邀请</button></div>}
      <ul>{members.data?.map(member=><li key={member.id}>{member.name} · {member.role==='admin'?'管理员':'成员'}{organization.role==='admin'&&<><button type="button" disabled={busy} onClick={()=>{void run(()=>api.organizationMembership.mutate({id:organization.id,userId:member.id,role:member.role==='admin'?'member':'admin'}));}}>{member.role==='admin'?'设为成员':'设为管理员'}</button>{member.id!==owner&&<button type="button" disabled={busy} onClick={()=>{void run(()=>api.organizationMembership.mutate({id:organization.id,userId:member.id,role:null}));}}>移除成员</button>}</>}</li>)}</ul>
      {active&&organization.role==='admin'&&<section><h4>发布「{active.config.name}」的固定版本</h4><p>成员安装独立副本，不会覆盖已有工作。仅以下明确选择的数据会共享；其他数据源在安装时新建为空。</p>{references.map(source=><label key={source.id}>{source.name}<select aria-label={`${source.name}的数据共享`} value={shared[source.id]??'private'} onChange={e=>setShared({...shared,[source.id]:e.target.value})}><option value="private">不共享记录</option><option value="read">组织只读</option><option value="write">组织可写</option></select></label>)}<button type="button" disabled={busy} onClick={()=>{void run(()=>api.modPublish.mutate({organizationId:organization.id,modId:active.id,shared:references.filter(s=>shared[s.id]&&shared[s.id]!=='private').map(s=>({id:s.id,writable:shared[s.id]==='write'}))}));}}>发布给组织</button></section>}
      <h4>可安装的 Mod</h4><ul>{publications.data?.map(publication=><li key={publication.id}>{publication.name} · {new Date(publication.created_at).toLocaleString()}<button type="button" disabled={busy} onClick={()=>{void run(async()=>onInstalled(await api.modInstall.mutate({publicationId:publication.id})));}}>安装副本</button></li>)}</ul>
      <h4>已共享的数据</h4><ul>{datasets.data?.map(source=><li key={source.id}>{source.name} · {source.writable?'可写':'只读'}{(source.owner===owner||organization.role==='admin')&&<button type="button" disabled={busy} onClick={()=>{void run(()=>api.modShareData.mutate({organizationId:organization.id,dataset:source.id,writable:null}));}}>停止共享</button>}</li>)}</ul>
    </>}{(error||groups.error||members.error||publications.error||datasets.error)&&<p className="error" role="alert">{error||groups.error?.message||members.error?.message||publications.error?.message||datasets.error?.message}</p>}
  </section>;
}
