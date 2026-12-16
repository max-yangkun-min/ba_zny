import { expect, it } from "vitest"
import { AGENT_GROUPS, KNOWLEDGE_GROUPS, SKILL_GROUPS, matchKnowledgeItems, matchOfficeItems, matchSkillItems, matchesFocus, tallyCounts, type CatalogGroup } from "./taxonomy"

it("已知技能 id 不再按关键词归类", () => {
  expect(matchSkillItems("org/docx", "公文起草", "起草公文", [])).toEqual([])
  expect(matchSkillItems("org/gong-wen-chu-li", "别的名字", "", [])).toEqual(["gongwen-draft", "gongwen-review"])
})

it("未收录技能按说法包含匹配，不限字数", () => {
  expect(matchSkillItems("org/new-one", "周报", "工作周报一份", [])).toEqual(["writing-summary"])
})

it("常见名称不再同时命中两类", () => {
  expect(matchOfficeItems("作战方案", "", [])).toEqual(["domain-combat"])
  expect(matchOfficeItems("训练计划", "", [])).toEqual(["domain-training"])
  expect(matchOfficeItems("演习导调", "", [])).toEqual(["domain-training"])
  for (const word of ["物资供应", "油料补给", "装备维修", "运输投送", "卫勤保障", "营房保障"]) {
    expect(matchOfficeItems(word, "", [])).toEqual(["domain-support"])
  }
  expect(matchOfficeItems("情报摘要", "", [])).toEqual(["domain-intel"])
  expect(matchOfficeItems("作战", "", [])).toEqual([])
  expect(matchOfficeItems("训练", "", [])).toEqual([])
  expect(matchOfficeItems("保障", "", [])).toEqual([])
  expect(matchOfficeItems("情报", "", [])).toEqual([])
  expect(matchOfficeItems("情报保障", "", [])).toEqual([])
  expect(matchOfficeItems("作战保障", "训练", [])).toEqual([])
  expect(matchOfficeItems("科研项目", "", [])).toEqual(["domain-research"])
  expect(matchOfficeItems("行政事务", "", [])).toEqual(["domain-admin"])
  expect(matchOfficeItems("科研保障", "", [])).toEqual(["domain-research"])
  const domain = AGENT_GROUPS.find((group) => group.id === "domain")
  expect(domain?.items.map((entry) => entry.name)).toEqual(["作战", "训练", "保障", "科研", "情报", "行政"])

  expect(matchKnowledgeItems("正式公文模板", "", [])).toEqual(["kb-template"])
  expect(matchKnowledgeItems("正式公文模板汇编", "正式公文", ["正式公文"])).toEqual(["kb-template"])
  expect(matchKnowledgeItems("正式公文", "", [])).toEqual(["kb-formal"])
  expect(matchKnowledgeItems("公文模板", "", [])).toEqual(["kb-template"])
  expect(matchKnowledgeItems("本级政策解读", "", [])).toEqual(["kb-interpretation"])
  expect(matchKnowledgeItems("本级政策解读材料", "规范性文件", [])).toEqual(["kb-interpretation"])
  expect(matchKnowledgeItems("本级政策", "", [])).toEqual(["kb-policy-doc"])
  expect(matchKnowledgeItems("政策解读", "", [])).toEqual(["kb-interpretation"])
  expect(matchKnowledgeItems("本市政策文件选编", "", [])).toContain("kb-policy-doc")
  const knowledgeNames = KNOWLEDGE_GROUPS.flatMap((group) => group.items.map((entry) => entry.name))
  expect(knowledgeNames).toContain("正式公文")
  expect(knowledgeNames).toContain("模板样例")
  expect(knowledgeNames).toContain("政策文件")
  expect(knowledgeNames).toContain("政策解读")

  expect(matchSkillItems("org/hou-qin", "后勤保障申请", "", [])).toEqual(["internal-logistics"])
  expect(matchSkillItems("org/qing-bao", "情报保障", "", [])).toEqual([])

  const overlapped = tallyCounts(AGENT_GROUPS, [matchOfficeItems("情报保障", "", [])])
  expect(overlapped.domain?.total).toBe(0)
  expect(overlapped.other?.total).toBe(1)
  const supported = tallyCounts(AGENT_GROUPS, [matchOfficeItems("卫勤保障", "", [])])
  expect(supported.domain?.total).toBe(1)
  expect(supported.domain?.items["domain-support"]).toBe(1)
  expect(supported.other?.total).toBe(0)
})

