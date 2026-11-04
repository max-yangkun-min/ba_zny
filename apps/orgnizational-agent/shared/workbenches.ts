import {
  SALES_BLUEPRINT,
  type Blueprint,
  type ConnectorRef,
  type DecisionChain,
  type FieldDef,
  type HandoffRule,
  type ItemType,
  type PageSpec,
  type ProbabilityModel,
  type SkillRef,
  type Stage,
} from './blueprint';

export interface WorkbenchSeed {
  blueprint: Blueprint;
  members: number;
  autonomy: number;
  summary: string;
}

const field = (
  key: string,
  label: string,
  type: FieldDef['type'] = 'text',
  filledBy: FieldDef['filledBy'] = 'agent',
): FieldDef => ({ key, label, type, filledBy });

const page = (id: string, title: string, kind: PageSpec['kind'], tag: string, source: string): PageSpec => ({ id, title, kind, tag, source });

const rule = (
  id: string,
  label: string,
  when: HandoffRule['when'],
  why: string,
  ask: string,
  action: HandoffRule['action'] = 'approve',
): HandoffRule => ({ id, label, when, action, approver: 'owner', why, ask });

const connector = (id: string, name: string, how: string): ConnectorRef => ({ id, name, status: 'connected', how });
const skill = (id: string, name: string, source: SkillRef['source'] = 'skill_library'): SkillRef => ({ id, name, source });

function makeBlueprint(config: {
  id: string;
  name: string;
  position: string;
  description: string;
  members: number;
  itemTypes: ItemType[];
  rules: HandoffRule[];
  skills: SkillRef[];
  connectors: ConnectorRef[];
  pages: PageSpec[];
  stages: Stage[];
  chains: DecisionChain[];
  probability?: ProbabilityModel;
}): Blueprint {
  return {
    id: config.id,
    name: config.name,
    position: config.position,
    version: 1,
    status: 'published',
    memberCount: config.members,
    source: {
      conversationId: `demo-${config.id}`,
      authorId: 'zhouning',
      description: config.description,
      confirmedAt: '2026-10-27T16:10:00+08:00',
    },
    capability: {
      itemTypes: config.itemTypes,
      rules: config.rules,
      skills: config.skills,
      connectors: config.connectors,
      pages: config.pages,
    },
    flow: { stages: config.stages, chains: config.chains },
    probability: config.probability,
    createdAt: '2026-10-27T16:10:00+08:00',
  };
}

const finance = makeBlueprint({
  id: 'bp-finance-recon',
  name: '财务对账',
  position: '财务对账',
  description: '每月把银行流水和应收台账对上，差异分类、写调整建议，核销前由我确认。',
  members: 5,
  itemTypes: [{
    id: 'difference',
    name: '对账差异',
    fields: [
      field('customer', '客户', 'text', 'agent'),
      field('bankAmount', '流水金额', 'currency', 'connector'),
      field('ledgerAmount', '台账金额', 'currency', 'connector'),
      field('difference', '差异', 'currency', 'agent'),
      field('reason', '差异原因', 'enum', 'agent'),
      field('entry', '调整分录', 'text', 'agent'),
    ],
    sources: ['bank', 'erp', 'invoice'],
    dedupeKeys: ['bankSerial', 'ledgerId'],
    entryStageId: 'import',
  }],
  rules: [
    rule('adjust-entry', '单笔差异 ≥ 5,000', { kind: 'amount_gte', field: 'difference', value: 5000 }, '调整分录会影响账面，需要财务负责人复核', '确认这笔调整分录？'),
    rule('write-off', '核销差异', { kind: 'stage', stageId: 'confirm' }, '核销后不可逆，必须本人确认', '确认核销这笔差异？', 'decide'),
    rule('missing-invoice', '台账找不到发票', { kind: 'confidence_lt', value: 0.6 }, '可能是跨期或漏开票，需要人判断', '确认按缺票处理还是继续找？', 'decide'),
  ],
  skills: [skill('bank-match', '流水与台账匹配'), skill('diff-classify', '差异归类'), skill('entry-draft', '调整分录草稿', 'generated')],
  connectors: [connector('bank', '银行流水', '前置机文件'), connector('erp', '用友 U8', '应收应付接口'), connector('invoice', '电子发票', '税务平台下载'), connector('mail', '企业邮箱', '客户与销售沟通')],
  pages: [
    page('recon', '差异核对表', 'table', '表格', '银行流水 · 应收台账 · 发票 → 自动匹配后按差异排序'),
    page('calendar', '回款日历', 'calendar', '日程', 'CRM 回款计划 · 银行到账'),
    page('invoice', '发票台账', 'document', '单据', '电子发票 · 开票申请'),
    page('closing', '月结看板', 'dashboard', '仪表盘', '六个步骤的完成度与阻塞项'),
  ],
  stages: [
    { id: 'import', name: '导入', order: 1, board: 'pipeline', agent: { actions: ['拉银行流水', '拉应收台账', '解析回单'], doneWhen: '数据齐' }, exitTo: 'match', pages: ['recon'] },
    { id: 'match', name: '自动匹配', order: 2, board: 'pipeline', agent: { actions: ['按金额/日期/对方匹配', '标记未匹配'], doneWhen: '差异已列出' }, human: { gate: 'missing-invoice', actions: ['判断缺票'] }, exitTo: 'classify', pages: ['recon'] },
    { id: 'classify', name: '差异归类', order: 3, board: 'pipeline', agent: { actions: ['识别手续费/分笔/多付/缺票', '写调整建议'], doneWhen: '每笔有分类' }, human: { gate: 'adjust-entry', actions: ['复核分录'] }, exitTo: 'confirm', pages: ['recon'] },
    { id: 'confirm', name: '人工确认', order: 4, board: 'pipeline', agent: { actions: ['汇总待核销', '准备凭证'], doneWhen: '待确认清单' }, human: { gate: 'write-off', actions: ['确认核销'] }, exitTo: 'archive', pages: ['recon', 'invoice'] },
    { id: 'archive', name: '归档', order: 5, board: 'pipeline', agent: { actions: ['归档回单与凭证', '更新月结进度'], doneWhen: '归档完成' }, pages: ['closing'] },
  ],
  chains: [{
    id: 'recon-parties',
    name: '差异相关方',
    nodes: [
      { id: 'sales', kind: 'role', actor: '销售', role: '确认发票与回款', influence: 'user', nextAction: '把差异发给对应销售确认' },
      { id: 'customer', kind: 'role', actor: '客户财务', role: '确认多付/分笔', influence: 'budget', nextAction: '发对账函请客户确认' },
      { id: 'bank', kind: 'role', actor: '银行', role: '手续费说明', influence: 'blocker', nextAction: '下载银行手续费明细' },
    ],
  }],
});

