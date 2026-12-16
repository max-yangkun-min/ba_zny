/**
 * 知识库、技能、应用市场的分组。
 * 大类、二级项和关键词以《智能体、技能、知识库分类》表为准，三套分开。
 * 知识库与应用市场最后一组是「其他」：没有二级项，也没有关键词。前面各类都没命中时归入这一组。
 * 已经命中某一类的不再进入「其他」。名称里的「其他」本身不参与包含匹配。
 * 技能优先按 id 末段归类，其次看名称、简介和标签，未匹配时归入通用工具。
 * 作战、训练、保障、情报仍显示这两字类名，但不用类名本身做包含。
 * 名称里写了「正式公文模板」的不再同时归入正式公文。
 * 名称里写了「本级政策解读」的不再同时归入政策文件。
 */

export interface CatalogItem {
  id: string
  name: string
  labels: string[]
}

export interface CatalogGroup {
  id: string
  name: string
  items: CatalogItem[]
  other?: boolean
}

export interface CatalogFocus {
  groupId: string
  itemId: string
}

export interface CatalogCounts {
  total: number
  items: Record<string, number>
}

function item(id: string, name: string, labels: string): CatalogItem {
  return { id, name, labels: labels.split("、") }
}

/** 末组。不设二级项，匹配时整组跳过，只收前面都没命中的资源。 */
function otherGroup(): CatalogGroup {
  return { id: "other", name: "其他", items: [], other: true }
}

