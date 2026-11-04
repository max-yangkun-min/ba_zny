import type { Blueprint, PageDef, WorkItem } from './types';
import { SALES_BLUEPRINT } from '../shared/blueprint';

export const BLUEPRINT: Blueprint = SALES_BLUEPRINT;
export const PAGES: PageDef[] = SALES_BLUEPRINT.capability.pages;

export const MASTERS: PageDef[] = [
  { id: 'm-kanban', title: '看板', kind: 'kanban', tag: '按阶段分组' },
  { id: 'm-table', title: '表格', kind: 'table', tag: '多列筛选排序' },
  { id: 'm-calendar', title: '日程', kind: 'calendar', tag: '周视图' },
  { id: 'm-dashboard', title: '仪表盘', kind: 'dashboard', tag: '指标与漏斗' },
  { id: 'm-document', title: '单据', kind: 'document', tag: '报价 / 合同' },
  { id: 'm-list', title: '列表', kind: 'list', tag: '工单队列' },
  { id: 'm-gantt', title: '甘特图', kind: 'gantt', tag: '排产' },
  { id: 'm-matrix', title: '矩阵', kind: 'matrix', tag: '匹配度' },
];

const CUSTOMER_CHAIN = (nodes: Record<string, 'unknown' | 'identified' | 'contacted' | 'engaged' | 'approved' | 'blocked'>, nextNodeId?: string) => [
  { chainId: 'customer', nodes, nextNodeId },
];

