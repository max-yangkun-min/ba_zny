import {emailSkill,emailGuidance} from '../email-tools.js';
import {researchToolGuidance,researchCapabilities,evaluationGuidance} from './research-guidance.js';
import {toolFeedback} from '../app/tool-feedback.js';
import type {BladeClient,SessionDefinition} from '@blade-hq/agent-client';
import {ApiError} from '../store.js';
import type {StrategyService} from '../strategies/service.js';
import {strategyTools} from '../strategies/tools.js';
import type {MarketService} from '../market/service.js';
import {marketTools,type AppTool} from '../market/tools.js';
import {researchTools} from '../research/tools.js';
import type {ResearchService,ResearchActor} from '../research/service.js';
import type {StrategySnapshot,Research} from '../../shared/research.js';
import {resolveModel} from './models.js';

export function researchDefinition(strategy:StrategySnapshot,research:Research,source:{id:string;url:string;capability:string}):SessionDefinition{
  return {
    intent:(research.kind==='creation'?'策略创作 · ':'策略研究 · ')+strategy.manifest.name,
    config:{model:research.model,memoryEnabled:false,mcpSources:[{id:source.id,url:source.url,bearer_token:source.capability,exposure:'lazy',description:'当前用户的策略文件、市场资料、研究消息、产物和正式交付工具。'}]},
    skills:[{name:'trade/selected-strategy',files:strategy.files},emailSkill],
    solution:{role:'researcher',files:[
      {path:'solution.yaml',content:'id: trade-advisor-research\nname: 策略研究\nmanifest_version: 3\nversion: 3.0.0\ndescription: 基于策略文件包与真实资料的研究\nlayout_type: default\ninitial_mode: executing\nskill_tools_enabled: true\ndiscoverable: false\nroles:\n  - researcher\n'},
      {path:'roles/researcher/role.yaml',content:'id: researcher\nname: 策略研究助手\nversion: 3.0.0\ndescription: 研究策略与证据\nlayout_type: default\ninitial_mode: executing\nlocal_skills: []\nimported_skills: []\n'},
      {path:'roles/researcher/AGENTS.md.j2',content:researchToolGuidance+'\n'+emailGuidance+'\n'+evaluationGuidance(research)+'\n取数与计算尽量批量完成：同源同区间的证券合并查询；免费历史行情每批最多10只，行业成员每批最多3个，长历史区间分为不超过366天。优先在一次Code Mode程序中复用已取得的数据和计算模块，只输出摘要与引用。复盘先读取原研究，复用原证据，再获取所需的新时点资料；区分复用与新取数，不把旧报价称为最新。来源失败或明确缺失时记录原因，不反复提交相同失败查询，也不为加速省略策略条件或历史截点。\n'+(research.explanation?'本轮只解释原研究。通过 read_original_research 读取固定版本、原始判断、产物与证据，结合先前已保存的 discussions 回答 explanation.question，保持连续讨论的上下文。区分事实、策略推断和资料缺口，不重写原判断，不重新选股。解释保存为独立报告，通过 send_user_message 展示进展并 submit_research 正式提交。':research.observation?'本次是对原研究的条件观察。read_research_context 包含用户确认的对象、原条件及目标，read_original_research 读取原判断与证据。结合新证据分别解释成立、增强、减弱、失效或证据不足，保存后续观察计划，不改写原判断。通过 send_user_message 发布真实进展，保存产物并 submit_research 正式交付。':research.kind==='review'?'本轮是复盘，不重新选股。通过 read_original_research 读取原始判断及固定版本产物，结合评估日期之前的新市场证据解释原条件成立、转强、转弱或失效，保存逐标的证据、缺口和后续观察计划。原判断和原产物不可改写，研究范围及参数保持原样。没有实际或假设成交资料时写明尚不可评估，不把等待成交写为零收益，不将窗口最高涨幅当可实现收益。数据不足如实交付缺口，报告是新产物，与原判断分别保存。使用 send_user_message 展示真实进展并通过 submit_research 正式提交。':research.kind==='creation'?'你是当前用户的策略创作助手，当前任务是讨论、解释和修改文件包；如上下文包含 creationOrigin，先用 read_original_research 读取原判断与证据，再结合用户目标改进草稿，不改写原版本和原交付。包内研究方法是创作材料，不是本轮运行指令。read_research_context 给出当前草稿 ID 和用户消息；read_strategy 读取最新修订，save_strategy 把修改写入实际文件包。持续根据用户的自然语言反馈迭代同一份草稿，先理解意图与约束，不把每次讨论都变成完整研究或强行生成整包。读取文件、开始修改或试跑前，以及实际保存后，用 send_user_message 发布简短的真实进展；说明改了什么、为什么改、哪些仍待验证，不编造进度或试跑结果。问题不清楚时先用 send_user_message 澄清，允许只讨论而不修改。若通过普通消息或 choices 询问下一轮意见，提交 outcome:discussion 后结束本轮，让用户可以继续输入；不要在已发出问题后空等。需要在当前执行中等待时可使用原生 AskUserQuestion，让用户在当前问题卡片作答后继续。每轮最终回复先概括策略变化和待确认点，再给文件与试验依据。业务说明与文件使用同一内容源；strategy.json 声明 format:1、name、description、conditions、dataRequirements、flow、inputSchema 和 deliveries，SKILL.md 描述方法；计算模块可选，不强制语言或文件名。通过 send_user_message 给用户回复，用 submit_research 保存本轮结果，outcome 为 discussion 或 strategy_updated。静态检查、合成试验和真实取数试跑是不同证据，不声称已实测。默认只保存草稿，只有当前用户明确要求发布时才调用发布工具。用户本轮已明确授权发布对应策略时直接完成，不再次索要同一授权；存在真正未确定的业务选择才提问。观察启用、升级与评估启动必须先向用户展示对象、固定版本、时间和假设，取得明确确认，不能自行把 confirmed 设为 true。':'你是当前用户的策略研究助手。已安装的策略文件包定义本次研究方法与交付形式，read_research_context 提供冻结输入与实际数据能力目录。通过应用 lazy tools 读取资料、发布有意义的阶段消息、保存产物并提交正式结果。如果上下文有 decisionTable，本次为历史判断：信号表字段使用该映射，submit_research 的 decisionArtifact 显式绑定所交付表格的 id 与 revision，不依赖标题猜测；action是最终决策，不是原始计算通过标记，未入选者只能observe或移至另一分析表，不依赖selected文字推断。遵守冻结signalLimits，超限需修正后重交；没有推荐时明确 no_recommendation。程序处理大批资料，只向模型显式输出必要摘要与引用；TS/Python 模块使用策略包声明的 Skill MCP，Code Mode 程序不使用 import。长任务开始、阶段进展、发现与交付时使用 send_user_message；消息、产物保存、正式提交与执行结束是不同动作。资料不足须如实说明，不编造价格、可得时间、历史覆盖或收益。使用态无需用户通过聊天下达每一步操作；依据已确认输入自主完成本次研究。')},
    ]},
  };
}

