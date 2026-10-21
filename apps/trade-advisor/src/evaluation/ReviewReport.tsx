import {Link} from 'react-router-dom';
import type {Research} from '../../shared/research';
import {ArtifactReference,DatasetEvidence} from '../artifacts/Renderer';
import {useResource} from '../v2/api';
import './reviews.css';

export default function ReviewReport({run}:{run:Research}){
 const original=useResource<Research>('/api/workspace/research/'+encodeURIComponent(run.review!.originalResearchId));
 const delivery=run.delivery!;
 return <details className="review-report research-disclosure is-delivery" aria-label="复盘报告" open>
  <summary className="review-report-heading research-disclosure-heading"><span className="research-disclosure-mark" aria-hidden="true">✓</span><div><span className="review-kicker">REVIEW REPORT</span><h2>本次复盘结论</h2><p>正式提交的复盘判断与固定版本产物</p></div><span className="review-badge">评估日 {run.review!.asOf}</span><span className="research-fold-label" aria-hidden="true"/></summary>
  <div className="review-report-body">
  <p className="review-report-summary">{delivery.summary}</p>
  {delivery.outcome==='insufficient_data'&&<p className="notice">本次资料不足，请结合下方报告中的缺口阅读，不能据此认定原判断已成立或失效。</p>}
  {delivery.outcome==='no_recommendation'&&<p className="notice">本次未形成推荐；这不等同于已实现收益或原判断失效。</p>}
  <dl className="review-report-index"><div><dt>原判断</dt><dd>保留原记录</dd></div><div><dt>本次交付</dt><dd>{delivery.artifacts.length} 份产物</dd></div><div><dt>数据依据</dt><dd>{delivery.datasetIds.length} 份引用</dd></div></dl>
  <details className="review-fold"><summary><span>对照原判断<small>保留当时结论，核对本次变化</small></span><em>展开核对</em></summary><div className="review-fold-body">
   {original.loading&&<p role="status">正在读取原判断…</p>}{original.error&&<p className="notice red" role="alert">{original.error}<button type="button" className="text-button" onClick={()=>void original.reload()}>重试读取原判断</button></p>}
   {original.data&&<><p className="form-help">{original.data.strategyName} · {original.data.strategyVersion===null?'草稿修订':'v'+original.data.strategyVersion} · {new Date(original.data.created).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})}</p><p className="review-report-original">{original.data.delivery?.summary||'原研究没有保存结论正文，请查看完整记录。'}</p></>}
   <Link className="review-evidence-link" to={'/workspace/research/'+run.review!.originalResearchId}>查看原研究与固定证据 ↗</Link>
  </div></details>
  <div className="review-report-section"><h3>条件变化与评估产物</h3><p>按需展开实际交付的报告、表格和图表；结论以产物中的数据与假设为准。</p></div>
  {delivery.artifacts.map(a=><ArtifactReference key={`${a.id}:${a.revision}`} researchId={run.id} id={a.id} revision={a.revision} foldable/>)}
  {!delivery.artifacts.length&&<p className="review-empty">本次仅保存结论说明，尚无独立的表格、图表或报告文件。</p>}
  <details className="review-fold"><summary><span>数据依据与覆盖边界<small>{delivery.datasetIds.length} 份本次正式引用，展开后可读取来源和时点</small></span><em>查看证据</em></summary><div className="review-fold-body">{delivery.datasetIds.map(id=><DatasetEvidence key={id} id={id}/>)}{!delivery.datasetIds.length&&<p className="form-help">本次未关联数据集引用，无法在此独立核对市场资料覆盖。</p>}<p className="form-help">没有成交资料时，收益尚不可评估。报告完成仅表示分析已保存，实际交易与假设组合分别核算。</p></div></details>
 </div></details>;
}