export const SKILL_GROUPS: CatalogGroup[] = [
  { id: "gongwen", name: "公文办理", items: [
    item("gongwen-draft", "公文起草", "公文起草、公文处理、起草公文、制度文件、实施细则、公文写作、通知起草、起草通知、请示起草、公文生成、撰写公文"),
    item("gongwen-review", "公文审核", "公文校对、文稿校对、错别字、错字病句、核稿、公文审校、文稿审核、文字校对、错字检查、公文纠错"),
    item("gongwen-receive", "收文办理", "收文办理、拟办意见、分办、传阅、收文登记、公文流转、收文处理"),
    item("gongwen-issue", "发文归档", "套红、用印、电子印章、发文归档、公文归档、文件归档、发文管理"),
  ] },
  { id: "writing", name: "文字材料", items: [
    item("writing-summary", "总结汇报", "总结汇报、阶段总结、专题汇报、工作周报、汇报材料、汇报PPT、工作总结、月度总结、述职报告、周报、月报、年终总结、演示文稿、PPT、PowerPoint"),
    item("writing-brief", "信息快报", "信息快报、信息报送、工作快报、简报摘要、信息摘报、新闻通稿、简报生成、信息简报"),
    item("writing-speech", "讲话发言", "领导讲话、主持词、表态发言、演讲备注、讲话稿、发言稿、演讲稿、致辞稿"),
    item("writing-survey", "调研报告", "调研报告、调研方案、座谈提纲、调研分析、调查报告、调研提纲"),
  ] },
  { id: "meeting", name: "会议与落实", items: [
    item("meeting-arrange", "会务安排", "会务安排、会议安排、参会通知、会议议程、会议通知、会议排期、会议筹备"),
    item("meeting-minutes", "纪要成文", "会议纪要、纪要成文、议定事项、会议记录、会议总结、会议复盘、纪要生成、会议摘要、meeting minutes"),
    item("meeting-schedule", "日程联络", "领导日程、来访安排、日程联络、日程管理、日历管理、行程安排、甘特图"),
    item("meeting-supervise", "督办反馈", "督办反馈、督查推进、交办单、催办、办结反馈、任务跟踪、任务督办、进度跟踪"),
  ] },
  { id: "materials", name: "研究与资料", items: [
    item("materials-policy", "政策解读", "政策解读、条文解释、口径对照、制度核对、条文对照、法规解读、政策分析、政策问答、政策法规、政策检索、法规检索、政策汇编、条款解读、司法解释"),
    item("materials-digest", "摘要翻译", "文章摘要、文档摘要、要点提取、公文翻译、双语文档、中英双语、要点总结、翻译、摘要生成、文档翻译、文本翻译、翻译助手、多语种翻译、translation、translate、summarize"),
    item("materials-archive", "资料入库", "资料入库、文件汇编、知识条目、模板套打、知识入库、文档入库、知识库、资料整理、文档管理、RAG"),
    item("materials-ledger", "数据台账", "数据台账、数据质检、数据透视、表格公式、数据清洗、数据分析、表格处理、表格分析、统计报表、数据可视化、Excel、xlsx、CSV"),
  ] },
  { id: "internal", name: "内部管理", items: [
    item("internal-hr", "人事干部", "考勤统计、请销假、工资核算、人事材料、中文简历、节假排班、人事管理、考勤管理、请假审批、薪资核算、简历筛选、招聘管理"),
    item("internal-finance", "财务资产", "发票整理、财务报表、预算编制、经费预算、资产登记、报销审核、发票识别、财务分析、财务审计、资产管理、费用报销"),
    item("internal-legal", "法规保密", "合同审查、合同比对、合同起草、合同条款、合法性审查、保密检查、条款白话、法律法规、国际法规、国际条约、国际公约、法律咨询、法规查询、法律服务、法律检索、合规检查、合规审查、合同审核、保密审查、数据脱敏"),
    item("internal-logistics", "后勤保障", "办公用品、用餐安排、用车申请、住宿安排、后勤保障、物资管理、车辆调度、办公采购、差旅安排"),
  ] },
  { id: "engineering", name: "工程技能", items: [
    item("eng-cloud", "云与部署", "云与部署、cloud、deploy、kubernetes、云部署、容器部署、云服务、云原生、云计算、Docker、K8s、deployment"),
    item("eng-frontend", "前端与移动", "前端与移动、frontend、react、ios、android、前端开发、网页设计、移动开发、前端、网页开发、小程序、Vue、ReactJS、CSS、HTML"),
    item("eng-crypto", "币圈与金融", "币圈与金融、crypto、blockchain、defi、区块链、数字货币、加密货币、金融分析、股票分析、Bitcoin"),
    item("eng-commerce", "电商运营", "电商运营、ecommerce、shopify、电商、网店、商品运营、跨境电商、e-commerce"),
    item("eng-software", "软件开发", "软件开发、software、代码审查、代码生成、编程、程序开发、自动化测试、Python、Java、JavaScript、TypeScript、GitHub、Playwright、coding"),
    item("eng-osint", "OSINT与调查", "OSINT与调查、osint、开源调查、公开信息检索"),
    item("eng-media", "媒体与视觉", "媒体与视觉、media、vision、image、图像、图片、视觉设计、视频、音频、绘图、截图、海报、绘画、OCR、video、audio、images"),
    item("eng-data", "数据与数据库", "数据与数据库、database、sql、data、数据库、数据处理、数据集、数据仓库、MySQL、PostgreSQL、SQLite、Redis、MongoDB"),
    item("eng-build", "构建与工程化", "构建与工程化、ci、build、devops、持续集成、持续交付、流水线、构建工具、工程化、CI/CD、building"),
    item("eng-social", "社媒与内容", "社媒与内容、social、content、社交媒体、自媒体、公众号、社媒、内容创作、文案生成"),
    item("eng-tool", "通用工具", "通用工具、tool、utility"),
  ] },
]

