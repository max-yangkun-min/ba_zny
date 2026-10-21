import {useEffect,useState,Fragment,type ReactNode} from 'react';
import {dataClient} from './data-client';
import {login} from './v2/api';
export const isAdmin=()=>dataClient.authStore.record?.role==='admin';
export async function logout(){
  try{await dataClient.send('/api/auth/logout',{method:'POST'});}catch{window.alert('退出失败，请检查网络后重试');return;}
  dataClient.authStore.clear();window.location.reload();
}
export function AuthGate({children}:{children:ReactNode}){
  const [ready,setReady]=useState(''),[checked,setChecked]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
  useEffect(()=>{let live=true;const check=()=>dataClient.send('/api/auth/me').then(auth=>{if(live){dataClient.authStore.save(auth);setReady(`${auth.record.id}:${auth.record.role}`);}}).catch(e=>{if(live){dataClient.authStore.clear();setReady('');if(e.status!==401)setError(e.message);}}).finally(()=>{if(live)setChecked(true);});void check();const timer=setInterval(()=>void check(),60000);const expired=()=>{dataClient.authStore.clear();setReady('');setChecked(true);setError('登录已过期，请重新登录');};window.addEventListener('trade-login-required',expired);return()=>{live=false;clearInterval(timer);window.removeEventListener('trade-login-required',expired);};},[]);
  if(ready)return <Fragment key={ready}>{children}</Fragment>;
  return <div className="min-h-screen bg-white flex items-center justify-center p-5"><div className="card p-7 w-full max-w-md space-y-5"><div className="border-l-4 border-brand pl-4"><h1 className="text-2xl font-semibold">一路长红</h1><p className="text-sm text-ink-500 mt-2">登录你的策略工作台</p></div>{error&&<p role="alert" className="text-brand">{error}</p>}<button className="btn-primary w-full" disabled={!checked||busy} onClick={async()=>{setBusy(true);setError('');try{await login();window.location.reload();}catch(e){setError((e as Error).message);}finally{setBusy(false);}}}>{!checked?'正在验证登录状态…':busy?'等待登录…':'登录一路长红'}</button><p className="text-xs text-ink-500">登录完成后自动返回，策略与研究记录仅本人可见。</p></div></div>;
}

export function QuotaNotice(){const [quota,setQuota]=useState<any>(null);useEffect(()=>{void dataClient.send('/api/quota').then(setQuota).catch(()=>{});},[]);return <p>{quota?`今日推荐剩余 ${quota.remaining} / ${quota.limit} 次`:'正在读取今日额度…'}</p>;}
