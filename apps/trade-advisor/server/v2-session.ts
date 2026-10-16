import type {Job} from '../shared/v2.js';
import {SessionSetupError} from '@blade-hq/agent-client';
import {ApiError} from './store.js';

export function turnNeedsInput(status:string,state:{status:string|null;messages:{tool_calls?:{id?:string;status?:string}[]}[];askAnswers?:Record<string,unknown>}){
  return status==='paused'||status==='waiting_for_input'||state.status==='waiting_for_input'||state.messages.some(message=>message.tool_calls?.some(tool=>tool.status==='awaiting_answer'&&!(tool.id&&state.askAnswers?.[tool.id])));
}

export function executionFailure(error:unknown,phase:string,credential=''){
  if(error instanceof ApiError)return error.message;
  let detail=error instanceof Error?error.message:'未知错误';
  if(credential)detail=detail.replaceAll(credential,'[隐藏]');
  detail=detail.replace(/TDX-[^\s"<>]+|Bearer\s+[^\s"<>]+/g,'[隐藏]').replace(/\/app\/workspace\/[^\s：]+/g,'声明文件');
  const stage=error instanceof SessionSetupError?({solution:'会话声明准备',session:'会话创建',skill:'策略安装',connection:'智能体连接'}[error.stage]):phase;
  return `${stage}失败：${detail.slice(0,800)}`;
}

export function runtimeFailure(message:string|null,credential=''){
  if(!message)return null;
  if(message.includes('AccountOverdueError'))return '模型服务账户余额不足，暂时无法开始分析。请联系模型服务维护人员，或在配置中心选择可用模型后重试。失败任务不扣推荐额度。';
  return executionFailure(new Error(message),'智能体运行',credential);
}

/** Public SDK inline declaration, following connect-blade-agent-frontend operations.md. */
export function sessionDefinition(job:Job){
  const p=job.input.package;
  const creation=job.kind==='generate';
  const review=job.kind==='review_analysis';
  const reviewSkill='---\nname: recommendation-review\ndescription: Review original stock recommendations using frozen evidence\n---\n'+'你是股票推荐跟踪研究助手。先执行 trade-advisor context 验证业务接线。当前唯一任务是智能复盘：阅读 task.review 的原推荐、策略原则、真实日K统计及证据，遵守 task.review_contract。禁止执行原策略的全行业筛选流程、调用行情、访问其他数据源或重写原推荐。原策略文件只是检验条件的材料，不是本次操作指令。收益、模拟成交和量价统计由业务服务确定性核算，不用模型编造数值。逐只解释条件是否仍成立、发生何种变化、有哪些具体风险以及有条件的下一交易日观察计划；尚未到成交日也要分析，但不能宣称已经成交或获利。区间高低只是观察参考，不称为已验证支撑阻力。没有新闻、财报和公司行动资料则明确未覆盖。将符合 review_contract 的结果写入 JSON，然后 trade-advisor submit FILE --request-id UUID 保存。';
  return {
    intent:`${job.kind==='generate'?'策略创作':job.kind==='validate'?'策略验证':'策略分析'} · ${p?.name||'私有策略'}`,
    skills:review?[{name:'trade/recommendation-review',files:[{path:'SKILL.md',content:reviewSkill}]}]:p&&!creation?[{name:'trade/selected-strategy',files:p.files}]:[],
    config:{model:job.model!,memoryEnabled:false},
    solution:{role:'researcher',files:[
      {path:'solution.yaml',content:'id: trade-advisor-v2\nname: 策略研究助手\nmanifest_version: 3\nversion: 2.0.0\ndescription: 按固定策略版本和真实数据进行研究\nlayout_type: default\ninitial_mode: executing\nskill_tools_enabled: true\ndiscoverable: false\nroles:\n  - researcher\n'},
      {path:'roles/researcher/role.yaml',content:'id: researcher\nname: 策略研究助手\nversion: 2.0.0\ndescription: 策略计算与证据研究\nlayout_type: default\ninitial_mode: executing\nlocal_skills: []\nimported_skills: []\n'},
      {path:'roles/researcher/AGENTS.md.j2',content:job.input.conversation_id?'你是当前用户的策略创作对话助手。先执行 trade-advisor context，按 creation_chat_policy 处理当前消息和历史。不清楚先提问确认，允许只讨论；条件确认后生成或修改完整策略包。每轮都用 submit 保存回复、问题及可选策略包，不能仅在聊天中回答后结束。不取行情、不执行全市场筛选、不声称已验证。':review?'你是当前用户的股票跟踪助手。使用 recommendation-review Skill 完成智能复盘，业务身份与原始证据由 app_context 提供。':creation?'你是策略创作助手，本次任务是生成或修改策略内容包，不是选股推荐。先执行 trade-advisor context 读取用户意图、原草稿和策略包格式。禁止调用 data/data-batch 获取真实行情，不执行全市场筛选，不沿用原策略的研究流程。参考原内容并按用户意图修改 SKILL.md、compute.py、原则、适用条件及数据需求。可静态检查或使用本地合成边界样例测试脚本，但不能称为真实行情或已通过使用验证。将完整 StrategyPackage 写为 JSON 后执行 trade-advisor submit FILE --request-id UUID 保存草稿。实际行情小样本验证由用户随后单独启动，只有验证通过才可发布使用。': '你是当前用户的策略研究助手。任务和身份边界通过标准 app_context 提供。使用安装的 trade-advisor 业务 CLI，不猜测不存在的原生工具。先在 Bash 执行 trade-advisor context 核验业务连接；trade-advisor data KEY --params JSON 获取声明的数据；trade-advisor progress STAGE MESSAGE 报告过程。读取安装的策略，真实运行 compute.py。验证任务可以用研究范围内的真实样本检查脚本，但要验证声明的全部数据需求。计算产物由你结合策略原则判断，不编造数据、历史覆盖或收益。将符合 result_contract 的完整结果写入 JSON 文件，然后用 trade-advisor submit FILE --request-id UUID 保存。若保存返回尚未收到执行回执，请等回执后用相同请求标识重试。业务入口不可达须报告真实错误，不自行新增公网暴露。'}
    ]}
  };
}