export const AGENT_GROUPS: CatalogGroup[] = [
  { id: "gongwen", name: "公文办理", items: [
    item("gongwen-draft", "公文起草", "通知、请示、报告、函、意见、批复"),
    item("gongwen-review", "公文审核", "核稿、错字病句、版式、固定提法"),
    item("gongwen-receive", "收文办理", "签收、登记、拟办、分办、传阅"),
    item("gongwen-issue", "发文归档", "套红、用印、印发、归档"),
  ] },
  { id: "writing", name: "文字材料", items: [
    item("writing-summary", "总结汇报", "阶段总结、专题汇报、汇报PPT、汇报提纲"),
    item("writing-brief", "信息快报", "值班信息、工作快报、简报、信息摘报"),
    item("writing-speech", "讲话发言", "领导讲话、主持词、表态发言"),
    item("writing-survey", "调研报告", "调研方案、座谈提纲、调研报告"),
  ] },
  { id: "meeting", name: "会议与落实", items: [
    item("meeting-arrange", "会务安排", "参会通知、议程、座席、会前材料分发"),
    item("meeting-minutes", "纪要成文", "会议纪要、议定事项、责任人"),
    item("meeting-schedule", "日程联络", "领导日程、外单位约时、来访安排"),
    item("meeting-supervise", "督办反馈", "交办单、催办、进度、办结反馈"),
  ] },
  { id: "materials", name: "研究与资料", items: [
    item("materials-policy", "政策解读", "条文解释、适用对象、口径对照"),
    item("materials-digest", "摘要翻译", "文章摘要、要点提取、公文翻译"),
    item("materials-archive", "资料入库", "文件汇编、知识条目、常用模板"),
    item("materials-ledger", "数据台账", "表格核对、数据清洗、信息提取、固定表样、图表"),
  ] },
  { id: "domain", name: "业务领域", items: [
    item("domain-combat", "作战", "作战方案、任务区分、火力运用、态势研判、协同计划、战法研究"),
    item("domain-training", "训练", "训练计划、课目设置、组训方案、考核评估、演习导调、训练总结"),
    item("domain-support", "保障", "物资供应、油料补给、装备维修、运输投送、卫勤保障、营房保障"),
    item("domain-research", "科研", "项目论证、技术方案、文献综述、试验设计、成果鉴定、论文撰写"),
    item("domain-intel", "情报", "情况通报、情报整编、目标判读、动向分析、线索研判、情报摘要"),
    item("domain-admin", "行政", "兵员管理、奖惩事务、请假休假、值班值勤、营产营具、内务管理"),
  ] },
  otherGroup(),
]

export const KNOWLEDGE_GROUPS: CatalogGroup[] = [
  { id: "kb-regulation", name: "法规政策", items: [
    item("kb-law", "法律法规", "法律法规、法律、行政法规、地方性法规、政府规章"),
    item("kb-policy-doc", "政策文件", "政策文件、上级文件、本级政策、规范性文件"),
    item("kb-standard", "标准规范", "标准规范、国家标准、行业标准、技术规范"),
    item("kb-interpretation", "政策解读", "政策解读、条文解释、适用口径、答问口径"),
  ] },
  { id: "kb-institution", name: "内部制度", items: [
    item("kb-rules", "议事制度", "议事制度、工作规则、议事规则、会议制度"),
    item("kb-process", "办事流程", "办事流程、收发文流程、审批流程、办事指南"),
    item("kb-duty", "岗位职责", "岗位职责、部门职责、权责清单"),
    item("kb-emergency", "应急保密", "应急保密、应急预案、值班制度、保密规定"),
  ] },
  { id: "kb-papers", name: "公文文稿", items: [
    item("kb-formal", "正式公文", "正式公文、通知、请示、报告、函、意见、批复"),
    item("kb-speech", "讲话发言", "讲话发言、领导讲话、主持词、表态发言"),
    item("kb-summary", "总结汇报", "总结汇报、工作总结、专题汇报、述职材料"),
    item("kb-brief", "信息简报", "信息简报、值班信息、工作快报、简报、信息摘报"),
  ] },
  { id: "kb-business", name: "业务资料", items: [
    item("kb-meeting", "会议资料", "会议资料、会议纪要、议题说明、签到名册"),
    item("kb-survey", "调研成果", "调研成果、调研方案、座谈记录、调研报告"),
    item("kb-project", "项目档案", "项目档案、项目方案、合同文本、验收材料"),
    item("kb-ledger", "数据台账", "数据台账、统计报表、工作台账、指标数据"),
  ] },
  { id: "kb-reference", name: "参考素材", items: [
    item("kb-case", "经验案例", "经验案例、典型案例、工作经验、问题案例"),
    item("kb-study", "学习材料", "学习材料、理论读本、培训课件、党课材料"),
    item("kb-template", "模板样例", "模板样例、公文模板、表格模板、检查清单"),
    item("kb-faq", "常见问答", "常见问答、办事问答、口径问答、操作说明"),
  ] },
  otherGroup(),
]

