import { useEffect, useRef, useState } from "react"
import { useMutation } from "@tanstack/react-query"
import { BladeApiError } from "@blade-hq/agent-client"
import { ChevronDown, Loader2 } from "lucide-react"
import { toast } from "sonner"
import { knowledgeApi } from "@/agent/api/registry"
import type { KnowledgeBase, KnowledgeBaseSettings } from "@/agent/schemas/knowledge-base"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { cn } from "@/lib/utils"

/**
 * 新建/编辑知识库共用的设置弹窗（对齐 bh KbCreateDialog 的字段集）：
 * 名称、描述、默认检索、助手说明 + 高级里的切片方式与专有名词词典。
 * 上架状态不在这里改——那是 publish/unpublish 状态机，入口在详情页菜单。
 */
export function KbSettingsDialog({
  kb,
  open,
  onClose,
  onSaved,
}: {
  /** 传入则为编辑模式；不传为新建。 */
  kb?: KnowledgeBase
  open: boolean
  onClose: () => void
  onSaved: (saved: KnowledgeBase) => void
}) {
  const editing = Boolean(kb)
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [autoSearch, setAutoSearch] = useState(true)
  const [agentHint, setAgentHint] = useState("")
  const [chunkMode, setChunkMode] = useState<"section" | "fixed">("section")
  const [userDict, setUserDict] = useState("")
  const [advancedOpen, setAdvancedOpen] = useState(false)

  // 只在"打开的瞬间"按当前 kb 重置表单：详情页的 kbQuery 在索引期每 5 秒
  // 轮询，kb 会换新对象——弹窗开着时绝不能跟着重置，否则清掉用户正输入的内容。
  const wasOpenRef = useRef(false)
  useEffect(() => {
    const justOpened = open && !wasOpenRef.current
    wasOpenRef.current = open
    if (!justOpened) return
    setName(kb?.name ?? "")
    setDescription(kb?.description ?? "")
    setAutoSearch(kb?.auto_search ?? true)
    setAgentHint(kb?.agent_hint ?? "")
    setChunkMode(kb?.chunk_mode === "fixed" ? "fixed" : "section")
    setUserDict(kb?.user_dict ?? "")
    setAdvancedOpen(false)
  }, [open, kb])

  const saveMutation = useMutation({
    mutationFn: (settings: KnowledgeBaseSettings) =>
      kb ? knowledgeApi.update(kb.id, settings) : knowledgeApi.create(settings),
    onSuccess: (saved) => {
      toast.success(editing ? "设置已保存" : `知识库「${saved.name}」已创建`)
      onSaved(saved)
    },
    onError: (error) => {
      toast.error(
        error instanceof BladeApiError && error.status === 409
          ? "已有同名知识库，换个名字试试"
          : editing
            ? "保存失败，请稍后重试"
            : "创建失败，请稍后重试",
      )
    },
  })

  const submit = () => {
    // 按钮 disabled 拦不住输入框里的 Enter，pending 时直接忽略避免重复提交。
    if (saveMutation.isPending) return
    const trimmed = name.trim()
    if (!trimmed) {
      toast.error("先给知识库起个名字")
      return
    }
    saveMutation.mutate({
      name: trimmed,
      description,
      auto_search: autoSearch,
      agent_hint: agentHint,
      chunk_mode: chunkMode,
      user_dict: userDict,
    })
  }

  // 编辑模式下改切片/词典会让 bh 静默重建全库索引，提示用户。
  const reindexWarning =
    editing && (chunkMode !== (kb?.chunk_mode === "fixed" ? "fixed" : "section") || userDict !== (kb?.user_dict ?? ""))

  const fieldClass =
    "w-full rounded-[10px] border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-[13px] text-[hsl(var(--foreground))] outline-none focus:border-[hsl(var(--swf-border-strong))]"

  return (
    <Dialog open={open} onOpenChange={(next) => (!next && !saveMutation.isPending ? onClose() : undefined)}>
      <DialogContent className="max-w-lg gap-0 p-0">
        <DialogHeader className="border-b border-[hsl(var(--border))] px-6 py-4">
          <DialogTitle className="text-[15px]">{editing ? "库设置" : "新建知识库"}</DialogTitle>
          <DialogDescription className="text-[12px]">
            {editing
              ? "改名称、描述和检索方式；上架到市场在详情页的「更多操作」里"
              : "创建后进入详情页上传文档或从网盘导入"}
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[65vh] space-y-4 overflow-y-auto px-6 py-5">
          <label className="block space-y-1.5">
            <span className="text-[13px] font-medium text-[hsl(var(--foreground))]">名称</span>
            <input
              value={name}
              maxLength={100}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => {
                // Enter 直接提交，但输入法组合中的 Enter 是在选字，不能触发。
                if (event.key === "Enter" && !event.nativeEvent.isComposing) submit()
              }}
              placeholder="例如：产品手册"
              className={fieldClass}
            />
          </label>
          <label className="block space-y-1.5">
            <span className="text-[13px] font-medium text-[hsl(var(--foreground))]">描述</span>
            <textarea
              value={description}
              maxLength={2000}
              rows={2}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="这个库放什么内容、给谁用"
              className={cn(fieldClass, "resize-none")}
            />
          </label>
          <label className="flex items-start gap-2.5">
            <input
              type="checkbox"
              checked={autoSearch}
              onChange={(event) => setAutoSearch(event.target.checked)}
              className="mt-0.5 h-4 w-4 accent-[hsl(var(--primary))]"
            />
            <span className="space-y-0.5">
              <span className="block text-[13px] font-medium text-[hsl(var(--foreground))]">参与对话的默认检索</span>
              <span className="block text-[12px] text-[hsl(var(--muted-foreground))]">
                关掉后只有在对话里 @ 到它才会被检索
              </span>
            </span>
          </label>
          <label className="block space-y-1.5">
            <span className="text-[13px] font-medium text-[hsl(var(--foreground))]">给智能助手的使用说明</span>
            <textarea
              value={agentHint}
              maxLength={2000}
              rows={2}
              onChange={(event) => setAgentHint(event.target.value)}
              placeholder="告诉智能助手什么时候该查这个库（可留空）"
              className={cn(fieldClass, "resize-none")}
            />
          </label>

          <button
            type="button"
            onClick={() => setAdvancedOpen((prev) => !prev)}
            className="flex items-center gap-1 text-[13px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
          >
            <ChevronDown
              size={14}
              className={cn("transition-transform", advancedOpen ? "" : "-rotate-90")}
              aria-hidden="true"
            />
            高级设置
          </button>
          {advancedOpen ? (
            <div className="space-y-4 rounded-[10px] border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.4)] p-4">
              <div className="space-y-1.5">
                <span className="text-[13px] font-medium text-[hsl(var(--foreground))]">切片方式</span>
                <div className="flex gap-4">
                  {(
                    [
                      { value: "section", label: "按章节", hint: "顺着标题结构切，适合手册、规范类文档" },
                      { value: "fixed", label: "按固定长度", hint: "等长切块，适合没有明显结构的文本" },
                    ] as const
                  ).map((option) => (
                    <label key={option.value} className="flex flex-1 items-start gap-2">
                      <input
                        type="radio"
                        name="kb-chunk-mode"
                        checked={chunkMode === option.value}
                        onChange={() => setChunkMode(option.value)}
                        className="mt-0.5 accent-[hsl(var(--primary))]"
                      />
                      <span>
                        <span className="block text-[13px] text-[hsl(var(--foreground))]">{option.label}</span>
                        <span className="block text-[11px] text-[hsl(var(--muted-foreground))]">{option.hint}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </div>
              <label className="block space-y-1.5">
                <span className="text-[13px] font-medium text-[hsl(var(--foreground))]">专有名词词典</span>
                <textarea
                  value={userDict}
                  maxLength={20000}
                  rows={3}
                  onChange={(event) => setUserDict(event.target.value)}
                  placeholder={"一行一个词，帮检索认出产品名、内部术语等"}
                  className={cn(fieldClass, "resize-none font-mono")}
                />
              </label>
            </div>
          ) : null}
          {reindexWarning ? (
            <p className="text-[12px] text-[hsl(var(--swf-warning))]">
              修改切片方式或词典后，库里所有文档会重新建索引，期间检索结果可能不完整
            </p>
          ) : null}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-[hsl(var(--border))] px-6 py-4">
          <button
            type="button"
            disabled={saveMutation.isPending}
            onClick={onClose}
            className="rounded-[10px] border border-[hsl(var(--border))] px-3.5 py-2 text-[13px] text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))] disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            disabled={saveMutation.isPending}
            onClick={submit}
            className="flex items-center gap-1.5 rounded-[10px] bg-[hsl(var(--primary))] px-3.5 py-2 text-[13px] text-[hsl(var(--primary-foreground))] disabled:opacity-60"
          >
            {saveMutation.isPending ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : null}
            {editing ? "保存" : "创建并上传文档"}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
