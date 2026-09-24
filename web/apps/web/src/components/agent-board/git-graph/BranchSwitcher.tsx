// 分支下拉：版本记录头部那个分支名点开就是它。
// 只在已有分支之间切，不新建、不删除；选远端分支时后端建一条同名本地分支跟踪它。

import {
  Command,
  CommandGroup,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@blade-hq/ui/components/command"
import { Popover, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import { queryKeys } from "@/lib/query-keys"
import { useQuery } from "@tanstack/react-query"
import { Check, ChevronDown, GitBranch, Loader2 } from "lucide-react"
import { useCallback, useEffect, useState } from "react"
import { checkoutGitBranch, fetchGitBranches, formatGitError } from "../api/git"

export function BranchSwitcher({
  projectId,
  branch,
  onSwitched,
  disabledReason,
}: {
  projectId: string
  /** 头部已经拿到的分支名，先显示它，展开时才去查完整列表 */
  branch: string
  onSwitched: () => void
  /** 非 null 时禁止切换（例如还有任务在跑），文案作为 tooltip */
  disabledReason: string | null
}) {
  const [open, setOpen] = useState(false)
  const [switching, setSwitching] = useState<string | null>(null)
  const [error, setError] = useState("")

  const branchesQuery = useQuery({
    queryKey: queryKeys.agentBoard.gitBranches(projectId),
    queryFn: () => fetchGitBranches(projectId),
    enabled: open,
  })

  // 菜单展开之后智能体才开始工作时，触发按钮会禁用但已经展开的菜单还点得动，
  // 于是绕过门禁直接发出 checkout。门禁一旦生效就把菜单收起来。
  useEffect(() => {
    if (disabledReason) setOpen(false)
  }, [disabledReason])

  const switchTo = useCallback(
    async (target: string) => {
      // 再复查一次：从展开菜单到点中条目之间，智能体可能刚开始工作
      if (disabledReason) {
        setError(disabledReason)
        return
      }
      setSwitching(target)
      setError("")
      try {
        await checkoutGitBranch(projectId, target)
        setOpen(false)
        onSwitched()
      } catch (err) {
        // git 的原话（多半是英文）留作详情，但先说清楚发生了什么、该怎么办
        setError(`切换失败，当前分支没有变。可以先提交未保存的改动，或让智能体处理。\n${formatGitError(err)}`)
      } finally {
        setSwitching(null)
      }
    },
    [disabledReason, onSwitched, projectId],
  )

  const branches = branchesQuery.data
  // 当前分支只认 git/status 一个来源：branches 也返一份的话，切换后两份缓存
  // 失效时机不同，头部必然出现"已经切过去了还显示旧分支"
  const current = branch

  const renderItem = (name: string) => {
    const isCurrent = name === current
    return (
      <CommandItem
        key={name}
        value={name}
        className={`rounded-none px-2.5 py-1.5 font-mono text-xs ${isCurrent ? "bg-primary/10" : ""}`}
        disabled={isCurrent || switching !== null || !!disabledReason}
        onSelect={() => void switchTo(name)}
      >
        {switching === name ? (
          <Loader2 size={12} className="shrink-0 animate-spin" />
        ) : isCurrent ? (
          <Check size={12} className="shrink-0 text-primary" />
        ) : (
          <span className="w-3 shrink-0" />
        )}
        <span className="truncate" title={name}>
          {name}
        </span>
      </CommandItem>
    )
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex min-w-0 items-center gap-1 px-1 py-0.5 font-mono text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
          disabled={!!disabledReason}
          title={disabledReason ?? "切换分支"}
        >
          <GitBranch size={12} className="shrink-0" />
          <span className="truncate">{!current || current === "HEAD" ? "游离状态" : current}</span>
          <ChevronDown size={12} className="shrink-0" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-64 gap-0 overflow-hidden rounded-none border border-border bg-card p-0 shadow-[var(--swf-shadow-overlay)] ring-0"
      >
        {branchesQuery.isLoading ? (
          <div className="flex items-center gap-2 px-2.5 py-2 text-xs text-muted-foreground">
            <Loader2 size={12} className="animate-spin" /> 加载中...
          </div>
        ) : branchesQuery.isError ? (
          <p className="px-2.5 py-2 text-xs text-[hsl(var(--swf-danger))]">分支列表读取失败</p>
        ) : (
          <Command className="rounded-none! bg-transparent p-0" shouldFilter={false}>
            <CommandList className="max-h-72 overscroll-contain">
              <CommandGroup className="p-0">{branches?.local.map(renderItem)}</CommandGroup>
              {branches?.remote.length ? (
                <>
                  <CommandSeparator className="mx-0" />
                  <CommandGroup
                    className="p-0 **:[[cmdk-group-heading]]:px-2.5 **:[[cmdk-group-heading]]:py-1 **:[[cmdk-group-heading]]:text-[10px] **:[[cmdk-group-heading]]:font-semibold"
                    heading="远端分支（切过去会建一条同名本地分支）"
                  >
                    {branches.remote.map(renderItem)}
                  </CommandGroup>
                </>
              ) : null}
            </CommandList>
          </Command>
        )}
        {error ? (
          <p className="whitespace-pre-wrap break-words border-t border-border bg-[hsl(var(--swf-danger-soft))] px-2.5 py-1.5 text-xs text-[hsl(var(--swf-danger))]">
            {error}
          </p>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}
