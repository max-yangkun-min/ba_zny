import type {
  RuntimeModelConfig,
  RuntimeModelConfigCollection,
  RuntimeProviderConfig,
  UpdateRuntimeProvider,
} from "@/agent"
import { Button } from "@blade-hq/ui/components/button"
import { Input } from "@blade-hq/ui/components/input"
import { Label } from "@blade-hq/ui/components/label"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2, Pencil, Plus, RefreshCw } from "lucide-react"
import { type FormEvent, useId, useState } from "react"
import { useLocation } from "wouter"

import { personalModelConfigApi } from "./model-config-api"
import { modelCatalogFailureReasons } from "./model-config-logic"

export const PERSONAL_MODELS_QUERY_KEY = ["personal-models"] as const
const CONFIG_PATH = (providerId: string) => `/settings/models/${encodeURIComponent(providerId)}`
const DEFAULT_CONTEXT_WINDOW = 128_000
const MAX_MODEL_TOKENS = 10_000_000

type ModelEdits = {
  display_name: string
  context_window: number
  max_tokens: number | null
  supports_vision: boolean
}

function savedModelNotice(collection: RuntimeModelConfigCollection, success: string): string {
  const reasons = modelCatalogFailureReasons(collection.provider_errors)
  return reasons || collection.catalog_stale
    ? `配置已保存，但模型列表刷新失败：${reasons || "当前显示的是上次的模型列表"}`
    : success
}

function networkSettings(data: FormData) {
  const raw = String(data.get("headers") ?? "").trim()
  let headers: unknown = {}
  try {
    if (raw) headers = JSON.parse(raw)
  } catch {
    throw new Error("请求头格式不正确，请填写有效的 JSON 对象")
  }
  if (!headers || typeof headers !== "object" || Array.isArray(headers) ||
      Object.values(headers).some((value) => typeof value !== "string")) {
    throw new Error("请求头须为 JSON 对象，且每个值都是字符串")
  }
  return {
    headers: headers as Record<string, string>,
    proxy_url: String(data.get("proxy_url") ?? "").trim(),
    verify_ssl: data.get("skip_verify") !== "on",
  }
}