it("知识库短标签只在完全一致时算上，二级项名称做包含", () => {
  expect(matchKnowledgeItems("通知汇编", "", [])).toEqual([])
  expect(matchKnowledgeItems("资料", "", ["通知"])).toContain("kb-formal")
  expect(matchKnowledgeItems("本市政策文件选编", "", [])).toContain("kb-policy-doc")
})

it("智能体和技能按各自的表归类", () => {
  expect(matchOfficeItems("文巡公文校对台", "别的简介", [])).toEqual(["gongwen-review"])
  expect(matchOfficeItems("文摘 · 文档摘要助手", "", [])).toEqual(["materials-digest"])
  expect(matchOfficeItems("演习导调方案", "", [])).toEqual(["domain-training"])
  expect(matchOfficeItems("合同审查智能体", "合同条款", [])).toEqual([])
  expect(matchOfficeItems("随便一个应用", "没有对上的词", [])).toEqual([])
  expect(matchSkillItems("org/new-contract", "合同审查", "", [])).toEqual(["internal-legal"])
  expect(SKILL_GROUPS.map((group) => group.name)).toEqual(["公文办理", "文字材料", "会议与落实", "研究与资料", "内部管理", "其他"])
  expect(AGENT_GROUPS.map((group) => group.name)).toEqual(["公文办理", "文字材料", "会议与落实", "研究与资料", "业务领域", "其他"])
  expect(KNOWLEDGE_GROUPS.map((group) => group.name)).toEqual(["法规政策", "内部制度", "公文文稿", "业务资料", "参考素材", "其他"])
  for (const groups of [SKILL_GROUPS, AGENT_GROUPS, KNOWLEDGE_GROUPS]) {
    expect(groups.at(-1)).toEqual({ id: "other", name: "其他", items: [], other: true })
    expect(groups.slice(0, -1).every((group) => group.name !== "其他" && !group.other)).toBe(true)
  }
})

it("未命中归入其他，已命中的不再进入，名称里的其他本身不对上", () => {
  expect(matchKnowledgeItems("其他资料", "其他", ["其他"])).toEqual([])
  expect(matchOfficeItems("其他", "其他", ["其他"])).toEqual([])
  expect(matchSkillItems("org/qi-ta", "其他", "其他", ["其他"])).toEqual([])

  const knowledgeHit = matchKnowledgeItems("本市政策文件选编", "", [])
  const knowledgeMiss = matchKnowledgeItems("其他资料", "", [])
  const knowledge = tallyCounts(KNOWLEDGE_GROUPS, [knowledgeHit, knowledgeMiss])
  expect(knowledge["kb-regulation"]?.total).toBe(1)
  expect(knowledge.other?.total).toBe(1)
  expect(knowledge.other?.items).toEqual({})
  expect(matchesFocus(knowledgeHit, KNOWLEDGE_GROUPS, { groupId: "other", itemId: "" })).toBe(false)
  expect(matchesFocus(knowledgeMiss, KNOWLEDGE_GROUPS, { groupId: "other", itemId: "" })).toBe(true)

  const agentHit = matchOfficeItems("演习导调方案", "", [])
  const agentMiss = matchOfficeItems("随便一个应用", "没有对上的词", [])
  const agent = tallyCounts(AGENT_GROUPS, [agentHit, agentMiss])
  expect(agent.domain?.total).toBe(1)
  expect(agent.other?.total).toBe(1)
  expect(matchesFocus(agentHit, AGENT_GROUPS, { groupId: "other", itemId: "" })).toBe(false)

  const skillHit = matchSkillItems("org/gong-wen-chu-li", "别的名字", "", [])
  const skillMiss = matchSkillItems("org/docx", "公文起草", "起草公文", [])
  const skill = tallyCounts(SKILL_GROUPS, [skillHit, skillMiss])
  expect(skill.gongwen?.total).toBe(1)
  expect(skill.gongwen?.items["gongwen-draft"]).toBe(1)
  expect(skill.other?.total).toBe(1)
  expect(matchesFocus(skillHit, SKILL_GROUPS, { groupId: "other", itemId: "" })).toBe(false)
  expect(matchesFocus(skillMiss, SKILL_GROUPS, { groupId: "other", itemId: "" })).toBe(true)
})

