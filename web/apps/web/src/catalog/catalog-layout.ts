/**
 * 知识库、技能中心、应用市场共用的卡片网格。
 * 分类列宽在 CategoryRail，固定 220px，不跟卡片收进同一条 max-w-5xl。
 * 单卡至少 20rem，图标、标题、置顶和状态能排开；更窄时退成一列。
 * auto-fit 让这一行的卡片分掉整行，不按固定三列留出空列。
 */
export const catalogCardGridClass =
  "grid gap-4 grid-cols-[repeat(auto-fit,minmax(min(100%,20rem),1fr))]"
