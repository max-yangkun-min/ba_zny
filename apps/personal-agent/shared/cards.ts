import { z } from 'zod';
import { parseCardTemplate } from './card-template.js';

/**
 * Cards are a small, fixed set of shells rendered inside the chat stream.
 * Only their fields and ordering vary, so a declaration carries the whole
 * design: the server can validate a publication before it is stored, and the
 * same declaration projects to text for Feishu and quote replies.
 */
export const CARD_LAYOUTS = ['decision', 'steps', 'table', 'metrics', 'timeline', 'brief', 'collect', 'blocks'] as const;
export type CardLayout = (typeof CARD_LAYOUTS)[number];

export const BLOCK_TONES = ['default', 'muted', 'info', 'success', 'warning', 'danger'] as const;
export type BlockTone = (typeof BLOCK_TONES)[number];

export const BLOCK_GAPS = ['sm', 'md', 'lg'] as const;
export type BlockGap = (typeof BLOCK_GAPS)[number];

export const BLOCK_ALIGNS = ['start', 'center', 'end', 'between'] as const;
export type BlockAlign = (typeof BLOCK_ALIGNS)[number];

export const CARD_FIELD_TYPES = ['text', 'badge', 'number'] as const;
export type CardFieldType = (typeof CARD_FIELD_TYPES)[number];

export const CARD_BADGES = ['ok', 'warn', 'bad', 'accent', 'neutral'] as const;
export type CardBadge = (typeof CARD_BADGES)[number];

const label = z.string().trim().min(1).max(40);
const shortText = z.string().trim().max(500);

export const cardField = z.object({
  key: z.string().trim().min(1).max(40).regex(/^[a-z][a-z0-9_]*$/, '字段标识只能用小写字母、数字和下划线，且以字母开头'),
  label,
  type: z.enum(CARD_FIELD_TYPES).default('text'),
  required: z.boolean().default(false),
}).strict();
export type CardField = z.infer<typeof cardField>;

export const cardAction = z.object({
  id: z.string().trim().min(1).max(40).regex(/^[a-z][a-z0-9_]*$/, '按钮标识只能用小写字母、数字和下划线，且以字母开头'),
  label: z.string().trim().min(1).max(40),
  /** Clicking sends this text as a user input; it is the whole effect. */
  text: z.string().trim().min(1).max(500),
}).strict();
export type CardAction = z.infer<typeof cardAction>;

const cardItem = z.object({
  title: z.string().trim().min(1).max(200),
  detail: shortText.optional(),
  badge: z.enum(CARD_BADGES).optional(),
}).strict();

/**
 * An attachment the card shows. The model never writes a URL or a workspace
 * path: it names a file the user owns, and the server fills in the metadata so
 * a history card keeps rendering after the file leaves the recent list.
 */
export const cardFile = z.object({
  id: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(200).optional(),
  mime: z.string().trim().min(1).max(120).optional(),
  size: z.number().int().nonnegative().optional(),
}).strict();
export type CardFile = z.infer<typeof cardFile>;

/** Only the item layouts carry attachments; list-like layouts stay text-only. */
const withFile = { file: cardFile.optional() };

/**
 * Field roles are decided by the layout so the renderer stays a fixed set of
 * components instead of interpreting arbitrary arrangements.
 */