function itemIds(groups: CatalogGroup[]): Set<string> {
  return new Set(groups.flatMap((group) => group.items.map((entry) => entry.id)))
}

const SKILL_ITEM_OK = itemIds(SKILL_GROUPS)
const AGENT_ITEM_OK = itemIds(AGENT_GROUPS)

/** 固定归类仅收录有明确二级项的技能，其他技能继续走关键词匹配。 */
const SKILL_OFFICE_SLUGS: Record<string, string[]> = {
  "lu-ping-jie-shuo": ["eng-media"],
  "brand-guidelines": ["eng-media"],
  "frontend-design": ["eng-frontend"],
  playwright: ["eng-software"],
  screenshot: ["eng-media"],
  "security-best-practices": ["eng-software"],
  "theme-factory": ["eng-media"],
  "web-artifacts-builder": ["eng-frontend"],
  "webapp-testing": ["eng-software"],
  "ge-shi-xiu-fu": ["eng-tool"],
  "ge-shi-zhuan-huan": ["eng-tool"],
  "lun-wen-pai-ban": ["eng-tool"],
  "shi-juan-pai-ban": ["eng-tool"],
  "mo-ni-shu-ju": ["materials-ledger"],
  "xin-wen-tong-gao": ["writing-brief"],
  "doc-coauthoring": ["materials-archive"],
  docx: ["eng-tool"],
  pdf: ["eng-tool"],
  "word-sheng-cheng-yu-bian-ji": ["eng-tool"],
  "hui-yi-fu-pan": ["meeting-minutes"],
  "xiang-mu-gan-te": ["meeting-schedule"],
  "gong-wen-chu-li": ["gongwen-draft", "gongwen-review"],
  "zhi-du-wen-jian-zhuan-xie": ["gongwen-draft"],
  "wen-gao-jiao-dui": ["gongwen-review"],
  "dian-zi-yin-zhang": ["gongwen-issue"],
  "ppt-sheng-cheng-yu-bian-ji": ["writing-summary"],
  pptx: ["writing-summary"],
  "feng-kong-zhou-bao": ["writing-summary"],
  "gong-zuo-zhou-bao": ["writing-summary"],
  "hui-bao-zhu-shou": ["writing-summary"],
  "internal-comms": ["writing-summary"],
  "cai-liao-zong-he": ["writing-summary"],
  "jing-pin-jian-bao": ["writing-brief"],
  "jian-bao-zhai-yao": ["writing-brief", "materials-digest"],
  "xin-xi-bao-song": ["writing-brief"],
  "yan-jiang-bei-zhu": ["writing-speech"],
  "diao-yan-bao-gao": ["writing-survey"],
  "zheng-wu-shu-zi-hua-cai-liao": ["writing-survey"],
  "hui-yi-an-pai": ["meeting-arrange"],
  "hui-yi-ji-yao-zheng-li": ["meeting-minutes"],
  "du-cha-tui-jin": ["meeting-supervise"],
  "ren-wu-an-pai": ["meeting-supervise"],
  "zhi-du-he-gui-he-dui": ["materials-policy", "internal-legal"],
  "shuang-yu-wen-dang": ["materials-digest"],
  "mu-ban-tao-da": ["materials-archive"],
  "sop-bian-xie-zhu-shou": ["materials-archive"],
  "yan-shi-zhuai-wen-gao": ["materials-archive"],
  "biao-ge-gong-shi": ["materials-ledger"],
  "biao-ge-hong": ["materials-ledger"],
  "cha-zhao-yin-yong": ["materials-ledger"],
  "echart-skill": ["materials-ledger"],
  "huashu-excel": ["materials-ledger"],
  "hui-gui-fen-xi": ["materials-ledger"],
  "jupyter-notebook": ["materials-ledger"],
  "shu-ju-tou-shi": ["materials-ledger"],
  "shu-ju-zhi-jian": ["materials-ledger"],
  "tiao-jian-ge-shi": ["materials-ledger"],
  xlsx: ["materials-ledger"],
  "gong-zi-he-suan": ["internal-hr", "internal-finance"],
  "jie-jia-pai-ban": ["internal-hr"],
  "kao-qin-tong-ji": ["internal-hr"],
  "zheng-shu-jiang-zhuang": ["internal-hr"],
  "zhong-wen-jian-li": ["internal-hr"],
  "fa-piao-zheng-li": ["internal-finance"],
  "cai-wu-bao-biao": ["internal-finance"],
  "yu-suan-bian-zhi": ["internal-finance"],
  "he-tong-bi-dui": ["internal-legal"],
  "he-tong-qi-cao": ["internal-legal"],
  "he-tong-shen-cha": ["internal-legal"],
  "que-lou-jian-cha": ["internal-legal"],
  "tan-pan-yao-dian": ["internal-legal"],
  "tiao-kuan-bai-hua": ["internal-legal"],
  "wen-dang-shui-yin": ["internal-legal"],
  "nei-shen-bao-gao": ["internal-legal"],
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// 英文按单词匹配，避免 social、official 命中 ci，或 axios 命中 ios。中文允许子串。
function skillPattern(label: string): string {
  const literal = escapeRegExp(label)
  return /^[a-z0-9]/i.test(label) ? "(?:^|[^a-z0-9])" + literal + "(?![a-z0-9])" : literal
}

const SKILL_OFFICE_FALLBACKS: Array<[string, RegExp]> = SKILL_GROUPS
  .flatMap((group) => group.items)
  .filter((entry) => entry.id !== "eng-tool")
  .map((entry) => [entry.id, new RegExp([entry.name, ...entry.labels].map(skillPattern).join("|"), "i")])

const AGENT_BY_NAME: Record<string, string[]> = {
  "文巡公文校对台": ["gongwen-review"],
  "文摘 · 文档摘要助手": ["materials-digest"],
}

/**
 * 这两字类名继续显示，匹配时不用类名本身做包含，只认表里更长的标签。
 * 情报和保障一样，两字包含会把「情报保障」同时套进两类，所以情报也停用。
 * 科研、行政不会套住「情报保障」，仍用类名做包含。
 */
const SKIP_NAME_CONTAINS = new Set([
  "domain-combat",
  "domain-training",
  "domain-support",
  "domain-intel",
])

export function skillSlug(id: string): string {
  const parts = id.split("/")
  return parts[parts.length - 1] || ""
}

export function textTags(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const entry of value) {
    const raw = entry && typeof entry === "object"
      ? String((entry as { name?: unknown; label?: unknown; text?: unknown }).name
        ?? (entry as { label?: unknown }).label
        ?? (entry as { text?: unknown }).text
        ?? "")
      : String(entry ?? "")
    const tag = raw.replace(/\s+/g, " ").trim()
    if (tag) out.push(tag)
  }
  return out
}

