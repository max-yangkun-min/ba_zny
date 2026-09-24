import { type MulticaRuntime, type ProdAgentCatalogSolution, prodSolutionApi } from "@/agent"
import { IconPickerPopover } from "@/components/common/IconPickerPopover"
import { queryKeys } from "@/lib/query-keys"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@blade-hq/ui/composites/select"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { ChevronDown, X } from "lucide-react"
import { useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { SegmentedTabs } from "../SegmentedTabs"
import { STUDIO_LAYOUT_TYPES } from "./layout-types"
import type { AgentForm, SkillInputMode } from "./use-agent-form"

// 与同一表单里的输入框同高同边框：抵消 SelectTrigger 默认的 h-8、input 色边框与深色半透明底。
const SELECT_TRIGGER_CLASS =
  "w-full rounded-md border-border bg-background px-3 py-2 text-sm data-[size=default]:h-auto focus-visible:ring-2 focus-visible:ring-ring dark:bg-background dark:hover:bg-background"

const INPUT_CLASS =
  "w-full rounded-md border border-border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring"

const SKILL_INPUT_MODES: ReadonlyArray<{ value: SkillInputMode; label: string }> = [
  { value: "external", label: "外部引用" },
  { value: "raw", label: "内嵌" },
]

type FormSection = "basic" | "template" | "init_script" | "skills" | "preview"

/**
 * 创建 / 编辑智能体。表单草稿由页面持有（见 use-agent-form.ts），这里只负责展示与提交。
 * 对话框只能用显式按钮关闭：草稿字段很多，不能被 Esc / 点外部意外丢掉。
 */
export function AgentEditorDialog({
  open,
  onOpenChange,
  form,
  editingRecordId,
  catalogSolutions,
  runtimes,
  onCreated,
  onUpdated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  form: AgentForm
  editingRecordId: string | null
  catalogSolutions: ProdAgentCatalogSolution[]
  runtimes: MulticaRuntime[]
  onCreated: () => void
  onUpdated: () => void
}) {
  const queryClient = useQueryClient()
  const isEditMode = editingRecordId !== null
  const [showSolutionOptions, setShowSolutionOptions] = useState(false)
  const skillSearchAnchorRef = useRef<HTMLDivElement | null>(null)
  const sectionRefs = {
    basic: useRef<HTMLDivElement | null>(null),
    template: useRef<HTMLDivElement | null>(null),
    init_script: useRef<HTMLDivElement | null>(null),
    skills: useRef<HTMLDivElement | null>(null),
    preview: useRef<HTMLDivElement | null>(null),
  }

  const runtimeProviderOptions = useMemo(() => {
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of runtimes) {
      const provider = String(item.provider ?? item.provider_name ?? item.name ?? "").trim().toLowerCase()
      if (!provider || seen.has(provider)) continue
      seen.add(provider)
      out.push(provider)
    }
    return out
  }, [runtimes])

  const selectedRuntime = useMemo<MulticaRuntime | null>(() => {
    const target = form.runtimeProvider.trim().toLowerCase()
    if (!target) return null
    return (
      runtimes.find((item) => {
        const candidates = [item.provider, item.provider_name, item.name]
        return candidates.some(
          (val) => typeof val === "string" && val.trim().toLowerCase().includes(target),
        )
      }) ?? null
    )
  }, [runtimes, form.runtimeProvider])

  const createMutation = useMutation({
    mutationFn: () => {
      const { skills, skillsDataRaw, previewUrls } = form.buildSubmission()
      return prodSolutionApi.createProdAgent({
        name: form.name.trim(),
        icon: form.icon.trim(),
        agent_id: null,
        solution_id: form.solutionId,
        biz_role_id: form.bizRoleId || "default",
        agent_template: form.agentTemplate,
        initial_mode: form.initialMode || null,
        skills,
        skills_data: skillsDataRaw,
        init_script: form.initScript,
        layout_type: form.layoutType || "default",
        preview_urls: previewUrls,
        runtime_provider: form.runtimeProvider.trim().toLowerCase(),
        visibility: "public",
        instructions: "",
      })
    },
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.prodAgents.list })
      if (created.create_warning) {
        toast.warning(created.create_warning)
      }
      onCreated()
    },
  })
  const updateMutation = useMutation({
    mutationFn: (recordId: string) => {
      const { skills, skillsDataRaw, previewUrls } = form.buildSubmission()
      return prodSolutionApi.updateProdAgent(recordId, {
        name: form.name.trim(),
        icon: form.icon.trim(),
        solution_id: form.solutionId.trim(),
        biz_role_id: form.bizRoleId.trim() || "default",
        agent_template: form.agentTemplate,
        initial_mode: form.initialMode || null,
        skills,
        skills_data: skillsDataRaw,
        init_script: form.initScript,
        layout_type: form.layoutType || "default",
        preview_urls: previewUrls,
        runtime_provider: form.runtimeProvider.trim().toLowerCase(),
      })
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.prodAgents.list })
      onUpdated()
    },
  })

  function scrollToSection(target: FormSection) {
    sectionRefs[target].current?.scrollIntoView({ behavior: "smooth", block: "start" })
  }

  const editingRawSkill =
    form.editingRawSkillIndex !== null ? form.rawSkillRows[form.editingRawSkillIndex] : undefined
  const skillSuggestionsOpen = form.skillSearchLoading || form.skillOptions.length > 0

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          showCloseButton={false}
          className="w-full max-w-6xl p-5"
          // 模板/技能/初始化脚本/预览地址这些字段是本地草稿，只有显式关闭才提交/丢弃；
          // 之前手写的遮罩本来就没接点击外部/Esc 关闭，不能让 Radix 默认接管。
          onEscapeKeyDown={(event) => event.preventDefault()}
          onPointerDownOutside={(event) => event.preventDefault()}
        >
          <div className="flex items-center justify-between">
            <DialogTitle className="text-lg font-medium">{isEditMode ? "编辑智能体" : "创建智能体（初版）"}</DialogTitle>
            <button
              type="button"
              className="rounded-md p-1 text-muted-foreground hover:bg-muted"
              onClick={() => onOpenChange(false)}
              aria-label="关闭"
            >
              <X size={16} />
            </button>
          </div>
          <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-[220px_minmax(0,1fr)]">
            <aside className="rounded-md border border-border bg-background p-3">
              <div className="space-y-0 text-sm">
                <button type="button" className="block w-full py-2 text-left hover:text-primary" onClick={() => scrollToSection("basic")}>基本</button>
                <div className="border-t border-border" />
                <button type="button" className="block w-full py-2 text-left hover:text-primary" onClick={() => scrollToSection("template")}>智能体模板</button>
                <div className="border-t border-border" />
                <button type="button" className="block w-full py-2 text-left hover:text-primary" onClick={() => scrollToSection("skills")}>技能</button>
                <div className="border-t border-border" />
                <button type="button" className="block w-full py-2 text-left hover:text-primary" onClick={() => scrollToSection("init_script")}>初始化脚本</button>
                <div className="border-t border-border" />
                <button type="button" className="block w-full py-2 text-left hover:text-primary" onClick={() => scrollToSection("preview")}>预览地址</button>
              </div>
              <div className="mt-6 space-y-2">
                <button type="button" className="w-full rounded-md border border-border px-3 py-2 text-sm" onClick={() => onOpenChange(false)}>取消</button>
                <button
                  type="button"
                  className="w-full rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50"
                  disabled={
                    (isEditMode ? updateMutation.isPending : createMutation.isPending)
                    || !form.name.trim()
                    || !form.solutionId.trim()
                    || !form.runtimeProvider.trim()
                  }
                  onClick={() => {
                    if (isEditMode && editingRecordId) {
                      updateMutation.mutate(editingRecordId)
                      return
                    }
                    createMutation.mutate()
                  }}
                >
                  {isEditMode
                    ? (updateMutation.isPending ? "保存中..." : "保存修改")
                    : (createMutation.isPending ? "创建中..." : "确认创建")}
                </button>
              </div>
            </aside>

            <div className="max-h-[72vh] overflow-y-auto rounded-md border border-border bg-background p-3">
              <div ref={sectionRefs.basic} className="grid scroll-mt-2 grid-cols-1 gap-3 lg:grid-cols-3">
                <div className="lg:col-span-3 text-sm font-medium">基本</div>
                <div className="lg:col-span-2">
                  <span className="mb-1 block text-xs text-muted-foreground">名称</span>
                  <div className="flex items-center gap-2">
                    <IconPickerPopover value={form.icon} onChange={form.setIcon} allowNone />
                    <input className={INPUT_CLASS} value={form.name} onChange={(e) => form.setName(e.target.value)} placeholder="智能体名称" required />
                  </div>
                </div>
                <div>
                  <span className="mb-1 block text-xs text-muted-foreground">Solution</span>
                  <Popover open={showSolutionOptions} onOpenChange={setShowSolutionOptions}>
                    <PopoverAnchor asChild>
                      <div className="relative">
                        <input
                          className={`${INPUT_CLASS} pr-9`}
                          value={form.solutionId}
                          onChange={(e) => form.handleSolutionChange(e.target.value.trim())}
                          placeholder="请输入 solution_id"
                          onFocus={() => setShowSolutionOptions(false)}
                        />
                        <PopoverTrigger asChild>
                          <button
                            type="button"
                            className="absolute right-1 top-1/2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-muted"
                            aria-label="选择已有方案"
                          >
                            <ChevronDown size={14} />
                          </button>
                        </PopoverTrigger>
                      </div>
                    </PopoverAnchor>
                    <PopoverContent
                      align="start"
                      sideOffset={2}
                      className="max-h-44 w-(--radix-popover-trigger-width) gap-0 overflow-auto rounded-md border border-border bg-background p-0 shadow-lg ring-0"
                    >
                      {catalogSolutions.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          className="flex w-full items-center justify-between px-3 py-2 text-left text-sm hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                          onClick={() => {
                            form.handleSolutionChange(item.id)
                            setShowSolutionOptions(false)
                          }}
                        >
                          <span className="truncate">{item.name}</span>
                          <span className="ml-2 truncate text-xs text-muted-foreground">
                            {item.id}
                          </span>
                        </button>
                      ))}
                    </PopoverContent>
                  </Popover>
                </div>
                <div>
                  <span className="mb-1 block text-xs text-muted-foreground">BizRole</span>
                  <input
                    className={INPUT_CLASS}
                    value={form.bizRoleId}
                    onChange={(e) => form.setBizRoleId(e.target.value)}
                    placeholder="default"
                  />
                </div>
                <div>
                  <span className="mb-1 block text-xs text-muted-foreground">运行时提供方（runtime_provider）</span>
                  <Select value={form.runtimeProvider} onValueChange={form.setRuntimeProvider}>
                    <SelectTrigger className={SELECT_TRIGGER_CLASS}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent position="popper">
                      {(runtimeProviderOptions.length > 0 ? runtimeProviderOptions : ["bladeai"]).map((provider) => (
                        <SelectItem key={provider} value={provider}>{provider}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <div className="mt-1 text-[11px] text-muted-foreground">
                    解析得到 runtime_id：{selectedRuntime?.id ?? "未匹配"}
                  </div>
                </div>
                <div>
                  <span className="mb-1 block text-xs text-muted-foreground">初始模式（initial_mode）</span>
                  <Select value={form.initialMode} onValueChange={form.setInitialMode}>
                    <SelectTrigger className={SELECT_TRIGGER_CLASS}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent position="popper">
                      <SelectItem value="executing">executing</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <span className="mb-1 block text-xs text-muted-foreground">布局类型（layout_type）</span>
                  <Select value={form.layoutType} onValueChange={form.setLayoutType}>
                    <SelectTrigger className={SELECT_TRIGGER_CLASS}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent position="popper">
                      {STUDIO_LAYOUT_TYPES.map((item) => (
                        <SelectItem key={item.id} value={item.id}>{item.id}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div ref={sectionRefs.template} className="mt-4 scroll-mt-2 space-y-2">
                <div className="text-sm font-medium">智能体模板</div>
                <div>
                  <textarea className={`${INPUT_CLASS} font-mono`} rows={6} value={form.agentTemplate} onChange={(e) => form.setAgentTemplate(e.target.value)} />
                </div>
              </div>

              <div ref={sectionRefs.skills} className="mt-4 scroll-mt-2">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <div className="text-sm font-medium">技能</div>
                  <SegmentedTabs
                    aria-label="技能来源"
                    value={form.skillInputMode}
                    onValueChange={form.setSkillInputMode}
                    items={SKILL_INPUT_MODES}
                    className="flex gap-2 rounded-none border-0 p-0"
                    itemClassName="rounded-md border border-border px-2.5 py-1 text-foreground hover:text-foreground data-[state=on]:border-0 data-[state=on]:bg-primary data-[state=on]:text-primary-foreground data-[state=on]:hover:bg-primary data-[state=on]:hover:text-primary-foreground"
                  />
                </div>
                {form.skillInputMode === "external" ? (
                  <Popover
                    open={skillSuggestionsOpen}
                    onOpenChange={(nextOpen) => {
                      if (!nextOpen) form.dismissSkillOptions()
                    }}
                  >
                    <PopoverAnchor asChild>
                      <div ref={skillSearchAnchorRef}>
                        <div className="flex min-h-10 flex-wrap items-center gap-2 rounded-md border border-border bg-background p-2">
                          {form.visibleSelectedSkills.map((skillId) => (
                            <span
                              key={skillId}
                              className="inline-flex items-center gap-1 rounded-full border border-border bg-accent px-2 py-1 text-xs text-foreground"
                            >
                              <span>{skillId}</span>
                              <button
                                type="button"
                                className="rounded-full p-0.5 hover:bg-background"
                                onClick={() => form.removeSkill(skillId)}
                                aria-label={`移除 ${skillId}`}
                              >
                                <X size={12} aria-hidden="true" />
                              </button>
                            </span>
                          ))}
                          <input
                            className="h-8 min-w-[220px] flex-1 rounded-md border border-border bg-background px-2.5 text-sm outline-none focus:ring-2 focus:ring-ring"
                            placeholder={form.visibleSelectedSkills.length === 0 ? "搜索 skill（例如 sf_module）" : "继续输入搜索并添加"}
                            value={form.skillQuery}
                            onChange={(e) => form.setSkillQuery(e.target.value)}
                            onKeyDown={(event) => {
                              if (event.key !== "Enter") return
                              event.preventDefault()
                              if (form.skillOptions.length > 0) {
                                form.addSkill(form.skillOptions[0]?.skillId ?? "")
                                return
                              }
                              form.addSkill(form.skillQuery)
                            }}
                          />
                        </div>
                        {form.visibleSelectedSkills.length === 0 ? (
                          <div className="mt-2 text-xs text-muted-foreground">暂无已选技能</div>
                        ) : null}
                      </div>
                    </PopoverAnchor>
                    <PopoverContent
                      align="start"
                      sideOffset={4}
                      // 联想列表跟着输入走：打开时焦点留在输入框，点输入区不算「点外部」。
                      onOpenAutoFocus={(event) => event.preventDefault()}
                      onInteractOutside={(event) => {
                        if (skillSearchAnchorRef.current?.contains(event.target as Node)) event.preventDefault()
                      }}
                      className="max-h-40 w-(--radix-popover-trigger-width) gap-0 overflow-auto rounded-md border border-border bg-background p-0 shadow-lg ring-0"
                    >
                      {form.skillSearchLoading && (
                        <p className="px-3 py-2 text-xs text-muted-foreground">搜索中...</p>
                      )}
                      {!form.skillSearchLoading &&
                        form.skillOptions.map((item) => (
                          <button
                            key={item.skillId}
                            type="button"
                            className="flex w-full items-center justify-between px-3 py-2 text-left text-sm text-foreground hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                            onClick={() => form.addSkill(item.skillId)}
                          >
                            <span className="truncate">{item.skillId}</span>
                            {item.displayName ? (
                              <span className="ml-2 truncate text-xs text-muted-foreground">
                                {item.displayName}
                              </span>
                            ) : null}
                          </button>
                        ))}
                    </PopoverContent>
                  </Popover>
                ) : (
                  <div className="rounded-md border border-border bg-background p-2 space-y-2">
                    <div className="flex min-h-10 flex-wrap items-center gap-2">
                      {form.rawSkillRows
                        .map((row, index) => ({ row, index }))
                        .filter(({ row }) => row.name.trim() || row.content.trim())
                        .map(({ row, index }) => (
                          <button
                            key={`${index}-raw-skill-chip`}
                            type="button"
                            className={`inline-flex items-center gap-1 rounded-full border px-2 py-1 text-xs ${
                              form.editingRawSkillIndex === index
                                ? "border-primary bg-accent text-foreground"
                                : "border-border bg-accent text-foreground"
                            }`}
                            onClick={() => form.setEditingRawSkillIndex(index)}
                          >
                            <span>{row.name.trim() || `skill-${index + 1}`}</span>
                          </button>
                        ))}
                      {form.rawSkillRows.every((row) => !row.name.trim() && !row.content.trim()) ? (
                        <span className="text-xs text-muted-foreground">暂无原文技能</span>
                      ) : null}
                      <button
                        type="button"
                        className="inline-flex h-6 w-6 items-center justify-center rounded-full border border-border bg-card text-sm"
                        onClick={() => {
                          form.addRawSkillRow()
                          form.setEditingRawSkillIndex(form.rawSkillRows.length)
                        }}
                        aria-label="添加 Skill"
                      >
                        +
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <div ref={sectionRefs.init_script} className="mt-4 scroll-mt-2 space-y-2">
                <div className="text-sm font-medium">初始化脚本</div>
                <div>
                  <textarea className={`${INPUT_CLASS} font-mono`} rows={4} value={form.initScript} onChange={(e) => form.setInitScript(e.target.value)} />
                </div>
              </div>

              <div ref={sectionRefs.preview} className="mt-4 scroll-mt-2">
                <div className="mb-2 flex items-center justify-between">
                  <div className="text-sm font-medium">预览地址</div>
                  <button
                    type="button"
                    className="inline-flex h-6 w-6 items-center justify-center rounded-full border border-border bg-card text-sm"
                    onClick={form.addPreviewRow}
                    aria-label="新增地址"
                  >
                    +
                  </button>
                </div>
                <div className="rounded-md border border-border bg-background p-2 space-y-2">
                  {form.previewRows.map((row, index) => (
                    <div
                      key={`${index}-preview-row`}
                      className="grid grid-cols-1 gap-2 rounded-md border border-border bg-card p-2 lg:grid-cols-[1fr_2fr_auto]"
                    >
                      <input
                        className="rounded-md border border-border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring"
                        placeholder="名称"
                        value={row.name}
                        onChange={(e) => form.setPreviewField(index, "name", e.target.value)}
                      />
                      <input
                        className="rounded-md border border-border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring"
                        placeholder="https://..."
                        value={row.url}
                        onChange={(e) => form.setPreviewField(index, "url", e.target.value)}
                      />
                      <button
                        type="button"
                        className="rounded-md border border-border bg-background px-2 py-1 text-xs"
                        onClick={() => form.removePreviewRow(index)}
                      >
                        删除
                      </button>
                    </div>
                  ))}
                </div>
              </div>
              {createMutation.isError ? (
                <div className="mt-3 text-xs text-red-500">{createMutation.error.message}</div>
              ) : null}
            </div>
          </div>
        </DialogContent>
      </Dialog>
      <Dialog
        open={open && editingRawSkill !== undefined}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) form.setEditingRawSkillIndex(null)
        }}
      >
        <DialogContent showCloseButton={false} className="w-full max-w-2xl p-4">
          {form.editingRawSkillIndex !== null && editingRawSkill ? (
            <RawSkillEditor
              index={form.editingRawSkillIndex}
              name={editingRawSkill.name}
              content={editingRawSkill.content}
              form={form}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  )
}

function RawSkillEditor({
  index,
  name,
  content,
  form,
}: {
  index: number
  name: string
  content: string
  form: AgentForm
}) {
  return (
    <>
      <div className="mb-3 flex items-center justify-between">
        <DialogTitle className="text-sm font-medium">编辑原文技能</DialogTitle>
        <button
          type="button"
          className="rounded-md p-1 text-muted-foreground hover:bg-muted"
          onClick={() => form.setEditingRawSkillIndex(null)}
          aria-label="关闭"
        >
          <X size={16} />
        </button>
      </div>
      <div className="space-y-2">
        <input
          className={INPUT_CLASS}
          placeholder="skill name"
          value={name}
          onChange={(e) => form.setRawSkillField(index, "name", e.target.value)}
        />
        <textarea
          className={`${INPUT_CLASS} font-mono`}
          rows={10}
          placeholder="skill content"
          value={content}
          onChange={(e) => form.setRawSkillField(index, "content", e.target.value)}
        />
        <div className="flex justify-between">
          <button
            type="button"
            className="rounded-md border border-border bg-background px-3 py-1.5 text-xs"
            onClick={() => form.removeRawSkillRow(index)}
          >
            删除
          </button>
          <button
            type="button"
            className="rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground"
            onClick={() => form.setEditingRawSkillIndex(null)}
          >
            完成
          </button>
        </div>
      </div>
    </>
  )
}