const decisionData = z.object({ items: z.array(cardItem.extend(withFile)).min(1).max(12) }).strict();
const stepsData = z.object({
  steps: z.array(z.object({
    name: z.string().trim().min(1).max(100),
    status: z.enum(['pending', 'running', 'done', 'failed']),
    detail: shortText.optional(),
  }).strict()).min(1).max(12),
}).strict();
const tableData = z.object({
  columns: z.array(label).min(1).max(8),
  rows: z.array(z.array(z.string().trim().max(200)).min(1).max(8)).max(40),
}).strict();
const metricsData = z.object({
  items: z.array(z.object({
    name: z.string().trim().min(1).max(60),
    value: z.number().finite(),
    total: z.number().finite().optional(),
    unit: z.string().trim().max(20).optional(),
    segments: z.array(z.object({ label: label, value: z.number().finite(), badge: z.enum(CARD_BADGES).optional() }).strict()).max(6).optional(),
    note: shortText.optional(),
  }).strict()).min(1).max(8),
}).strict();
const timelineData = z.object({
  entries: z.array(z.object({
    time: z.string().trim().max(40).optional(),
    category: z.string().trim().max(40).optional(),
    text: z.string().trim().min(1).max(500),
    badge: z.enum(CARD_BADGES).optional(),
    ...withFile,
  }).strict()).min(1).max(60),
}).strict();
/** Picture plus prose: one paragraph of text, optionally followed by a picture. */
const briefData = z.object({
  text: z.string().trim().min(1).max(2000),
  ...withFile,
}).strict();
/**
 * A short form the user fills in place. Fields are declared by the assistant and
 * submitted once; the answers become one ordinary user message.
 */
const collectData = z.object({
  intro: shortText.optional(),
  fields: z.array(z.object({
    key: z.string().trim().min(1).max(40).regex(/^[a-z][a-z0-9_]*$/, '字段标识只能用小写字母、数字和下划线，且以字母开头'),
    label,
    placeholder: z.string().trim().max(120).optional(),
    required: z.boolean().optional(),
    multiline: z.boolean().optional(),
  }).strict()).min(1).max(8),
}).strict();

const fieldKey = z.string().trim().min(1).max(40).regex(/^[a-z][a-z0-9_]*$/, '字段标识只能用小写字母、数字和下划线，且以字母开头');

const leafBlock = z.discriminatedUnion('type', [
  z.object({ type: z.literal('divider') }).strict(),
  z.object({ type: z.literal('title'), text: z.string().trim().min(1).max(120), level: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional() }).strict(),
  z.object({ type: z.literal('text'), text: z.string().trim().min(1).max(2000), tone: z.enum(BLOCK_TONES).optional(), emphasis: z.enum(['normal', 'strong']).optional() }).strict(),
  z.object({ type: z.literal('badge'), text: z.string().trim().min(1).max(40), tone: z.enum(BLOCK_TONES).optional() }).strict(),
  z.object({ type: z.literal('metric'), label, value: z.union([z.number().finite(), z.string().trim().min(1).max(40)]), unit: z.string().trim().max(20).optional(), note: shortText.optional(), tone: z.enum(BLOCK_TONES).optional() }).strict(),
  z.object({ type: z.literal('kv'), items: z.array(z.object({ label, value: z.string().trim().max(200), tone: z.enum(BLOCK_TONES).optional() }).strict()).min(1).max(12) }).strict(),
  z.object({ type: z.literal('progress'), label: z.string().trim().max(60).optional(), value: z.number().finite().min(0), total: z.number().finite().positive().optional(), tone: z.enum(BLOCK_TONES).optional() }).strict(),
  z.object({ type: z.literal('table'), columns: z.array(label).min(1).max(8), rows: z.array(z.array(z.string().trim().max(200)).min(1).max(8)).max(40) }).strict(),
  z.object({ type: z.literal('input'), key: fieldKey, label, placeholder: z.string().trim().max(120).optional(), required: z.boolean().optional(), defaultValue: z.string().max(500).optional() }).strict(),
  z.object({ type: z.literal('textarea'), key: fieldKey, label, placeholder: z.string().trim().max(120).optional(), required: z.boolean().optional(), defaultValue: z.string().max(1000).optional() }).strict(),
  z.object({ type: z.literal('select'), key: fieldKey, label, options: z.array(z.string().trim().min(1).max(60)).min(1).max(20), required: z.boolean().optional(), defaultValue: z.string().max(60).optional() }).strict(),
  z.object({ type: z.literal('checkbox'), key: fieldKey, label, required: z.boolean().optional(), defaultValue: z.boolean().optional() }).strict(),
  z.object({ type: z.literal('date'), key: fieldKey, label, required: z.boolean().optional(), defaultValue: z.string().max(40).optional() }).strict(),
]);

