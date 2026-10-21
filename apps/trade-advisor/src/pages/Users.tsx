import {useEffect,useState} from 'react';
import {dataClient} from '../data-client';
import {isAdmin} from '../security';
import {Heading,Notice} from '../v2/components';
export default function Users(){
 const [users,setUsers]=useState<any[]>([]),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 const load=async()=>{try{setUsers(await dataClient.collection('users').getFullList());}catch(e){setError((e as Error).message);}};
 useEffect(()=>{if(isAdmin())void load();},[]);
 if(!isAdmin())return <p role="alert">仅管理员可访问。</p>;
 return <><Heading title="用户管理" sub="用户通过统一登录加入，管理员可调整推荐额度与启用状态。"/>{error&&<Notice error>{error}</Notice>}<div className="panel table-scroll"><table className="tbl"><thead><tr><th>用户</th><th>角色</th><th>每日推荐额度</th><th>状态</th><th>操作</th></tr></thead><tbody>{users.map(u=><tr key={u.id}><td>{u.username}</td><td>{u.role==='admin'?'管理员':'用户'}</td><td><input aria-label={`${u.username}的每日额度`} type="number" min="0" max="10000" value={u.daily_limit} onChange={e=>setUsers(users.map(v=>v.id===u.id?{...v,daily_limit:Number(e.target.value)}:v))}/></td><td>{u.disabled?'已禁用':'正常'}</td><td><button className="button" disabled={busy} onClick={()=>void save(u.id,{daily_limit:u.daily_limit})}>保存额度</button> <button className="button" disabled={busy||u.id===dataClient.authStore.record?.id} onClick={()=>void save(u.id,{disabled:!u.disabled})}>{u.disabled?'启用':'禁用'}</button></td></tr>)}</tbody></table></div></>;
 async function save(id:string,body:any){setBusy(true);setError('');try{await dataClient.collection('users').update(id,body);await load();}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
}
