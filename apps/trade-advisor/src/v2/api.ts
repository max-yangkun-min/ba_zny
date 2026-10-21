import {useCallback,useEffect,useState} from 'react';
import {dataClient} from '../data-client';
export const api=(path:string,method='GET',body?:unknown,signal?:AbortSignal)=>dataClient.send(path,{method,body,signal});
export const rid=()=>{const bytes=crypto.getRandomValues(new Uint8Array(16));bytes[6]=(bytes[6]&15)|64;bytes[8]=(bytes[8]&63)|128;return Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');};
export function useResource<T=any>(path:string,interval=0){
  const [data,setData]=useState<T|null>(null),[error,setError]=useState(''),[loading,setLoading]=useState(true);
  const load=useCallback(async()=>{try{const r=await api(path);setData(r);setError('');}catch(e){setError(e instanceof Error?e.message:'读取失败');}finally{setLoading(false);}},[path]);
  useEffect(()=>{let live=true;async function fetchData(){try{const r=await api(path);if(live){setData(r);setError('');}}catch(e){if(live)setError(e instanceof Error?e.message:'读取失败');}finally{if(live)setLoading(false);}}setData(null);setLoading(true);void fetchData();const timer=interval?setInterval(()=>void fetchData(),interval):null;return()=>{live=false;if(timer)clearInterval(timer);};},[path,interval]);
  return {data,error,loading,reload:load};
}
export async function connectBA(baUrl?:string){
  const popup=window.open('about:blank','trade-advisor-authorization','popup=yes,width=520,height=720');if(!popup)throw new Error('请允许本站打开授权弹窗');
  let pending:any;try{if(baUrl!==undefined)await api('/api/settings','PATCH',{baUrl});pending=await api('/api/integrations/ba/start','POST',{});}catch(e){popup.close();throw e;}
  return new Promise<void>((resolve,reject)=>{
    const cleanup=()=>{removeEventListener('message',message);clearInterval(watch);clearTimeout(timeout);};
    const message=async(event:MessageEvent)=>{if(event.origin!==pending.origin||event.source!==popup||event.data?.type!=='blade-agent:sdk-auth'||event.data.state!==pending.state)return;cleanup();if(event.data.status!=='success'){reject(new Error('授权未完成，请重新连接'));return;}try{await api('/api/integrations/ba/complete','POST',{state:pending.state,code:event.data.code});popup.close();resolve();}catch(e){reject(e);}};
    addEventListener('message',message);const watch=setInterval(()=>{if(popup.closed){cleanup();reject(new Error('授权窗口已关闭'));}},1000);const timeout=setTimeout(()=>{cleanup();reject(new Error('授权超时'));},300000);popup.location.href=pending.url;
  });
}
