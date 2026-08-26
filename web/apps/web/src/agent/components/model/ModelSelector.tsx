import { Check, Loader2, Sparkles } from "lucide-react"
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { ModelOption } from "../../api/resources/models"
import { useModelConfig } from "../../hooks/use-model-preferences"
import {
  type ModelDropdownPlacement,
  resolveModelDropdownLayout,
} from "./model-selector-layout"

type ModelSelectorProps = {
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
  const { models, defaultModel, isLoading, isFetching, refresh } = useModelConfig()
  const [isOpen, setIsOpen] = useState(false)
  const [query, setQuery] = useState("")
  const rootRef = useRef<HTMLDivElement | null>(null)
  const [dropdownLayout, setDropdownLayout] = useState<{
    placement: ModelDropdownPlacement
    listMaxHeight: number
  }>({
    placement,
    listMaxHeight: 220,
  })

  useEffect(() => {
    if (!isOpen) return
    const closeOnPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setIsOpen(false)
      }
    }
    window.addEventListener("pointerdown", closeOnPointerDown)
    return () => window.removeEventListener("pointerdown", closeOnPointerDown)
  }, [isOpen])

  useLayoutEffect(() => {
    if (!isOpen) return

    const updateDropdownLayout = () => {
      const trigger = rootRef.current?.getBoundingClientRect()
      if (!trigger) return

      const nextLayout = resolveModelDropdownLayout(trigger, window.innerHeight, placement)
      setDropdownLayout((current) =>
        current.placement === nextLayout.placement &&
        current.listMaxHeight === nextLayout.listMaxHeight
          ? current
          : nextLayout,
      )
    }

    updateDropdownLayout()
    window.addEventListener("resize", updateDropdownLayout)
    window.addEventListener("scroll", updateDropdownLayout, true)
    return () => {
      window.removeEventListener("resize", updateDropdownLayout)
      window.removeEventListener("scroll", updateDropdownLayout, true)
    }
  }, [isOpen, placement])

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
  const dropdownPosition =
    dropdownLayout.placement === "top"
      ? "bottom-[calc(100%+8px)]"
      : "top-[calc(100%+8px)]"

  if (!canSelect) {
    return (
      <div
        className={`flex min-w-0 items-center gap-1 rounded-lg py-[5px] text-[hsl(var(--muted-foreground))] ${compact ? "ml-auto px-1.5" : "px-2.5"}`}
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
          <span className="shrink-0 rounded border border-[hsl(var(--destructive)/0.4)] px-1 py-0 text-[10px] leading-4 text-[hsl(var(--destructive))]">
            当前不可用
          </span>
        ) : null}
      </div>
    )
  }

  return (
    <div ref={rootRef} className={`relative min-w-0 ${compact ? "ml-auto" : ""}`}>
      {/* w-full：button 的宽度按 fit-content 算，下限是 min-content，父容器的 min-w-0 压不住它，
          长模型名会把整个触发器顶出「+」菜单。显式 100% 才会退回父容器宽度让文字截断。 */}
      <button
        type="button"
        disabled={disabled}
        onClick={() => {
          if (isOpen) {
            setIsOpen(false)
            return
          }
          setIsOpen(true)
          void refresh()
        }}
        className={`flex w-full min-w-0 items-center gap-1 rounded-lg py-[5px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50 ${compact ? "px-1.5" : "px-2.5"}`}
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
          <span className="shrink-0 rounded border border-[hsl(var(--border))] px-1 py-0 text-[10px] leading-4 text-[hsl(var(--muted-foreground))]">
            {activeInputLabel}
          </span>
        ) : null}
        {selectedUnavailable ? (
          <span className="shrink-0 rounded border border-[hsl(var(--destructive)/0.4)] px-1 py-0 text-[10px] leading-4 text-[hsl(var(--destructive))]">
            当前不可用
          </span>
        ) : null}
      </button>

      {isOpen && (
        <div
          className={`absolute z-50 w-[380px] overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] shadow-[var(--swf-shadow-overlay)] ${compact ? "right-0" : "left-0"} ${
            dropdownPosition
          } max-[767px]:fixed max-[767px]:inset-x-2 max-[767px]:bottom-2 max-[767px]:top-auto max-[767px]:w-auto`}
        >
          <div className="border-b border-[hsl(var(--border))] p-2">
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="筛选模型..."
              className="h-8 w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2.5 text-xs text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground))] focus:border-[hsl(var(--ring))]"
            />
            {selectedUnavailable ? (
              <p className="px-1 pt-2 text-[11px] leading-4 text-[hsl(var(--destructive))]">
                当前会话模型不可用。请在下方选择一个模型，选中后会在下次发送时切换。
              </p>
            ) : null}
          </div>
          <div className="overflow-y-auto p-1" style={{ maxHeight: dropdownLayout.listMaxHeight }}>
            {isFetching ? (
              <output
                className="flex items-center justify-center gap-2 px-3 py-6 text-xs text-[hsl(var(--muted-foreground))]"
              >
                <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                正在加载候选模型...
              </output>
            ) : filteredModels.length === 0 ? (
              <div className="px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">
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
                        ? "bg-[hsl(var(--accent))] text-[hsl(var(--foreground))]"
                        : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                    }`}
                    title={title}
                  >
                    <span className="min-w-0 truncate">{model.label}</span>
                    <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-[hsl(var(--muted-foreground))]">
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
        </div>
      )}
    </div>
  )
}
