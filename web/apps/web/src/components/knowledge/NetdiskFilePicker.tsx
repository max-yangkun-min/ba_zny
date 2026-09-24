import { useEffect, useMemo, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { ChevronRight, File, Folder, Loader2 } from "lucide-react"
import { knowledgeApi } from "@/agent/api/registry"
import type { NetdiskFileItem } from "@/agent/schemas/knowledge-base"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@blade-hq/ui/composites/dialog"
import { cn } from "@/lib/utils"

/** bh from-bos 单次导入上限（FromBosIn.paths max_length），超选直接禁掉勾选框。 */
const MAX_PICK = 50

function crumbs(path: string): { label: string; path: string }[] {
  const parts = path.split("/").filter(Boolean)
  return [
    { label: "网盘", path: "" },
    ...parts.map((part, index) => ({ label: part, path: parts.slice(0, index + 1).join("/") })),
  ]
}

function formatSize(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || bytes < 0) return ""
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/**
 * 网盘文件选择器（对齐 bh BosFilePicker）：面包屑 + 可勾选的文件/目录列表，
 * 勾目录=递归导入整个目录。导入是一次性拷贝，之后网盘里的改动要靠
 * "从网盘刷新"拉取——文案里说清楚这一点。
 */
export function NetdiskFilePicker({
  open,
  busy,
  supportedExt,
  onClose,
  onConfirm,
}: {
  open: boolean
  /** 导入请求进行中：确认按钮转圈并锁住弹窗。 */
  busy: boolean
  /**
   * 这个库能收的扩展名，收不了的文件不列出来（对齐 bh BosFilePicker）。
   * 外部平台的能力表和本机解析器不一样，选了也会被 bh 拒。空数组=这一侧没给限制，全列。
   */
  supportedExt?: string[]
  onClose: () => void
  onConfirm: (paths: string[]) => void
}) {
  const [path, setPath] = useState("")
  const [picked, setPicked] = useState<string[]>([])

  // 父组件在导入成功后直接关掉弹窗，重置放在"再次打开"时做，避免残留上次的勾选。
  useEffect(() => {
    if (open) {
      setPath("")
      setPicked([])
    }
  }, [open])

  const listing = useQuery({
    queryKey: ["registry", "kb-netdisk", path],
    queryFn: () => knowledgeApi.listNetdiskFiles(path),
    enabled: open,
    staleTime: 30_000,
  })
  const items = useMemo(() => {
    const all = listing.data?.items ?? []
    if (!supportedExt?.length) return all
    // 目录照列（勾目录是递归导入，由 bh 自己按扩展名筛里面的文件）
    return all.filter(
      (item) =>
        item.is_dir || supportedExt.some((ext) => item.name.toLowerCase().endsWith(ext.toLowerCase())),
    )
  }, [listing.data, supportedExt])
  const pickedSet = useMemo(() => new Set(picked), [picked])

  const toggle = (item: NetdiskFileItem) => {
    setPicked((prev) =>
      prev.includes(item.path) ? prev.filter((p) => p !== item.path) : [...prev, item.path],
    )
  }
  const reset = () => {
    setPath("")
    setPicked([])
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) {
          reset()
          onClose()
        }
      }}
    >
      <DialogContent className="max-w-lg gap-0 p-0">
        <DialogHeader className="border-b border-[hsl(var(--border))] px-6 py-4">
          <DialogTitle className="text-[15px]">从网盘选择</DialogTitle>
          <DialogDescription className="text-[12px]">
            勾选文件或整个文件夹加入知识库；导入的是当前内容的副本，网盘里后续的修改要在详情页点「从网盘刷新」才会同步
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center gap-0.5 border-b border-[hsl(var(--border))] px-6 py-2 text-[12px]">
          {crumbs(path).map((crumb, index, all) => (
            <span key={crumb.path || "root"} className="flex items-center gap-0.5">
              {index > 0 ? (
                <ChevronRight size={11} className="text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
              ) : null}
              <button
                type="button"
                onClick={() => setPath(crumb.path)}
                className={cn(
                  "rounded px-1 py-0.5",
                  index === all.length - 1
                    ? "font-medium text-[hsl(var(--foreground))]"
                    : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]",
                )}
              >
                {crumb.label}
              </button>
            </span>
          ))}
        </div>

        <div className="h-[300px] overflow-y-auto px-3 py-2">
          {listing.isPending ? (
            <p className="py-10 text-center text-sm text-[hsl(var(--muted-foreground))]">加载中…</p>
          ) : listing.isError ? (
            <div className="py-10 text-center text-sm text-[hsl(var(--muted-foreground))]">
              <p>网盘暂时无法访问</p>
              <button
                type="button"
                onClick={() => void listing.refetch()}
                className="mt-2 rounded-md border border-[hsl(var(--border))] px-3 py-1 text-[hsl(var(--foreground))]"
              >
                重试
              </button>
            </div>
          ) : items.length === 0 ? (
            <p className="py-10 text-center text-sm text-[hsl(var(--muted-foreground))]">
              {/* 目录本身不空、只是里面没有这个库收得了的格式时，别说成"空目录" */}
              {listing.data?.items?.length ? "这个目录里没有可加入的文件" : "这个目录是空的"}
            </p>
          ) : (
            items.map((item) => {
              const checked = pickedSet.has(item.path)
              const full = picked.length >= MAX_PICK && !checked
              return (
                <div
                  key={item.path}
                  className="flex items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-[hsl(var(--accent))]"
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={full}
                    onChange={() => toggle(item)}
                    aria-label={`选择 ${item.name}`}
                    className="h-4 w-4 shrink-0 accent-[hsl(var(--primary))] disabled:opacity-40"
                  />
                  {item.is_dir ? (
                    <Folder size={15} className="shrink-0 text-[hsl(var(--swf-warning))]" aria-hidden="true" />
                  ) : (
                    <File size={15} className="shrink-0 text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
                  )}
                  <span className="min-w-0 flex-1 truncate text-[13px] text-[hsl(var(--foreground))]" title={item.name}>
                    {item.name}
                  </span>
                  {item.is_dir ? (
                    <button
                      type="button"
                      onClick={() => setPath(item.path)}
                      className="shrink-0 rounded px-1.5 py-0.5 text-[12px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
                    >
                      进入
                    </button>
                  ) : (
                    <span className="shrink-0 text-[11px] text-[hsl(var(--swf-disabled-foreground))]">
                      {formatSize(item.size)}
                    </span>
                  )}
                </div>
              )
            })
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-[hsl(var(--border))] px-6 py-4">
          <span className="text-[12px] text-[hsl(var(--muted-foreground))]">
            已选 {picked.length}/{MAX_PICK}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                reset()
                onClose()
              }}
              className="rounded-[10px] border border-[hsl(var(--border))] px-3.5 py-2 text-[13px] text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))] disabled:opacity-50"
            >
              取消
            </button>
            <button
              type="button"
              disabled={picked.length === 0 || busy}
              onClick={() => onConfirm(picked)}
              className="flex items-center gap-1.5 rounded-[10px] bg-[hsl(var(--primary))] px-3.5 py-2 text-[13px] text-[hsl(var(--primary-foreground))] disabled:opacity-60"
            >
              {busy ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : null}
              加入知识库
            </button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
