import {useState} from 'react';
import {ResearchProgress} from '../research/Progress';
import '../research/progress.css';
export function CreationProcess({id,active}:{id:string;active:boolean}){
 const [open,setOpen]=useState(active);
 return <details className="creation-turn-process" open={open} onToggle={e=>setOpen(e.currentTarget.open)}><summary><span>{active?'本轮正在执行':'本轮执行记录'}</span><small>真实取数、工具与计算过程</small></summary>{open&&<ResearchProgress id={id} compact/>}</details>;
}