const support = makeBlueprint({
  id: 'bp-support',
  name: '客服一线',
  position: '客服一线',
  description: '夜里进来的工单先分诊，能自己解决的直接回，剩下的按 SLA 排给我。',
  members: 38,
  itemTypes: [{
    id: 'ticket',
    name: '工单',
    fields: [
      field('customer', '客户'),
      field('symptom', '问题描述'),
      field('priority', '优先级', 'enum'),
      field('sla', 'SLA 截止', 'date', 'connector'),
      field('reply', '回复草稿'),
      field('rootCause', '定位原因'),
    ],
    sources: ['ticket', 'wechat', 'device'],
    dedupeKeys: ['ticketId'],
    entryStageId: 'intake',
  }],
  rules: [
    rule('compensation', '退款/补偿', { kind: 'stage', stageId: 'resolve' }, '退款和补偿涉及成本，必须主管确认', '确认这笔补偿方案？'),
    rule('sla-escalate', 'SLA 剩 30 分钟', { kind: 'stage', stageId: 'triage' }, '超时会触发合同罚则，需要人决定升级', '升级到二线并通知客户？', 'decide'),
    rule('cannot-reproduce', '无法定位原因', { kind: 'confidence_lt', value: 0.5 }, '定位不了时不要猜，交给工程师', '转二线工程师处理？', 'decide'),
  ],
  skills: [skill('ticket-triage', '工单分诊'), skill('kb-search', '知识库检索'), skill('reply-draft-support', '客服回复草稿', 'generated')],
  connectors: [connector('ticket', '工单系统', '开放接口'), connector('wechat', '企业微信', '客户联系接口'), connector('device', '设备运行数据', '消息订阅'), connector('kb', '知识库', '内部文档索引')],
  pages: [
    page('queue', '工单队列', 'list', '列表', '工单系统 · 按 SLA 与优先级排序'),
    page('chat', '客户对话', 'chat', '对话', '企业微信 · 带设备日志引用'),
    page('alerts', '设备告警', 'table', '表格', '设备运行数据 · 近 24 小时'),
    page('sla', 'SLA 看板', 'dashboard', '仪表盘', '首次响应 · 解决时长 · 超时工单'),
  ],
  stages: [
    { id: 'intake', name: '接入', order: 1, board: 'pipeline', agent: { actions: ['识别客户与产品', '补设备信息'], doneWhen: '上下文齐' }, exitTo: 'triage', pages: ['queue'] },
    { id: 'triage', name: '分诊', order: 2, board: 'pipeline', agent: { actions: ['判断类型与优先级', '查知识库'], doneWhen: '分诊完成' }, human: { gate: 'sla-escalate', actions: ['决定升级'] }, exitTo: 'resolve', pages: ['queue'] },
    { id: 'resolve', name: '自动解决', order: 3, board: 'pipeline', agent: { actions: ['查日志', '尝试远程修复', '起草回复'], doneWhen: '方案可用' }, human: { gate: 'compensation', actions: ['确认补偿'] }, exitTo: 'waiting', pages: ['chat', 'alerts'] },
    { id: 'waiting', name: '待客户确认', order: 4, board: 'pipeline', agent: { actions: ['跟进客户', '记录反馈'], doneWhen: '客户回复' }, counterparty: { chainId: 'support-parties', nodeId: 'customer', need: 'approved' }, exitTo: 'closed', pages: ['chat'] },
    { id: 'closed', name: '关闭/升级', order: 5, board: 'pipeline', agent: { actions: ['回访', '沉淀知识'], doneWhen: '工单关闭' }, pages: ['queue'] },
  ],
  chains: [{
    id: 'support-parties',
    name: '处理相关方',
    nodes: [
      { id: 'customer', kind: 'role', actor: '客户', role: '确认修复结果', influence: 'decision', nextAction: '等客户确认已恢复' },
      { id: 'engineer', kind: 'role', actor: '二线工程师', role: '深度定位', influence: 'blocker', nextAction: '升级给二线并附日志' },
      { id: 'vendor', kind: 'role', actor: '设备供应商', role: '固件/备件', influence: 'blocker', nextAction: '发起供应商工单' },
    ],
  }],
});

