import { useEffect, useRef, useState } from "react"
import { useMutation, useQuery } from "@tanstack/react-query"
import { BladeApiError } from "@blade-hq/agent-client"
import { ChevronDown, Loader2 } from "lucide-react"
import { toast } from "sonner"
import { knowledgeApi } from "@/agent/api/registry"
import { isExternalKb } from "@/agent/schemas/knowledge-base"
import type {
  KnowledgeBase,
  KnowledgeBasePlatform,
  KnowledgeBaseSettingsInput,
} from "@/agent/schemas/knowledge-base"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@blade-hq/ui/composites/dialog"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@blade-hq/ui/components/collapsible"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@blade-hq/ui/composites/select"
import { cn } from "@/lib/utils"
import { queryKeys } from "@/lib/query-keys"

/** Select 的值不能是空串，「Blade 内置（本机索引）」用这个占位值表示 platformId = null。 */
const LOCAL_PLATFORM_VALUE = "local"

/**
 * 选中的存放位置是否还在可选列表里。
 * 平台可能在弹窗开着的时候被管理员删掉，留着失效的 id 提交只会换来一句"创建失败"。
 */
export function isPlatformStillAvailable(
  platformId: number | null,
  platforms: readonly KnowledgeBasePlatform[],
): boolean {
  return platformId === null || platforms.some((platform) => platform.id === platformId)
}

/** 表单里跟 bh 字段一一对应的部分，抽出来是为了让请求体的构造可以单独测。 */
export interface KbSettingsForm {
  name: string
  description: string
  autoSearch: boolean
  agentHint: string
  chunkMode: "section" | "fixed"
  userDict: string
}

/**
 * 组装 bh 的建库 / 改设置请求体。
 *
 * 外部库整个不带 chunk_mode / user_dict——那两项是本机索引的参数，传过去 bh 会照收，
 * 但库其实跑在平台上，之后看设置会以为切片方式生效了。platform_id 只在新建时有意义，
 * bh 的 CollectionUpdate 根本不收这个字段。
 */
export function buildKbSettingsPayload(
  form: KbSettingsForm,
  { editing, external, platformId }: { editing: boolean; external: boolean; platformId: number | null },
): KnowledgeBaseSettingsInput {
  const settings: KnowledgeBaseSettingsInput = {
    name: form.name.trim(),
    description: form.description,
    auto_search: form.autoSearch,
    agent_hint: form.agentHint,
    ...(external ? {} : { chunk_mode: form.chunkMode, user_dict: form.userDict }),
  }
  return editing ? settings : { ...settings, platform_id: platformId }
}