function knownIds(ids: string[], ok: Set<string>): string[] {
  return ids.filter((id) => ok.has(id))
}

export function matchSkillItems(id: string, title: string, description: string, tags: string[]): string[] {
  const slug = skillSlug(id).toLowerCase()
  if (slug && Object.prototype.hasOwnProperty.call(SKILL_OFFICE_SLUGS, slug)) {
    const fixed = knownIds(SKILL_OFFICE_SLUGS[slug] ?? [], SKILL_ITEM_OK)
    if (fixed.length) return fixed
  }
  const text = [title, description, ...tags].join("\n").normalize("NFKC")
    .replace(/([\u3400-\u9fff])[ \t]+(?=[\u3400-\u9fff])/g, "$1")
  const hits = SKILL_OFFICE_FALLBACKS.filter(([, pattern]) => pattern.test(text)).map(([itemId]) => itemId)
  return hits.length ? hits : ["eng-tool"]
}

function matchLabeled(groups: CatalogGroup[], name: string, summary: string, tags: string[]): string[] {
  const text = `${String(name || "").trim()}\n${summary || ""}\n${tags.join("\n")}`
  const exact = new Set(tags.map((tag) => tag.trim()).filter(Boolean))
  const matched: string[] = []
  for (const group of groups) {
    if (group.other) continue
    for (const item of group.items) {
      const labelHit = item.labels.some((label) => exact.has(label) || (label.length >= 4 && text.includes(label)))
      const nameHit = !SKIP_NAME_CONTAINS.has(item.id) && text.includes(item.name)
      if (nameHit || labelHit) matched.push(item.id)
    }
  }
  return matched
}

