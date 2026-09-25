import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import { Check, Loader2, Sparkles } from "lucide-react"
import { useMemo, useState } from "react"
import type { InputModelOption as ModelOption } from "../chat/runtime/input-services"
import { useModelCatalog } from "./services"

export type ModelSelectorProps = {
  value: string
  onValueChange: (model: string) => void
  disabled?: boolean
  compact?: boolean
  placement?: "top" | "bottom"
}

const inputModalityLabels: Record<string, string> = {
  text: "文本",
  image: "图片",
  file: "文件",
  audio: "音频",
  video: "视频",
}

export function getInputModalities(model: ModelOption): string[] {
  const values =
    model.inputModalities !== undefined
      ? model.inputModalities
      : model.supportsImage
        ? ["text", "image"]
        : ["text"]

  const normalized = values
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value.length > 0)

  return Array.from(new Set(normalized))
}

function formatInputModalities(model: ModelOption): string {
  const modalities = getInputModalities(model)
  if (modalities.length === 0) return "无输入能力"
  return modalities
    .map((value) => inputModalityLabels[value] ?? value)
    .join("、")
}

export function ModelSelector({
  value,
  onValueChange,
  disabled = false,
  compact = false,
  placement = "bottom",
}: ModelSelectorProps) {
  const { models, defaultModel, isLoading, isFetching, refresh } = useModelCatalog()
  const [isOpen, setIsOpen] = useState(false)
  const [query, setQuery] = useState("")
  // 窄屏（<768px）下候选列表不跟随触发器，而是铺满视口底部（左右、底部各留 8px）。
  // 打开时判定一次，用一个贴着视口底边的虚拟锚点让弹层向上展开并与锚点同宽。
  const [mobileAnchor, setMobileAnchor] = useState<{
    current: { getBoundingClientRect: () => DOMRect }
  } | null>(null)

  function handleOpenChange(open: boolean) {
    setIsOpen(open)
    if (!open) return
    const isNarrow = window.matchMedia?.("(max-width: 767px)").matches ?? false
    if (isNarrow) {
      const rect = new DOMRect(8, window.innerHeight - 8, window.innerWidth - 16, 0)
      setMobileAnchor({ current: { getBoundingClientRect: () => rect } })
    } else {
      setMobileAnchor(null)
    }
    void refresh()
  }

  const filteredModels = useMemo(() => {
    const normalized = query.trim().toLowerCase()
    if (!normalized) return models
    return models.filter(
      (model) => {
        const inputLabel = formatInputModalities(model).toLowerCase()
        return (
          model.id.toLowerCase().includes(normalized) ||
          model.label.toLowerCase().includes(normalized) ||
          inputLabel.includes(normalized)
        )
      },
    )
  }, [models, query])

  const canSelect = models.length > 0
  const selectedModel = models.find((model) => model.id === value)
  const defaultModelOption = models.find((model) => model.id === defaultModel)
  const selectedUnavailable = !!value.trim() && !selectedModel
  const selectedLabel = selectedModel?.label
  const defaultLabel = defaultModelOption?.label
  const label = isLoading
    ? "正在加载模型..."
    : selectedLabel || value.trim() || defaultLabel || (models.length === 0 ? "无可用模型" : "未连接到模型")
  const activeModel = selectedModel ?? (value.trim() ? undefined : defaultModelOption)
  const activeInputLabel = activeModel ? formatInputModalities(activeModel) : ""
  const selectorTitle = selectedUnavailable
    ? `${label}，当前模型目录中不可用`
    : activeInputLabel
      ? `${label}，支持输入：${activeInputLabel}`
      : label
  if (!canSelect) {
    return (
      <div
        className={`flex min-w-0 items-center gap-1 rounded-lg py-[5px] text-muted-foreground ${compact ? "ml-auto px-1.5" : "px-2.5"}`}
        title={selectorTitle}
      >
        {isLoading ? (
          <Loader2 size={14} className="animate-spin" aria-hidden="true" />
        ) : compact ? null : (
          // compact 用于「+」菜单的「模型」行，行首已有图标，触发器内不再重复。
          <Sparkles size={14} aria-hidden="true" />
        )}
        <span
          className={`min-w-0 truncate whitespace-nowrap text-xs ${compact ? "" : "max-w-[180px]"}`}
        >
          {label}
        </span>
        {selectedUnavailable ? (
          <span className="shrink-0 rounded border border-destructive/40 px-1 py-0 text-[10px] leading-4 text-destructive">
            当前不可用
          </span>
        ) : null}
      </div>
    )
  }

  return (
    <div className={`relative min-w-0 ${compact ? "ml-auto" : ""}`}>
      <Popover open={isOpen} onOpenChange={handleOpenChange}>
        {mobileAnchor ? <PopoverAnchor virtualRef={mobileAnchor} /> : null}
        {/* w-full：button 的宽度按 fit-content 算，下限是 min-content，父容器的 min-w-0 压不住它，
            长模型名会把整个触发器顶出「+」菜单。显式 100% 才会退回父容器宽度让文字截断。 */}
        <PopoverTrigger asChild>
          <button
            type="button"
            disabled={disabled}
            className={`flex w-full min-w-0 items-center gap-1 rounded-lg py-[5px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 ${compact ? "px-1.5" : "px-2.5"}`}
            title={selectorTitle}
          >
            {compact ? null : <Sparkles size={14} aria-hidden="true" />}
            {/* compact 不设 max-w：让模型名吃满「模型」标签右侧的整段空间，短名自然收缩、长名截断。 */}
            <span
              className={`min-w-0 truncate whitespace-nowrap text-xs ${compact ? "" : "max-w-[180px]"}`}
            >
              {label}
            </span>
            {activeInputLabel ? (
              <span className="shrink-0 rounded border border-border px-1 py-0 text-[10px] leading-4 text-muted-foreground">
                {activeInputLabel}
              </span>
            ) : null}
            {selectedUnavailable ? (
              <span className="shrink-0 rounded border border-destructive/40 px-1 py-0 text-[10px] leading-4 text-destructive">
                当前不可用
              </span>
            ) : null}
          </button>
        </PopoverTrigger>

        {/* 首选方向由 placement 决定，空间不够时 Radix 自动翻到另一侧；列表最高 220px，
            且不超过所在一侧的可用高度减去筛选区（49px）。打开时不抢焦点，保持焦点在触发器上。 */}
        <PopoverContent
          side={mobileAnchor ? "top" : placement}
          align={mobileAnchor ? "start" : compact ? "end" : "start"}
          sideOffset={mobileAnchor ? 0 : 8}
          collisionPadding={8}
          onOpenAutoFocus={(event) => event.preventDefault()}
          className={`block gap-0 overflow-hidden rounded-xl border border-border bg-popover p-0 text-base text-foreground shadow-[var(--swf-shadow-overlay)] ring-0 ${
            mobileAnchor ? "w-(--radix-popover-trigger-width)" : "w-[380px]"
          }`}
        >
          <div className="border-b border-border p-2">
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="筛选模型..."
              className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground outline-none placeholder:text-muted-foreground focus:border-ring"
            />
            {selectedUnavailable ? (
              <p className="px-1 pt-2 text-[11px] leading-4 text-destructive">
                当前会话模型不可用。请在下方选择一个模型，选中后会在下次发送时切换。
              </p>
            ) : null}
          </div>
          <div
            className="overflow-y-auto p-1"
            style={{ maxHeight: "min(220px, max(0px, calc(var(--radix-popover-content-available-height) - 49px)))" }}
          >
            {isFetching ? (
              <output
                className="flex items-center justify-center gap-2 px-3 py-6 text-xs text-muted-foreground"
              >
                <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                正在加载候选模型...
              </output>
            ) : filteredModels.length === 0 ? (
              <div className="px-3 py-2 text-xs text-muted-foreground">
                没有匹配的模型
              </div>
            ) : (
              filteredModels.map((model) => {
                const inputLabel = formatInputModalities(model)
                const title =
                  model.id === model.label
                    ? `${model.id}，支持输入：${inputLabel}`
                    : `${model.label} (${model.id})，支持输入：${inputLabel}`

                return (
                  <button
                    key={model.id}
                    type="button"
                    onClick={() => {
                      onValueChange(model.id)
                      setIsOpen(false)
                      setQuery("")
                    }}
                    className={`flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-xs transition-colors ${
                      model.id === value
                        ? "bg-accent text-foreground"
                        : "text-muted-foreground hover:bg-accent hover:text-foreground"
                    }`}
                    title={title}
                  >
                    <span className="min-w-0 truncate">{model.label}</span>
                    <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
                      {inputLabel}
                      {model.id === value ? (
                        <Check size={13} aria-label="已选择" />
                      ) : null}
                    </span>
                  </button>
                )
              })
            )}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  )
}