export type CardBlock =
  | z.infer<typeof leafBlock>
  | { type: 'row'; gap?: BlockGap; align?: BlockAlign; columns?: 1 | 2 | 3; children: CardBlock[] }
  | { type: 'column'; gap?: BlockGap; align?: BlockAlign; children: CardBlock[] }
  | { type: 'box'; title?: string; tone?: BlockTone; gap?: BlockGap; children: CardBlock[] };

export const cardBlockSchema: z.ZodType<CardBlock> = z.lazy(() => z.union([
  leafBlock,
  z.object({ type: z.literal('row'), gap: z.enum(BLOCK_GAPS).optional(), align: z.enum(BLOCK_ALIGNS).optional(), columns: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(), children: z.array(cardBlockSchema).min(1).max(12) }).strict(),
  z.object({ type: z.literal('column'), gap: z.enum(BLOCK_GAPS).optional(), align: z.enum(BLOCK_ALIGNS).optional(), children: z.array(cardBlockSchema).min(1).max(20) }).strict(),
  z.object({ type: z.literal('box'), title: z.string().trim().max(80).optional(), tone: z.enum(BLOCK_TONES).optional(), gap: z.enum(BLOCK_GAPS).optional(), children: z.array(cardBlockSchema).min(1).max(20) }).strict(),
]));

const blocksData = z.object({
  blocks: z.array(cardBlockSchema).min(1).max(30),
  submitLabel: z.string().trim().min(1).max(40).optional(),
}).strict();

export type BlockFormField = { key: string; label: string; required?: boolean; type: 'input' | 'textarea' | 'select' | 'checkbox' | 'date' };

export function extractBlockFormFields(blocks: CardBlock[]): BlockFormField[] {
  const fields: BlockFormField[] = [];
  const walk = (list: CardBlock[]) => {
    for (const block of list) {
      if (block.type === 'row' || block.type === 'column' || block.type === 'box') {
        walk(block.children);
      } else if (block.type === 'input' || block.type === 'textarea' || block.type === 'select' || block.type === 'checkbox' || block.type === 'date') {
        fields.push({ key: block.key, label: block.label, required: block.required, type: block.type });
      }
    }
  };
  walk(blocks);
  return fields;
}

const layoutData = { decision: decisionData, steps: stepsData, table: tableData, metrics: metricsData, timeline: timelineData, brief: briefData, collect: collectData, blocks: blocksData } as const;
export type CardData = z.infer<(typeof layoutData)[CardLayout]>;

export function cardDataSchema(layout: CardLayout) { return layoutData[layout]; }

/**
 * Placeholder data for a card that has no sample yet. The settings page shows
 * the real shell with stand-in content, so an empty card still looks like a card.
 */
