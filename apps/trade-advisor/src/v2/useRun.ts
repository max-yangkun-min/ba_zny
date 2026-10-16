import {useEffect,useState} from 'react';
import {api} from './api';
export type RunEvent={sequence:number;stage:string;message:string;created:string};

export function useRun(id:string|undefined){
  const [job,setJob]=useState<any>(null),[events,setEvents]=useState<RunEvent[]>([]),[error,setError]=useState(''),[revision,setRevision]=useState(0);
  useEffect(()=>{
    if(!id)return;
    const controller=new AbortController();let live=true,timer:ReturnType<typeof setTimeout>|undefined,cursor=0;
    setJob(null);setEvents([]);setError('');
    async function pull(){
      let delay=2000;
      try{
        // Read status before events so a terminal status cannot hide its final event.
        const current=await api(`/api/runs/${id}?view=summary`,'GET',undefined,controller.signal);
        const page:RunEvent[]=await api(`/api/runs/${id}/events?after=${cursor}`,'GET',undefined,controller.signal);
        if(!live)return;
        setJob(current);setError('');
        if(page.length){cursor=page.at(-1)!.sequence;setEvents(old=>[...old,...page]);}
        if(page.length===500)delay=0;
        else if(!['queued','running'].includes(current.status))return;
      }catch(e){if(!live)return;setError((e as Error).message);delay=4000;}
      if(live)timer=setTimeout(()=>void pull(),delay);
    }
    void pull();return()=>{live=false;controller.abort();clearTimeout(timer);};
  },[id,revision]);
  return {job,events,error,reload:()=>setRevision(n=>n+1)};
}
