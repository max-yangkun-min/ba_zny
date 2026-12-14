/**
 * 技能目录分页。
 * 每页张数、页码窗口和「筛选一变回到第 1 页」沿用 UI 插件里的技能分页，
 * 接到现有列表上，不再往页面外插一条分页条。
 */

export const SKILL_PAGE_SIZE = 9

export type SkillPagerItem = number | "…"

/**
 * 页码按钮最多 10 个，不含上一页和下一页。
 * 超过时保留第 1 页和最后一页，当前页靠近中间，缺口用省略号。
 */
export function skillPagerItems(current: number, pages: number): SkillPagerItem[] {
  const max = 10
  if (pages <= max) {
    const items: SkillPagerItem[] = []
    for (let n = 1; n <= pages; n += 1) items.push(n)
    return items
  }
  const inner = max - 2
  let start = current - Math.floor((inner - 1) / 2)
  let end = start + inner - 1
  if (start < 2) {
    start = 2
    end = start + inner - 1
  }
  if (end > pages - 1) {
    end = pages - 1
    start = end - inner + 1
  }
  if (start < 2) start = 2
  const items: SkillPagerItem[] = [1]
  if (start > 2) items.push("…")
  for (let n = start; n <= end; n += 1) items.push(n)
  if (end < pages - 1) items.push("…")
  items.push(pages)
  return items
}

export function skillPageCount(total: number): number {
  return total > 0 ? Math.ceil(total / SKILL_PAGE_SIZE) : 1
}

export function skillFocusSig(focus: { groupId: string; itemId: string } | null): string {
  if (!focus) return ""
  return `${focus.groupId}=${focus.itemId || "*"}`
}

/** 搜索、安装状态、分类和当前结果的技能 id。任一变化都回到第 1 页。 */
export function skillListSig(search: string, install: string, focus: string, ids: readonly string[]): string {
  return [search.replace(/\s+/g, " ").trim(), install, focus, ...ids].join("\u0001")
}
