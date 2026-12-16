/**
 * 知识库、技能、应用市场的分组。
 * 大类、二级项和关键词以《智能体、技能、知识库分类》表为准，三套分开。
 * 每套最后一组是「其他」：没有二级项，也没有关键词。前面各类都没命中时归入这一组。
 * 已经命中某一类的不再进入「其他」。名称里的「其他」本身不参与包含匹配。
 * 技能已按 id 末段归类的不再看关键词。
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
    item("gongwen-draft", "公文起草", "公文起草、公文处理、起草公文、制度文件、实施细则"),
    item("gongwen-review", "公文审核", "公文校对、文稿校对、错别字、错字病句、核稿"),
    item("gongwen-receive", "收文办理", "收文办理、拟办意见、分办、传阅"),
    item("gongwen-issue", "发文归档", "套红、用印、电子印章、发文归档"),
  ] },
  { id: "writing", name: "文字材料", items: [
    item("writing-summary", "总结汇报", "总结汇报、阶段总结、专题汇报、工作周报、汇报材料、汇报PPT"),
    item("writing-brief", "信息快报", "信息快报、信息报送、工作快报、简报摘要、信息摘报"),
    item("writing-speech", "讲话发言", "领导讲话、主持词、表态发言、演讲备注、讲话稿"),
    item("writing-survey", "调研报告", "调研报告、调研方案、座谈提纲"),
  ] },
  { id: "meeting", name: "会议与落实", items: [
    item("meeting-arrange", "会务安排", "会务安排、会议安排、参会通知、会议议程"),
    item("meeting-minutes", "纪要成文", "会议纪要、纪要成文、议定事项"),
    item("meeting-schedule", "日程联络", "领导日程、来访安排、日程联络"),
    item("meeting-supervise", "督办反馈", "督办反馈、督查推进、交办单、催办、办结反馈"),
  ] },
  { id: "materials", name: "研究与资料", items: [
    item("materials-policy", "政策解读", "政策解读、条文解释、口径对照、制度核对、条文对照"),
    item("materials-digest", "摘要翻译", "文章摘要、文档摘要、要点提取、公文翻译、双语文档、中英双语"),
    item("materials-archive", "资料入库", "资料入库、文件汇编、知识条目、模板套打"),
    item("materials-ledger", "数据台账", "数据台账、数据质检、数据透视、表格公式、数据清洗"),
  ] },
  { id: "internal", name: "内部管理", items: [
    item("internal-hr", "人事干部", "考勤统计、请销假、工资核算、人事材料、中文简历、节假排班"),
    item("internal-finance", "财务资产", "发票整理、财务报表、预算编制、经费预算、资产登记"),
    item("internal-legal", "法规保密", "合同审查、合同比对、合同起草、合同条款、合法性审查、保密检查、条款白话"),
    item("internal-logistics", "后勤保障", "办公用品、用餐安排、用车申请、住宿安排、后勤保障"),
  ] },
  otherGroup(),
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

/** 技能 id 末段。空数组表示已经归过类、而且不属于任何二级项。 */
const SKILL_OFFICE_SLUGS: Record<string, string[]> = {
  "hang-mu-bian-dui-fan-qian-jing-jie-sou-suo": [],
  "hang-mu-bian-dui-duo-zhou-fan-jian-bao-he-da-ji": [],
  "hang-mu-bian-dui-fang-kong-fan-dao-zhen-xing-you-hua": [],
  "jian-li-mu-biao-yun-dong-bu-que-ding-xing-mo-xing": [],
  "sou-cha-qu-yu-hua-fen-lu-xian-she-ji": [],
  "wu-ren-qian-hang-qi-fu-ji-ren-wu-jue-ce-liu-cheng": [],
  "huan-jing-shu-ju-die-jia": [],
  "hang-du-gui-hua": [],
  "xiang-ding-sheng-cheng": [],
  "zhi-neng-lan-jun": [],
  "hui-shang-ping-gu": [],
  "sheng-cun-neng-li-fen-xi": [],
  "sheng-cheng-zuo-zhan-jue-xin": [],
  "hong-fang-xing-dong-sheng-cheng": [],
  "fu-zhu-xia-ding-jue-xin": [],
  "lu-ping-jie-shuo": [],
  "brand-guidelines": [],
  "frontend-design": [],
  playwright: [],
  screenshot: [],
  "security-best-practices": [],
  "theme-factory": [],
  "web-artifacts-builder": [],
  "webapp-testing": [],
  "ge-shi-xiu-fu": [],
  "ge-shi-zhuan-huan": [],
  "lun-wen-pai-ban": [],
  "shi-juan-pai-ban": [],
  "mo-ni-shu-ju": [],
  "chan-pin-xu-qiu": [],
  "chan-pin-yi-ye-zhi": [],
  "ke-hu-an-li": [],
  "shang-wu-you-jian": [],
  "tou-biao-fang-an": [],
  "ji-shu-fang-an": [],
  "xin-wen-tong-gao": [],
  "doc-coauthoring": [],
  docx: [],
  pdf: [],
  "word-sheng-cheng-yu-bian-ji": [],
  "hui-yi-fu-pan": [],
  "ren-wu-gui-hua": [],
  "xiang-mu-bei-jing": [],
  "xiang-mu-gan-te": [],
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

/** 没进 id 表的技能，用表内标签对名称、简介、卡片标签做包含匹配，不限字数。 */
const SKILL_OFFICE_FALLBACKS: Array<[string, RegExp]> = SKILL_GROUPS.filter((group) => !group.other)
  .flatMap((group) => group.items)
  .filter((entry) => entry.labels.length > 0)
  .map((entry) => [entry.id, new RegExp(entry.labels.map(escapeRegExp).join("|"))])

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
  const slug = skillSlug(id)
  if (slug && Object.prototype.hasOwnProperty.call(SKILL_OFFICE_SLUGS, slug)) {
    return knownIds(SKILL_OFFICE_SLUGS[slug] ?? [], SKILL_ITEM_OK)
  }
  const text = `${title || ""}\n${description || ""}\n${tags.join("\n")}`
  const out: string[] = []
  const seen = new Set<string>()
  for (const [itemId, pattern] of SKILL_OFFICE_FALLBACKS) {
    if (!SKILL_ITEM_OK.has(itemId) || seen.has(itemId)) continue
    if (pattern.test(text)) {
      seen.add(itemId)
      out.push(itemId)
    }
  }
  return out
}