const production = makeBlueprint({
  id: 'bp-production',
  name: '生产计划',
  position: '生产计划',
  description: '每周排产先看物料齐套和产能，插单和交期变化要我和客户确认。',
  members: 6,
  itemTypes: [{
    id: 'schedule',
    name: '排产单',
    fields: [
      field('order', '订单'),
      field('product', '产品'),
      field('quantity', '数量', 'number', 'connector'),
      field('due', '交期', 'date'),
      field('materialReady', '物料齐套', 'enum', 'agent'),
      field('line', '产线', 'ref', 'agent'),
    ],
    sources: ['mes', 'erp', 'device'],
    dedupeKeys: ['orderId'],
    entryStageId: 'demand',
  }],
  rules: [
    rule('insert-order', '插单/改排', { kind: 'stage', stageId: 'conflict' }, '插单会挤掉已有订单，必须计划负责人决定', '确认插单方案？', 'decide'),
    rule('delay-customer', '交期延后', { kind: 'stage', stageId: 'conflict' }, '交期变化要客户点头，不能由助手承诺', '确认延后并通知客户？', 'decide'),
    rule('outsource', '外协/加班', { kind: 'stage', stageId: 'release' }, '外协和加班影响成本，需要审批', '确认外协或加班？'),
  ],
  skills: [skill('bom-check', 'BOM 与物料齐套'), skill('capacity-plan', '产能排程'), skill('schedule-draft', '排产草案', 'generated')],
  connectors: [connector('mes', '自研 MES', '数据库只读'), connector('erp', '用友 U8', '采购与库存'), connector('device', '设备运行数据', '消息订阅')],
  pages: [
    page('gantt', '排产甘特', 'gantt', '甘特图', 'MES · 订单 · 产线'),
    page('material', '物料齐套', 'table', '表格', 'U8 库存 · 采购在途'),
    page('capacity', '产能', 'dashboard', '仪表盘', '设备负载 · 准时率'),
    page('insert', '插单队列', 'list', '列表', '销售插单 · 紧急订单'),
  ],
  stages: [
    { id: 'demand', name: '需求接入', order: 1, board: 'pipeline', agent: { actions: ['读订单与交期', '核对 BOM'], doneWhen: '需求清楚' }, exitTo: 'material', pages: ['insert'] },
    { id: 'material', name: '物料齐套', order: 2, board: 'pipeline', agent: { actions: ['查库存与在途', '算缺口'], doneWhen: '缺口明确' }, exitTo: 'schedule', pages: ['material'] },
    { id: 'schedule', name: '产能排程', order: 3, board: 'pipeline', agent: { actions: ['按产线排程', '算准时率'], doneWhen: '有可行方案' }, exitTo: 'conflict', pages: ['gantt', 'capacity'] },
    { id: 'conflict', name: '冲突决策', order: 4, board: 'pipeline', agent: { actions: ['列出两种排法', '标出代价'], doneWhen: '方案与代价' }, human: { gate: 'insert-order', actions: ['选方案'] }, exitTo: 'release', pages: ['gantt'] },
    { id: 'release', name: '下发', order: 5, board: 'pipeline', agent: { actions: ['下发工单', '通知产线与采购'], doneWhen: '工单已下发' }, human: { gate: 'outsource', actions: ['确认外协'] }, pages: ['gantt'] },
  ],
  chains: [{
    id: 'supply',
    name: '供应与交付',
    nodes: [
      { id: 'supplier', kind: 'role', actor: '供应商', role: '到料时间', influence: 'blocker', nextAction: '向供应商确认到料日期' },
      { id: 'customer', kind: 'role', actor: '客户', role: '接受交期', influence: 'decision', nextAction: '发交期变更函请客户确认' },
      { id: 'line', kind: 'role', actor: '产线', role: '确认产能', influence: 'blocker', nextAction: '和产线确认换线时间' },
    ],
  }],
});

const legal = makeBlueprint({
  id: 'bp-legal',
  name: '法务合同',
  position: '法务合同',
  description: '业务把合同发进来，先抽条款、和模板比对，非标条款交律师，用印前我确认。',
  members: 3,
  itemTypes: [{
    id: 'contract',
    name: '合同',
    fields: [
      field('counterparty', '对方'),
      field('amount', '合同金额', 'currency'),
      field('term', '期限', 'date'),
      field('risk', '风险等级', 'enum', 'agent'),
      field('deviations', '偏离条款'),
      field('seal', '用印状态', 'enum'),
    ],
    sources: ['mail', 'contracts', 'oa'],
    dedupeKeys: ['contractNo'],
    entryStageId: 'intake',
  }],
  rules: [
    rule('nonstandard', '非标责任/违约金', { kind: 'stage', stageId: 'review' }, '责任上限、违约金、管辖地属于实质风险，必须律师判断', '确认接受这 3 处条款？', 'decide'),
    rule('seal', '用印', { kind: 'stage', stageId: 'seal' }, '用印后合同生效，必须本人确认', '确认用印？'),
    rule('outside-template', '偏离模板 ≥ 3 处', { kind: 'confidence_lt', value: 0.5 }, '偏离太多时不要套模板，交律师重审', '转律师全审？', 'decide'),
  ],
  skills: [skill('clause-extract', '条款抽取'), skill('template-diff', '模板比对'), skill('redline-draft', '修订意见草稿', 'generated')],
  connectors: [connector('mail', '企业邮箱', '合同往来'), connector('contracts', '合同系统', '合同台账'), connector('oa', '泛微 OA', '用印审批')],
  pages: [
    page('ledger', '合同台账', 'table', '表格', '合同系统 · 风险与用印状态'),
    page('diff', '条款差异', 'document', '单据', '标准模板 · 当前合同'),
    page('risk', '风险看板', 'dashboard', '仪表盘', '按风险等级与金额'),
    page('seal', '用印队列', 'list', '列表', 'OA 用印审批'),
  ],
  stages: [
    { id: 'intake', name: '接收', order: 1, board: 'pipeline', agent: { actions: ['收合同', '识别类型与对方'], doneWhen: '合同可读' }, exitTo: 'extract', pages: ['ledger'] },
    { id: 'extract', name: '条款抽取', order: 2, board: 'pipeline', agent: { actions: ['抽取付款/责任/违约/管辖', '标风险'], doneWhen: '条款结构化' }, exitTo: 'compare', pages: ['diff'] },
    { id: 'compare', name: '模板比对', order: 3, board: 'pipeline', agent: { actions: ['和标准模板比对', '生成修订建议'], doneWhen: '差异清单' }, human: { gate: 'outside-template', actions: ['决定是否全审'] }, exitTo: 'review', pages: ['diff'] },
    { id: 'review', name: '律师复核', order: 4, board: 'pipeline', agent: { actions: ['整理争议点', '准备谈判口径'], doneWhen: '复核意见' }, human: { gate: 'nonstandard', actions: ['确认条款'] }, exitTo: 'seal', pages: ['diff', 'risk'] },
    { id: 'seal', name: '用印', order: 5, board: 'pipeline', agent: { actions: ['发起用印', '归档'], doneWhen: '用印完成' }, human: { gate: 'seal', actions: ['确认用印'] }, pages: ['seal'] },
  ],
  chains: [{
    id: 'contract-parties',
    name: '合同相关方',
    nodes: [
      { id: 'business', kind: 'role', actor: '业务方', role: '确认商业条款', influence: 'user', nextAction: '让业务确认付款与交付' },
      { id: 'lawyer', kind: 'role', actor: '对方律师', role: '条款谈判', influence: 'decision', nextAction: '发修订意见给对方律师' },
      { id: 'seal', kind: 'step', actor: '用印审批', role: '行政流程', influence: 'blocker', nextAction: '等 OA 用印审批' },
    ],
  }],
});

