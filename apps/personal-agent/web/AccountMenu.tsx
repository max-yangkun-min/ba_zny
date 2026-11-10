import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Check, LoaderCircle, Plus } from 'lucide-react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@blade-hq/ui/components/dropdown-menu';
import { request, announceAccountSwitch } from './api';
import { Modal } from './Modal';
import { createRequestId } from './request-id';
import type { Profile } from '../shared/types';

type Accounts = { main:Profile; accounts:{id:string;name:string;status:string}[]; selectedId:string|null };

export function AccountMenu({ user }: {user:Profile}) {
  const [open,setOpen] = useState(false);
  const [creating,setCreating] = useState(false);
  const [name,setName] = useState('');
  const [requestId,setRequestId] = useState(() => createRequestId());
  const accounts = useQuery({queryKey:['accounts',user.id],queryFn:()=>request<Accounts>('/api/accounts'),enabled:open});
  const switching = useMutation({mutationFn:async(id:string|null)=>{
    await request('/api/accounts/switch',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id})});
    // A fresh document owns all queries, streams and host state for the new
    // account. Nothing from the old query cache can appear in its timeline.
    announceAccountSwitch();
  }});
  const create = useMutation({mutationFn:async()=>{
    const account = await request<{id:string}>('/api/accounts',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,requestId})});
    await switching.mutateAsync(account.id);
  }});
  const busy = create.isPending || switching.isPending;
  return <>
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild><button type="button" className="user-avatar" title={user.name} aria-label="账号菜单" disabled={busy}>{user.name.slice(0,1)}</button></DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="right" sideOffset={12} className="mod-switch-menu account-menu">
        <DropdownMenuLabel>{user.name}</DropdownMenuLabel>
        {accounts.data && <>
          <DropdownMenuItem disabled={busy} onSelect={()=>switching.mutate(null)}><Check size={15} style={{visibility:accounts.data.selectedId===null?'visible':'hidden'}}/><span>{accounts.data.main.name}<small>主账号</small></span></DropdownMenuItem>
          {accounts.data.accounts.map(account=><DropdownMenuItem key={account.id} disabled={busy || account.status!=='active'} onSelect={()=>switching.mutate(account.id)}><Check size={15} style={{visibility:accounts.data!.selectedId===account.id?'visible':'hidden'}}/><span>{account.name}{account.status!=='active' && <small>已停用</small>}</span></DropdownMenuItem>)}
        </>}
        {accounts.isPending && <DropdownMenuLabel><LoaderCircle size={15} className="spin"/>正在读取账号…</DropdownMenuLabel>}
        {accounts.isError && <DropdownMenuItem onSelect={event=>{event.preventDefault();void accounts.refetch();}}>读取失败，点击重试</DropdownMenuItem>}
        <DropdownMenuSeparator/>
        <DropdownMenuItem disabled={busy} onSelect={()=>{setRequestId(createRequestId());setName('');create.reset();setCreating(true);}}><Plus size={16}/>创建子账号</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    {switching.error && !creating && <Modal title="账号切换未完成" onClose={()=>switching.reset()}><p role="alert">{switching.error.message}</p></Modal>}
    {creating && <Modal title="创建子账号" dismissible={!busy} onClose={()=>setCreating(false)}><form className="account-create" onSubmit={event=>{event.preventDefault();create.mutate();}}>
      <label htmlFor="subaccount-name">账号名称</label>
      <input id="subaccount-name" data-autofocus value={name} maxLength={80} disabled={busy} placeholder="例如：客户跟进" onChange={event=>setName(event.target.value)}/>
      <p>子账号是全新的独立账号，保留自己的记忆和工作，使用主账号的余额。连接飞书等办公应用时，需要重新授权；不会复用主账号的授权。</p>
      {create.error && <p className="error" role="alert">{create.error.message}</p>}
      <button type="submit" className="primary-button" disabled={busy || !name.trim()}>{busy?'正在创建并打开…':'创建并打开'}</button>
    </form></Modal>}
    {busy && !creating && <output className="loading-screen account-switching"><LoaderCircle className="spin"/><span>正在切换账号…</span></output>}
  </>;
}