// 只对知识库和应用的已知短语扩展匹配。不能直接把全部两字标签改成包含匹配。
const LAW_TERMS = /法律|法规(?!则|范|定|划|约|程|格|模|避)|法条(?!目)|司法解释|国际法|国际公约|国际条约|国际协定|联合国公约|海洋法公约|公约汇编|条约汇编|民法典|宪法|刑法|劳动法|合同法|安全法|保护法|中华人民共和国[^。\n，、]{1,24}法|(?:管理|实施|保护|工作|处罚)条例|\b(?:international law|laws? and regulations?|regulations?|international treat(?:y|ies)|international conventions?)\b/i
const POLICY_TERMS = /政策(?:汇编|汇总|选编|原文|库|查询|检索|问答)|(?:产业|扶持|惠企|税收|最新|国家|地方)政策(?!解读|解答|解析)/
const INTERPRETATION_TERMS = /(?:政策|法规|法条|条款|条例)(?:解读|解答|解释|解析|释义)|以案释法/
const CATALOG_ALIASES: Record<string, RegExp[]> = {
  "kb-law": [LAW_TERMS],
  "kb-policy-doc": [POLICY_TERMS],
  "kb-interpretation": [INTERPRETATION_TERMS],
  "kb-standard": [/国际标准|地方标准|国家标准|技术标准|标准汇编|标准化文件|\b(?:ISO|IEC|GB\/T)\s*\d+/i],
  "kb-meeting": [/会议记录|会议材料|会议议程|会务资料/],
  "kb-template": [/文书模板|文档模板|范文汇编|模板库/],
  "kb-faq": [/常见问题|问题解答|操作指南|使用手册/],
  "materials-policy": [LAW_TERMS, POLICY_TERMS, INTERPRETATION_TERMS, /政策文件|规范性文件|依法合规|合规审查/],
  "materials-digest": [/文档摘要|文本摘要|摘要生成|自动摘要|文档翻译|文本翻译|多语(?:言|种)翻译/],
  "materials-archive": [/知识入库|文档入库|资料归档/],
  "gongwen-review": [/公文校对|公文审校|文稿校对|错别字检查/],
  "gongwen-draft": [/公文写作|公文生成|起草公文|通知起草/],
  "meeting-minutes": [/会议记录|纪要生成|会议总结/],
  "meeting-arrange": [/会议安排|会议排期|会议议程/],
}

function catalogText(value: string): string {
  // 兼容全角字符和排版空格，保留字段边界，避免名称末尾的“法”和简介开头的“规”拼成新词。
  return value.normalize("NFKC").replace(/([\u3400-\u9fff])[ \t]+(?=[\u3400-\u9fff])/g, "$1")
}

function matchLabeled(groups: CatalogGroup[], name: string, summary: string, tags: string[]): string[] {
  const text = catalogText(`${String(name || "").trim()}\n${summary || ""}\n${tags.join("\n")}`)
  const exact = new Set(tags.map((tag) => tag.trim()).filter(Boolean))
  const matched: string[] = []
  for (const group of groups) {
    if (group.other) continue
    for (const item of group.items) {
      const labelHit = item.labels.some((label) => exact.has(label) || (label.length >= 4 && text.includes(label)))
      const nameText = item.id === "domain-admin" ? text.replace(/行政法规/g, "") : text
      const nameHit = !SKIP_NAME_CONTAINS.has(item.id) && nameText.includes(item.name)
      const aliasHit = CATALOG_ALIASES[item.id]?.some((pattern) => pattern.test(text))
      if (nameHit || labelHit || aliasHit) matched.push(item.id)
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