const recruiting = makeBlueprint({
  id: 'bp-recruiting',
  name: '招聘专员',
  position: '招聘专员',
  description: '简历进来先按岗位匹配，约面试、收反馈、出 offer，淘汰和薪资要用人经理确认。',
  members: 6,
  itemTypes: [{
    id: 'candidate',
    name: '候选人',
    fields: [
      field('name', '姓名'),
      field('role', '应聘岗位'),
      field('match', '匹配度', 'number', 'agent'),
      field('stage', '面试阶段', 'enum'),
      field('salary', '期望薪资', 'currency'),
      field('feedback', '面试反馈'),
    ],
    sources: ['ats', 'mail', 'calendar'],
    dedupeKeys: ['candidateId'],
    entryStageId: 'resume',
  }],
  rules: [
    rule('reject', '淘汰候选人', { kind: 'stage', stageId: 'screen' }, '淘汰会失去候选人，需要用人经理确认', '确认淘汰这位候选人？', 'decide'),
    rule('salary', 'offer 薪资超区间', { kind: 'amount_gte', field: 'salary', value: 40000 }, '超区间薪资需要用人经理和 HRBP 同意', '确认这个薪资？'),
    rule('background', '背景调查异常', { kind: 'stage', stageId: 'offer' }, '背调异常不能自动放行', '确认继续或终止？', 'decide'),
  ],
  skills: [skill('resume-parse', '简历解析'), skill('jd-match', '岗位匹配'), skill('interview-kit', '面试问题清单')],
  connectors: [connector('ats', '招聘系统', '简历与流程'), connector('mail', '企业邮箱', '候选人沟通'), connector('calendar', '日历', '面试安排')],
  pages: [
    page('pipeline', '候选人看板', 'kanban', '看板', '招聘系统 · 按阶段'),
    page('calendar', '面试日程', 'calendar', '日程', '日历 · 面试官'),
    page('funnel', '招聘漏斗', 'dashboard', '仪表盘', '各阶段转化与周期'),
    page('offer', 'Offer 单', 'document', '单据', '薪酬区间 · 审批记录'),
  ],
  stages: [
    { id: 'resume', name: '简历接入', order: 1, board: 'pipeline', agent: { actions: ['解析简历', '去重'], doneWhen: '简历结构化' }, exitTo: 'screen', pages: ['pipeline'] },
    { id: 'screen', name: '匹配评估', order: 2, board: 'pipeline', agent: { actions: ['按 JD 打分', '标亮点与缺口'], doneWhen: '有匹配度' }, human: { gate: 'reject', actions: ['决定是否淘汰'] }, exitTo: 'interview', pages: ['pipeline'] },
    { id: 'interview', name: '面试', order: 3, board: 'pipeline', agent: { actions: ['约时间', '发面试材料'], doneWhen: '面试已排' }, counterparty: { chainId: 'hiring-parties', nodeId: 'candidate', need: 'approved' }, exitTo: 'feedback', pages: ['calendar'] },
    { id: 'feedback', name: '评估汇总', order: 4, board: 'pipeline', agent: { actions: ['收面试官反馈', '汇总分歧'], doneWhen: '有结论' }, counterparty: { chainId: 'hiring-parties', nodeId: 'interviewer', need: 'approved' }, exitTo: 'offer', pages: ['pipeline'] },
    { id: 'offer', name: 'Offer', order: 5, board: 'pipeline', agent: { actions: ['按区间起草 offer', '走审批'], doneWhen: 'offer 待发' }, human: { gate: 'salary', actions: ['确认薪资'] }, pages: ['offer'] },
  ],
  chains: [{
    id: 'hiring-parties',
    name: '招聘相关方',
    nodes: [
      { id: 'candidate', kind: 'person', actor: '候选人', role: '确认面试时间', influence: 'user', nextAction: '等候选人确认时间' },
      { id: 'interviewer', kind: 'role', actor: '面试官', role: '提交反馈', influence: 'decision', nextAction: '催面试官提交反馈' },
      { id: 'manager', kind: 'role', actor: '用人经理', role: '决定录用', influence: 'decision', nextAction: '请用人经理拍板' },
    ],
  }],
});

