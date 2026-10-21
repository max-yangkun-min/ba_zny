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
export async function login(){
  const popup=window.open('about:blank','trade-advisor-login','popup=yes,width=520,height=720');
  if(!popup)throw new Error('请允许打开登录窗口后重试');
  try{
    const auth=await api('/api/auth/start','POST',{});
    await new Promise<void>((resolve,reject)=>{
      let processing=false;
      const cleanup=()=>{removeEventListener('message',message);clearInterval(watch);clearTimeout(timeout);};
      const finish=(error?:Error)=>{cleanup();if(!popup.closed)popup.close();error?reject(error):resolve();};
      const message=(event:MessageEvent)=>{
        if(event.origin!==auth.origin||event.source!==popup||event.data?.type!=='blade-agent:sdk-auth'||event.data.state!==auth.state||processing)return;
        if(event.data.status!=='success'||!event.data.code){finish(new Error('登录未完成，请重试'));return;}
        processing=true;
        void api('/api/auth/complete','POST',{state:auth.state,code:event.data.code}).then(()=>finish()).catch(finish);
      };
      addEventListener('message',message);
      let closedSince:number|null=null;
      const watch=setInterval(()=>{if(popup.closed&&!processing){closedSince??=Date.now();if(Date.now()-closedSince>800)finish(new Error('登录窗口已关闭'));}},300);
      const timeout=setTimeout(()=>finish(new Error('登录超时，请重试')),300000);
      popup.location.replace(auth.url);
    });
  }catch(error){if(!popup.closed)popup.close();throw error;}
}
