import type { RuntimeModelConfig, RuntimeModelConfigCollection, RuntimeProviderConfig } from "@/agent"
import { Button } from "@blade-hq/ui/composites/button"
import { Popover, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import { Check, ChevronDown, ChevronRight, Loader2, Pencil, Plus, RefreshCw, Search, Star } from "lucide-react"
import { useState } from "react"
import { ModelEnabledSwitch } from "./ModelConfigFields"
import {
  getModelAvailabilityPresentation,
  isModelEnabledForDisplay,
  toggleProviderExpanded,
} from "./model-config-logic"

export function ModelCatalogSidebar({
  collection,
  runtimeProviders,
  compactAtAdmin,
  selectedId,
  modelProviderId,
  defaultPending,
  onSetDefault,
  canSetDefault = true,
  syncPending,
  onSync,
  canSync = true,
  enabledPending,
  onToggleEnabled,
  onOpenProvider,
  onSelectProvider,
  onCreateNew,
  onChoose,
}: {
  collection: RuntimeModelConfigCollection
  runtimeProviders: RuntimeProviderConfig[]
  compactAtAdmin: boolean
  selectedId: string | null | undefined
  modelProviderId: string
  defaultPending: boolean
  onSetDefault: (modelId: string) => void
  /** The user surface has no platform-wide default model. */
  canSetDefault?: boolean
  syncPending: boolean
  onSync: () => void
  /** The user surface cannot refresh every provider's catalogue at once. */
  canSync?: boolean
  enabledPending: boolean
  onToggleEnabled: (item: RuntimeModelConfig, enabled: boolean) => void
  onOpenProvider: (providerId: string | null) => void
  onSelectProvider: (providerId: string) => void
  onCreateNew: (providerId: string) => void
  onChoose: (modelId: string) => void
}) {
  const [defaultSearch, setDefaultSearch] = useState("")
  const [defaultOpen, setDefaultOpen] = useState(false)
  const [catalogSearch, setCatalogSearch] = useState("")
  const [providerExpanded, setProviderExpanded] = useState<Record<string, boolean>>({})

  const normalizedDefaultSearch = defaultSearch.trim().toLowerCase()
  const defaultOptions = collection.items.filter(
    (item) =>
      item.model.enabled &&
      (!normalizedDefaultSearch ||
        item.model.id.toLowerCase().includes(normalizedDefaultSearch) ||
        item.model.label.toLowerCase().includes(normalizedDefaultSearch)),
  )
  const normalizedCatalogSearch = catalogSearch.trim().toLowerCase()
  const visibleCatalogItems = collection.items.filter(
    (item) =>
      !normalizedCatalogSearch ||
      item.model.id.toLowerCase().includes(normalizedCatalogSearch) ||
      item.model.label.toLowerCase().includes(normalizedCatalogSearch),
  )
  const unavailableAdminDefault =
    collection.admin_default_model_id && !collection.admin_default_available
      ? collection.admin_default_model_id
      : null
  const currentDefault = collection.items.find((item) => item.id === collection.default_model_id)

  return (
        <aside className={`flex min-h-0 flex-col border-r border-border bg-background ${compactAtAdmin ? "max-[1000px]:max-h-[46vh] max-[1000px]:border-b max-[1000px]:border-r-0" : "max-[760px]:max-h-[46vh] max-[760px]:border-b max-[760px]:border-r-0"}`}>
          {canSetDefault ? (
          <div className="relative p-3 pb-0">
            <Popover
              open={defaultOpen}
              onOpenChange={(open) => {
                if (!canSetDefault) return
                setDefaultOpen(open)
                setDefaultSearch("")
              }}
            >
              <PopoverTrigger asChild>
              <Button
                type="button"
                disabled={defaultPending || !canSetDefault}
                title={
                  !canSetDefault
                    ? "管理员设置的新会话默认模型"
                    : defaultPending
                      ? "正在切换新会话默认模型"
                      : "更换新会话默认使用的模型，选中后立即生效"
                }
                className="w-full rounded-xl border border-primary/35 bg-primary/8 px-3.5 py-3 text-left transition-colors hover:border-primary/55 disabled:cursor-wait disabled:opacity-80"
              >
                <span className="flex items-center gap-1.5 text-[11px] font-semibold text-primary">
                  <Star size={12} className="fill-swf-warning text-swf-warning" />
                  新会话默认模型
                  {canSetDefault ? (
                    <span className="ml-auto inline-flex items-center gap-0.5">
                      {defaultPending ? (
                        <>
                          <Loader2 size={12} className="animate-spin" /> 正在切换
                        </>
                      ) : (
                        <>
                          更换 <ChevronDown size={12} />
                        </>
                      )}
                    </span>
                  ) : null}
                </span>
                <span className="mt-1.5 block truncate text-[13px] font-bold">
                  {currentDefault
                    ? currentDefault.model.label || currentDefault.model.id
                    : "请选择默认模型"}
                </span>
                <span className="mt-0.5 block truncate font-mono text-[10px] text-muted-foreground">
                  {currentDefault
                    ? `${currentDefault.provider_name} · ${currentDefault.model.id}`
                    : "仅可选择已启用的模型"}
                </span>
              </Button>
              </PopoverTrigger>
              <PopoverContent
                align="start"
                className="block w-(--radix-popover-trigger-width) gap-0 rounded-xl border border-border p-2 shadow-xl ring-0"
              >
                <label className="relative block">
                  <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
                  <input
                    value={defaultSearch}
                    placeholder="搜索模型名称或 ID"
                    onChange={(event) => setDefaultSearch(event.target.value)}
                    className="h-9 w-full rounded-lg border border-border bg-transparent pl-8 pr-3 text-xs"
                  />
                </label>
                <div className="mt-2 max-h-64 overflow-y-auto">
                  {defaultOptions.map((item) => (
                    <Button
                      key={item.id}
                      type="button"
                      disabled={defaultPending}
                      onClick={() => {
                        setDefaultOpen(false)
                        if (item.id !== collection.default_model_id) onSetDefault(item.id)
                      }}
                      className={`block w-full rounded-lg px-3 py-2 text-left hover:bg-accent disabled:opacity-50 ${item.id === collection.default_model_id ? "bg-primary/8" : ""}`}
                    >
                      <span className="block text-xs font-semibold">{item.model.label}</span>
                      <span className="mt-0.5 block text-[10px] text-primary">
                        {item.provider_name}
                      </span>
                      <span className="mt-0.5 block truncate font-mono text-[10px] text-muted-foreground">
                        {item.model.id}
                      </span>
                    </Button>
                  ))}
                </div>
                <p className="mt-1 border-t border-border px-3 pt-2 text-[10px] text-muted-foreground">
                  仅列出已启用的模型；选中后立即生效。
                </p>
              </PopoverContent>
            </Popover>
            {unavailableAdminDefault ? (
              <p className="mt-2 text-[11px] text-destructive">
                管理员设置的“{unavailableAdminDefault}”当前不可用，现已使用下一级默认模型。
              </p>
            ) : null}
          </div>
          ) : null}

          <div className="border-b border-border p-4 pt-3.5">
            <div className="mb-1.5 flex items-center justify-between">
              <h2 className="text-sm font-semibold">Provider 与模型</h2>
              <Button
                type="button"
                title="添加一个模型服务连接"
                onClick={() => onOpenProvider(null)}
                className="inline-flex h-8 items-center gap-1 rounded-lg border border-border px-2.5 text-xs font-semibold hover:bg-accent"
              >
                <Plus size={13} /> Provider
              </Button>
            </div>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <p className="min-w-0 text-[11px] leading-5 text-muted-foreground">
                <b className="font-semibold text-foreground">{runtimeProviders.length}</b> 个 Provider ·{" "}
                <b className="font-semibold text-foreground">{collection.items.length}</b> 个模型 ·{" "}
                <b className="font-semibold text-foreground">{collection.items.filter((item) => isModelEnabledForDisplay(item.model)).length}</b> 个可用
              </p>
              {canSync ? (
                <Button
                  type="button"
                  disabled={syncPending}
                  onClick={() => onSync()}
                  title="重新读取所有 Provider 的 /models"
                  className="inline-flex shrink-0 items-center gap-1 text-[11px] font-semibold text-primary disabled:opacity-50"
                >
                  <RefreshCw size={11} className={syncPending ? "animate-spin" : ""} />
                  刷新目录
                </Button>
              ) : null}
            </div>
            <label className="relative block">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <input
                value={catalogSearch}
                placeholder="搜索 Provider 或模型"
                onChange={(event) => setCatalogSearch(event.target.value)}
                className="h-10 w-full rounded-xl border border-border bg-transparent pl-9 pr-3 text-xs"
              />
            </label>
          </div>

          <div className="flex-1 overflow-y-auto py-2">
            {runtimeProviders.map((provider) => {
              const isProviderExpanded = providerExpanded[provider.id] ?? true
              const providerItems = visibleCatalogItems.filter(
                (item) => (item.provider_id ?? "default") === provider.id,
              )
              return (
                <div key={provider.id} className="border-b border-border/60">
                  <div className="flex items-start gap-2 bg-muted/38 px-4 py-3">
                    <Button type="button" onClick={() => setProviderExpanded((value) => toggleProviderExpanded(value, provider.id))} className="mt-0.5 text-muted-foreground">
                      {isProviderExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    </Button>
                    <Button type="button" onClick={() => { onSelectProvider(provider.id); setProviderExpanded((value) => ({ ...value, [provider.id]: true })) }} className="min-w-0 flex-1 text-left">
                      <span className="flex items-center gap-2">
                        <span className={`h-2 w-2 rounded-full ${provider.enabled ? "bg-swf-success" : "bg-muted-foreground"}`} />
                        <span className="truncate text-xs font-semibold">{provider.name}</span>
                        <span className="ml-auto rounded bg-background px-1.5 py-0.5 text-[10px]">{provider.model_count}</span>
                      </span>
                      <span className="mt-1 block truncate font-mono text-[10px] text-muted-foreground">{provider.service.base_url || "尚未设置服务地址"}</span>
                    </Button>
                    {provider.enabled ? (
                      <Button type="button" title="添加模型到此 Provider" aria-label={`添加模型到 ${provider.name}`} onClick={() => { setProviderExpanded((value) => ({ ...value, [provider.id]: true })); onCreateNew(provider.id) }} className="rounded p-1 text-muted-foreground hover:bg-accent">
                        <Plus size={13} />
                      </Button>
                    ) : null}
                    <Button type="button" title="编辑 Provider" aria-label={`编辑 ${provider.name}`} onClick={() => onOpenProvider(provider.id)} className="rounded p-1 text-muted-foreground hover:bg-accent">
                      <Pencil size={13} />
                    </Button>
                  </div>
                  {isProviderExpanded ? (
                    <div>
                      {!provider.enabled ? (
                        <p className="px-5 py-2.5 pl-11 text-[10px] leading-4 text-muted-foreground">已停用：其下模型暂不出现在此列表和模型选择器中，重新启用后恢复。</p>
                      ) : null}
                      {selectedId === null && modelProviderId === provider.id ? <div className="border-l-[3px] border-primary bg-primary/8 px-5 py-3 pl-11 text-xs font-semibold">新模型</div> : null}
                      {providerItems.map((item) => {
                        const isSelected = selectedId === item.id
                        // On a surface without a platform default this field is
                        // just the first personal model, not a new-session choice.
                        const isDefault = canSetDefault && collection.default_model_id === item.id
                        const availability = getModelAvailabilityPresentation(item.model)
                        return (
                          <div key={item.id} className={`flex w-full items-center gap-2 border-l-[3px] px-4 py-3 pl-11 transition-colors ${isSelected ? "border-primary bg-primary/8" : "border-transparent hover:bg-muted/55"}`}>
                            <Button type="button" onClick={() => onChoose(item.id)} className="min-w-0 flex-1 text-left">
                              <span className="flex items-center gap-2">
                                <span className="min-w-0 flex-1 truncate text-xs font-semibold">{item.model.label || item.model.id}</span>
                                {isDefault ? <span title="新会话默认模型" className="shrink-0"><Star size={12} className="fill-swf-warning text-swf-warning" /></span> : null}
                                {availability.probePassed ? <span title="自动检测已通过" className="shrink-0"><Check size={12} className="text-swf-success" /></span> : null}
                              </span>
                              <span className="mt-1 block truncate font-mono text-[10px] text-muted-foreground">{item.model.id}</span>
                              {availability.listLabel ? (
                                <span className={`mt-1 block truncate text-[10px] ${availability.probePassed ? "text-swf-success" : "text-swf-warning"}`}>
                                  {availability.listLabel}
                                </span>
                              ) : null}
                            </Button>
                            <span className="shrink-0">
                              <ModelEnabledSwitch
                                enabled={isModelEnabledForDisplay(item.model)}
                                disabled={
                                  enabledPending ||
                                  !availability.canEnable
                                }
                                label={item.model.label || item.model.id}
                                unavailableReason={availability.canEnable ? undefined : availability.label}
                                onChange={(enabled) => onToggleEnabled(item, enabled)}
                              />
                            </span>
                          </div>
                        )
                      })}
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>

          <div className="border-t border-border p-4">
            <p className="text-[10px] leading-4 text-muted-foreground">模型目录来自 Provider 的 /models。停用或修改只影响 Blade 中的使用方式，不会改动服务端。</p>
          </div>
        </aside>
  )
}