const marketing = makeBlueprint({
  id: 'bp-marketing',
  name: '市场活动',
  position: '市场活动',
  description: '新品上市做活动，从选人群、出素材到投放和线索回收，预算与对外文案我确认。',
  members: 6,
  itemTypes: [{
    id: 'campaign',
    name: '活动',
    fields: [
      field('name', '活动名称'),
      field('audience', '目标人群'),
      field('budget', '预算', 'currency'),
      field('channel', '渠道', 'enum'),
      field('copy', '主文案'),
      field('leads', '回收线索', 'number', 'connector'),
    ],
    sources: ['crm', 'ads', 'wechat'],
    dedupeKeys: ['campaignId'],
    entryStageId: 'goal',
  }],
  rules: [
    rule('budget', '预算 ≥ 5 万', { kind: 'amount_gte', field: 'budget', value: 50000 }, '预算超限需要市场负责人确认', '确认这笔投放预算？'),
    rule('publish', '对外发布', { kind: 'stage', stageId: 'launch' }, '对外文案代表品牌，必须人审', '确认发布这版文案？'),
    rule('brand', '品牌口径变化', { kind: 'confidence_lt', value: 0.5 }, '拿不准品牌口径时不要发', '请品牌同学确认口径？', 'decide'),
  ],
  skills: [skill('audience-select', '人群圈选'), skill('copy-variants', '文案变体', 'generated'), skill('channel-setup', '渠道配置')],
  connectors: [connector('crm', 'CRM', '客户与商机'), connector('ads', '投放平台', '广告账户'), connector('wechat', '企业微信', '私域触达')],
  pages: [
    page('board', '活动看板', 'kanban', '看板', '活动 · 按阶段'),
    page('channels', '渠道效果', 'table', '表格', '投放平台 · 线索成本'),
    page('budget', '预算', 'dashboard', '仪表盘', '预算消耗 · ROI'),
    page('assets', '素材', 'document', '单据', '文案 · 图片 · 落地页'),
  ],
  stages: [
    { id: 'goal', name: '目标', order: 1, board: 'pipeline', agent: { actions: ['拆目标与人群', '查历史活动'], doneWhen: '目标可量化' }, exitTo: 'plan', pages: ['board'] },
    { id: 'plan', name: '策划', order: 2, board: 'pipeline', agent: { actions: ['出主题与节奏', '算预算'], doneWhen: '方案成型' }, human: { gate: 'budget', actions: ['确认预算'] }, exitTo: 'assets', pages: ['budget'] },
    { id: 'assets', name: '物料', order: 3, board: 'pipeline', agent: { actions: ['起草文案变体', '生成落地页结构'], doneWhen: '素材齐' }, human: { gate: 'brand', actions: ['确认口径'] }, exitTo: 'launch', pages: ['assets'] },
    { id: 'launch', name: '投放', order: 4, board: 'pipeline', agent: { actions: ['配置渠道', '监控消耗'], doneWhen: '投放中' }, human: { gate: 'publish', actions: ['确认发布'] }, exitTo: 'capture', pages: ['channels'] },
    { id: 'capture', name: '线索回收', order: 5, board: 'pipeline', agent: { actions: ['去重', '分配给销售'], doneWhen: '线索已分配' }, counterparty: { chainId: 'campaign-parties', nodeId: 'sales', need: 'contacted' }, exitTo: 'review', pages: ['board'] },
    { id: 'review', name: '复盘', order: 6, board: 'pipeline', agent: { actions: ['算 ROI', '沉淀有效话术'], doneWhen: '复盘完成' }, pages: ['channels', 'budget'] },
  ],
  chains: [{
    id: 'campaign-parties',
    name: '活动相关方',
    nodes: [
      { id: 'design', kind: 'role', actor: '设计', role: '出视觉', influence: 'user', nextAction: '把需求给设计排期' },
      { id: 'channel', kind: 'role', actor: '渠道', role: '确认资源位', influence: 'blocker', nextAction: '和渠道确认排期与价格' },
      { id: 'sales', kind: 'role', actor: '销售', role: '接收线索', influence: 'decision', nextAction: '把线索分配给对应销售' },
    ],
  }],
});

const procurement = makeBlueprint({
  id: 'bp-procurement',
  name: '采购寻源',
  position: '采购寻源',
  description: '需求进来先找供应商比价，定标和超预算要我确认，下单后跟到货验收。',
  members: 9,
  itemTypes: [{
    id: 'request',
    name: '采购需求',
    fields: [
      field('item', '物料'),
      field('quantity', '数量', 'number'),
      field('budget', '预算', 'currency'),
      field('supplier', '供应商'),
      field('quote', '报价', 'currency'),
      field('eta', '到货日', 'date'),
    ],
    sources: ['erp', 'mail', 'supplier'],
    dedupeKeys: ['requestId'],
    entryStageId: 'demand',
  }],
  rules: [
    rule('award', '定标', { kind: 'stage', stageId: 'negotiate' }, '定标决定长期成本，必须采购负责人确认', '确认这家供应商中标？', 'decide'),
    rule('over-budget', '超预算', { kind: 'amount_gte', field: 'quote', value: 100000 }, '超预算需要预算 owner 同意', '确认超预算采购？'),
    rule('single-source', '单一来源', { kind: 'stage', stageId: 'source' }, '单一来源需要说明理由并留痕', '确认单一来源采购？', 'decide'),
  ],
  skills: [skill('supplier-search', '供应商检索'), skill('quote-compare', '报价比对'), skill('po-draft', '采购单草稿', 'generated')],
  connectors: [connector('erp', '用友 U8', '采购与库存'), connector('mail', '企业邮箱', '询价往来'), connector('supplier', '供应商平台', '报价与资质')],
  pages: [
    page('board', '寻源看板', 'kanban', '看板', '采购需求 · 按阶段'),
    page('compare', '比价表', 'table', '表格', '供应商报价 · 交期 · 资质'),
    page('delivery', '到货计划', 'gantt', '甘特图', '采购单 · 到货日'),
    page('suppliers', '供应商', 'dashboard', '仪表盘', '准时率 · 质量 · 集中度'),
  ],
  stages: [
    { id: 'demand', name: '需求', order: 1, board: 'pipeline', agent: { actions: ['读需求与预算', '查历史采购'], doneWhen: '需求清楚' }, exitTo: 'source', pages: ['board'] },
    { id: 'source', name: '寻源', order: 2, board: 'pipeline', agent: { actions: ['检索供应商', '发询价'], doneWhen: '有候选' }, human: { gate: 'single-source', actions: ['确认单一来源'] }, exitTo: 'compare', pages: ['compare'] },
    { id: 'compare', name: '比价', order: 3, board: 'pipeline', agent: { actions: ['比价格/交期/资质', '标风险'], doneWhen: '比价完成' }, exitTo: 'negotiate', pages: ['compare'] },
    { id: 'negotiate', name: '谈判', order: 4, board: 'pipeline', agent: { actions: ['准备谈判点', '记录让步'], doneWhen: '条款谈定' }, human: { gate: 'award', actions: ['定标'] }, exitTo: 'order', pages: ['compare'] },
    { id: 'order', name: '下单', order: 5, board: 'pipeline', agent: { actions: ['起草采购单', '走审批'], doneWhen: '订单已下' }, human: { gate: 'over-budget', actions: ['确认预算'] }, exitTo: 'receive', pages: ['delivery'] },
    { id: 'receive', name: '到货验收', order: 6, board: 'pipeline', agent: { actions: ['跟物流', '核对数量与质检'], doneWhen: '验收完成' }, counterparty: { chainId: 'procurement-parties', nodeId: 'supplier', need: 'approved' }, pages: ['delivery'] },
  ],
  chains: [{
    id: 'procurement-parties',
    name: '采购相关方',
    nodes: [
      { id: 'supplier', kind: 'role', actor: '供应商', role: '报价与发货', influence: 'blocker', nextAction: '催供应商确认交期' },
      { id: 'requester', kind: 'role', actor: '需求方', role: '确认规格', influence: 'user', nextAction: '让需求方确认规格' },
      { id: 'finance', kind: 'role', actor: '财务', role: '预算与付款', influence: 'budget', nextAction: '找财务确认预算科目' },
    ],
  }],
});

