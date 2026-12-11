import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import { composerPopoverSide } from "@blade-hq/ui/lib/composer-popover-side"
import { Check, ChevronDown, Loader2, RotateCw, Sparkles } from "lucide-react"
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react"
import type { InputModelOption as ModelOption } from "../chat/runtime/input-services"
import { useModelCatalog } from "./services"

export type ModelSelectorProps = {
  value: string
  onValueChange: (model: string) => void
  disabled?: boolean
  compact?: boolean
  reasoningControl?: ReactNode
  placement?: "top" | "bottom"
  variant?: "default" | "banner"
  onOpenChange?: (open: boolean) => void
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

function ModelCatalogPopoverBody({
  value,
  onSelectModel,
  refreshOnMount = false,
  listMaxHeight,
}: {
  value: string
  onSelectModel: (modelId: string) => void
  refreshOnMount?: boolean
  listMaxHeight?: number
}) {
  const { models, isFetching, refresh } = useModelCatalog()
  const [query, setQuery] = useState("")
  const selectedModel = models.find((model) => model.id === value)
  const selectedUnavailable = !!value.trim() && !selectedModel

  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh once when the banner popover opens
  useEffect(() => {
    if (refreshOnMount) {
      void refresh()
    }
  }, [])

  const filteredModels = useMemo(() => {
    const normalized = query.trim().toLowerCase()
    const matches = models.filter((model) => {
      if (!normalized) return true
      const inputLabel = formatInputModalities(model).toLowerCase()
      return (
        model.id.toLowerCase().includes(normalized) ||
        model.label.toLowerCase().includes(normalized) ||
        inputLabel.includes(normalized)
      )
    })
    return [
      ...matches.filter((model) => model.personal === true),
      ...matches.filter((model) => model.personal !== true),
    ]
  }, [models, query])

  return (
    <>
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
        style={{
          maxHeight: listMaxHeight != null
            ? listMaxHeight
            : "min(220px, max(0px, calc(var(--radix-popover-content-available-height) - 49px)))",
        }}
      >
        {isFetching ? (
          <output className="flex items-center justify-center gap-2 px-3 py-6 text-xs text-muted-foreground">
            <Loader2 size={14} className="animate-spin" aria-hidden="true" />
            正在加载候选模型...
          </output>
        ) : models.length === 0 ? (
          <div className="flex items-center justify-between gap-2 px-3 py-3 text-xs text-muted-foreground">
            <span>当前暂无可用模型</span>
            <button
              type="button"
              onClick={() => void refresh()}
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground transition-colors hover:bg-accent"
            >
              <RotateCw size={12} aria-hidden="true" />
              重新加载
            </button>
          </div>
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
                onClick={() => onSelectModel(model.id)}
                className={`flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-xs transition-colors ${
                  model.id === value
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground"
                }`}
                title={title}
              >
                <span className="min-w-0 truncate">
                  {model.label}
                  {model.personal ? (
                    <span className="ml-1.5 rounded border border-border/70 bg-background/80 px-1 py-0.5 text-[10px] font-normal text-muted-foreground">
                      我的
                    </span>
                  ) : null}
                </span>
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
    </>
  )
}

function BannerModelSelector({
  value,
  onValueChange,
  disabled = false,
  onOpenChange,
}: Omit<ModelSelectorProps, "variant" | "compact">) {
  const [isOpen, setIsOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [menuBox, setMenuBox] = useState({ side: "bottom" as const, maxHeight: 320 })
  const [mobileAnchor, setMobileAnchor] = useState<{
    current: { getBoundingClientRect: () => DOMRect }
  } | null>(null)

  function handleOpenChange(open: boolean) {
    setIsOpen(open)
    onOpenChange?.(open)
    if (!open) return
    const isNarrow = window.matchMedia?.("(max-width: 767px)").matches ?? false
    if (isNarrow) {
      const rect = new DOMRect(8, window.innerHeight - 8, window.innerWidth - 16, 0)
      setMobileAnchor({ current: { getBoundingClientRect: () => rect } })
    } else {
      setMobileAnchor(null)
      const rect = triggerRef.current?.getBoundingClientRect()
      if (rect) setMenuBox(composerPopoverSide(rect, 8))
    }
  }

  return (
    <div className="relative shrink-0">
      <Popover open={isOpen} onOpenChange={handleOpenChange}>
        {mobileAnchor ? <PopoverAnchor virtualRef={mobileAnchor} /> : null}
        <PopoverTrigger asChild>
          <button
            ref={triggerRef}
            type="button"
            disabled={disabled}
            aria-label="选择模型"
            title="选择或切换可用模型"
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[hsl(var(--destructive))]/25 bg-[hsl(var(--background))] px-2.5 py-1 text-xs font-medium text-[hsl(var(--foreground))] shadow-2xs transition-colors hover:border-[hsl(var(--destructive))]/45 hover:bg-[hsl(var(--accent))] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Sparkles size={13} className="shrink-0 text-[hsl(var(--destructive))]" aria-hidden="true" />
            <span className="whitespace-nowrap">选择模型</span>
            <ChevronDown size={13} className="shrink-0 text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
          </button>
        </PopoverTrigger>
        {isOpen ? (
          <PopoverContent
            side={mobileAnchor ? "top" : menuBox.side}
            align={mobileAnchor ? "start" : "end"}
            sideOffset={mobileAnchor ? 0 : 8}
            avoidCollisions={Boolean(mobileAnchor)}
            collisionPadding={8}
            onOpenAutoFocus={(event) => event.preventDefault()}
            style={mobileAnchor ? undefined : { maxHeight: menuBox.maxHeight }}
            className={`block gap-0 overflow-hidden rounded-xl border border-border bg-popover p-0 text-base text-foreground shadow-[var(--swf-shadow-overlay)] ring-0 ${
              mobileAnchor ? "w-(--radix-popover-trigger-width)" : "w-[380px]"
            }`}
          >
            <ModelCatalogPopoverBody
              value={value}
              refreshOnMount
              listMaxHeight={mobileAnchor ? undefined : Math.min(220, Math.max(0, menuBox.maxHeight - 49))}
              onSelectModel={(modelId) => {
                onValueChange(modelId)
                handleOpenChange(false)
              }}
            />
          </PopoverContent>
        ) : null}
      </Popover>
    </div>
  )
}

export function ModelSelector(props: ModelSelectorProps) {
  if (props.variant === "banner") {
    return (
      <BannerModelSelector
        value={props.value}
        onValueChange={props.onValueChange}
        disabled={props.disabled}
        placement={props.placement}
        onOpenChange={props.onOpenChange}
      />
    )
  }
  return <StandardModelSelector {...props} />
}

function StandardModelSelector({
  value,
  onValueChange,
  disabled = false,
  compact = false,
  onOpenChange,
  reasoningControl,
}: ModelSelectorProps) {
  const { models, defaultModel, isLoading, refresh } = useModelCatalog()
  const [isOpen, setIsOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [menuBox, setMenuBox] = useState({ side: "bottom" as const, maxHeight: 320 })
  const [mobileAnchor, setMobileAnchor] = useState<{
    current: { getBoundingClientRect: () => DOMRect }
  } | null>(null)

  function handleOpenChange(open: boolean) {
    setIsOpen(open)
    onOpenChange?.(open)
    if (!open) return
    const isNarrow = window.matchMedia?.("(max-width: 767px)").matches ?? false
    if (isNarrow) {
      const rect = new DOMRect(8, window.innerHeight - 8, window.innerWidth - 16, 0)
      setMobileAnchor({ current: { getBoundingClientRect: () => rect } })
    } else {
      setMobileAnchor(null)
      const rect = triggerRef.current?.getBoundingClientRect()
      if (rect) setMenuBox(composerPopoverSide(rect, 8))
    }
    void refresh()
  }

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
        <PopoverTrigger asChild>
          <button
            ref={triggerRef}
            type="button"
            disabled={disabled}
            className={`flex w-full min-w-0 items-center gap-1 rounded-lg py-[5px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 ${compact ? "px-1.5" : "px-2.5"}`}
            title={selectorTitle}
          >
            {compact ? null : <Sparkles size={14} aria-hidden="true" />}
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

        <PopoverContent
          side={mobileAnchor ? "top" : menuBox.side}
          align={mobileAnchor ? "start" : compact ? "end" : "start"}
          sideOffset={mobileAnchor ? 0 : 8}
          avoidCollisions={Boolean(mobileAnchor)}
          collisionPadding={8}
          onOpenAutoFocus={(event) => event.preventDefault()}
          style={mobileAnchor ? undefined : { maxHeight: menuBox.maxHeight }}
          className={`block gap-0 overflow-hidden rounded-xl border border-border bg-popover p-0 text-base text-foreground shadow-[var(--swf-shadow-overlay)] ring-0 ${
            mobileAnchor ? "w-(--radix-popover-trigger-width)" : "w-[380px]"
          }`}
        >
          {reasoningControl ? <div className="border-b border-border text-xs">{reasoningControl}</div> : null}
          <ModelCatalogPopoverBody
            value={value}
            listMaxHeight={mobileAnchor ? undefined : Math.min(220, Math.max(0, menuBox.maxHeight - 49))}
            onSelectModel={(modelId) => {
              onValueChange(modelId)
              handleOpenChange(false)
            }}
          />
        </PopoverContent>
      </Popover>
    </div>
  )
}