export function matchKnowledgeItems(name: string, summary: string, tags: string[]): string[] {
  const hits = matchLabeled(KNOWLEDGE_GROUPS, name, summary, tags)
  const title = String(name || "").trim()
  const drop = new Set<string>()
  // 「正式公文」紧接着「模板」时，只留模板样例。类名仍叫正式公文、模板样例。
  if (title.includes("正式公文模板")) drop.add("kb-formal")
  // 「本级政策」紧接着「解读」时，只留政策解读。类名仍叫政策文件、政策解读。
  if (title.includes("本级政策解读")) drop.add("kb-policy-doc")
  if (drop.size === 0) return hits
  return hits.filter((id) => !drop.has(id))
}

export function matchOfficeItems(name: string, summary: string, tags: string[]): string[] {
  const title = String(name || "").trim().replace(/[\s\u3000]+/g, " ")
  const named = AGENT_BY_NAME[title]
  if (named) return knownIds(named, AGENT_ITEM_OK)
  return matchLabeled(AGENT_GROUPS, title, summary, tags)
}

export function tallyCounts(groups: CatalogGroup[], idLists: string[][]): Record<string, CatalogCounts> {
  const counts: Record<string, CatalogCounts> = {}
  const index: Record<string, string> = {}
  let otherId = ""
  for (const group of groups) {
    const items: Record<string, number> = {}
    if (group.other) otherId = group.id
    for (const item of group.items) {
      items[item.id] = 0
      index[item.id] = group.id
    }
    counts[group.id] = { total: 0, items }
  }
  for (const ids of idLists) {
    const seenGroup = new Set<string>()
    const seenItem = new Set<string>()
    let hit = false
    for (const id of ids) {
      if (!id || seenItem.has(id)) continue
      seenItem.add(id)
      const groupId = index[id]
      const bucket = groupId ? counts[groupId] : undefined
      if (!bucket) continue
      hit = true
      bucket.items[id] = (bucket.items[id] ?? 0) + 1
      if (!seenGroup.has(groupId)) {
        seenGroup.add(groupId)
        bucket.total += 1
      }
    }
    if (!hit && otherId && counts[otherId]) counts[otherId].total += 1
  }
  return counts
}

export function matchesFocus(ids: string[], groups: CatalogGroup[], focus: CatalogFocus | null): boolean {
  if (!focus) return true
  const group = groups.find((item) => item.id === focus.groupId)
  if (!group) return true
  const present = ids.some(Boolean)
  if (group.other) return !present
  const wanted = focus.itemId ? [focus.itemId] : group.items.map((item) => item.id)
  return ids.some((id) => wanted.includes(id))
}

export function groupCount(counts: Record<string, CatalogCounts>, groupId: string): number {
  return counts[groupId]?.total ?? 0
}

export function itemCount(counts: Record<string, CatalogCounts>, groupId: string, itemId: string): number {
  return counts[groupId]?.items[itemId] ?? 0
}