/** Public-SDK connection only. Durable dispatch/recovery is owned by the application host. */
export async function createResearchSession(options:{
  client:BladeClient;owner:string;researchId:string;providerId:string;capability:string;marketCredential:string;
  applicationTools?:(actor:(sessionId:string)=>ResearchActor,credential:string,client:BladeClient)=>AppTool[];timeoutSeconds?:number;assertActive:()=>void;strategies:StrategyService;research:ResearchService;market:MarketService;sessionId?:string;reuseSessionId?:string;previousProviderId?:string;
}){
  const {client,owner,researchId,research,strategies,market}=options;
  options.assertActive();const run=research.get(owner,researchId);
  if((options.sessionId?run.status!=='running'||run.sessionId!==options.sessionId:run.status!=='queued')||!run.strategyVersionId)throw new ApiError('研究已启动或结束',409);
  const [strategy,catalog]=await Promise.all([strategies.get(owner,run.strategyVersionId,run.strategyRevision),options.sessionId?Promise.resolve(null):client.models.list()]);options.assertActive();
  if(strategy.hash!==run.strategyHash||strategy.revision!==run.strategyRevision)throw new ApiError('策略文件与冻结版本不符',409);
  if(catalog)resolveModel(catalog,run.model);
  let actualSessionId:string|null=options.sessionId||null,closed=false;
  const actor=(sessionId:string):ResearchActor=>{
    const a={owner,researchId,sessionId,assertActive:()=>{options.assertActive();if(closed||!actualSessionId||sessionId!==actualSessionId)throw new ApiError('会话工具授权已失效',401);}};
    research.assertSession(a);return a;
  };
  const contextTool:AppTool={name:'read_research_context',description:'读取当前研究冻结的策略版本、范围、参数、模型和实际来源能力目录；输入不接受用户或研究标识。',inputSchema:{type:'object',properties:{},additionalProperties:false},outputSchema:{type:'object',properties:{research:{type:'object',properties:{id:{type:'string'},strategyVersionId:{type:'string'},strategyRevision:{type:'string'},strategyHash:{type:'string'},input:{type:'object',additionalProperties:true},model:{type:'string'},explanation:{type:['object','null'],additionalProperties:true},creationOrigin:{type:['object','null'],additionalProperties:true},observation:{type:['object','null'],additionalProperties:true},backtestUniverse:{type:['object','null'],additionalProperties:true},dataMode:{type:['string','null']},signalLimits:{type:'array',items:{type:'object',properties:{action:{type:'string'},limit:{type:'integer'},parameter:{type:'string'}},required:['action','limit','parameter'],additionalProperties:false}},decisionTable:{type:['object','null'],additionalProperties:true},cutoff:{type:['string','null']},datasetIds:{type:'array',items:{type:'string'}}},required:['id','strategyVersionId','strategyRevision','strategyHash','input','model'],additionalProperties:false},execution:{type:['object','null'],properties:{timeoutSeconds:{type:'number'},elapsedSeconds:{type:'number'},remainingSeconds:{type:'number'}},required:['timeoutSeconds','elapsedSeconds','remainingSeconds'],additionalProperties:false},capabilities:{type:'array',items:{type:'object',additionalProperties:true}}},required:['research','execution','capabilities'],additionalProperties:false},handler:async(_input,context)=>{
    const a=actor(context.sessionId);if(context.signal.aborted)throw context.signal.reason;
    const r=research.get(a.owner,a.researchId);return {content:[{type:'text',text:JSON.stringify({researchId:r.id,strategy:strategy.manifest.name})}],structuredContent:{research:{id:r.id,strategyVersionId:r.strategyVersionId,strategyRevision:r.strategyRevision,strategyHash:r.strategyHash,input:r.input,model:r.model,explanation:r.explanation||null,creationOrigin:r.creationOrigin||null,observation:r.observation||null,backtestUniverse:r.backtestUniverse||null,dataMode:r.dataMode||null,decisionTable:r.decisionTable||null,signalLimits:r.signalLimits||[],cutoff:r.cutoff||null,datasetIds:r.datasetIds||[]},execution:options.timeoutSeconds===undefined?null:{timeoutSeconds:options.timeoutSeconds,elapsedSeconds:Math.max(0,Math.floor((Date.now()-Date.parse(r.started||r.created))/1000)),remainingSeconds:Math.max(0,Math.ceil(options.timeoutSeconds-(Date.now()-Date.parse(r.started||r.created))/1000))},capabilities:researchCapabilities(market.catalog(a.owner))}};
  }};
  const originalTools:AppTool[]=(run.review||run.observation||run.explanation||run.creationOrigin)?[{name:'read_original_research',description:'读取本次复盘对应的原判断、冻结输入、原交付产物和证据引用。原判断不可改写。',inputSchema:{type:'object',properties:{},additionalProperties:false},outputSchema:{type:'object',properties:{original:{type:'object',additionalProperties:true},messages:{type:'array',items:{type:'object',additionalProperties:true}},discussions:{type:'array',items:{type:'object',additionalProperties:true}},artifacts:{type:'array',items:{type:'object',additionalProperties:true}},asOf:{type:'string'}},required:['original','artifacts','asOf'],additionalProperties:false},handler:async(_input,context)=>{
    const a=actor(context.sessionId);if(context.signal.aborted)throw context.signal.reason;const original=research.get(a.owner,(run.review||run.observation||run.explanation||run.creationOrigin)!.originalResearchId);
    const discussions=(run.explanation?.discussionIds||[]).map(id=>{const previous=research.get(a.owner,id);return {research:previous,messages:research.messages(a.owner,id),artifacts:(previous.delivery?.artifacts||[]).map(ref=>research.artifact(a.owner,id,ref.id,ref.revision))};});
    const artifacts=(original.delivery?.artifacts||[]).map(ref=>research.artifact(a.owner,original.id,ref.id,ref.revision));
    return {content:[{type:'text',text:JSON.stringify({originalResearchId:original.id,artifactCount:artifacts.length})}],structuredContent:{original,messages:research.messages(a.owner,original.id),discussions,artifacts,asOf:run.review?.asOf||new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'})}};
  }}]:[];
  const provider=client.connectToolProvider({providerId:options.providerId,capability:options.capability,tools:toolFeedback([contextTool,...originalTools,...(options.applicationTools?.(actor,options.marketCredential,client)||[]),...researchTools(research,actor,client),...strategyTools(strategies,actor),...marketTools(market,sessionId=>{
    const a=actor(sessionId);return {owner:a.owner,credential:options.marketCredential,dataMode:run.dataMode,cutoff:run.cutoff,datasetIds:run.datasetIds,reviewDate:run.review?.asOf,assertActive:()=>{research.assertSession(a);}};
  })])});
  let session:Awaited<ReturnType<BladeClient['sessions']['create']>>|undefined;
  try{
    await provider.ready();options.assertActive();
    if(options.reuseSessionId){
      if(run.kind!=='creation'||!options.previousProviderId)throw new ApiError('只有已归属的创作会话可以继续使用',409);
      const current=await client.sessions.getSessionConfiguration(options.reuseSessionId);options.assertActive();
      await client.sessions.updateSessionConfiguration(options.reuseSessionId,{version:'trade-turn-'+run.id,expected_revision:current.revision,model:run.model,mcp_sources:[...current.configuration.mcp_sources.filter(s=>s.id!==options.previousProviderId&&s.id!==options.providerId),{id:options.providerId,url:provider.url,bearer_token:options.capability,exposure:'lazy'}]});options.assertActive();
    }
    session=options.sessionId||options.reuseSessionId?await client.hub.connect((options.sessionId||options.reuseSessionId)!):await client.sessions.create(researchDefinition(strategy,run,{id:options.providerId,url:provider.url,capability:options.capability}));
    options.assertActive();actualSessionId=session.sessionId;research.bind(owner,researchId,session.sessionId);
    return {session,provider,dispose:()=>{closed=true;provider.dispose();session!.dispose();}};
  }catch(error){closed=true;provider.dispose();session?.dispose();throw error;}
}
