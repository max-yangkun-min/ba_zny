import {createHash,randomUUID} from 'node:crypto';
import {ApiError,type Store} from '../store.js';
import {stable} from '../market/contracts.js';
import type {ActualTrade,TradeLedger,TradePreview} from '../../shared/trades.js';
const hash=(v:unknown)=>createHash('sha256').update(stable(v)).digest('hex');
const limitations=['仅按已录入实际成交及费用核算，不等同券商完整资产或总收益。缺失期初持仓、成交、分红、送转或资金记录时不能完整核算收益。','未取得当前估值，不展示浮动盈亏或收益率；与假设回测组合分别记账。'];

export function tradeRows(value:unknown):ActualTrade[]{
  if(!Array.isArray(value)||!value.length||value.length>1000)throw new ApiError('每次录入1至1000条实际成交',422);
  return value.map(v=>{
    if(!v||typeof v!=='object'||Object.keys(v).some(k=>!['code','executedAt','side','quantity','price','fee','externalId'].includes(k))||typeof v.code!=='string'||!/^\d{6}\.(SH|SZ)$/.test(v.code)||!['buy','sell'].includes(v.side)||typeof v.executedAt!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(v.executedAt)||(!Number.isFinite(Date.parse(v.executedAt))||new Date(v.executedAt.slice(0,10)).toISOString().slice(0,10)!==v.executedAt.slice(0,10))||Date.parse(v.executedAt)>Date.now()||!['quantity','price','fee'].every(k=>typeof v[k]==='number'&&Number.isFinite(v[k]))||v.quantity<=0||v.quantity>1e10||v.price<=0||v.price>1e7||v.fee<0||v.fee>1e10||v.externalId!==undefined&&(typeof v.externalId!=='string'||!v.externalId.trim()||v.externalId.length>120))throw new ApiError('实际成交代码、带时区时间、方向、数量、价格或费用无效',422);
    return {code:v.code,executedAt:new Date(v.executedAt).toISOString(),side:v.side,quantity:v.quantity,price:v.price,fee:v.fee,...(v.externalId?{externalId:v.externalId.trim()}:{})};
  });
}
/** CSV values are data only; quoted fields, CRLF and escaped quotes are supported. */
export function parseTradeCSV(csv:unknown):ActualTrade[]{
  if(typeof csv!=='string'||Buffer.byteLength(csv)>1024*1024)throw new ApiError('CSV须为1 MiB以内的文本',422);
  const records:string[][]=[];let row:string[]=[],cell='',quoted=false,closed=false;
  const push=()=>{row.push(cell);cell='';closed=false;};
  for(let i=0;i<csv.length;i++){
    const c=csv[i];if(quoted){if(c==='"'){if(csv[i+1]==='"'){cell+='"';i++;}else{quoted=false;closed=true;}}else cell+=c;continue;}
    if(c==='"'){if(cell||closed)throw new ApiError('CSV引号位置无效',422);quoted=true;}
    else if(c===',')push();
    else if(c==='\r'||c==='\n'){if(c==='\r'&&csv[i+1]==='\n')i++;push();if(row.some(v=>v.trim()))records.push(row);row=[];if(records.length>1001)throw new ApiError('CSV超过1000条成交',422);}
    else{if(closed&&!/\s/.test(c))throw new ApiError('CSV引号后包含额外字符',422);if(!closed)cell+=c;}
  }
  if(quoted)throw new ApiError('CSV引号未闭合',422);push();if(row.some(v=>v.trim()))records.push(row);
  const header=records.shift()?.map(v=>v.replace(/^\uFEFF/,'').trim())||[],required=['code','executedAt','side','quantity','price','fee'];
  if(new Set(header).size!==header.length||required.some(k=>!header.includes(k))||header.some(k=>![...required,'externalId'].includes(k)))throw new ApiError('CSV列须包含 code,executedAt,side,quantity,price,fee，可选 externalId',422);
  return tradeRows(records.map(r=>{if(r.length!==header.length)throw new ApiError('CSV列数不一致',422);const o:Record<string,unknown>={};header.forEach((k,i)=>{const v=r[i].trim();if(k==='externalId'&&!v)return;if(['quantity','price','fee'].includes(k)&&!v)throw new ApiError('CSV数值不能为空',422);o[k]=['quantity','price','fee'].includes(k)?Number(v):v;});return o;}));
}

