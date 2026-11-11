import { lazy, Suspense, useLayoutEffect, useState, type CSSProperties } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MessageCircle, MoreHorizontal, Pencil, Trash2, Search, Plus, X, Bot } from 'lucide-react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@blade-hq/ui/components/dropdown-menu';
import { Sheet, SheetContent, SheetTitle, SheetClose } from '@blade-hq/ui/components/sheet';
import { api } from './api';
import { Modal } from './Modal';
import './assistants.css';

type Assistant = {id:string;title:string;status:string};
type Edit = {kind:'create'} | {kind:'rename'|'delete';assistant:Assistant};
const FeishuBot = lazy(() => import('./FeishuBot').then(module => ({ default: module.FeishuBot })));

export function Assistants({userId,currentId,onSelect,open,onClose}:{userId:string;currentId?:string;onSelect:(id?:string)=>void;open:boolean;onClose:()=>void}) {
  const client=useQueryClient();
  const query=useQuery({queryKey:['assistants',userId],queryFn:()=>api.assistants.query(),enabled:open});
  const [search,setSearch]=useState('');
  const [left,setLeft]=useState(0);
  useLayoutEffect(()=>{
    if(!open){setSearch('');return;}
    const rail=document.querySelector<HTMLElement>('.workspace .rail');
    const update=()=>setLeft(rail?.getBoundingClientRect().right??0);
    update();const observer=new ResizeObserver(update);if(rail)observer.observe(rail);
    window.addEventListener('resize',update);return()=>{observer.disconnect();window.removeEventListener('resize',update);};
  },[open]);
  const [edit,setEdit]=useState<Edit|null>(null);
  const [bot,setBot]=useState<Assistant|null>(null);
  const [name,setName]=useState('');
  const mutation=useMutation({mutationFn:async()=>{
    if(!edit)return;
    if(edit.kind==='create')return (await api.createAssistant.mutate({name:name.trim()})).id;
    if(edit.kind==='rename')await api.renameAssistant.mutate({id:edit.assistant.id,name:name.trim()});
    else await api.deleteAssistant.mutate({id:edit.assistant.id});
  },onSuccess:async(id)=>{
    const removed=edit?.kind==='delete' && edit.assistant.id===currentId;
    setEdit(null); await client.invalidateQueries({queryKey:['assistants']});await client.invalidateQueries({queryKey:['snapshot']});
    if(id || removed){onClose();onSelect(id);}
  }});
  const begin=(next:Edit)=>{onClose();mutation.reset();setName(next.kind==='create'?'':next.assistant.title);setEdit(next);};
  const choose=(id?:string)=>{onClose();onSelect(id);};
  const list=<>
    <button type="button" className={`assistant-nav-row main-chat ${!currentId?'selected':''}`} aria-current={!currentId?'page':undefined} onClick={()=>choose()}><MessageCircle size={17}/><span>主会话</span></button>
    <div className="assistant-nav-heading"><span>助理</span><button type="button" className="assistant-more" aria-label="新建助理" title="新建助理" onClick={()=>begin({kind:'create'})}><Plus size={17}/></button></div>
    {query.isPending?<p className="assistant-nav-empty">正在加载…</p>:query.error?<button type="button" className="assistant-nav-empty" onClick={()=>void query.refetch()}>助理加载失败，重试</button>:query.data.filter(assistant=>assistant.title.toLowerCase().includes(search.trim().toLowerCase())).map(assistant=><div className={`assistant-nav-row ${currentId===assistant.id?'selected':''}`} key={assistant.id}>
      <button type="button" className="assistant-nav-name" aria-current={currentId===assistant.id?'page':undefined} onClick={()=>choose(assistant.id)}><span className="assistant-initial" aria-hidden="true">{Array.from(assistant.title)[0]}</span><span>{assistant.title}</span></button>
      <DropdownMenu><DropdownMenuTrigger asChild><button type="button" className="assistant-more" aria-label={`${assistant.title}的更多操作`}><MoreHorizontal size={16}/></button></DropdownMenuTrigger><DropdownMenuContent align="end" collisionPadding={8} className="w-max min-w-0 max-w-[calc(100vw-16px)]"><DropdownMenuItem onSelect={()=>{onClose();setBot(assistant);}}><Bot size={14}/>连接飞书机器人</DropdownMenuItem><DropdownMenuItem onSelect={()=>begin({kind:'rename',assistant})}><Pencil size={14}/>改名</DropdownMenuItem><DropdownMenuItem onSelect={()=>begin({kind:'delete',assistant})}><Trash2 size={14}/>移除助理</DropdownMenuItem></DropdownMenuContent></DropdownMenu>
    </div>)}
    {query.data && !query.data.some(assistant=>assistant.title.toLowerCase().includes(search.trim().toLowerCase())) && <p className="assistant-nav-empty">{search?'没有匹配的助理':'暂无助理'}</p>}
  </>;
  return <>
    <Sheet open={open} onOpenChange={value=>{if(!value)onClose();}}>
      <SheetContent side="left" showCloseButton={false} className="assistant-drawer" onCloseAutoFocus={event=>{event.preventDefault();if(!edit)requestAnimationFrame(()=>document.querySelector<HTMLElement>('.chat-drawer-trigger')?.focus({preventScroll:true}));}} style={{'--drawer-left':`${left}px`} as CSSProperties} aria-describedby={undefined}>
        <SheetTitle className="sr-only">聊天列表</SheetTitle>
        <div className="assistant-drawer-header"><label className="assistant-search"><Search size={17}/><input type="search" aria-label="搜索助理" placeholder="搜索" value={search} onChange={event=>setSearch(event.target.value)}/></label><SheetClose asChild><button type="button" className="assistant-more" aria-label="收起聊天列表"><X size={17}/></button></SheetClose></div>
        <div className="assistant-drawer-list">{list}</div>
      </SheetContent>
    </Sheet>
    {bot&&<Suspense fallback={<Modal title={`飞书机器人 · ${bot.title}`} onClose={()=>setBot(null)}><p role="status">正在打开连接设置…</p></Modal>}><FeishuBot key={`${userId}:${bot.id}`} userId={userId} assistant={bot} onClose={()=>setBot(null)}/></Suspense>}
    {edit&&<Modal title={edit.kind==='delete'?`移除「${edit.assistant.title}」？`:edit.kind==='rename'?'给助理改名':'新建助理'} dismissible={!mutation.isPending} onClose={()=>setEdit(null)}><form className="assistant-form" onSubmit={event=>{event.preventDefault();mutation.mutate();}}>
      {edit.kind==='delete'?<p>停止这位助理并从列表中移除。对话和工作文件保留，不影响主会话或其他助理。</p>:<><p>每位小 P 都有独立的对话和工作目录，复用你在 PA 中的全部授权，不会自动带入主会话内容。</p><label>助理名字<input data-autofocus value={name} maxLength={80} disabled={mutation.isPending} onChange={event=>setName(event.target.value)} placeholder="例如：小 P、财务助理" aria-label="助理名字"/></label></>}
      {mutation.error&&<p className="error" role="alert">{mutation.error.message}</p>}
      <div className="reset-actions"><button type="button" className="secondary-button" disabled={mutation.isPending} onClick={()=>setEdit(null)}>取消</button><button type="submit" className={edit.kind==='delete'?'danger-button':'primary-button'} disabled={mutation.isPending||(edit.kind!=='delete'&&!name.trim())}>{mutation.isPending?'正在处理…':edit.kind==='create'?'创建助理':edit.kind==='rename'?'保存':'移除助理'}</button></div>
    </form></Modal>}
  </>;
}
