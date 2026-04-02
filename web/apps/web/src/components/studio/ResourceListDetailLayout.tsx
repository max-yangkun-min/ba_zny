import { useEffect, useMemo, useState, type ReactNode } from "react"

type ResourceListDetailLayoutProps<T extends { id: string }> = {
  searchPlaceholder: string
  onAdd: () => void
  items: T[]
  selectedId?: string
  onSelect: (id: string) => void
  renderCard: (item: T, selected: boolean, onSelect: () => void) => ReactNode
  children: ReactNode
}

export function ResourceListDetailLayout<T extends { id: string }>({
  searchPlaceholder,
  onAdd,
  items,
  selectedId,
  onSelect,
  renderCard,
  children,
}: ResourceListDetailLayoutProps<T>) {
  const [keyword, setKeyword] = useState("")

  const filteredItems = useMemo(() => {
    const q = keyword.trim().toLowerCase()

    if (q === "") {
      return items
    }

    return items.filter((item) => {
      const name = String((item as { name?: unknown }).name || "").toLowerCase()
      const description = String(
        (item as { description?: unknown }).description || "",
      ).toLowerCase()
      const tags = Array.isArray((item as { tags?: unknown }).tags)
        ? ((item as { tags?: unknown[] }).tags || [])
            .map((tag) => String(tag).toLowerCase())
        : []

      return (
        name.includes(q) ||
        description.includes(q) ||
        tags.some((tag) => tag.includes(q))
      )
    })
  }, [items, keyword])

  const visibleSelectedId = selectedId && filteredItems.some((item) => item.id === selectedId)

  useEffect(() => {
    if (filteredItems.length === 0 || visibleSelectedId) {
      return
    }

    const nextId = filteredItems[0]?.id
    if (nextId) {
      onSelect(nextId)
    }
  }, [filteredItems, visibleSelectedId, onSelect])

  return (
    <div className="flex h-full min-h-[calc(100vh-3.5rem)] bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <section className="w-[320px] shrink-0 border-r border-white/10 bg-[hsl(var(--sidebar))] p-4">
        <div className="mb-3 flex items-center gap-2">
          <input
            type="text"
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder={searchPlaceholder}
            className="h-9 flex-1 rounded-md border border-white/15 bg-[hsl(var(--input))] px-3 text-sm text-white placeholder:text-white/40 outline-none focus:border-[hsl(var(--studio-primary))]"
          />
          <button
            type="button"
            onClick={onAdd}
            className="h-9 rounded-md bg-[hsl(var(--studio-primary))] px-3 text-sm font-medium text-[hsl(var(--studio-primary-fg))] transition-colors hover:bg-[hsl(265_70%_50%)]"
          >
            + 新建
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto pr-1">
          {filteredItems.length === 0 ? (
            <div className="rounded-md border border-dashed border-white/15 px-3 py-6 text-center text-sm text-white/45">
              暂无匹配资源
            </div>
          ) : (
            <div className="space-y-2">
              {filteredItems.map((item) => {
                const isSelected = item.id === selectedId

                return (
                  <div key={item.id}>
                    {renderCard(item, isSelected, () => onSelect(item.id))}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </section>

      <section className="min-w-0 flex-1 p-6">
        {visibleSelectedId ? (
          children
        ) : (
          <div className="flex h-full min-h-[260px] items-center justify-center rounded-lg border border-dashed border-white/12 bg-[hsl(var(--card))] p-6 text-sm text-white/45">
            请选择左侧资源查看详情
          </div>
        )}
      </section>
    </div>
  )
}
