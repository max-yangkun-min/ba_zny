import { embedSpaceItems, type EmbedSpaceState } from "@/lib/embed-space-entry"
import "./embed-space-entry.css"

/**
 * 侧栏里的工作空间入口。外观对齐旧插件 #blade-space-tabs-host 的胶囊，
 * 不走侧栏导航行。展开横排；收起的窄轨改成一列，仍是同一套颜色和字号，没有图标。
 */
export function EmbedSpaceEntry({
  entry,
  variant,
}: {
  entry: EmbedSpaceState | null
  variant: "expanded" | "rail"
}) {
  const items = embedSpaceItems(entry)
  if (items.length === 0) return null
  const controls = items.map((item) => {
    const selected = item.key === "ai"
    const shared = {
      "data-embed-space-tab": "",
      role: "tab" as const,
      "aria-selected": selected,
      title: item.label,
      children: item.label,
    }
    if (item.href) {
      return (
        <a
          key={item.key}
          href={item.href}
          target="_top"
          rel="noreferrer"
          aria-label={item.label}
          {...shared}
        />
      )
    }
    return (
      <button
        key={item.key}
        type="button"
        aria-label={variant === "rail" ? item.label : undefined}
        aria-current={selected ? "page" : undefined}
        {...shared}
      />
    )
  })
  return (
    <div data-embed-space-tabs={variant} data-cols={variant === "expanded" ? String(items.length) : undefined}>
      <div data-embed-space-bar="" role="tablist" aria-label="工作空间">
        {controls}
      </div>
    </div>
  )
}