const rdDemand = makeBlueprint({
  id: 'bp-rd-demand',
  name: '研发需求',
  position: '产品经理',
  description: '需求从各处进来，先评估价值和影响面，方案评审后再承诺排期，验收时我确认。',
  members: 9,
  itemTypes: [{
    id: 'demand',
    name: '需求',
    fields: [
      field('title', '需求'),
      field('source', '来源', 'enum'),
      field('impact', '影响面', 'text', 'agent'),
      field('value', '价值分', 'number', 'agent'),
      field('cost', '预估人天', 'number', 'agent'),
      field('acceptance', '验收标准'),
    ],
    sources: ['feedback', 'jira', 'analytics'],
    dedupeKeys: ['feedbackId'],
    entryStageId: 'intake',
  }],
  rules: [
    rule('cut', '砍需求/合并', { kind: 'stage', stageId: 'value' }, '需求取舍影响业务承诺，必须产品负责人确认', '确认合并或砍掉这条需求？', 'decide'),
    rule('scope-change', '范围变更', { kind: 'stage', stageId: 'design' }, '变更会牵动排期与实现，需要重新确认', '确认这次范围变更？', 'decide'),
    rule('schedule-commit', '承诺排期', { kind: 'stage', stageId: 'schedule' }, '对外承诺排期需要研发负责人同意', '确认这个排期？'),
  ],
  skills: [skill('demand-dedupe', '需求去重与合并'), skill('value-score', '价值与成本评估', 'generated'), skill('acceptance-draft', '验收标准草稿')],
  connectors: [connector('feedback', '用户反馈', '表单与客服记录'), connector('jira', '研发平台', '需求与缺陷'), connector('analytics', '行为数据', '埋点与漏斗'), connector('docs', '知识库', '历史方案')],
  pages: [
    page('pool', '需求池', 'kanban', '看板', '反馈 · 研发平台 · 按价值与阶段'),
    page('schedule', '排期', 'gantt', '甘特图', '研发平台 · 迭代排期'),
    page('value', '价值矩阵', 'matrix', '矩阵', '价值 × 成本'),
    page('accept', '验收单', 'document', '单据', '验收标准与结果'),
  ],
  stages: [
    { id: 'intake', name: '需求收集', order: 1, board: 'pipeline', agent: { actions: ['汇总反馈', '去重合并', '补背景'], doneWhen: '需求可读' }, exitTo: 'value', pages: ['pool'] },
    { id: 'value', name: '价值评估', order: 2, board: 'pipeline', agent: { actions: ['估影响面与价值', '查历史方案'], doneWhen: '有评分' }, human: { gate: 'cut', actions: ['决定取舍'] }, exitTo: 'design', pages: ['value'] },
    { id: 'design', name: '方案设计', order: 3, board: 'pipeline', agent: { actions: ['起草方案', '列风险与依赖'], doneWhen: '方案可评审' }, human: { gate: 'scope-change', actions: ['确认范围'] }, exitTo: 'review', pages: ['pool'] },
    { id: 'review', name: '评审', order: 4, board: 'pipeline', agent: { actions: ['组织评审', '记录结论'], doneWhen: '评审通过' }, counterparty: { chainId: 'rd-parties', nodeId: 'design', need: 'approved' }, exitTo: 'schedule', pages: ['pool'] },
    { id: 'schedule', name: '排期', order: 5, board: 'pipeline', agent: { actions: ['估算人天', '找空档'], doneWhen: '排期草案' }, human: { gate: 'schedule-commit', actions: ['确认排期'] }, exitTo: 'accept', pages: ['schedule'] },
    { id: 'accept', name: '验收', order: 6, board: 'pipeline', agent: { actions: ['对照验收标准', '收集反馈'], doneWhen: '验收完成' }, pages: ['accept'] },
  ],
  chains: [{
    id: 'rd-parties',
    name: '需求相关方',
    nodes: [
      { id: 'business', kind: 'role', actor: '业务方', role: '确认价值', influence: 'user', nextAction: '找业务方确认价值与优先级' },
      { id: 'design', kind: 'role', actor: '设计', role: '出交互稿', influence: 'blocker', nextAction: '等设计出交互稿' },
      { id: 'rd', kind: 'role', actor: '研发', role: '认领实现', influence: 'decision', nextAction: '和研发确认实现方案' },
    ],
  }],
});