export function placeholderCardData(layout: CardLayout): CardData {
  switch (layout) {
    case 'decision': return { items: [{ title: '这里写需要你拍板的事', detail: '补充一句为什么现在要定', badge: 'warn' }] };
    case 'steps': return { steps: [{ name: '第一步', status: 'done' }, { name: '正在做的这一步', status: 'running', detail: '进度说明' }, { name: '还没开始的一步', status: 'pending' }] };
    case 'table': return { columns: ['项目', '状态'], rows: [['第一行', '正常'], ['第二行', '注意']] };
    case 'metrics': return { items: [{ name: '指标名', value: 8, total: 10, unit: '项', segments: [{ label: '已完成', value: 8, badge: 'ok' }, { label: '剩余', value: 2, badge: 'neutral' }] }] };
    case 'timeline': return { entries: [{ time: '09:00', category: '分类', text: '这里写一条记录' }, { time: '10:30', category: '分类', text: '再来一条', badge: 'warn' }] };
    case 'brief': return { text: '这里写一段说明，让它先说明情况，再配一张图。' };
    case 'collect': return { intro: '把下面几项填好提交，助手就会按这些信息继续。', fields: [{ key: 'name', label: '第一项', placeholder: '填写这一项', required: true }, { key: 'note', label: '第二项', multiline: true }] };
    case 'blocks': return {
      blocks: [
        { type: 'row', align: 'between', children: [{ type: 'title', text: '自定义组合卡片', level: 2 }, { type: 'badge', text: '进行中', tone: 'info' }] },
        { type: 'row', columns: 2, gap: 'sm', children: [{ type: 'metric', label: '完成度', value: 90, unit: '%', tone: 'success' }, { type: 'metric', label: '剩余项', value: 2, unit: '项', tone: 'warning' }] },
        { type: 'progress', label: '总体进度', value: 90, total: 100, tone: 'success' },
        { type: 'text', text: '支持用布局容器、基础展示组件和表单自由组合。', tone: 'muted' },
      ],
    };
  }
}

/** Sample data if it still fits the layout, otherwise placeholder instead of a blank card. */
export function previewCardData(definition: Pick<CardDefinition, 'layout' | 'sample'>): CardData {
  if (definition.sample === undefined) return placeholderCardData(definition.layout);
  const parsed = layoutData[definition.layout].safeParse(definition.sample);
  return parsed.success ? parsed.data : placeholderCardData(definition.layout);
}

export const cardDefinition = z.object({
  name: z.string().trim().min(1).max(40),
  description: z.string().trim().min(1).max(200),
  /** When the assistant should reach for this card; goes into the prompt. */
  trigger: z.string().trim().min(1).max(200),
  layout: z.enum(CARD_LAYOUTS),
  fields: z.array(cardField).max(12).default([]),
  actions: z.array(cardAction).max(4).default([]),
  /** Optional pseudo-HTML UI template; can combine base tags and reuse built-in layouts via <layout name="..." />. */
  template: z.string().trim().max(16000).optional(),
  /** Debug data the settings preview renders; never published unless asked. */
  sample: z.unknown().optional(),
}).strict().superRefine((definition, ctx) => {
  if (new Set(definition.fields.map(field => field.key)).size !== definition.fields.length) ctx.addIssue({ code: 'custom', message: '字段标识重复' });
  if (new Set(definition.actions.map(action => action.id)).size !== definition.actions.length) ctx.addIssue({ code: 'custom', message: '按钮标识重复' });
  if (definition.template) {
    try { parseCardTemplate(definition.template); }
    catch (error) { ctx.addIssue({ code: 'custom', message: error instanceof Error ? error.message : '卡片模板语法错误' }); }
  }
  // A table card needs columns; the other layouts carry their structure in data.
  if (definition.layout === 'table' && !definition.fields.length) ctx.addIssue({ code: 'custom', message: '清单卡片至少要配置一列' });
  if (definition.sample !== undefined) {
    const parsed = layoutData[definition.layout].safeParse(definition.sample);
    if (!parsed.success) ctx.addIssue({ code: 'custom', message: `示例数据不符合这个版式：${parsed.error.issues.map(issue => `${issue.path.join('.') || '示例'} ${issue.message}`).join('；')}` });
  }
});
export type CardDefinition = z.infer<typeof cardDefinition>;

/** How a card was answered: a button, or the fields of a collect card. */
export interface CardResponse {
  actionId: string;
  label: string;
  messageId: string;
  answersAt: string;
  /** Values from a collect card, keyed by field key; absent for button cards. */
  values?: Record<string, string>;
}

export interface MessageCard {
  typeId: string | null;
  name: string;
  layout: CardLayout;
  actions: CardAction[];
  template?: string;
  data: CardData;
  response: CardResponse | null;
}