export class ActualTrades{
  constructor(private store:Store){store.db.exec(`CREATE TABLE IF NOT EXISTS research_actual_trades(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,fingerprint TEXT NOT NULL,body TEXT NOT NULL,UNIQUE(owner,fingerprint));
    CREATE TABLE IF NOT EXISTS research_trade_previews(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS research_trade_imports(owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,request_id TEXT NOT NULL,preview_id TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(owner,request_id));`);}
  private user(owner:string){const u=this.store.user(owner);if(!u||u.disabled)throw new ApiError('账号不可用',401);}
  private key(t:ActualTrade){return t.externalId?'external:'+t.externalId:'trade:'+hash(t);}
  private rows(owner:string):(ActualTrade&{id:string})[]{return this.store.db.prepare('SELECT id,body FROM research_actual_trades WHERE owner=? ORDER BY rowid').all(owner).map((r:any)=>({...JSON.parse(r.body),id:r.id}));}
  private calculate(rows:(ActualTrade&{id:string})[]):TradeLedger{
    const trades=rows.map((r,i)=>({...r,sequence:i})).sort((a,b)=>a.executedAt.localeCompare(b.executedAt)||a.sequence-b.sequence),positions=new Map<string,TradeLedger['positions'][number]>();let fees=0,realizedPnl=0,netCashFlow=0;
    for(const t of trades){const p=positions.get(t.code)||{code:t.code,quantity:0,cost:0,averageCost:0,realizedPnl:0},gross=t.price*t.quantity;fees+=t.fee;
      if(t.side==='buy'){p.quantity+=t.quantity;p.cost+=gross+t.fee;netCashFlow-=gross+t.fee;}
      else{if(p.quantity<=0||t.quantity>p.quantity+1e-8)throw new ApiError(`${t.code} 卖出超过已录入持仓，请先补齐之前的买入记录；不能猜测期初成本`,422);const cost=p.cost*Math.min(1,t.quantity/p.quantity),pnl=gross-t.fee-cost;p.cost-=cost;p.quantity=Math.max(0,p.quantity-t.quantity);p.realizedPnl+=pnl;realizedPnl+=pnl;netCashFlow+=gross-t.fee;}
      p.averageCost=p.quantity?p.cost/p.quantity:0;positions.set(t.code,p);
    }
    return {trades:trades.map(({sequence:_sequence,...t})=>t),positions:[...positions.values()],fees,realizedPnl,netCashFlow,limitations};
  }
  ledger(owner:string){this.user(owner);return this.calculate(this.rows(owner));}
  preview(owner:string,value:{trades?:unknown;csv?:unknown}){
    this.user(owner);if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!['trades','csv'].includes(k))||('trades' in value)===('csv' in value))throw new ApiError('请选择手工成交或CSV文本',422);
    const trades=value.csv!==undefined?parseTradeCSV(value.csv):tradeRows(value.trades),stored=this.rows(owner),seen=new Map(stored.map(t=>[this.key(t),t]));let duplicates=0;const fresh:ActualTrade[]=[];
    for(const t of trades){const key=this.key(t),old=seen.get(key);if(old){const {id:_id,...body}=old;if(hash(body)!==hash(t))throw new ApiError('同一成交编号对应不同内容，请核对原记录',409);duplicates++;}else{seen.set(key,{...t,id:''});fresh.push(t);}}
    this.calculate([...stored,...fresh.map(t=>({...t,id:'preview'}))]);
    const preview:TradePreview={id:randomUUID(),trades:fresh,duplicates,expires:new Date(Date.now()+30*60000).toISOString(),limitations};this.store.db.prepare('INSERT INTO research_trade_previews VALUES(?,?,?)').run(preview.id,owner,JSON.stringify(preview));return preview;
  }
  confirm(owner:string,previewId:string,requestId:string,guard:()=>void=()=>this.user(owner)){
    guard();this.user(owner);if(typeof requestId!=='string'||!/^[-a-zA-Z0-9_.:]{8,160}$/.test(requestId)||typeof previewId!=='string')throw new ApiError('确认导入需要预览和请求标识',422);
    this.store.db.exec('BEGIN IMMEDIATE');try{
      const receipt=this.store.db.prepare('SELECT * FROM research_trade_imports WHERE owner=? AND request_id=?').get(owner,requestId) as any;
      if(receipt){if(receipt.preview_id!==previewId)throw new ApiError('请求标识已用于其他导入',409);this.store.db.exec('COMMIT');return JSON.parse(receipt.result);}
      const row=this.store.db.prepare('SELECT body FROM research_trade_previews WHERE owner=? AND id=?').get(owner,previewId) as any;if(!row)throw new ApiError('成交预览不存在',404);const preview:TradePreview=JSON.parse(row.body);if(Date.parse(preview.expires)<Date.now())throw new ApiError('成交预览已过期，请重新核对',422);
      let inserted=0;for(const trade of preview.trades){const old=this.store.db.prepare('SELECT body FROM research_actual_trades WHERE owner=? AND fingerprint=?').get(owner,this.key(trade)) as any;if(old){if(hash(JSON.parse(old.body))!==hash(trade))throw new ApiError('成交编号冲突',409);continue;}this.store.db.prepare('INSERT INTO research_actual_trades VALUES(?,?,?,?)').run(randomUUID(),owner,this.key(trade),JSON.stringify(trade));inserted++;}
      this.calculate(this.rows(owner));guard();const result={inserted,duplicates:preview.trades.length-inserted+preview.duplicates};this.store.db.prepare('INSERT INTO research_trade_imports VALUES(?,?,?,?)').run(owner,requestId,previewId,JSON.stringify(result));this.store.db.exec('COMMIT');return result;
    }catch(e){this.store.db.exec('ROLLBACK');throw e;}
  }
}