export function PersonalModelsPanel({ userId, onClose }: { userId: string; onClose?: () => void }) {
  const formId = useId()
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const collection = useQuery({
    queryKey: [...PERSONAL_MODELS_QUERY_KEY, userId],
    queryFn: () => personalModelConfigApi.get(),
  })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  // Model names the service reported; empty means the service has no /models
  // endpoint and the user types the name instead.
  const [candidates, setCandidates] = useState<string[]>([])
  const [selectedModels, setSelectedModels] = useState<string[]>([])
  const [discovering, setDiscovering] = useState(false)

  const providers = collection.data?.providers ?? []
  const modelsByProvider = new Map<string, RuntimeModelConfig[]>()
  for (const item of collection.data?.items ?? []) {
    const providerId = item.provider_id ?? "default"
    modelsByProvider.set(providerId, [...(modelsByProvider.get(providerId) ?? []), item])
  }

  /**
   * Ask the service which models it offers.
   *
   * Read before saving rather than after: the form does not know the provider id
   * yet, and a typo in the address or key is much easier to fix here than from a
   * failed conversation.
   */
  async function discover(form: HTMLFormElement | null) {
    if (!form) return
    const data = new FormData(form)
    const baseUrl = String(data.get("base_url") ?? "").trim()
    const apiKey = String(data.get("api_key") ?? "").trim()
    setError("")
    setNotice("")
    if (!baseUrl) {
      setError("请先填写服务地址")
      return
    }
    setDiscovering(true)
    try {
      const result = await personalModelConfigApi.listCandidates({
        ...networkSettings(data),
        service: {
          base_url: baseUrl,
          api_key: apiKey,
          thinking_request_format: "auto",
          auth_mode: apiKey ? "fixed_key" : "none",
        },
      })
      const names = result.models ?? []
      setCandidates(names)
      setSelectedModels([])
      setNotice(names.length > 0 ? `读取到 ${names.length} 个模型` : "服务没有返回模型，请直接填写模型名")
    } catch (failure) {
      setCandidates([])
      setSelectedModels([])
      setError(
        failure instanceof Error
          ? `无法读取模型列表：${failure.message}。可以跳过这一步，直接填写模型名。`
          : "无法读取模型列表，可以跳过这一步，直接填写模型名",
      )
    } finally {
      setDiscovering(false)
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const data = new FormData(form)
    const baseUrl = String(data.get("base_url") ?? "").trim()
    const apiKey = String(data.get("api_key") ?? "").trim()
    // Either the list was read and one or more entries are ticked, or the user
    // typed a name because the service has no /models endpoint.
    const typed = String(data.get("model") ?? "").trim()
    const models = candidates.length > 0 ? selectedModels : typed ? [typed] : []
    const contextWindow = Number(data.get("context_window") || 128000)
    const maxTokens = String(data.get("max_tokens") ?? "").trim()
    const supportsImage = data.get("supports_image") === "on"
    setError("")
    setNotice("")
    if (!baseUrl || models.length === 0) {
      setError("请填写服务地址并选择至少一个模型")
      return
    }
    setBusy(true)
    try {
      const host = (() => {
        try {
          return new URL(baseUrl).hostname
        } catch {
          return "我的模型"
        }
      })()
      const provider: UpdateRuntimeProvider = {
        ...networkSettings(data),
        name: host,
        service: {
          base_url: baseUrl,
          api_key: apiKey,
          thinking_request_format: "auto",
          auth_mode: apiKey ? "fixed_key" : "none",
        },
        enabled: true,
        models: models.map((model) => ({
          id: model,
          display_name: model,
          enabled: true,
          context_window: contextWindow,
          max_tokens: maxTokens ? Number(maxTokens) : undefined,
          supports_vision: supportsImage,
        })),
      }
      const saved = await personalModelConfigApi.createProvider(provider)
      form.reset()
      setCandidates([])
      setSelectedModels([])
      setNotice(savedModelNotice(saved,
        models.length > 1
          ? `已添加 ${models.length} 个模型。可以在对话框里选择它们了。`
          : "已添加。可以在对话框里选择这个模型了。",
      ))
      await queryClient.invalidateQueries({ queryKey: [...PERSONAL_MODELS_QUERY_KEY, userId] })
      await queryClient.invalidateQueries({ queryKey: ["model-config"] })
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "添加失败，请检查配置后重试")
    } finally {
      setBusy(false)
    }
  }

  async function saveModel(
    item: RuntimeModelConfig,
    changes: ModelEdits,
  ) {
    setError("")
    setNotice("")
    setBusy(true)
    try {
      const saved = await personalModelConfigApi.updateModel(item.id, {
        model: {
          id: item.model.id,
          provider_id: item.provider_id,
          display_name: changes.display_name || item.model.id,
          enabled: item.model.enabled,
          context_window: changes.context_window,
          max_tokens: changes.max_tokens,
          supports_vision: changes.supports_vision,
        },
      })
      setNotice(savedModelNotice(saved, "已保存"))
      await queryClient.invalidateQueries({ queryKey: [...PERSONAL_MODELS_QUERY_KEY, userId] })
      await queryClient.invalidateQueries({ queryKey: ["model-config"] })
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "保存失败，请稍后重试")
    } finally {
      setBusy(false)
    }
  }

  async function removeModel(item: RuntimeModelConfig) {
    setError("")
    setNotice("")
    setBusy(true)
    try {
      await personalModelConfigApi.deleteModel(item.id)
      setNotice("已删除模型")
      await queryClient.invalidateQueries({ queryKey: [...PERSONAL_MODELS_QUERY_KEY, userId] })
      await queryClient.invalidateQueries({ queryKey: ["model-config"] })
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? `删除模型失败：${failure.message}` : "删除模型失败，请稍后重试")
    } finally {
      setBusy(false)
    }
  }

  async function removeProvider(providerId: string) {
    setError("")
    setNotice("")
    setBusy(true)
    try {
      await personalModelConfigApi.deleteProvider(providerId)
      setNotice("已删除")
      await queryClient.invalidateQueries({ queryKey: [...PERSONAL_MODELS_QUERY_KEY, userId] })
      await queryClient.invalidateQueries({ queryKey: ["model-config"] })
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? `删除服务失败：${failure.message}` : "删除服务失败，请稍后重试")
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-5 overflow-y-auto p-4">
      <div>
        <h2 className="text-sm font-medium">我的模型</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          添加自己的模型服务，之后可在对话中选择。
        </p>
      </div>

      {collection.isLoading ? <p className="text-sm text-muted-foreground">正在加载模型…</p> : null}
      {collection.isError ? (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-destructive">
            模型加载失败{collection.error.message ? `：${collection.error.message}` : ""}
          </p>
          <Button type="button" variant="outline" disabled={collection.isFetching} onClick={() => void collection.refetch()}>
            重试
          </Button>
        </div>
      ) : null}

      {providers.map((provider) => (
        <ProviderCard
          key={provider.id}
          provider={provider}
          models={modelsByProvider.get(provider.id) ?? []}
          busy={busy}
          onSaveKey={async (key) => {
            if (!key) return false
            setBusy(true)
            setError("")
            setNotice("")
            try {
              const saved = await personalModelConfigApi.updateProvider(provider.id, {
                name: provider.name,
                enabled: provider.enabled,
                headers: provider.headers,
                service: {
                  base_url: provider.service.base_url,
                  thinking_request_format: provider.service.thinking_request_format,
                  auth_mode: "fixed_key",
                  api_key: key,
                },
              })
              setNotice(savedModelNotice(saved, ""))
              await queryClient.invalidateQueries({ queryKey: [...PERSONAL_MODELS_QUERY_KEY, userId] })
              await queryClient.invalidateQueries({ queryKey: ["model-config"] })
              return true
            } catch (failure) {
              setError(failure instanceof Error ? failure.message : "无法保存 API Key")
              return false
            } finally {
              setBusy(false)
            }
          }}
          onOpen={() => {
            // The settings dialog lives outside the router; navigating alone
            // leaves it open on top of the detail page.
            onClose?.()
            navigate(CONFIG_PATH(provider.id))
          }}
          onRemove={() => void removeProvider(provider.id)}
          onSaveModel={(item, changes) => void saveModel(item, changes)}
          onRemoveModel={(item) => void removeModel(item)}
        />
      ))}

      <form className="space-y-3" onSubmit={(event) => void submit(event)}>
        <h3 className="text-sm font-medium">添加模型</h3>
        <div className="space-y-1.5">
          <Label htmlFor={`${formId}-base_url`}>服务地址</Label>
          <Input
            id={`${formId}-base_url`}
            name="base_url"
            type="url"
            required
            placeholder="https://api.example.com/v1"
            maxLength={2048}
            disabled={busy}
          />
          <span className="block text-xs text-muted-foreground">
            请填写服务商的基础地址，包含 /v1 时一并填写。
          </span>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`${formId}-api_key`}>API 密钥</Label>
          <Input
            id={`${formId}-api_key`}
            name="api_key"
            type="password"
            autoComplete="new-password"
            maxLength={4096}
            disabled={busy}
          />
          <span className="block text-xs text-muted-foreground">
            服务不需要密钥时可以留空。
          </span>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium">选择模型</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || discovering}
              onClick={(event) => void discover(event.currentTarget.form)}
            >
              {discovering ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
              {discovering ? "正在读取…" : "读取可用模型"}
            </Button>
          </div>
          {candidates.length > 0 ? (
            <>
              <div className="max-h-56 space-y-1 overflow-y-auto rounded-lg border border-border p-2">
                {candidates.map((name) => (
                  <label key={name} className="flex cursor-pointer items-center gap-2 rounded px-1 py-1 text-sm hover:bg-accent">
                    <input
                      type="checkbox"
                      checked={selectedModels.includes(name)}
                      disabled={busy}
                      onChange={(event) =>
                        setSelectedModels((current) =>
                          event.target.checked
                            ? [...current, name]
                            : current.filter((item) => item !== name),
                        )
                      }
                      className="size-4 rounded border-border"
                    />
                    <span className="truncate font-mono text-xs">{name}</span>
                  </label>
                ))}
              </div>
              <span className="block text-xs text-muted-foreground">
                已选 {selectedModels.length} 个。可以逐个添加，也可以只挑常用的几个。
              </span>
            </>
          ) : (
            <>
              <Input
                id={`${formId}-model`}
                name="model"
                required
                maxLength={256}
                placeholder="读取不到列表时可以直接填写，例如 deepseek-chat"
                disabled={busy}
              />
              <span className="block text-xs text-muted-foreground">
                服务支持模型列表时点上面的按钮读取；不支持时直接填写模型名。
              </span>
            </>
          )}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor={`${formId}-context_window`}>上下文窗口（tokens）</Label>
          <Input
            id={`${formId}-context_window`}
            name="context_window"
            type="number"
            min={1024}
            max={10000000}
            defaultValue={128000}
            disabled={busy}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`${formId}-max_tokens`}>最大回复长度（tokens，选填）</Label>
          <Input id={`${formId}-max_tokens`} name="max_tokens" type="number" min={1} disabled={busy} />
        </div>
        <details className="space-y-2">
          <summary className="cursor-pointer text-sm">网络与高级设置</summary>
          <Label htmlFor={`${formId}-proxy`}>代理地址</Label>
          <Input id={`${formId}-proxy`} name="proxy_url" placeholder="https://proxy.example.com" disabled={busy} />
          <Label htmlFor={`${formId}-headers`}>自定义请求头（JSON）</Label>
          <Input id={`${formId}-headers`} name="headers" disabled={busy} />
          <label className="flex items-center gap-2 text-sm">
            <input name="skip_verify" type="checkbox" disabled={busy} />
            跳过 HTTPS 证书校验
          </label>
        </details>
        <label className="flex items-center gap-2 text-sm" htmlFor={`${formId}-supports_image`}>
          <input
            id={`${formId}-supports_image`}
            name="supports_image"
            type="checkbox"
            disabled={busy}
            className="size-4 rounded border-border"
          />
          这些模型支持图片输入
        </label>
        <div className="flex gap-2">
          <Button type="submit" disabled={busy || (candidates.length > 0 && selectedModels.length === 0)}>
            {busy ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />}
            {busy ? "正在保存…" : candidates.length > 0 ? `添加 ${selectedModels.length} 个模型` : "添加"}
          </Button>
        </div>
      </form>

      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {notice ? <output className="text-sm text-muted-foreground">{notice}</output> : null}
    </div>
  )
}
function ProviderCard({
  provider,
  models,
  busy,
  onSaveKey,
  onOpen,
  onRemove,
  onSaveModel,
  onRemoveModel,
}: {
  provider: RuntimeProviderConfig
  models: RuntimeModelConfig[]
  busy: boolean
  onSaveKey: (key: string) => Promise<boolean>
  onOpen: () => void
  onRemove: () => void
  onSaveModel: (
    item: RuntimeModelConfig,
    changes: ModelEdits,
  ) => void
  onRemoveModel: (item: RuntimeModelConfig) => void
}) {
  const [confirming, setConfirming] = useState(false)
  return (
    <div className="space-y-2 rounded-lg border p-3">
      {/* The name is what the user recognises the service by; the address only
          helps tell two services apart when the name alone is ambiguous. */}
      <div className="break-all text-sm font-medium">{provider.name}</div>
      {provider.service?.base_url ? (
        <div className="break-all font-mono text-xs text-muted-foreground">
          {provider.service.base_url}
        </div>
      ) : null}
        <details>
          <summary className="cursor-pointer text-xs">
            {provider.service.api_key_configured ? "更新 API Key" : "填写 API Key"}
          </summary>
          <form className="mt-2 flex gap-2" onSubmit={(event) => {
            event.preventDefault()
            const form = event.currentTarget
            void onSaveKey(String(new FormData(form).get("api_key") ?? "").trim()).then((saved) => {
              if (saved) form.reset()
            })
          }}>
            <Input name="api_key" type="password" aria-label="API Key" required disabled={busy} />
            <Button type="submit" size="sm" disabled={busy}>保存</Button>
          </form>
        </details>
      {models.length > 0 ? (
        <div className="space-y-1">
          {models.map((item) => (
            <ModelRow
              key={item.id}
              item={item}
              busy={busy}
              onSave={(changes) => onSaveModel(item, changes)}
              onRemove={() => onRemoveModel(item)}
            />
          ))}
        </div>
      ) : (
        <div className="text-xs text-muted-foreground">还没有模型</div>
      )}
      {confirming ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm">删除后，使用这些模型的对话需要重新选择模型。</span>
          <Button type="button" variant="destructive" size="sm" disabled={busy} onClick={onRemove}>
            确认删除
          </Button>
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setConfirming(false)}>
            取消
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onOpen}>
            详细配置
          </Button>
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setConfirming(true)}>
            删除
          </Button>
        </div>
      )}
    </div>
  )
}