export const INITIAL_ITEMS: WorkItem[] = [
  {
    id: 'bc',
    title: '杭州北辰 · 仓储机器人',
    source: '官网留言 · 赵经理',
    stageId: 'new',
    pending: { agent: '正在查工商信息和历史沟通' },
    facts: [
      { label: 'CRM', text: '新客户，没有历史商机' },
      { label: '官网', text: '问到仓储自动化，留言未提预算' },
    ],
    evidence: [
      { claim: '来自官网产品页，留言人填的是采购负责人', sources: ['留言原文'] },
      { claim: '没有历史商机，也没有往来邮件', sources: ['CRM', '企业邮箱'] },
    ],
    chains: CUSTOMER_CHAIN({ liu: 'unknown', purchase: 'unknown', zhou: 'unknown', sign: 'unknown' }),
    timeline: [
      { time: '08:51', text: '从官网留言识别为新线索' },
      { time: '08:52', text: '查 CRM：没有历史往来' },
      { time: '08:52', text: '正在补公司信息与联系人' },
    ],
  },
  {
    id: 'qm',
    title: '苏州启明 · 产线视觉检测',
    source: '共享线索表',
    stageId: 'new',
    probability: 18,
    next: '预算明显不足，建议转入培育名单',
    pending: { humanRuleId: 'abandon' },
    chains: CUSTOMER_CHAIN({ liu: 'identified', purchase: 'unknown', zhou: 'unknown', sign: 'unknown' }),
    evidence: [
      { claim: '注册资本 800 万，去年营收下滑 12%', sources: ['工商信息'] },
      { claim: '留言预算 15 万，低于 HX-3 起售价', sources: ['留言原文'] },
    ],
    timeline: [
      { time: '09:12', text: '从共享线索表进入' },
      { time: '09:13', text: '评估预算与规模，建议培育' },
    ],
  },
  {
    id: 'nb',
    title: '宁波港湾 · 堆场巡检方案',
    source: '刘经理 · 企业微信',
    stageId: 'following',
    probability: 55,
    next: '对方问交付周期，助手已查排产：6 周',
    pending: { humanRuleId: 'first-reply' },
    draft: {
      text: '刘经理您好，交付周期我确认过了：[[标准配置 6 周]]，包含现场安装调试。您这次问的 2 台巡检机器人，如果本周确认，可以在 [[12 月中旬]] 进场。要不我们 {{周四下午}} 先过一遍方案？',
      day: '周四下午',
    },
    chains: CUSTOMER_CHAIN({ liu: 'contacted', purchase: 'unknown', zhou: 'unknown', sign: 'unknown' }, 'purchase'),
    evidence: [
      { claim: '排产显示标准配置 6 周，12 月中旬有空档', sources: ['自研 MES'] },
      { claim: '客户上季度问过验收标准，偏保守', sources: ['企业微信'] },
    ],
    timeline: [
      { time: '昨天 16:20', text: '对方问交付周期' },
      { time: '昨天 16:21', text: '助手查排产，起草回复' },
    ],
  },
  {
    id: 'yy',
    title: '远洋物流 · 车队调度 50 席',
    source: '王总 · 企业邮箱',
    stageId: 'following',
    probability: 41,
    next: '已发技术交流邀约，等王总回复时间',
    pending: { waitingReply: true },
    chains: CUSTOMER_CHAIN({ liu: 'contacted', purchase: 'unknown', zhou: 'unknown', sign: 'unknown' }, 'purchase'),
    timeline: [{ time: '周一 10:05', text: '发出技术交流邀约，等对方确认时间' }],
  },
  {
    id: 'hr',
    title: '华锐电子 · 二期扩容',
    source: '采购部 · 企业邮箱',
    stageId: 'following',
    probability: 63,
    next: '新联系人已写回 CRM，周五前准备二期方案',
    pending: { agent: '正在准备二期方案' },
    chains: CUSTOMER_CHAIN({ liu: 'contacted', purchase: 'contacted', zhou: 'identified', sign: 'unknown' }, 'zhou'),
    timeline: [{ time: '09:30', text: '识别到新联系人，已写回 CRM' }],
  },
  {
    id: 'hx',
    title: '恒信精密 · 检测设备 6 台',
    source: '张工 · 企业微信',
    stageId: 'quoted',
    probability: 72,
    amount: '46.8 万',
    next: '报价已起草 46.8 万，等你确认后发出',
    pending: { humanRuleId: 'quote-30w' },
    chains: CUSTOMER_CHAIN({ liu: 'contacted', purchase: 'contacted', zhou: 'contacted', sign: 'unknown' }, 'sign'),
    evidence: [
      { claim: '集团内 4 台 HX-3 稳定运行，属老客户', sources: ['CRM'] },
      { claim: '毛利率 31%，高于公司底线 25%', sources: ['价格表', '报价规则'] },
      { claim: '交期 6 周，已查排产', sources: ['自研 MES'] },
    ],
    timeline: [
      { time: '昨天 17:40', text: '助手按 CRM 商机与价格表生成报价单' },
      { time: '昨天 17:41', text: '毛利与交期校验通过，等待本人确认' },
    ],
  },
  {
    id: 'zt',
    title: '中通冷链 · 温控监测',
    source: '李总 · 企业邮箱',
    stageId: 'negotiating',
    probability: 80,
    amount: '38.0 万',
    next: '合同条款法务已过，等对方盖章',
    chains: CUSTOMER_CHAIN({ liu: 'contacted', purchase: 'contacted', zhou: 'contacted', sign: 'unknown' }, 'sign'),
    timeline: [{ time: '昨天 11:20', text: '法务助手比对合同模板，标出 3 处差异' }],
  },
  {
    id: 'wx',
    title: '无锡恒远 · 年底续约',
    source: '老客户 · 企业微信',
    stageId: 'negotiating',
    probability: 68,
    next: '客户想当面聊二期，拜访邀约已发',
    chains: CUSTOMER_CHAIN({ liu: 'contacted', purchase: 'contacted', zhou: 'contacted', sign: 'engaged' }, 'sign'),
    timeline: [{ time: '周一 15:02', text: '拜访邀约已发，等对方确认' }],
  },
];

export const HEALTH_ROWS = [
  { name: '嘉兴明川', note: '误检率偏高 · 售后工单 2 张', tone: 'red', label: '有风险', usage: [82, 80, 81, 78, 74, 70, 66, 61, 58, 55, 52, 50], contract: '维保 2027-03', advice: '已约售后工程师周二上门，HX-5 可把误检率降到 0.3%', baton: 'agent' as const },
  { name: '中通冷链', note: '维保即将到期', tone: 'amber', label: '需关注', usage: [60, 62, 61, 63, 60, 62, 61, 60, 62, 61, 60, 61], contract: '维保 12-15 到期', advice: '续签草稿已起草，等你确认价格', baton: 'you' as const },
  { name: '无锡恒远', note: '合同即将到期', tone: 'amber', label: '需关注', usage: [55, 57, 58, 60, 59, 61, 62, 63, 64, 63, 65, 66], contract: '合同 11-30 到期', advice: '续约方案和报价已备好，约了下周拜访', baton: 'wait' as const },
  { name: '宁波港湾', note: '45 天没有拜访', tone: 'amber', label: '需关注', usage: [40, 42, 41, 43, 44, 45, 44, 46, 45, 47, 46, 48], contract: '2027-06', advice: '回访提纲已备好，建议本周打个电话', baton: 'agent' as const },
  { name: '华锐电子', note: '设备负载连续 3 周超过 90%', tone: 'green', label: '健康', usage: [61, 64, 66, 70, 73, 76, 80, 84, 88, 91, 92, 93], contract: '2027-09', advice: '建议聊二期扩容，方案已备好', baton: 'you' as const },
  { name: '杭州云杉', note: '上季度新购 2 台', tone: 'green', label: '健康', usage: [30, 34, 38, 41, 44, 47, 50, 52, 54, 55, 57, 58], contract: '2027-02', advice: '满意度回访已发出', baton: 'wait' as const },
];

