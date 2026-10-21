import type {CapabilityCheck} from '../../shared/market-health';
import {BUSINESS_NAMES,CONNECTION_NAMES,SOURCE_NAMES} from '../../shared/market-health';
import {MARKET_NAMES} from '../../shared/market';
import './verification.css';
export function VerificationCells({check,connected=true}:{check?:CapabilityCheck;connected?:boolean}){
 if(!check)return <><td><span className="verify-badge neutral">{connected?'尚未核验':'尚未接通'}</span></td><td>无样本</td><td>{connected?'待核验':'尚未接通'}</td><td>未核验</td><td>—</td></>;
 return <><td><span className={'verify-badge '+(['response','cached_response'].includes(check.connection)?'good':'neutral')}>{CONNECTION_NAMES[check.connection]}</span><small>{check.cache==='miss'?'本次读取':check.cache?'缓存 / 合并读取':''}{check.latency_ms!=null?` · ${check.latency_ms}ms`:''}</small></td>
 <td><strong>{check.fields.rate==null?'无样本':`${check.fields.rate}%`}</strong><small>{check.fields.rows}行 · {check.fields.valid}/{check.fields.total}个基础字段值</small></td>
 <td><span className={'verify-badge '+(check.business==='available'?'good':'limited')}>{BUSINESS_NAMES[check.business]}</span><details><summary>用途与缺口</summary><p>{check.reason||'所选样本的基础字段齐全；仅对本次查询成立。'}</p>{check.fields.missing.map(f=><p key={f.field}>{f.field}：{f.count}行缺失或格式无效</p>)}</details></td>
 <td><span className="verify-badge neutral">未独立核验</span><small>单次样本不代表历史覆盖</small></td><td><small>{new Date(check.checked_at).toLocaleString('zh-CN')}</small><details><summary>样本证据</summary><p>市场时点：{check.marketTime||'未提供'}</p><p>原始获取：{check.fetchedAt||'未取得有效响应'}</p><p>网关请求：{check.providerRequests}次；缓存响应不证明此刻上游连通。</p><p>{check.historical.reason}</p><pre>{JSON.stringify({datasetId:check.datasetId,request:check.request},null,2)}</pre></details></td></>;
}
export function VerificationTable({checks}:{checks:CapabilityCheck[]}){return <div className="table-scroll verification-table"><table><thead><tr><th>能力</th><th>来源</th><th>接口响应</th><th>字段完整</th><th>业务可用</th><th>历史覆盖</th><th>核验时间与证据</th></tr></thead><tbody>{checks.map(c=><tr key={c.key+c.source}><td>{MARKET_NAMES[c.key]}</td><td>{SOURCE_NAMES[c.source]}</td><VerificationCells check={c}/></tr>)}</tbody></table></div>;}
