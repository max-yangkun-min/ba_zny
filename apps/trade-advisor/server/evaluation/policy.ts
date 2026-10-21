import {ApiError} from '../store.js';
import type {Assumptions} from '../../shared/v2.js';
export function checkAssumptions(a:any,allowUnadjusted=false):Assumptions{
  if(!a||!['open','close'].includes(a.entry)||!Number.isInteger(a.holdDays)||a.holdDays<1||a.holdDays>120||!Number.isFinite(a.position)||a.position<=0||a.position>100||!Number.isFinite(a.cost)||a.cost<0||a.cost>5||!['000300.SH','000905.SH'].includes(a.benchmark)||(a.adjustment!=='point-in-time'&&!(allowUnadjusted&&a.adjustment==='none')))throw new ApiError('执行假设无效',422);
  return {entry:a.entry,holdDays:a.holdDays,position:a.position,cost:a.cost,benchmark:a.benchmark,adjustment:a.adjustment};
}