/**
 * 新建/编辑知识库共用的设置弹窗（对齐 bh KbCreateDialog 的字段集）：
 * 名称、描述、存放位置、默认检索、助手说明 + 高级里的切片方式与专有名词词典。
 * 上架状态不在这里改——那是 publish/unpublish 状态机，入口在详情页菜单。
 *
 * 存放位置只在新建时能选，且只有管理员在能力中心登记并探测通过外部平台后才出现；
 * 建到外部平台的库由平台侧解析检索，本机的切片方式和词典对它没有意义，所以藏掉高级设置。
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
  // 存放位置：null = Blade 内置本机索引；否则是外部平台 id。只有新建能选。
  const [platformId, setPlatformId] = useState<number | null>(null)

  // 平台列表只在新建时要。编辑模式下库的存放位置已经定了，改不了也不用问 bh。
  const platformsQuery = useQuery({
    queryKey: queryKeys.knowledge.platforms,
    queryFn: ({ signal }) => knowledgeApi.listPlatforms({ signal }),
    enabled: open && !editing,
    staleTime: 60_000,
    // 全局默认关掉了聚焦刷新，这里显式打开：弹窗可能开很久，管理员正好在这期间
    // 删掉平台的话，不刷新就发现不了，下面那段失效检查也就永远不会触发。
    refetchOnWindowFocus: true,
  })
  const platforms = platformsQuery.data ?? []
  // 选中的平台可能在弹窗开着的时候被管理员删掉（列表会随窗口重新聚焦刷新）。
  // 留着失效的 id 提交，bh 会拒，用户只看到"创建失败"；列表整个变空时选择框
  // 还会消失，连改回本机的机会都没有。发现选择失效就退回本机。
  useEffect(() => {
    if (platformsQuery.isSuccess && !isPlatformStillAvailable(platformId, platforms)) {
      setPlatformId(null)
      toast.warning("刚选的存放位置已不可用，已改回 Blade 内置")
    }
  }, [platformId, platforms, platformsQuery.isSuccess])
  // 新建时看选的平台，编辑时看库本身的引擎。
  const external = editing ? isExternalKb(kb) : platformId !== null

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
    setPlatformId(null)
  }, [open, kb])

  const saveMutation = useMutation({
    mutationFn: (settings: KnowledgeBaseSettingsInput) =>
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
    if (!name.trim()) {
      toast.error("先给知识库起个名字")
      return
    }
    // 平台列表还没到手就建，用户可能在「存放位置」出现之前就把库建成了本机的。
    if (!editing && !platformsQuery.isSuccess) {
      toast.error(platformsQuery.isError ? "外部平台列表加载失败，暂时不能建库" : "正在加载存放位置，请稍候")
      return
    }
    saveMutation.mutate(
      buildKbSettingsPayload(
        { name, description, autoSearch, agentHint, chunkMode, userDict },
        { editing, external, platformId },
      ),
    )
  }

  // 编辑模式下改切片/词典会让 bh 静默重建全库索引，提示用户。
  const reindexWarning =
    editing && (chunkMode !== (kb?.chunk_mode === "fixed" ? "fixed" : "section") || userDict !== (kb?.user_dict ?? ""))

  const fieldClass =
    "w-full rounded-[10px] border border-border bg-background px-3 py-2 text-[13px] text-foreground outline-none focus:border-[hsl(var(--swf-border-strong))]"

  return (
    <Dialog open={open} onOpenChange={(next) => (!next && !saveMutation.isPending ? onClose() : undefined)}>
      <DialogContent className="max-w-lg gap-0 p-0">
        <DialogHeader className="border-b border-border px-6 py-4">
          <DialogTitle className="text-[15px]">{editing ? "库设置" : "新建知识库"}</DialogTitle>
          <DialogDescription className="text-[12px]">
            {editing
              ? "改名称、描述和检索方式；上架到市场在详情页的「更多操作」里"
              : "创建后进入详情页上传文档或从网盘导入"}
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[65vh] space-y-4 overflow-y-auto px-6 py-5">
          <label className="block space-y-1.5">
            <span className="text-[13px] font-medium text-foreground">名称</span>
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
            <span className="text-[13px] font-medium text-foreground">描述</span>
            <textarea
              value={description}
              maxLength={2000}
              rows={2}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="这个库放什么内容、给谁用"
              className={cn(fieldClass, "resize-none")}
            />
          </label>
          {!editing && platformsQuery.isError ? (
            <p className="text-[12px] text-[hsl(var(--swf-warning))]">
              外部平台列表加载失败，暂时不能建库。
              <button
                type="button"
                onClick={() => void platformsQuery.refetch()}
                className="ml-1 text-primary hover:underline"
              >
                重试
              </button>
            </p>
          ) : null}
          {!editing && platforms.length > 0 ? (
            <div className="block space-y-1.5">
              <span className="text-[13px] font-medium text-foreground">存放位置</span>
              <Select
                value={platformId === null ? LOCAL_PLATFORM_VALUE : String(platformId)}
                onValueChange={(value) =>
                  setPlatformId(value === LOCAL_PLATFORM_VALUE ? null : Number(value))
                }
              >
                <SelectTrigger
                  aria-label="存放位置"
                  className={cn(
                    fieldClass,
                    "data-[size=default]:h-auto justify-between gap-2 focus-visible:ring-0 dark:bg-background dark:hover:bg-background",
                  )}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={LOCAL_PLATFORM_VALUE}>Blade 内置（本机索引）</SelectItem>
                  {platforms.map((platform) => (
                    <SelectItem key={platform.id} value={String(platform.id)}>
                      {platform.name}（{platform.engine}）
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <span className="block text-[12px] text-muted-foreground">
                {external
                  ? "文档会上传到该平台解析和检索，Blade 只保留一份源文件用于预览。这个库其他用户不可见，但管理员可见（平台管理员和 Blade 管理员）。"
                  : "文档在 Blade 本机切片和检索，不出网。"}
              </span>
            </div>
          ) : null}
          <label className="flex items-start gap-2.5">
            <input
              type="checkbox"
              checked={autoSearch}
              onChange={(event) => setAutoSearch(event.target.checked)}
              className="mt-0.5 h-4 w-4 accent-primary"
            />
            <span className="space-y-0.5">
              <span className="block text-[13px] font-medium text-foreground">参与对话的默认检索</span>
              <span className="block text-[12px] text-muted-foreground">
                关掉后只有在对话里 @ 到它才会被检索
              </span>
            </span>
          </label>
          <label className="block space-y-1.5">
            <span className="text-[13px] font-medium text-foreground">给智能助手的使用说明</span>
            <textarea
              value={agentHint}
              maxLength={2000}
              rows={2}
              onChange={(event) => setAgentHint(event.target.value)}
              placeholder="告诉智能助手什么时候该查这个库（可留空）"
              className={cn(fieldClass, "resize-none")}
            />
          </label>

          {external ? null : (
            <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen} className="space-y-4">
              <CollapsibleTrigger className="flex items-center gap-1 text-[13px] text-muted-foreground hover:text-foreground">
                <ChevronDown
                  size={14}
                  className={cn("transition-transform", advancedOpen ? "" : "-rotate-90")}
                  aria-hidden="true"
                />
                高级设置
              </CollapsibleTrigger>
              <CollapsibleContent>
                <div className="space-y-4 rounded-[10px] border border-border bg-muted/40 p-4">
                  <div className="space-y-1.5">
                    <span className="text-[13px] font-medium text-foreground">切片方式</span>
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
                            className="mt-0.5 accent-primary"
                          />
                          <span>
                            <span className="block text-[13px] text-foreground">{option.label}</span>
                            <span className="block text-[11px] text-muted-foreground">{option.hint}</span>
                          </span>
                        </label>
                      ))}
                    </div>
                  </div>
                  <label className="block space-y-1.5">
                    <span className="text-[13px] font-medium text-foreground">专有名词词典</span>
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
              </CollapsibleContent>
            </Collapsible>
          )}
          {reindexWarning ? (
            <p className="text-[12px] text-[hsl(var(--swf-warning))]">
              修改切片方式或词典后，库里所有文档会重新建索引，期间检索结果可能不完整
            </p>
          ) : null}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-border px-6 py-4">
          <button
            type="button"
            disabled={saveMutation.isPending}
            onClick={onClose}
            className="rounded-[10px] border border-border px-3.5 py-2 text-[13px] text-foreground hover:bg-accent disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            disabled={saveMutation.isPending}
            onClick={submit}
            className="flex items-center gap-1.5 rounded-[10px] bg-primary px-3.5 py-2 text-[13px] text-primary-foreground disabled:opacity-60"
          >
            {saveMutation.isPending ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : null}
            {editing ? "保存" : "创建并上传文档"}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
