import { useQuery } from "@tanstack/react-query"
import { ArrowDown, ArrowUp, X } from "lucide-react"
import { Button } from "@blade-hq/ui/components/button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@blade-hq/ui/components/select"
import { caseLibraryKey, readCaseLibrary } from "@/agent/api/home-cases"

export const MAX_HOME_CASES = 4

export function addCasePlaceholder(total: number, available: number, selected: number): string {
  if (total === 0) return "案例库暂无案例"
  if (selected >= MAX_HOME_CASES) return `最多 ${MAX_HOME_CASES} 个，已满`
  if (available === 0) return "案例库里的案例都已添加"
  return "从案例库添加"
}

export function UnitHomeCasePicker({ selected, onChange }: {
  selected: string[]
  onChange: (ids: string[]) => void
}) {
  const library = useQuery({ queryKey: caseLibraryKey, queryFn: ({ signal }) => readCaseLibrary(signal) })
  const cases = library.data?.cases ?? []
  const byId = new Map(cases.map((item) => [item.id, item]))
  const available = cases.filter((item) => !selected.includes(item.id))
  const move = (index: number, delta: number) => {
    const next = [...selected]
    const target = index + delta
    ;[next[index], next[target]] = [next[target], next[index]]
    onChange(next)
  }

  if (library.isPending) return <p className="text-sm text-muted-foreground">正在加载案例库</p>
  if (library.isError) return <Button type="button" variant="outline" onClick={() => void library.refetch()}>案例库暂不可用，点击重试</Button>

  return <div className="space-y-2">
    <p className="text-sm">首页案例（最多 {MAX_HOME_CASES} 个）</p>
    <ol className="space-y-1">
      {selected.map((id, index) => {
        const title = byId.get(id)?.name ?? "已移除的案例"
        return <li key={id} className="flex items-center gap-1 rounded border p-1.5">
          <span className="min-w-0 flex-1 truncate px-2 text-sm">{title}</span>
          <Button type="button" variant="ghost" size="sm" aria-label={`上移 ${title}`} disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp size={14} /></Button>
          <Button type="button" variant="ghost" size="sm" aria-label={`下移 ${title}`} disabled={index === selected.length - 1} onClick={() => move(index, 1)}><ArrowDown size={14} /></Button>
          <Button type="button" variant="ghost" size="sm" aria-label={`移除 ${title}`} onClick={() => onChange(selected.filter((value) => value !== id))}><X size={14} /></Button>
        </li>
      })}
    </ol>
    <Select value="" disabled={selected.length >= MAX_HOME_CASES || available.length === 0}
      onValueChange={(id) => { if (id) onChange([...selected, id]) }}>
      <SelectTrigger aria-label="添加首页案例" className="h-9 w-auto max-w-full text-sm">
        <SelectValue placeholder={addCasePlaceholder(cases.length, available.length, selected.length)} />
      </SelectTrigger>
      <SelectContent>
        {available.map((item) => <SelectItem key={item.id} value={item.id}>{item.name}</SelectItem>)}
      </SelectContent>
    </Select>
  </div>
}
