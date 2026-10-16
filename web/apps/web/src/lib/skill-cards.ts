export interface SkillCardModel {
  id: string
  name: string
  description: string
  source: string
  installed: boolean | null
}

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
    const id = item.id || item.name || ""
    if (!id || seen.has(id)) continue
    seen.add(id)
    cards.push({
      id,
      name: item.display_name || item.name || id,
      description: item.description ?? "",
      source: item.org_display_name || (id.includes("/") ? id.split("/")[0] : "能力中心"),
      installed: typeof item.is_installed === "boolean" ? item.is_installed : null,
    })
  }
  return [
    ...cards.filter((card) => card.installed === true),
    ...cards.filter((card) => card.installed !== true),
  ]
}