function listedNames(groups: CatalogGroup[]): string[] {
  return groups.flatMap((group) => [group.name, ...group.items.flatMap((entry) => [entry.name, ...entry.labels])])
}

it("其他不作为任何一套的匹配词", () => {
  for (const groups of [SKILL_GROUPS, AGENT_GROUPS, KNOWLEDGE_GROUPS]) {
    expect(listedNames(groups).filter((name) => name === "其他")).toEqual(["其他"])
  }
})

it("国际法规和条约归入法律法规，应用按政策解读筛选", () => {
  for (const title of ["国际法规", "国际 法 规汇编.pdf", "政策法规库", "法规政策", "法律", "国际公约", "国际条约汇编", "中华人民共和国劳动法", "International Law"]) {
    expect(matchKnowledgeItems(title, "", [])).toEqual(["kb-law"])
    expect(matchOfficeItems(title + "检索助手", "", [])).toEqual(["materials-policy"])
  }
  expect(matchOfficeItems("行政法规查询", "", [])).toEqual(["materials-policy"])
  expect(matchOfficeItems("行政事务", "可查询行政法规", [])).toEqual(["materials-policy", "domain-admin"])
  expect(matchKnowledgeItems("资料集", "收录国际法规", [])).toEqual(["kb-law"])
  expect(matchOfficeItems("问答助手", "", ["法规"])).toEqual(["materials-policy"])
  expect(matchKnowledgeItems("资料集", "", ["国际法规", "法律法规"])).toEqual(["kb-law"])
  expect(matchKnowledgeItems("政策汇编", "", [])).toEqual(["kb-policy-doc"])
  expect(matchKnowledgeItems("产业政策解读", "", [])).toEqual(["kb-interpretation"])
  expect(matchKnowledgeItems("国际标准 ISO 9001", "", [])).toEqual(["kb-standard"])
})

it("同组多标签仅计数一次，一级和二级筛选一致", () => {
  const ids = matchKnowledgeItems("国际法规解读", "", ["法规"])
  expect(ids).toEqual(["kb-law", "kb-interpretation"])
  expect(tallyCounts(KNOWLEDGE_GROUPS, [ids])["kb-regulation"]?.total).toBe(1)
  for (const itemId of ["", "kb-law", "kb-interpretation"]) {
    expect(matchesFocus(ids, KNOWLEDGE_GROUPS, { groupId: "kb-regulation", itemId })).toBe(true)
  }
  expect(matchOfficeItems("会议纪要生成器", "", [])).toEqual(["meeting-minutes"])
  expect(matchOfficeItems("公文校对助手", "", [])).toEqual(["gongwen-review"])
  expect(matchOfficeItems("文档翻译助手", "", [])).toEqual(["materials-digest"])
  expect(matchKnowledgeItems("会议记录", "", [])).toEqual(["kb-meeting"])
  expect(matchKnowledgeItems("常见问题", "", [])).toEqual(["kb-faq"])
})

it("避免短词跨字段和非法律语境误分", () => {
  for (const name of ["算法规则", "语法规范", "算法规划", "方法规定", "国际新闻", "国际标准", "程序设计方法"]) {
    expect(matchKnowledgeItems(name, "规则库", [])).not.toContain("kb-law")
    expect(matchOfficeItems(name, "规则库", [])).not.toContain("materials-policy")
  }
})
