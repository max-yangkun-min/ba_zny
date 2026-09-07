export interface SkillCardModel {
  id: string
  name: string
  description: string
  /** 来源徽章：组织显示名，回落 id 的斜杠前缀或"能力中心"。 */
  source: string
  /** null = 状态未知（hub 匿名降级/统计抖动时上游给 null）——不打徽章、
   * 不引导安装，点击按已安装语义直接使用。 */
  installed: boolean | null
}

/**
 * 把技能商店条目整理成卡片：已安装排前（组内保持商店返回顺序），
 * 按 id 去重。这里只有能力中心的技能——内置 skill 是平台能力，
 * 不属于用户可见的技能概念，永远不进这个列表。
 */
export function storeSkillCards(
  items: Array<{
    id?: string | null
    name?: string | null
    display_name?: string | null
    description?: string | null
    org_display_name?: string | null
    is_installed?: boolean | null
    preinstalled?: boolean | null
  }>,
): SkillCardModel[] {
  const cards: SkillCardModel[] = []
  const seen = new Set<string>()
  for (const item of items) {
    // 老版本 bh 的条目可能没有 id，只有 name——退回用 name 当 id。
    const id = item.id || item.name || ""
    if (!id || seen.has(id)) continue
    seen.add(id)
    cards.push({
      id,
      name: item.display_name || item.name || id,
      description: item.description ?? "",
      source: item.org_display_name || (id.includes("/") ? id.split("/")[0] : "能力中心"),
      // 只看 is_installed（= 用户在 hub 的 star 状态）。preinstalled 是
      // "平台预置精选"标记、不是安装状态——预置技能可以被用户卸载
      // （bh routers/me.py: unstar=卸载，仅 locked 拒绝），把它并进已安装
      // 会让卸载过的预置技能永远显示已安装、"未安装"筛选恒空（验收实测）。
      installed: typeof item.is_installed === "boolean" ? item.is_installed : null,
    })
  }
  return [
    ...cards.filter((card) => card.installed === true),
    ...cards.filter((card) => card.installed !== true),
  ]
}