export const CAL_EVENTS = [
  { day: 0, hour: 10, hours: 1.5, title: '华锐电子 · 二期方案沟通', note: '助手约好', kind: 'ag' },
  { day: 1, hour: 15, hours: 1, title: '恒信精密 · 线上会', note: '方案已备好', kind: 'ag' },
  { day: 1, hour: 10, hours: 1, title: '团队周会', note: '', kind: 'pl' },
  { day: 2, hour: 14, hours: 1.5, title: '苏州锐能 · 线上技术交流', note: '刘工已确认 · 助手约好', kind: 'new' },
  { day: 3, hour: 10.5, hours: 2, title: '无锡恒远 · 拜访谈续约', note: '续约方案已备好', kind: 'ag' },
  { day: 2, hour: 9.5, hours: 1, title: '嘉兴明川 · 售后上门', note: '售后工程师同行', kind: 'pl' },
  { day: 4, hour: 9.5, hours: 2.5, title: '建议：拜访常州天择', note: 'HX-5 匹配 92 · 新产线刚投产', kind: 'sg' },
  { day: 4, hour: 15, hours: 1, title: '建议：给宁波港湾打电话', note: '45 天没联系', kind: 'sg' },
];

export const FUNNEL = [
  { label: '线索', value: 148, width: 100 },
  { label: '跟进中', value: 62, width: 42 },
  { label: '已报价', value: 21, width: 14 },
  { label: '谈判中', value: 9, width: 6.1 },
  { label: '赢单', value: 6, width: 4.1 },
];

export const BIG_DEALS = [
  { title: '恒信精密 · 检测设备 6 台', amount: '46.8 万', probability: 72, note: '报价待你确认' },
  { title: '中通冷链 · 温控监测', amount: '38.0 万', probability: 80, note: '等对方盖章' },
  { title: '华锐电子 · 二期扩容', amount: '52.0 万', probability: 63, note: '方案已备好' },
];

export const QUOTE_LINES = [
  { name: 'HX-3 视觉检测主机', count: '4 台', unit: '6.50', total: '26.00' },
  { name: 'HX-5 极片检测模组', count: '2 套', unit: '9.00', total: '18.00' },
  { name: '安装调试与培训', count: '1 项', unit: '3.30', total: '3.30' },
  { name: '首年维保', count: '1 年', unit: '2.00', total: '2.00' },
];

export const RADAR_CUSTOMERS = ['常州天择新能源', '华锐电子', '嘉兴明川', '苏州锐能电池', '湖州储能科技', '恒信精密', '宁波港湾', '无锡恒远'];
export const RADAR_KEYS = ['HX-5 新品', '电池新国标', 'HX-3 增购'];
export const RADAR_MATRIX = [
  [92, 78, 40], [85, 30, 70], [81, 22, 35], [66, 88, 20],
  [48, 84, 25], [60, 35, 55], [25, 10, 45], [30, 15, 62],
];

export const LIST_ROWS = [
  { name: '宁波港湾', title: '巡检机器人离线 2 次', note: 'SLA 剩 35 分', baton: 'you' as const },
  { name: '中通冷链', title: '温控数据导出失败', note: '助手已修复，等确认', baton: 'agent' as const },
  { name: '杭州云杉', title: '发票抬头要改', note: '已改好重开', baton: 'agent' as const },
  { name: '嘉兴明川', title: '误检率偏高', note: '已转售后，周二上门', baton: 'wait' as const },
  { name: '温州瓯江', title: '巡检路线要调整', note: '助手已改好，等确认', baton: 'you' as const },
];

