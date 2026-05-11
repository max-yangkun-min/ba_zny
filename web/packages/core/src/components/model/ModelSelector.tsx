import { Loader2, Sparkles } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { getModelsConfig } from "../../api/models"

type ModelSelectorProps = {
  value: string
  onValueChange: (model: string) => void
  onLoadingChange?: (loading: boolean) => void
  disabled?: boolean
  compact?: boolean
  placement?: "top" | "bottom"
}

export function ModelSelector({
  value,
  onValueChange,
  onLoadingChange,
  disabled = false,
  compact = false,
  placement = "bottom",
}: ModelSelectorProps) {
  const [defaultModel, setDefaultModel] = useState("")
  const [models, setModels] = useState<string[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [isOpen, setIsOpen] = useState(false)
  const [query, setQuery] = useState("")
  const rootRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    let active = true
    setIsLoading(true)
    onLoadingChange?.(true)
    void getModelsConfig()
      .then((config) => {
        if (!active) return
        const nextDefault = config.default.trim()
        const nextModels = config.models.map((model) => model.trim()).filter(Boolean)
        const nextSelected = nextModels.includes(nextDefault)
          ? nextDefault
          : nextModels[0] || nextDefault
        setDefaultModel(nextDefault)
        setModels(nextModels)
        onValueChange(nextSelected)
      })
      .catch(() => {
        if (!active) return
        setDefaultModel("")
        setModels([])
        onValueChange("")
      })
      .finally(() => {
        if (active) {
          setIsLoading(false)
          onLoadingChange?.(false)
        }
      })
    return () => {
      active = false
    }
  }, [onValueChange, onLoadingChange])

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

  const filteredModels = useMemo(() => {
    const normalized = query.trim().toLowerCase()
    if (!normalized) return models
    return models.filter((model) => model.toLowerCase().includes(normalized))
  }, [models, query])

  const canSelect = models.length > 0
  const label = isLoading ? "正在加载模型..." : value.trim() || defaultModel || "未连接到模型"
  const dropdownPosition =
    placement === "top" ? "bottom-[calc(100%+8px)]" : "top-[calc(100%+8px)]"

  if (!canSelect) {
    return (
      <div
        className="flex min-w-0 items-center gap-1 rounded-lg px-2.5 py-[5px] text-[hsl(var(--muted-foreground))]"
        title={label}
      >
        {isLoading ? (
          <Loader2 size={14} className="animate-spin" aria-hidden="true" />
        ) : (
          <Sparkles size={14} aria-hidden="true" />
        )}
        <span className={`whitespace-nowrap text-xs ${compact ? "" : "max-w-[180px]"}`}>
          {label}
        </span>
      </div>
    )
  }

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        disabled={disabled}
        onClick={() => setIsOpen((current) => !current)}
        className="flex min-w-0 items-center gap-1 rounded-lg px-2.5 py-[5px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
        title={label}
      >
        <Sparkles size={14} aria-hidden="true" />
        <span className={`whitespace-nowrap text-xs ${compact ? "" : "max-w-[180px]"}`}>
          {label}
        </span>
      </button>

      {isOpen && (
        <div
          className={`absolute right-0 z-30 w-[260px] overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] shadow-xl ${
            dropdownPosition
          }`}
        >
          <div className="border-b border-[hsl(var(--border))] p-2">
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="筛选模型..."
              className="h-8 w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2.5 text-xs text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground))] focus:border-[hsl(var(--ring))]"
            />
          </div>
          <div className="max-h-[220px] overflow-y-auto p-1">
            {filteredModels.length === 0 ? (
              <div className="px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">
                没有匹配的模型
              </div>
            ) : (
              filteredModels.map((model) => (
                <button
                  key={model}
                  type="button"
                  onClick={() => {
                    onValueChange(model)
                    setIsOpen(false)
                    setQuery("")
                  }}
                  className={`block w-full truncate rounded-lg px-3 py-2 text-left text-xs transition-colors ${
                    model === value
                      ? "bg-[hsl(var(--accent))] text-[hsl(var(--foreground))]"
                      : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                  }`}
                  title={model}
                >
                  {model}
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  )
}
