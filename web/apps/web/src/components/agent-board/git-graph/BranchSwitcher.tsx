// 分支下拉：版本记录头部那个分支名点开就是它。
// 只在已有分支之间切，不新建、不删除；选远端分支时后端建一条同名本地分支跟踪它。

import { apiFetchResponse } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { Check, ChevronDown, GitBranch, Loader2 } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { formatGitError } from "./WorkingTreeDetail"

const API = "/api/agent-board"

interface GitBranches {
  local: string[]
  remote: string[]
}

async function fetchBranches(projectId: string) {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/git/branches`)
  if (!resp.ok) throw new Error(await resp.text())
  return (await resp.json()) as GitBranches
}

async function checkoutBranch(projectId: string, branch: string) {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/git/checkout`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ branch }),
  })
  if (!resp.ok) throw new Error(await resp.text())
}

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
  const rootRef = useRef<HTMLDivElement>(null)

  const branchesQuery = useQuery({
    queryKey: ["agent-board", "git-branches", projectId],
    queryFn: () => fetchBranches(projectId),
    enabled: open,
  })

  // 菜单展开之后智能体才开始工作时，触发按钮会禁用但已经展开的菜单还点得动，
  // 于是绕过门禁直接发出 checkout。门禁一旦生效就把菜单收起来。
  useEffect(() => {
    if (disabledReason) setOpen(false)
  }, [disabledReason])

  // 点面板外面收起：菜单挂在普通 div 上，没有原生的失焦语义
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false)
    }
    document.addEventListener("pointerdown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("pointerdown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [open])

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
        await checkoutBranch(projectId, target)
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
      <button
        key={name}
        type="button"
        className={`flex w-full items-center gap-2 px-2.5 py-1.5 text-left font-mono text-xs ${
          isCurrent ? "bg-[hsl(var(--primary))]/10" : "hover:bg-[hsl(var(--muted))]"
        } disabled:cursor-not-allowed disabled:opacity-50`}
        disabled={isCurrent || switching !== null || !!disabledReason}
        onClick={() => void switchTo(name)}
      >
        {switching === name ? (
          <Loader2 size={12} className="shrink-0 animate-spin" />
        ) : isCurrent ? (
          <Check size={12} className="shrink-0 text-[hsl(var(--primary))]" />
        ) : (
          <span className="w-3 shrink-0" />
        )}
        <span className="truncate" title={name}>
          {name}
        </span>
      </button>
    )
  }

  return (
    <div ref={rootRef} className="relative min-w-0">
      <button
        type="button"
        className="flex min-w-0 items-center gap-1 px-1 py-0.5 font-mono text-xs text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
        disabled={!!disabledReason}
        title={disabledReason ?? "切换分支"}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <GitBranch size={12} className="shrink-0" />
        <span className="truncate">{!current || current === "HEAD" ? "游离状态" : current}</span>
        <ChevronDown size={12} className="shrink-0" />
      </button>

      {open ? (
        <div className="absolute left-0 top-full z-20 mt-1 max-h-72 w-64 overflow-y-auto overscroll-contain border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-[var(--swf-shadow-overlay)]">
          {branchesQuery.isLoading ? (
            <div className="flex items-center gap-2 px-2.5 py-2 text-xs text-[hsl(var(--muted-foreground))]">
              <Loader2 size={12} className="animate-spin" /> 加载中...
            </div>
          ) : branchesQuery.isError ? (
            <p className="px-2.5 py-2 text-xs text-[hsl(var(--swf-danger))]">分支列表读取失败</p>
          ) : (
            <>
              {branches?.local.map(renderItem)}
              {branches?.remote.length ? (
                <>
                  <div className="border-t border-[hsl(var(--border))] px-2.5 py-1 text-[10px] font-semibold text-[hsl(var(--muted-foreground))]">
                    远端分支（切过去会建一条同名本地分支）
                  </div>
                  {branches.remote.map(renderItem)}
                </>
              ) : null}
            </>
          )}
          {error ? (
            <p className="whitespace-pre-wrap break-words border-t border-[hsl(var(--border))] bg-[hsl(var(--swf-danger-soft))] px-2.5 py-1.5 text-xs text-[hsl(var(--swf-danger))]">
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