const oncall = makeBlueprint({
  id: 'bp-oncall',
  name: '故障值班',
  position: 'SRE 值班',
  description: '告警进来先聚合分诊，能止血的直接给方案；生产变更、回滚和对外通告必须我确认。',
  members: 8,
  itemTypes: [{
    id: 'incident',
    name: '故障',
    fields: [
      field('service', '服务'),
      field('severity', '等级', 'enum'),
      field('symptom', '现象'),
      field('change', '近期变更', 'text', 'connector'),
      field('mitigation', '止血方案'),
      field('rootCause', '根因'),
    ],
    sources: ['monitoring', 'deploy', 'logs'],
    dedupeKeys: ['alertId'],
    entryStageId: 'alert',
  }],
  rules: [
    rule('prod-change', '生产变更', { kind: 'stage', stageId: 'mitigate' }, '生产变更风险高，必须值班负责人确认', '确认执行这次生产变更？'),
    rule('rollback', '回滚', { kind: 'stage', stageId: 'mitigate' }, '回滚会影响在线流量，需要人判断', '确认回滚到上一版本？', 'decide'),
    rule('customer-notice', '对外通告', { kind: 'stage', stageId: 'review' }, '对客户公告代表公司，必须人审', '确认发送这版故障通告？'),
  ],
  skills: [skill('alert-correlate', '告警聚合'), skill('change-diff', '变更比对'), skill('mitigation-plan', '止血方案', 'generated')],
  connectors: [connector('monitoring', '监控', '指标与告警'), connector('deploy', '发布系统', '变更记录'), connector('logs', '日志平台', '检索'), connector('statuspage', '状态页', '对外通告')],
  pages: [
    page('alerts', '告警看板', 'dashboard', '仪表盘', '监控 · 按服务与等级'),
    page('timeline', '故障时间线', 'list', '列表', '告警 · 变更 · 处理动作'),
    page('changes', '变更记录', 'table', '表格', '发布系统 · 近 24 小时'),
    page('postmortem', '复盘', 'document', '单据', '时间线 · 根因 · 改进项'),
  ],
  stages: [
    { id: 'alert', name: '告警', order: 1, board: 'pipeline', agent: { actions: ['聚合告警', '判断影响面'], doneWhen: '告警归并' }, exitTo: 'triage', pages: ['alerts'] },
    { id: 'triage', name: '分诊', order: 2, board: 'pipeline', agent: { actions: ['查近期变更', '定位服务'], doneWhen: '初步定位' }, exitTo: 'mitigate', pages: ['timeline', 'changes'] },
    { id: 'mitigate', name: '止血', order: 3, board: 'pipeline', agent: { actions: ['给止血方案', '准备回滚'], doneWhen: '方案可用' }, human: { gate: 'prod-change', actions: ['确认变更'] }, exitTo: 'rootcause', pages: ['timeline'] },
    { id: 'rootcause', name: '根因', order: 4, board: 'pipeline', agent: { actions: ['查日志', '比对变更', '写根因'], doneWhen: '根因清楚' }, counterparty: { chainId: 'incident-parties', nodeId: 'dependency', need: 'approved' }, exitTo: 'review', pages: ['timeline'] },
    { id: 'review', name: '复盘', order: 5, board: 'pipeline', agent: { actions: ['整理时间线', '列改进项', '起草通告'], doneWhen: '复盘完成' }, human: { gate: 'customer-notice', actions: ['确认通告'] }, pages: ['postmortem'] },
  ],
  chains: [{
    id: 'incident-parties',
    name: '故障相关方',
    nodes: [
      { id: 'dependency', kind: 'role', actor: '依赖服务', role: '确认恢复', influence: 'blocker', nextAction: '找依赖服务确认是否恢复' },
      { id: 'cloud', kind: 'role', actor: '云厂商', role: '基础设施', influence: 'blocker', nextAction: '提交云厂商工单' },
      { id: 'business', kind: 'role', actor: '业务方', role: '确认影响', influence: 'decision', nextAction: '和业务确认影响范围' },
    ],
  }],
});

const release = makeBlueprint({
  id: 'bp-release',
  name: '发布管理',
  position: '发布经理',
  description: '版本提测后跑回归、出发布单，灰度和全量由我审批；出问题先回滚。',
  members: 7,
  itemTypes: [{
    id: 'release',
    name: '发布',
    fields: [
      field('version', '版本'),
      field('services', '涉及服务'),
      field('changes', '变更清单', 'text', 'connector'),
      field('risk', '风险等级', 'enum', 'agent'),
      field('window', '发布窗口', 'date'),
      field('rollbackPlan', '回滚方案'),
    ],
    sources: ['jira', 'deploy', 'monitoring'],
    dedupeKeys: ['version'],
    entryStageId: 'submit',
  }],
  rules: [
    rule('approve', '发布审批', { kind: 'stage', stageId: 'approve' }, '发布影响线上用户，必须发布经理确认', '确认发布这个版本？'),
    rule('rollback', '回滚', { kind: 'stage', stageId: 'canary' }, '回滚会中断灰度，需要人判断', '确认回滚？', 'decide'),
    rule('skip-case', '跳过失败用例', { kind: 'stage', stageId: 'test' }, '跳过回归用例需要测试负责人同意', '确认跳过这条用例？', 'decide'),
  ],
  skills: [skill('changelog', '变更汇总'), skill('regression', '回归编排'), skill('rollback-plan', '回滚方案', 'generated')],
  connectors: [connector('jira', '研发平台', '需求与缺陷'), connector('deploy', '发布系统', '灰度与全量'), connector('monitoring', '监控', '发布观察')],
  pages: [
    page('board', '发布看板', 'kanban', '看板', '发布系统 · 按阶段'),
    page('cases', '回归用例', 'table', '表格', '测试平台 · 通过率'),
    page('metrics', '灰度指标', 'dashboard', '仪表盘', '错误率 · 延迟 · 业务指标'),
    page('ticket', '发布单', 'document', '单据', '变更 · 风险 · 回滚方案'),
  ],
  stages: [
    { id: 'submit', name: '提测', order: 1, board: 'pipeline', agent: { actions: ['汇总变更', '生成发布单'], doneWhen: '发布单可读' }, exitTo: 'test', pages: ['ticket'] },
    { id: 'test', name: '回归', order: 2, board: 'pipeline', agent: { actions: ['跑回归', '归类失败'], doneWhen: '回归完成' }, human: { gate: 'skip-case', actions: ['决定跳过'] }, exitTo: 'approve', pages: ['cases'] },
    { id: 'approve', name: '发布审批', order: 3, board: 'pipeline', agent: { actions: ['核对风险与窗口', '准备发布'], doneWhen: '待审批' }, human: { gate: 'approve', actions: ['批准发布'] }, exitTo: 'canary', pages: ['ticket'] },
    { id: 'canary', name: '灰度', order: 4, board: 'pipeline', agent: { actions: ['放量', '盯指标', '准备回滚'], doneWhen: '灰度稳定' }, human: { gate: 'rollback', actions: ['决定回滚'] }, exitTo: 'full', pages: ['metrics'] },
    { id: 'full', name: '全量', order: 5, board: 'pipeline', agent: { actions: ['全量发布', '观察指标'], doneWhen: '全量完成' }, exitTo: 'close', pages: ['metrics'] },
    { id: 'close', name: '收尾', order: 6, board: 'pipeline', agent: { actions: ['归档发布单', '同步结果'], doneWhen: '收尾完成' }, pages: ['board'] },
  ],
  chains: [{
    id: 'release-parties',
    name: '发布相关方',
    nodes: [
      { id: 'qa', kind: 'role', actor: '测试', role: '确认回归', influence: 'blocker', nextAction: '等测试确认回归结果' },
      { id: 'dev', kind: 'role', actor: '研发', role: '值守发布', influence: 'user', nextAction: '让研发值守发布窗口' },
      { id: 'business', kind: 'role', actor: '业务方', role: '确认验收', influence: 'decision', nextAction: '等业务验收核心路径' },
    ],
  }],
});

