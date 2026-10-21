import type {MarketCapabilityInfo} from '../../shared/market.js';
import type {Research} from '../../shared/research.js';

export function evaluationGuidance(run:Research){
 if(run.kind==='backtest')return `本轮只完成当前cutoff的历史策略判断，不在模型内重做整段回测或组合核算。范围以backtestUniverse中的完整代码清单为准，只读取datasetIds允许且不晚于cutoff的冻结资料。按证券分组，一次批量计算当前截点所需的历史窗口；不重复遍历其它决策日期，也不额外查询当前行情、当前行业或实时新闻。每阶段发布简短进度，形成一份最终动作表并用decisionArtifact固定引用后submit_research；无推荐也及时正式交付。现金、成交、成本和收益由回测账本另行计算。本轮冻结模式为${run.dataMode==='snapshot-price'?'当前成分历史价格：不因完整历史成员或公司行动缺口扩展为严格PIT研究，同时明确偏差与未计权益':'严格历史资料准入：缺关键证据则交付缺口，不以当前资料替代'}。`;
 if(run.kind==='review')return `本轮围绕原研究复盘。先read_original_research，原判断、版本、范围和旧产物保持不变；先确认原结论及已引用的证据，只对原标的、原条件和评估时点确需的新资料批量查询，避免重新扫描整个行业或重做选股。保存原判断与新证据的条件变化对照和后续观察计划；证据不足明确说明，不为了填满报告反复查询同一缺口。没有可核验成交记录则收益尚不可评估。旧报价注明复用，按评估日期获取的新资料注明实际时点。在冻结时限内优先保存实质报告和正式交付，再结束执行。`;
 return '';
}

/** Keep operational guidance shared by research, creation, review and history tasks. */
export const researchToolGuidance = `工具调用遵循发现结果中的实际 schema。lazy_tool_search 顶层只传 query 与可选 limit；lazy_tool_run 顶层只传 tool、arguments 与可选 files，不添加 description。tool 使用搜索结果的真实工具 ID；Code Mode 使用返回的 codeName，不把二者互换。遇到未知参数错误，删除提示中的多余字段后重试，不重复原错误调用；进展消息也必须确认工具成功回执。应用工具的 arguments 同样只传其 inputSchema 声明的字段；不要向 send_user_message、save_artifact、submit_research 增加 description。写入的 requestId 使用8至160位字母、数字或_.:-；同一动作重试复用，内容不同使用新标识。
先用 send_user_message 发布启动说明。一次读取上下文后，在程序或沙盒文件复用输入与资料引用，不反复输出完整能力目录、逐股日K或完整中间表；只 text 数量、缺口、关键发现和文件引用。文件工具有单次大小限制，按发现的 schema 将大表分批写入独立文件，只保存计算所需字段，不反复向同一路径重试超限写入。策略输入日期与市场工具 asOf 不同：查询价格区间用 start/end；仅在确需历史可得截点时提供包含日期、时间和时区的 asOf，并遵守历史准入，不能把普通日期原样填入 asOf。发现、计算、保存产物后及时发布简短进展；已经足以判断的资料保存后交付，不为重复检查或润色而重新取数计算。Python 包若提供 analyze_many，按其 schema 批量计算，保留逐证券错误；没有此工具时使用包实际提供的方法。公司行动、新闻或财务只按策略判断实际需要的证券查询，不对价格条件已不成立的标的穷尽无关补充资料。
read_research_context 返回 execution 的真实时限与剩余秒数。接近时限时停止扩展研究，保存已完成的产物和缺口，及时 submit_research；关键资料不足可交付 insufficient_data，但不能把未完成分析冒充完整结论。时限不改变策略方法、身份权限或历史资料准入。`;

/** UI verification samples can be large and mutable; the model needs the capability boundary. */
export function researchCapabilities(catalog:MarketCapabilityInfo[]){
 return catalog.map(({capability,name,sources})=>({capability,name,sources:sources.map(({id,name,state,historicalPointInTimeVerified,reason,verification:v})=>({id,name,state,historicalPointInTimeVerified,reason,...(v?{verification:{connection:v.connection,business:v.business,checked_at:v.checked_at,reason:v.reason,datasetId:v.datasetId,historical:v.historical}}:{})}))}));
}
