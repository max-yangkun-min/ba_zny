import {randomUUID} from 'node:crypto';
import {ApiError,type Store} from '../store.js';
import type {MarketActor,MarketService} from './service.js';
import type {MarketQuery} from '../../shared/market.js';
import type {CapabilityCheck} from '../../shared/market-health.js';
import {assessDataset} from './assessment.js';
export class MarketHealth {
  private active=new Set<Promise<void>>();private closed=false;
  constructor(private store:Store,private market:MarketService){
    store.db.exec('CREATE TABLE IF NOT EXISTS research_market_health(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,request_id TEXT NOT NULL,body TEXT NOT NULL,UNIQUE(owner,request_id)); CREATE TABLE IF NOT EXISTS research_market_verifications(owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,capability TEXT NOT NULL,source TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(owner,capability,source))');
    for(const r of store.db.prepare("SELECT id,body FROM research_market_health WHERE json_extract(body,'$.status')='running'").all() as any[]){const body=JSON.parse(r.body);body.status='failed';body.error='服务重启中断探测，请重新发起';store.db.prepare('UPDATE research_market_health SET body=? WHERE id=?').run(JSON.stringify(body),r.id);}
  }
  list(owner:string){return this.store.db.prepare('SELECT body FROM research_market_health WHERE owner=? ORDER BY rowid DESC LIMIT 20').all(owner).map((r:any)=>JSON.parse(r.body));}
  start(actor:MarketActor,requestId:string){
    actor.assertActive();if(typeof requestId!=='string'||!/^[a-zA-Z0-9_.:-]{8,160}$/.test(requestId))throw new ApiError('探测请求标识无效',422);
    const prior=this.store.db.prepare('SELECT body FROM research_market_health WHERE owner=? AND request_id=?').get(actor.owner,requestId) as any;if(prior)return JSON.parse(prior.body);
    const running=this.list(actor.owner).find(b=>b.status==='running');if(running)return running;
    if(this.closed||this.active.size>=2)throw new ApiError('已有数据探测进行中，请稍后重试',429);
    const body={id:randomUUID(),status:'running',created:new Date().toISOString(),result:null as any,error:null as string|null};
    this.store.db.prepare('INSERT INTO research_market_health VALUES(?,?,?,?)').run(body.id,actor.owner,requestId,JSON.stringify(body));
    const guard=()=>{actor.assertActive();if(this.closed)throw new ApiError('数据探测已停止',409);};
    const run=(async()=>{try{
      const end=new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'}),start=new Date(Date.now()-35*86400000).toISOString().slice(0,10),checks:CapabilityCheck[]=[];
      const catalog=this.market.catalog(actor.owner),planned=catalog.flatMap(c=>c.sources.map(s=>({capability:c.capability,source:s.id,connected:s.state!=='not_connected'})));
      const note='逐项样本核验；接口响应、基础字段、当前用途及历史覆盖分别判断。字段完整率按所有返回行的基础必填字段计算，空样本不计为100%；缓存响应不证明实时上游连通，单次样本不代表长期成功率或完整历史覆盖。';
      const save=()=>{body.result={format:2,total:planned.length,completed:checks.length,checks,note};this.store.db.prepare('UPDATE research_market_health SET body=? WHERE id=?').run(JSON.stringify(body),body.id);};
      const record=(check:CapabilityCheck)=>{guard();checks.push(check);this.store.db.prepare('INSERT OR REPLACE INTO research_market_verifications VALUES(?,?,?,?)').run(actor.owner,check.key,check.source,JSON.stringify(check));save();};
      const blank=(capability:MarketQuery['capability'],source:MarketQuery['source'],connection:CapabilityCheck['connection'],reason:string):CapabilityCheck=>({key:capability,source,status:'unavailable',connection,fields:{rate:null,rows:0,valid:0,total:0,missing:[]},business:connection==='not_connected'?'not_connected':'insufficient',historical:{status:'unverified',declaredVerified:false,reason:'未取得独立的历史区间覆盖和首次可得证据。'},checked_at:new Date().toISOString(),latency_ms:null,providerRequests:0,returned:0,marketTime:null,fetchedAt:null,reason});
      const query=async(q:MarketQuery)=>{guard();try{const d=await this.market.query({...actor,assertActive:guard},q);record(assessDataset(d));return d;}catch(e){guard();record(blank(q.capability,q.source,'unconfirmed',e instanceof ApiError?e.message:'请求未完成，未取得可核验样本'));return null;}};
      save();
      const directories=new Map<string,ReturnType<typeof query>>();
      for(const source of ['tdx','sw'] as const){if(planned.some(p=>p.capability==='industries'&&p.source===source&&p.connected))directories.set(source,query({source,capability:'industries',params:{}}));else record(blank('industries',source,'not_connected','该来源的行业目录尚未接通，未发起上游请求。'));}
      const calendar=planned.some(p=>p.capability==='calendar'&&p.source==='tdx'&&p.connected)?query({source:'tdx',capability:'calendar',params:{start,end}}):null;
      if(!calendar&&!checks.some(c=>c.key==='calendar'&&c.source==='tdx'))record(blank('calendar','tdx','not_connected','该来源尚未接通。'));
      const work=planned.map(async item=>{
        guard();if(item.capability==='industries'||item.capability==='calendar'&&item.source==='tdx')return;
        if(!item.connected){record(blank(item.capability,item.source,'not_connected','该能力未配置适配入口，未发起上游请求。'));return;}
        let params:MarketQuery['params']={};
        switch(item.capability){
          case 'securities':params={search:'600000',limit:2};break;
          case 'quotes':params={codes:['600000.SH']};break;
          case 'daily':params={codes:['600000.SH'],start:'2025-08-01',end:'2025-08-08',...(item.source==='tdx'?{days:1000}:{})};break;
          case 'calendar':params={start,end};break;
          case 'minute':{const days=await calendar,previousDay=days?.rows.map(r=>String(r.date)).filter(d=>/^\d{4}-\d{2}-\d{2}$/.test(d)&&d<end).sort().at(-1);if(!previousDay){record(blank(item.capability,item.source,'not_requested','交易日历未提供可用的已结束交易日，未猜测分钟行情日期。'));return;}params={code:'600000.SH',date:previousDay};break;}
          case 'members':{const directory=await directories.get(item.source),industry=directory?.rows.find(r=>typeof r.code==='string'&&typeof r.name==='string'&&(item.source!=='sw'||r.level===3))||directory?.rows.find(r=>typeof r.code==='string'&&typeof r.name==='string');if(!industry){record(blank(item.capability,item.source,'not_requested','对应分类目录不可用，未猜测行业或跨分类替代。'));return;}params={names:[item.source==='sw'?industry.code:industry.name]};break;}
          case 'news':params={start:new Date(Date.parse(end)-365*86400000).toISOString().slice(0,10),end};break;
          case 'corporate_actions':params={code:'600000.SH',start:'2025-01-01',end:'2025-12-31'};break;
          default:params={code:'600000.SH',start:'2025-08-01',end:'2025-08-31'};
        }
        await query({capability:item.capability,source:item.source,params});
      });
      const settled=await Promise.allSettled([...directories.values(),calendar,...work]);
      const failed=settled.find(r=>r.status==='rejected');if(failed?.status==='rejected')throw failed.reason;
      guard();body.status='completed';save();
    }catch(e){body.status='failed';body.error=e instanceof ApiError?e.message:'数据探测未完成，请检查连接与授权';}
    finally{this.store.db.prepare('UPDATE research_market_health SET body=? WHERE id=?').run(JSON.stringify(body),body.id);}})();
    this.active.add(run);void run.finally(()=>this.active.delete(run));return body;
  }
  async close(){this.closed=true;await Promise.allSettled(this.active);}
}