export interface CardType {
  id: string;
  builtin: string | null;
  revision: number;
  definition: CardDefinition;
  enabled: boolean;
  archived: boolean;
}

/** Market sections group built-in cards by what the user is trying to get done. */
export const CARD_CATEGORIES = ['decide', 'track', 'report', 'check', 'record', 'show', 'ask'] as const;
export type CardCategory = (typeof CARD_CATEGORIES)[number];

export const CARD_CATEGORY_LABELS: Record<CardCategory, string> = {
  decide: '做决定', track: '跟进度', report: '看数字', check: '核清单', record: '看记录', show: '图文说明', ask: '收集信息',
};

/**
 * Built-in cards keep one stable identity so a reset can restore their defaults.
 * `installed` lists the ones a new user gets without visiting the market.
 */
export const BUILTIN_CARDS: { key: string; category: CardCategory; definition: CardDefinition }[] = [
  {
    key: 'decision', category: 'decide',
    definition: {
      name: '决策卡', description: '需要用户拍板时，把几件事和可选做法摆在一起', trigger: '需要用户做决定、确认、选择方案时使用',
      layout: 'decision', fields: [], actions: [],
    },
  },
  {
    key: 'options', category: 'decide',
    definition: {
      name: '方案对比卡', description: '几个方案并排摆开，让用户挑一个', trigger: '有两到几个备选做法、各有取舍、需要用户挑一个时使用',
      layout: 'decision', fields: [], actions: [],
    },
  },
  {
    key: 'approval', category: 'decide',
    definition: {
      name: '审批确认卡', description: '把待批事项、金额和风险点摆清楚，等用户点头', trigger: '报销、用款、盖章、对外承诺等需要用户明确批准的事项使用',
      layout: 'decision', fields: [], actions: [],
    },
  },
  {
    key: 'progress', category: 'track',
    definition: {
      name: '进度卡', description: '多步骤工作在办时，让用户看到做到哪一步', trigger: '一件需要多步的工作正在进行、用户会关心进度时使用',
      layout: 'steps', fields: [], actions: [],
      sample: {
        steps: [
          { name: '需求确认', status: 'done', detail: '已完成方案对齐' },
          { name: '开发与自测', status: 'running', detail: '已完成 90%' },
          { name: '验收上线', status: 'pending' },
        ],
      },
    },
  },
  {
    key: 'milestone', category: 'track',
    definition: {
      name: '里程碑卡', description: '一个项目几个关键节点，哪个到了哪个卡住', trigger: '项目、工程、活动有多阶段节点、需要看整体推进情况时使用',
      layout: 'steps', fields: [], actions: [],
    },
  },
  {
    key: 'inspection', category: 'track',
    definition: {
      name: '巡检进度卡', description: '按顺序列出巡检或检查项和完成情况', trigger: '一轮巡检、安全检查、验收逐项推进、需要看剩余项时使用',
      layout: 'steps', fields: [], actions: [],
    },
  },
  {
    key: 'metrics', category: 'report',
    definition: {
      name: '指标卡', description: '把几项数字和它们的构成放在一起', trigger: '要汇报一组数值及其构成（在岗人数、可用车辆、经费比例）时使用',
      layout: 'metrics', fields: [], actions: [],
    },
  },
  {
    key: 'budget', category: 'report',
    definition: {
      name: '预算对比卡', description: '预算、已用和剩余放在一起看', trigger: '要看预算执行、成本构成、费用占比并与额度对比时使用',
      layout: 'metrics', fields: [], actions: [],
    },
  },
  {
    key: 'headcount', category: 'report',
    definition: {
      name: '人员统计卡', description: '在岗、外借、休假各有多少人', trigger: '要汇报人员组成、出勤、排班到岗情况时使用',
      layout: 'metrics', fields: [], actions: [],
    },
  },
  {
    key: 'table', category: 'check',
    definition: {
      name: '清单卡', description: '把一批条目按列摆开，方便横向对比', trigger: '要给用户看多条同结构的条目（节点、票据、项目）时使用',
      layout: 'table', fields: [{ key: 'column', label: '列', type: 'text', required: true }], actions: [],
    },
  },
  {
    key: 'receipts', category: 'check',
    definition: {
      name: '票据核对卡', description: '一批票据逐条核标准，标出不合规的', trigger: '报销票据、发票、凭证需要逐条核对是否符合标准时使用',
      layout: 'table', fields: [{ key: 'column', label: '列', type: 'text', required: true }], actions: [],
    },
  },
  {
    key: 'todo', category: 'check',
    definition: {
      name: '待办清单卡', description: '把要做到的事列出来，标出谁做、做到哪', trigger: '要交付一组待办事项、分工安排或交接清单时使用',
      layout: 'table', fields: [{ key: 'column', label: '列', type: 'text', required: true }], actions: [],
    },
  },
  {
    key: 'contract', category: 'check',
    definition: {
      name: '条款核对卡', description: '合同条款逐条对照，标出风险点', trigger: '审合同、比条款、查是否与约定一致时使用',
      layout: 'table', fields: [{ key: 'column', label: '列', type: 'text', required: true }], actions: [],
    },
  },
  {
    key: 'log', category: 'record',
    definition: {
      name: '记录卡', description: '按时间列出发生过的事', trigger: '一夜值守、一轮巡检、一次会议结束后要给用户看逐条记录时使用',
      layout: 'timeline', fields: [], actions: [],
    },
  },
  {
    key: 'duty', category: 'record',
    definition: {
      name: '值班日志卡', description: '按时间记下值守期间发生的事和处置', trigger: '值班、夜间值守、监控室需要留痕的交班记录时使用',
      layout: 'timeline', fields: [], actions: [],
    },
  },
  {
    key: 'meeting', category: 'record',
    definition: {
      name: '会议纪要卡', description: '按时间整理会议里定下的事和待办', trigger: '一场会议或讨论结束后要留一份按时间或议题整理的纪要时使用',
      layout: 'timeline', fields: [], actions: [],
    },
  },
  {
    key: 'change', category: 'record',
    definition: {
      name: '变更记录卡', description: '按时间记下改了什么、谁改的', trigger: '需要给用户看一条操作、配置或方案的变更轨迹时使用',
      layout: 'timeline', fields: [], actions: [],
    },
  },
  {
    key: 'brief', category: 'show',
    definition: {
      name: '图文说明卡', description: '一段说明配一张图，把现场情况说清楚',
      // The sample carries no file id: a shipped sample would point at another
      // user's attachment. The settings page uploads one for the preview.
      trigger: '要说明现场、现场照片、位置图、截图一起讲清楚一件事时使用；图片先用附件发出来，再引用它的文件 id',
      layout: 'brief', fields: [], actions: [],
      sample: { text: '营区东侧排水沟在昨夜降雨后积水，最深约 20 厘米，已放置警示牌。' },
    },
  },
  {
    key: 'photo', category: 'show',
    definition: {
      name: '现场照片卡', description: '一张现场照片配上要点说明', trigger: '用户要看的是一处现场、一处破损、一处施工完成情况时使用',
      layout: 'brief', fields: [], actions: [],
    },
  },
  {
    key: 'location', category: 'show',
    definition: {
      name: '位置示意卡', description: '一张位置图配上地点和注意事项', trigger: '要说明某个位置在哪、怎么走、周边有什么时使用',
      layout: 'brief', fields: [], actions: [],
    },
  },
  {
    key: 'collect', category: 'ask',
    definition: {
      name: '收集卡', description: '要一次问清几项信息时，给一个填完就能提交的小表单',
      trigger: '需要用户一次提供两到八项具体信息（姓名电话、车牌与时间、尺寸与数量）时使用；一问一选的事用原生提问',
      layout: 'collect', fields: [], actions: [],
    },
  },
  {
    key: 'signup', category: 'ask',
    definition: {
      name: '报名登记卡', description: '收报名信息：姓名、联系方式、备注', trigger: '组织活动、培训、体检等需要收一批人报名信息时使用',
      layout: 'collect', fields: [], actions: [],
    },
  },
  {
    key: 'expense', category: 'ask',
    definition: {
      name: '报销信息卡', description: '收报销需要的基本信息，收齐再往下办', trigger: '要办报销、付款或发票补开，缺名称、金额、事由等信息时使用',
      layout: 'collect', fields: [], actions: [],
    },
  },
  {
    key: 'followup', category: 'ask',
    definition: {
      name: '信息补全卡', description: '上一次交代的事还缺几项，补上就能继续', trigger: '用户的请求缺关键信息、一两句问不清、适合一次补全时使用',
      layout: 'collect', fields: [], actions: [],
    },
  },
  {
    key: 'project_board', category: 'track',
    definition: {
      name: '项目看板卡', description: '用组合积木同时展示进度条、关键指标与状态摘要', trigger: '汇报项目整体进展，需要把指标、进度条和关键信息组合展示时使用',
      layout: 'blocks', fields: [], actions: [],
      sample: {
        blocks: [
          { type: 'row', align: 'between', children: [{ type: 'title', text: 'Q4 交付总览', level: 2 }, { type: 'badge', text: '推进中', tone: 'info' }] },
          { type: 'row', columns: 3, gap: 'sm', children: [
            { type: 'metric', label: '总体完成', value: 86, unit: '%', tone: 'success' },
            { type: 'metric', label: '进行中', value: 4, unit: '项', tone: 'info' },
            { type: 'metric', label: '风险项', value: 1, unit: '项', tone: 'warning' },
          ] },
          { type: 'progress', label: '里程碑进度', value: 86, total: 100, tone: 'success' },
          { type: 'box', title: '本周重点', tone: 'muted', children: [
            { type: 'kv', items: [{ label: '当前阶段', value: '联调验收' }, { label: '预计完成', value: '本周五 18:00' }] },
          ] },
        ],
      },
    },
  },
  {
    key: 'site_report', category: 'ask',
    definition: {
      name: '现场上报卡', description: '组合进度概览与结构化表单，支持选择、日期与勾选提交', trigger: '需要边看当前状态边填写结构化上报信息时使用',
      layout: 'blocks', fields: [], actions: [],
      sample: {
        blocks: [
          { type: 'row', align: 'between', children: [{ type: 'title', text: '现场巡检上报', level: 2 }, { type: 'badge', text: '待填报', tone: 'warning' }] },
          { type: 'text', text: '请核对现场情况并填写以下信息，提交后助手会自动归档。', tone: 'muted' },
          { type: 'divider' },
          { type: 'input', key: 'site', label: '点位名称', placeholder: '例如：东区配电房', required: true },
          { type: 'row', columns: 2, gap: 'sm', children: [
            { type: 'select', key: 'level', label: '风险等级', options: ['低', '中', '高'], required: true },
            { type: 'date', key: 'check_date', label: '巡检日期', required: true },
          ] },
          { type: 'checkbox', key: 'need_followup', label: '需要安排复查' },
        ],
        submitLabel: '提交上报',
      },
    },
  },
];

