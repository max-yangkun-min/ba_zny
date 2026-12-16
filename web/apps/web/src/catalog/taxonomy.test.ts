import { expect, it } from "vitest"
import { AGENT_GROUPS, KNOWLEDGE_GROUPS, SKILL_GROUPS, matchKnowledgeItems, matchOfficeItems, matchSkillItems, matchesFocus, tallyCounts, type CatalogGroup } from "./taxonomy"

it("已知技能 id 不再按关键词归类", () => {
  expect(matchSkillItems("org/docx", "公文起草", "起草公文", [])).toEqual(["eng-tool"])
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
  expect(matchSkillItems("org/qing-bao", "情报保障", "", [])).toEqual(["eng-tool"])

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
  expect(SKILL_GROUPS.map((group) => group.name)).toEqual(["公文办理", "文字材料", "会议与落实", "研究与资料", "内部管理", "工程技能"])
  expect(AGENT_GROUPS.map((group) => group.name)).toEqual(["公文办理", "文字材料", "会议与落实", "研究与资料", "业务领域", "其他"])
  expect(KNOWLEDGE_GROUPS.map((group) => group.name)).toEqual(["法规政策", "内部制度", "公文文稿", "业务资料", "参考素材", "其他"])
  for (const groups of [AGENT_GROUPS, KNOWLEDGE_GROUPS]) {
    expect(groups.at(-1)).toEqual({ id: "other", name: "其他", items: [], other: true })
    expect(groups.slice(0, -1).every((group) => group.name !== "其他" && !group.other)).toBe(true)
  }
})

it("技能兜底归入通用工具，其他资源保留原有归类，名称里的其他本身不对上", () => {
  expect(matchKnowledgeItems("其他资料", "其他", ["其他"])).toEqual([])
  expect(matchOfficeItems("其他", "其他", ["其他"])).toEqual([])
  expect(matchSkillItems("org/qi-ta", "其他", "其他", ["其他"])).toEqual(["eng-tool"])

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
  const skillTool = matchSkillItems("org/docx", "公文起草", "起草公文", [])
  const skill = tallyCounts(SKILL_GROUPS, [skillHit, skillTool])
  expect(skill.gongwen?.total).toBe(1)
  expect(skill.gongwen?.items["gongwen-draft"]).toBe(1)
  expect(skill.engineering?.items["eng-tool"]).toBe(1)
  expect(matchesFocus(skillHit, SKILL_GROUPS, { groupId: "engineering", itemId: "eng-tool" })).toBe(false)
  expect(matchesFocus(skillTool, SKILL_GROUPS, { groupId: "engineering", itemId: "eng-tool" })).toBe(true)
})

function listedNames(groups: CatalogGroup[]): string[] {
  return groups.flatMap((group) => [group.name, ...group.items.flatMap((entry) => [entry.name, ...entry.labels])])
}

it("其他不作为任何一套的匹配词", () => {
  for (const groups of [AGENT_GROUPS, KNOWLEDGE_GROUPS]) {
    expect(listedNames(groups).filter((name) => name === "其他")).toEqual(["其他"])
  }
})

it("未预分配的技能先匹配别名，最后统一放进通用工具", () => {
  expect(matchSkillItems("org/unknown", "", "", [])).toEqual(["eng-tool"])
  expect(matchSkillItems("org/new", "国际 法规查询", "", [])).toEqual(["internal-legal"])
  expect(matchSkillItems("org/new", "政策汇编", "", [])).toEqual(["materials-policy"])
  expect(matchSkillItems("org/new", "会议记录", "纪要生成", ["会议纪要"])).toEqual(["meeting-minutes"])
  expect(matchSkillItems("org/new", "日历管理", "文档翻译", ["数据台账"])).toEqual(["meeting-schedule", "materials-digest", "materials-ledger"])
  expect(matchSkillItems("org/new", "自定义", "", ["公文审核"])).toEqual(["gongwen-review"])
  expect(matchSkillItems("org/frontend-design", "网页设计", "", [])).toEqual(["eng-frontend"])
  expect(matchSkillItems("org/huan-jing-shu-ju-die-jia", "数据库", "", [])).toEqual(["eng-data"])
  const ids = matchSkillItems("org/new", "未知技能", "", [])
  expect(matchesFocus(ids, SKILL_GROUPS, { groupId: "engineering", itemId: "eng-tool" })).toBe(true)
  expect(tallyCounts(SKILL_GROUPS, [ids]).engineering?.items["eng-tool"]).toBe(1)
})

it("工程技能按英文词界匹配，通用工具不重复收录有明确分类的项", () => {
  expect(matchSkillItems("org/new", "official axios reaction", "", [])).toEqual(["eng-tool"])
  expect(matchSkillItems("org/new", "social media tool", "", [])).toEqual(["eng-media", "eng-social"])
  expect(matchSkillItems("org/new", "CI/CD 流水线", "", [])).toEqual(["eng-build"])
  expect(matchSkillItems("org/new", "数据透视", "", ["Ｅｘｃｅｌ"])).toEqual(["materials-ledger"])
  expect(matchSkillItems("org/new", "工具", "", ["PostgreSQL"])).toEqual(["eng-data"])
})