export const GANTT_LINES = [
  { line: '1 号线', blocks: [{ start: 0, span: 3, label: 'HX-3 · 华锐二期 8 台', tone: 'b1' }, { start: 3, span: 3, label: 'HX-3 · 恒信精密 4 台', tone: 'b2' }] },
  { line: '2 号线', blocks: [{ start: 0, span: 2, label: 'HX-5 模组 · 恒信 2 套', tone: 'b2' }, { start: 2, span: 4, label: 'HX-5 首批 20 台', tone: 'b3' }] },
  { line: '6 号线', blocks: [{ start: 0, span: 2, label: '例行检修', tone: 'b4' }, { start: 2, span: 4, label: 'HX-5 首批 20 台（备选）', tone: 'b3 dash' }] },
];

export const BLUEPRINTS = [
  ['华东销售', 12, 'v2', 71, true],
  ['华南销售', 15, 'v1', 66],
  ['客服一线', 38, 'v4', 83],
  ['售后工程师', 22, 'v2', 61],
  ['采购', 9, 'v3', 58],
  ['生产计划', 6, 'v2', 54],
  ['仓储物流', 14, 'v1', 69],
  ['质量检验', 11, 'v2', 63],
  ['财务对账', 5, 'v3', 77],
  ['应收管理', 4, 'v1', 72],
  ['法务合同', 3, 'v2', 46],
  ['招聘专员', 6, 'v1', 59],
  ['HRBP', 8, 'v1', 52],
  ['研发经理', 7, 'v2', 57],
  ['测试工程师', 16, 'v1', 64],
  ['产品经理', 9, 'v1', 48],
  ['市场活动', 6, 'v2', 55],
  ['品牌内容', 4, 'v1', 62],
  ['行政', 5, 'v1', 74],
  ['IT 服务台', 8, 'v3', 81],
] as const;

export const SKILLS = [
  ['机会雷达：新品、新规与客户匹配', '沉淀自 林晓（华东销售）', '23 个岗位在用', 'v3', true],
  ['报价单生成与底线检查', '沉淀自 华东销售蓝图', '17 个岗位在用', 'v4'],
  ['银行流水与应收对账', '沉淀自 陈静（财务对账）', '6 个岗位在用', 'v5'],
  ['老系统网页适配器：官网留言后台', 'IT 王磊审核', '9 个岗位在用', 'v2'],
  ['合同条款与模板比对', '沉淀自 法务合同蓝图', '12 个岗位在用', 'v3'],
  ['售后工单分诊', '沉淀自 吴悦（客服一线）', '8 个岗位在用', 'v2'],
] as const;

export const CONNECTIONS = [
  ['CRM', 'Salesforce · 读写商机', '本周 1,284 件'],
  ['企业邮箱', 'Exchange · 收发与归档', '本周 3,920 封'],
  ['企业微信', '客户联系接口', '本周 2,106 条'],
  ['用友 U8', '开放接口 · 应收应付', '本周 642 笔'],
  ['银行流水', '前置机文件', '本周 2,341 笔'],
  ['自研 MES', '数据库只读', '本周 318 单'],
  ['设备运行数据', '消息订阅', '本周 12,880 条'],
  ['泛微 OA', '网页适配器', '本周 455 份'],
  ['共享盘', '产品手册与合同', '本周 340 份'],
  ['2016 官网留言后台', '网页适配器', '本周 96 条'],
];

export const AUDIT_ROWS = [
  ['09:41', 'AI · 林晓的助手', '向恒信精密发出报价单', '蓝图规则 7 · 报价 ≥30 万', '林晓 本人'],
  ['09:43', 'AI · 林晓的助手', '在 CRM 更新商机阶段', '委托权限 · 读写商机', '—'],
  ['10:05', 'AI · 应收助手', '核销远帆物流 ¥1,200 差异', '技能：手续费差异归类', '规则自动'],
  ['10:12', '人 · 王磊', '批准官网留言适配器 v2', '—', '—'],
  ['10:30', 'AI · 合同审查助手', '标出违约金条款差异', '技能：条款比对', '王律师'],
];

export const PPL = [
  ['林晓', '#B5651D'], ['王浩', '#2E5C8A'], ['李雪', '#8A4FA8'], ['赵峰', '#2F7D6D'],
  ['孙倩', '#A0522D'], ['刘洋', '#4A6FA5'], ['何静', '#7A5C2E'], ['郭磊', '#55606B'],
  ['马骁', '#3C7A4A'], ['宋雨', '#9B4D6B'], ['唐悦', '#5B6B7A'], ['韩冬', '#6B4C9A'],
] as const;
