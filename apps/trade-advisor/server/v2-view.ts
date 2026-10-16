import type {Job} from '../shared/v2.js';

/** The complete immutable snapshot stays available through the normal endpoint. */
export function runSummary(job:Job){
  const strip=(value:any)=>{if(!value)return value;const {data_evidence,calculation_evidence,package:content,...rest}=value;return {...rest,...(content?{package:{...content,files:undefined}}:{})};};
  return {...job,input:{...job.input,package:job.input.package?{...job.input.package,files:undefined}:undefined},result:strip(job.result)};
}