function ModelRow({
  item,
  busy,
  onSave,
  onRemove,
}: {
  item: RuntimeModelConfig
  busy: boolean
  onSave: (changes: ModelEdits) => void
  onRemove: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [confirmingRemove, setConfirmingRemove] = useState(false)
  const [name, setName] = useState(item.model.display_name || item.model.id)
  const [contextWindow, setContextWindow] = useState(String(item.model.context_window || DEFAULT_CONTEXT_WINDOW))
  const [maxTokens, setMaxTokens] = useState(String(item.model.max_tokens ?? ""))
  const [supportsVision, setSupportsVision] = useState(Boolean(item.model.supports_vision))
  const fieldId = useId()
  const windowSize = Number(contextWindow) || DEFAULT_CONTEXT_WINDOW
  const replyLimit = maxTokens === "" ? null : Number(maxTokens)
  const validLimits = Number.isInteger(windowSize) && windowSize >= 1024 && windowSize <= MAX_MODEL_TOKENS
    && (replyLimit === null || (Number.isInteger(replyLimit) && replyLimit >= 1 && replyLimit <= MAX_MODEL_TOKENS))

  const reset = () => {
    setName(item.model.display_name || item.model.id)
    setContextWindow(String(item.model.context_window || DEFAULT_CONTEXT_WINDOW))
    setMaxTokens(String(item.model.max_tokens ?? ""))
    setSupportsVision(Boolean(item.model.supports_vision))
  }

  return (
    <div className="rounded-md border border-border/60">
      <button
        type="button"
        onClick={() => setEditing((value) => !value)}
        aria-expanded={editing}
        className="flex w-full items-center gap-2 px-2 py-1.5 text-left hover:bg-accent"
      >
        <span className="min-w-0 flex-1 truncate text-xs font-medium">
          {item.model.display_name || item.model.id}
        </span>
        {!item.model.enabled ? (
          <span className="shrink-0 rounded bg-muted px-1 text-[10px] text-muted-foreground">已停用</span>
        ) : null}
        <Pencil size={12} className="shrink-0 text-muted-foreground" />
      </button>
      {editing ? (
        <div className="space-y-2 border-t border-border/60 p-2">
          <div className="space-y-1">
            <Label htmlFor={`${fieldId}-name`} className="text-xs">
              显示名称
            </Label>
            <Input
              id={`${fieldId}-name`}
              value={name}
              maxLength={256}
              disabled={busy}
              onChange={(event) => setName(event.target.value)}
              className="h-8 text-xs"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${fieldId}-window`} className="text-xs">
              上下文窗口（tokens）
            </Label>
            <Input
              id={`${fieldId}-window`}
              type="number"
              min={1024}
              max={MAX_MODEL_TOKENS}
              value={contextWindow}
              disabled={busy}
              onChange={(event) => setContextWindow(event.target.value)}
              className="h-8 text-xs"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${fieldId}-max-tokens`} className="text-xs">
              最大回复长度（tokens）
            </Label>
            <Input
              id={`${fieldId}-max-tokens`}
              type="number"
              min={1}
              max={MAX_MODEL_TOKENS}
              value={maxTokens}
              placeholder="可选"
              disabled={busy}
              onChange={(event) => setMaxTokens(event.target.value)}
              className="h-8 text-xs"
            />
          </div>
          <label className="flex items-center gap-2 text-xs" htmlFor={`${fieldId}-vision`}>
            <input
              id={`${fieldId}-vision`}
              type="checkbox"
              checked={supportsVision}
              disabled={busy}
              onChange={(event) => setSupportsVision(event.target.checked)}
              className="size-3.5 rounded border-border"
            />
            支持图片输入
          </label>
          {confirmingRemove ? (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span>删除后，用到它的对话需要重新选择模型。</span>
              <Button type="button" variant="destructive" size="sm" disabled={busy} onClick={onRemove}>
                确认删除
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmingRemove(false)}>
                取消
              </Button>
            </div>
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="mr-auto text-destructive"
              disabled={busy}
              onClick={() => setConfirmingRemove(true)}
            >
              删除这个模型
            </Button>
          )}
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                reset()
                setEditing(false)
              }}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={busy || !validLimits}
              onClick={() => {
                onSave({
                  display_name: name.trim(),
                  context_window: windowSize,
                  max_tokens: replyLimit,
                  supports_vision: supportsVision,
                })
                setEditing(false)
              }}
            >
              保存
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
