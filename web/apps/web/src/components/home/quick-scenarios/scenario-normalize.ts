import type { BladeHubScenarioResource, PreviewUrlItem } from "@/agent"

export function normalizeSkillList(items: string[]): string[] {
  const normalized: string[] = []
  const seen = new Set<string>()
  for (const item of items) {
    const skill = item.trim()
    if (!skill || seen.has(skill)) continue
    seen.add(skill)
    normalized.push(skill)
  }
  return normalized
}

export function normalizePreviewRows(rows: Array<{ name: string; url: string }>): PreviewUrlItem[] {
  const normalized: PreviewUrlItem[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const name = row.name.trim()
    const url = row.url.trim()
    if (!name && !url) continue
    if (!name || !url) {
      throw new Error("预览地址每行都需要同时填写 name 和 url，或整行留空")
    }
    const key = `${name}__${url}`
    if (seen.has(key)) continue
    seen.add(key)
    normalized.push({ name, url })
  }
  return normalized
}

export function normalizeSkillSearchResults(
  items: Array<{ skill_id?: string; display_name?: string }>,
): Array<{ skillId: string; displayName: string }> {
  const normalized: Array<{ skillId: string; displayName: string }> = []
  const seen = new Set<string>()
  for (const item of items) {
    const skillId = (item.skill_id ?? "").trim()
    if (!skillId || seen.has(skillId)) continue
    seen.add(skillId)
    normalized.push({
      skillId,
      displayName: (item.display_name ?? "").trim(),
    })
  }
  return normalized
}

export function filterBladeHubScenarios(
  items: BladeHubScenarioResource[],
  query: string,
): BladeHubScenarioResource[] {
  const keyword = query.trim().toLowerCase()
  if (!keyword) return items
  return items.filter((item) => {
    const haystack = [
      item.name,
      item.resource_name,
      item.description,
      item.prompt_template,
      item.skills.join(" "),
    ]
      .join(" ")
      .toLowerCase()
    return haystack.includes(keyword)
  })
}