const itsm = makeBlueprint({
  id: 'bp-it-helpdesk',
  name: 'IT 服务台',
  position: 'IT 服务台',
  description: '内部报障先自助解决，权限、设备和高风险操作要 IT 或安全确认。',
  members: 8,
  itemTypes: [{
    id: 'request',
    name: 'IT 请求',
    fields: [
      field('employee', '申请人'),
      field('category', '类型', 'enum'),
      field('asset', '设备/账号'),
      field('diagnosis', '诊断'),
      field('resolution', '处理结果'),
    ],
    sources: ['itsm', 'directory', 'asset'],
    dedupeKeys: ['ticketId'],
    entryStageId: 'report',
  }],
  rules: [
    rule('permission', '权限变更', { kind: 'stage', stageId: 'fix' }, '权限变更扩大访问范围，必须管理员确认', '确认授予这个权限？'),
    rule('hardware', '设备更换', { kind: 'stage', stageId: 'dispatch' }, '设备更换涉及资产，需要 IT 负责人确认', '确认更换设备？'),
    rule('security', '高风险操作', { kind: 'stage', stageId: 'fix' }, '安全策略调整需要安全同学复核', '确认执行这次安全变更？', 'decide'),
  ],
  skills: [skill('it-triage', 'IT 请求分诊'), skill('kb-it', '自助知识库'), skill('asset-update', '资产更新')],
  connectors: [connector('itsm', 'ITSM', '工单'), connector('directory', '企业通讯录', '账号与组织'), connector('asset', '资产系统', '设备台账'), connector('chat', '企业微信', '员工沟通')],
  pages: [
    page('queue', 'IT 队列', 'list', '列表', 'ITSM · 按 SLA 与类型'),
    page('assets', '资产', 'table', '表格', '资产系统 · 领用与更换'),
    page('kb', '知识库', 'document', '单据', '自助步骤 · 常见问题'),
    page('sla', 'SLA 看板', 'dashboard', '仪表盘', '响应 · 解决 · 满意度'),
  ],
  stages: [
    { id: 'report', name: '报障', order: 1, board: 'pipeline', agent: { actions: ['识别类型', '补账号/设备信息'], doneWhen: '请求可读' }, exitTo: 'self', pages: ['queue'] },
    { id: 'self', name: '自助解决', order: 2, board: 'pipeline', agent: { actions: ['查知识库', '给步骤', '远程检测'], doneWhen: '可自助或需派单' }, exitTo: 'dispatch', pages: ['kb'] },
    { id: 'dispatch', name: '派单', order: 3, board: 'pipeline', agent: { actions: ['判断归属', '约时间'], doneWhen: '已派单' }, human: { gate: 'hardware', actions: ['确认换机'] }, exitTo: 'fix', pages: ['queue'] },
    { id: 'fix', name: '处理', order: 4, board: 'pipeline', agent: { actions: ['远程处理', '更新资产', '记录'], doneWhen: '处理完成' }, human: { gate: 'permission', actions: ['确认权限'] }, exitTo: 'accept', pages: ['assets'] },
    { id: 'accept', name: '验收', order: 5, board: 'pipeline', agent: { actions: ['请员工确认', '回访'], doneWhen: '员工确认' }, counterparty: { chainId: 'it-parties', nodeId: 'employee', need: 'approved' }, pages: ['queue'] },
  ],
  chains: [{
    id: 'it-parties',
    name: '处理相关方',
    nodes: [
      { id: 'employee', kind: 'person', actor: '员工', role: '确认恢复', influence: 'user', nextAction: '等员工确认已恢复' },
      { id: 'vendor', kind: 'role', actor: '设备供应商', role: '保修/换机', influence: 'blocker', nextAction: '联系供应商走保修' },
      { id: 'security', kind: 'role', actor: '安全', role: '策略审批', influence: 'decision', nextAction: '提交安全复核' },
    ],
  }],
});

export const WORKBENCH_CATALOG: WorkbenchSeed[] = [
  { blueprint: SALES_BLUEPRINT, members: 12, autonomy: 71, summary: '线索、报价、合同与老客户' },
  { blueprint: finance, members: 5, autonomy: 77, summary: '银行流水与应收台账的差异核对' },
  { blueprint: support, members: 38, autonomy: 83, summary: '工单分诊、自动解决与 SLA 升级' },
  { blueprint: production, members: 6, autonomy: 54, summary: '物料齐套、产能排程与插单决策' },
  { blueprint: legal, members: 3, autonomy: 46, summary: '条款抽取、模板比对与用印' },
  { blueprint: recruiting, members: 6, autonomy: 59, summary: '简历匹配、面试安排与 offer' },
  { blueprint: marketing, members: 6, autonomy: 55, summary: '人群圈选、投放与线索回收' },
  { blueprint: procurement, members: 9, autonomy: 58, summary: '寻源、比价、定标与到货验收' },
  { blueprint: rdDemand, members: 9, autonomy: 48, summary: '需求价值评估、方案评审与排期' },
  { blueprint: oncall, members: 8, autonomy: 62, summary: '告警分诊、止血、根因与复盘' },
  { blueprint: release, members: 7, autonomy: 64, summary: '回归、发布审批、灰度与回滚' },
  { blueprint: itsm, members: 8, autonomy: 74, summary: '内部报障、自助、派单与资产' },
];
