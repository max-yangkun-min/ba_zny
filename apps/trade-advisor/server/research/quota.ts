import {ApiError,type Store} from '../store.js';

/** Shared with the retained V2 ledger during migration. Reserve inside the caller's transaction. */
export class ResearchQuota {
  constructor(private store:Store){store.db.exec(`CREATE TABLE IF NOT EXISTS research_usage(run_id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,day TEXT NOT NULL,state TEXT NOT NULL);CREATE INDEX IF NOT EXISTS research_usage_owner ON research_usage(owner,day);`);}
  snapshot(owner:string,day=new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'})){
    const user=this.store.user(owner);if(!user)throw new ApiError('账号不存在',404);
    const count=(table:string)=>this.store.db.prepare(`SELECT COALESCE(SUM(state='done'),0) used,COALESCE(SUM(state='pending'),0) pending FROM ${table} WHERE owner=? AND day=?`).get(owner,day) as {used:number;pending:number};
    const current=count('research_usage'),old=this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='v2_quota'").get()?count('v2_quota'):{used:0,pending:0};
    const used=current.used+old.used,pending=current.pending+old.pending;
    return {day,limit:user.daily_limit,used,pending,remaining:Math.max(0,user.daily_limit-used-pending)};
  }
  reserve(owner:string,id:string){const user=this.store.user(owner);if(!user||user.disabled)throw new ApiError('账号不可用',401);const old=this.store.db.prepare('SELECT owner FROM research_usage WHERE run_id=?').get(id) as any;if(old){if(old.owner!==owner)throw new ApiError('额度归属不匹配',409);return;}
    const quota=this.snapshot(owner);if(!quota.remaining)throw new ApiError('今日推荐额度已用完',429);this.store.db.prepare("INSERT INTO research_usage VALUES(?,?,?,'pending')").run(id,owner,quota.day);
  }
  settle(id:string,status:'completed'|'failed'|'canceled'){this.store.db.prepare("UPDATE research_usage SET state=? WHERE run_id=? AND state='pending'").run(status==='completed'?'done':'refunded',id);}
}
