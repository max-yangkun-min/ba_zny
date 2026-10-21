import {ApiError} from '../store.js';
export type DecisionFrequency='daily'|'weekly'|'monthly';
/** Calendar includes the beginning of the first period, even when the run starts mid-period. */
export function periodStart(date:string,frequency:DecisionFrequency):string{
  if(frequency==='monthly')return date.slice(0,7)+'-01';
  if(frequency==='weekly'){const d=new Date(date+'T00:00:00Z');d.setUTCDate(d.getUTCDate()-((d.getUTCDay()+6)%7));return d.toISOString().slice(0,10);}
  return date;
}
export function decisionDates(calendar:string[],start:string,end:string,frequency:DecisionFrequency='daily'):string[]{
  if(!['daily','weekly','monthly'].includes(frequency))throw new ApiError('决策频率无效',422);
  const seen=new Set<string>();return [...new Set(calendar)].sort().filter(date=>{
    const key=periodStart(date,frequency),first=!seen.has(key);seen.add(key);
    return date>=start&&date<=end&&(frequency==='daily'||first);
  });
}
