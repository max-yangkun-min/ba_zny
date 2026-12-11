import { Button } from "@blade-hq/ui/components/button"

export type HomeSkill = { id: string; name: string; description?: string; local?: boolean; installed?: boolean }

export function HomeSuggestionPicker({ items, selected, onChange }: {
  items: HomeSkill[]
  selected: string[]
  onChange: (ids: string[]) => void
}) {
  const known = new Set(items.map((item) => item.id))
  return <div className="max-h-[42vh] space-y-1 overflow-y-auto rounded-lg border p-2">
    {selected.filter((id) => !known.has(id)).map((id) => <div key={id} className="flex items-center justify-between gap-2 text-sm">
      <span className="break-all">{id}（当前不可用）</span>
      <Button type="button" size="sm" variant="ghost" onClick={() => onChange(selected.filter((value) => value !== id))}>移除</Button>
    </div>)}
    {items.map((item) => {
      const checked = selected.includes(item.id)
      return <label key={item.id} className="flex items-start gap-2 rounded-md p-2 text-sm hover:bg-accent">
        <input type="checkbox" className="mt-1" checked={checked} disabled={!checked && selected.length >= 12}
          onChange={(event) => onChange(event.target.checked ? [...selected, item.id] : selected.filter((id) => id !== item.id))} />
        <span>{item.name}<span className="ml-2 text-xs text-muted-foreground">{item.id}</span></span>
      </label>
    })}
    {!items.length && !selected.length && <p className="p-2 text-sm text-muted-foreground">暂无可选技能</p>}
  </div>
}
