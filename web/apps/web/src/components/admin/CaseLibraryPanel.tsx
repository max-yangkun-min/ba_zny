import { useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowDown, ArrowUp, Plus } from "lucide-react"
import { Button } from "@blade-hq/ui/components/button"
import { useConfirmDialog } from "@blade-hq/ui/composites/confirm-dialog"
import { Link } from "wouter"
import { caseLibraryKey, caseWrite, homeCasesKey, readCaseLibrary, skillCasesKey, type HomeCase } from "@/agent/api/home-cases"
import { queryKeys } from "@/lib/query-keys"
import { CaseCover } from "../home/CaseCover"
import { CaseEditor } from "./CaseEditor"

export function CaseLibraryPanel() {
  const client = useQueryClient()
  const library = useQuery({ queryKey: caseLibraryKey, queryFn: ({ signal }) => readCaseLibrary(signal) })
  const [editing, setEditing] = useState<"new" | HomeCase | null>(null)
  const { confirm, dialog } = useConfirmDialog()
  const cases = library.data?.cases ?? []
  const refresh = () => Promise.all([
    client.invalidateQueries({ queryKey: caseLibraryKey }),
    client.invalidateQueries({ queryKey: homeCasesKey }),
    client.invalidateQueries({ queryKey: skillCasesKey }),
    client.invalidateQueries({ queryKey: ["case"] }),
    client.invalidateQueries({ queryKey: queryKeys.admin.unit }),
  ])
  const write = useMutation({
    mutationFn: (operation: () => Promise<unknown>) => operation(),
    onSettled: refresh,
  })
  const move = (index: number, offset: number) => {
    const ids = cases.map((item) => item.id)
    const target = index + offset
    ;[ids[index], ids[target]] = [ids[target], ids[index]]
    write.mutate(() => caseWrite("/order", "PUT", { ids }))
  }

  return <section className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="text-sm text-muted-foreground">从已完成的对话登记案例。在 <Link href="/admin?tab=unit" className="text-primary underline">单位定制</Link> 选择要展示在首页的案例。</p>
      <Button type="button" onClick={() => setEditing("new")}><Plus size={16} />登记案例</Button>
    </div>
    {library.isPending && <p className="text-sm text-muted-foreground">正在加载案例库</p>}
    {library.isError && <Button type="button" variant="outline" onClick={() => void library.refetch()}>案例库加载失败，点击重试</Button>}
    {write.isError && <p role="alert" className="text-sm text-destructive">{write.error.message || "保存失败，请重试"}</p>}
    {library.isSuccess && !cases.length && <p className="rounded-lg border px-4 py-6 text-sm text-muted-foreground">当前没有案例</p>}
    {cases.length > 0 && <ul className="divide-y rounded-lg border">
      {cases.map((item, index) => <li key={item.id} className="flex flex-wrap items-center gap-2 p-3">
        <CaseCover item={item} thumbnail className="size-11 shrink-0 rounded-md" />
        <div className="min-w-36 flex-1">
          <p className="truncate text-sm font-medium">{item.name}</p>
          {item.description && <p className="line-clamp-1 text-xs text-muted-foreground">{item.description}</p>}
        </div>
        <Button type="button" variant="ghost" size="sm" aria-label={`上移 ${item.name}`} disabled={write.isPending || index === 0} onClick={() => move(index, -1)}><ArrowUp size={14} /></Button>
        <Button type="button" variant="ghost" size="sm" aria-label={`下移 ${item.name}`} disabled={write.isPending || index === cases.length - 1} onClick={() => move(index, 1)}><ArrowDown size={14} /></Button>
        <Button type="button" variant="outline" size="sm" onClick={() => setEditing(item)}>编辑</Button>
        <Button type="button" variant="ghost" size="sm" disabled={write.isPending} onClick={async () => {
          if (await confirm({ title: `删除「${item.name}」？`, description: "该案例也会从首页中移除。", destructive: true, confirmText: "删除" })) {
            write.mutate(() => caseWrite(`/${encodeURIComponent(item.id)}`, "DELETE"))
          }
        }}>删除</Button>
      </li>)}
    </ul>}
    {editing && <CaseEditor key={editing === "new" ? editing : editing.id} item={editing === "new" ? undefined : editing}
      onClose={() => setEditing(null)} onSaved={refresh} />}
    {dialog}
  </section>
}