/** Cards a new user starts with; everything else waits in the market. */
export const DEFAULT_INSTALLED = ['progress'] as const;

const escapeText = (value: string) => value.replace(/\s+/g, ' ').trim();

/**
 * Text projection shared by Feishu forwarding, quote replies and work records.
 * Cards never leak their structure into another channel.
 */
export function cardText(definition: Pick<CardDefinition, 'name' | 'layout'>, data: unknown, response?: MessageCard['response'] | null): string {
  const lines = [`【${definition.name}】`];
  // Other channels carry no images, so an attachment only leaves its file name.
  const file = (value?: { name?: string }) => value?.name ? `（附件：${escapeText(value.name)}）` : '';
  switch (definition.layout) {
    case 'decision': { const parsed = decisionData.safeParse(data); if (parsed.success) lines.push(...parsed.data.items.map((item, index) => `${index + 1}. ${item.title}${item.detail ? `——${escapeText(item.detail)}` : ''}${file(item.file)}`)); break; }
    case 'steps': { const parsed = stepsData.safeParse(data); if (parsed.success) lines.push(...parsed.data.steps.map(step => `- ${step.name}：${{ pending: '排队', running: '进行中', done: '完成', failed: '未完成' }[step.status]}${step.detail ? `（${escapeText(step.detail)}）` : ''}`)); break; }
    case 'table': { const parsed = tableData.safeParse(data); if (parsed.success) { lines.push(`- ${parsed.data.columns.join(' | ')}`); lines.push(...parsed.data.rows.map(row => `- ${row.join(' | ')}`)); } break; }
    case 'metrics': { const parsed = metricsData.safeParse(data); if (parsed.success) lines.push(...parsed.data.items.map(item => `- ${item.name}：${item.value}${item.total !== undefined ? `/${item.total}` : ''}${item.unit ? ` ${item.unit}` : ''}${item.note ? `（${escapeText(item.note)}）` : ''}`)); break; }
    case 'timeline': { const parsed = timelineData.safeParse(data); if (parsed.success) lines.push(...parsed.data.entries.map(entry => `- ${[entry.time, entry.category].filter(Boolean).join(' ')}${entry.time || entry.category ? ' ' : ''}${escapeText(entry.text)}${file(entry.file)}`)); break; }
    case 'brief': { const parsed = briefData.safeParse(data); if (parsed.success) lines.push(escapeText(parsed.data.text), ...(parsed.data.file ? [file(parsed.data.file).trim()] : [])); break; }
    case 'collect': {
      const parsed = collectData.safeParse(data);
      if (!parsed.success) break;
      if (parsed.data.intro) lines.push(escapeText(parsed.data.intro));
      // Other channels cannot fill a form, so they only see what was asked or answered.
      const values = response?.values;
      lines.push(...parsed.data.fields.map(field => `- ${field.label}：${values ? escapeText(values[field.key] ?? '') : '（待填写）'}`));
      break;
    }
    case 'blocks': {
      const parsed = blocksData.safeParse(data);
      if (!parsed.success) break;
      const values = response?.values;
      const walk = (blocks: CardBlock[]) => {
        for (const block of blocks) {
          switch (block.type) {
            case 'row':
            case 'column': walk(block.children); break;
            case 'box': if (block.title) lines.push(escapeText(block.title)); walk(block.children); break;
            case 'divider': break;
            case 'title':
            case 'text':
            case 'badge': lines.push(escapeText(block.text)); break;
            case 'metric': lines.push(`- ${block.label}：${block.value}${block.unit ? ` ${block.unit}` : ''}${block.note ? `（${escapeText(block.note)}）` : ''}`); break;
            case 'kv': lines.push(...block.items.map(item => `- ${item.label}：${escapeText(item.value)}`)); break;
            case 'progress': lines.push(`- ${block.label || '进度'}：${block.value}${block.total !== undefined ? `/${block.total}` : '%'}`); break;
            case 'table': lines.push(`- ${block.columns.join(' | ')}`, ...block.rows.map(row => `- ${row.join(' | ')}`)); break;
            case 'input':
            case 'textarea':
            case 'select':
            case 'checkbox':
            case 'date': lines.push(`- ${block.label}：${values ? escapeText(values[block.key] ?? '') : '（待填写）'}`); break;
          }
        }
      };
      walk(parsed.data.blocks);
      break;
    }
  }
  if (response) lines.push(response.values ? `已提交：${response.label}` : `已选择：${response.label}`);
  return lines.join('\n');
}
