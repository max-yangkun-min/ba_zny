import {useState} from 'react';
import {useResource} from '../v2/api';
const clock=(value:string)=>new Date(value).toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
export function ExecutionEvents({id,active=true}:{id:string;active?:boolean}){
  const [open,setOpen]=useState(false);
  return <details className="research-process" onToggle={e=>setOpen(e.currentTarget.open)}><summary><span className="research-disclosure-icon" aria-hidden="true">≋</span><span>取数与计算记录<small>需要时展开查看执行明细</small></span></summary>{open&&<EventPage id={id} active={active}/>}</details>;
}
function EventPage({id,active}:{id:string;active:boolean}){
  const [cursors,setCursors]=useState([0]),after=cursors.at(-1)!,events=useResource<any[]>('/api/workspace/research/'+encodeURIComponent(id)+'/events?after='+after,active?3000:0);
  return <div className="research-event-page">{events.error&&<p role="alert">{events.error}</p>}<p className="form-help">第 {cursors.length} 页 · 每页最多 200 条记录 · 北京时间</p><ol className="research-timeline research-event-list">{events.data?.map(event=><li key={event.sequence}><time dateTime={event.created}>{clock(event.created)}</time><p>{event.text}</p></li>)}</ol>{events.data?.length===0&&<p className="research-empty">当前没有执行记录。</p>}<div className="research-pagination"><button className="button" disabled={cursors.length===1||events.loading} onClick={()=>setCursors(old=>old.slice(0,-1))}>上一页记录</button><span>第 {cursors.length} 页</span><button className="button" disabled={events.data?.length!==200||events.loading} onClick={()=>setCursors(old=>[...old,events.data!.at(-1).sequence])}>加载后续记录</button></div></div>;
}
