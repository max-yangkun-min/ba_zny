import {
  modelConfigApi,
  type ModelConfigProbe,
  type RuntimeModelConfig,
  type RuntimeModelConfigCollection,
  type ThinkingRequestFormat,
  type UpdateProviderConfig,
  type UpdateRuntimeModelConfig,
} from "@blade-hq/agent-kit/react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Eye, EyeOff, Loader2, Plus, Search, Sparkles, Star, Trash2 } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"

import { filterModelCandidates } from "./model-candidate-search"

const QUERY_KEY = ["admin-model-config"] as const

interface FormState {
  model: string
  baseUrl: string
  apiKey: string
  contextWindow: string
  supportsVision: boolean
  thinkingRequestFormat: ThinkingRequestFormat
}

const EMPTY_FORM: FormState = {
  model: "",
  baseUrl: "",
  apiKey: "",
  contextWindow: "",
  supportsVision: true,
  thinkingRequestFormat: "auto",
}

function formFromConfig(config: RuntimeModelConfig): FormState {
  return {
    model: config.model.id,
    baseUrl: config.provider.base_url,
    apiKey: "",
    contextWindow: String(config.model.context_window),
    supportsVision: config.model.supports_vision,
    thinkingRequestFormat: config.provider.thinking_request_format,
  }
}

function identifyProvider(baseUrl: string, model: string): string {
  const url = baseUrl.toLowerCase()
  const modelId = model.toLowerCase()
  if (url.includes("openrouter.ai")) return "OpenRouter"
  if (url.includes("api.openai.com")) return "OpenAI"
  if (url.includes("api.together.")) return "Together"
  if (url.includes("api.moonshot.")) return "月之暗面"
  if (url.includes("api.deepseek.com")) return "DeepSeek"
  if (url.includes("api.z.ai") || url.includes("open.bigmodel.cn")) return "智谱 Z.AI"
  if (url.includes("dashscope.aliyuncs.com")) return "阿里云百炼"
  if (modelId.startsWith("qwen/")) return "通义千问"
  if (modelId.startsWith("minimax/")) return "MiniMax"
  return "自定义供应商"
}

export function ModelConfigPanel({ active = true }: { active?: boolean }) {
  const queryClient = useQueryClient()
  const loadedSelectionRef = useRef<string | null | undefined>(undefined)
  const [selectedId, setSelectedId] = useState<string | null | undefined>()
  const [form, setForm] = useState(EMPTY_FORM)
  const [showKey, setShowKey] = useState(false)
  const [clearKey, setClearKey] = useState(false)
  const [contextMessage, setContextMessage] = useState("")
  const [testMessage, setTestMessage] = useState("")
  const [candidateModels, setCandidateModels] = useState<string[]>([])
  const [candidateProvider, setCandidateProvider] = useState("")
  const [candidateError, setCandidateError] = useState("")
  const [candidateSearch, setCandidateSearch] = useState("")
  const [isLoadingCandidates, setIsLoadingCandidates] = useState(false)

  const visibleCandidateModels = useMemo(
    () => filterModelCandidates(candidateModels, candidateSearch),
    [candidateModels, candidateSearch],
  )

  const query = useQuery({
    queryKey: QUERY_KEY,
    queryFn: modelConfigApi.getRuntimeModelConfigs,
    enabled: active,
  })

  useEffect(() => {
    if (!query.data) return
    if (selectedId === undefined) {
      setSelectedId(query.data.default_config_id)
      return
    }
    if (selectedId === null) return
    if (loadedSelectionRef.current === selectedId) return
    const selected = query.data.items.find((item) => item.id === selectedId)
    if (!selected) {
      setSelectedId(query.data.default_config_id)
      return
    }
    setForm(formFromConfig(selected))
    setClearKey(false)
    setCandidateSearch("")
    loadedSelectionRef.current = selectedId
  }, [query.data, selectedId])

  const selected =
    selectedId == null ? undefined : query.data?.items.find((item) => item.id === selectedId)

  useEffect(() => {
    const baseUrl = form.baseUrl.trim()
    if (!/^https?:\/\/[^\s]+$/i.test(baseUrl)) {
      setCandidateModels([])
      setCandidateProvider("")
      setCandidateError("")
      setIsLoadingCandidates(false)
      return
    }

    let cancelled = false
    const timer = window.setTimeout(() => {
      setIsLoadingCandidates(true)
      setCandidateError("")
      const provider: UpdateProviderConfig = {
        base_url: baseUrl,
        thinking_request_format: form.thinkingRequestFormat,
      }
      if (clearKey) provider.api_key = ""
      else if (form.apiKey.trim()) provider.api_key = form.apiKey.trim()

      void modelConfigApi
        .listModelCandidates({
          provider,
          ...(selectedId ? { config_id: selectedId } : {}),
        })
        .then((result) => {
          if (cancelled) return
          setCandidateModels(result.models)
          setCandidateProvider(result.provider_name)
        })
        .catch((error: unknown) => {
          if (cancelled) return
          setCandidateModels([])
          setCandidateProvider("")
          setCandidateError(error instanceof Error ? error.message : "无法读取候选模型")
        })
        .finally(() => {
          if (!cancelled) setIsLoadingCandidates(false)
        })
    }, 500)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [clearKey, form.apiKey, form.baseUrl, form.thinkingRequestFormat, selectedId])

  const resetMessages = () => {
    setContextMessage("")
    setTestMessage("")
  }
  const choose = (id: string) => {
    setSelectedId(id)
    resetMessages()
  }
  const createNew = () => {
    loadedSelectionRef.current = null
    setSelectedId(null)
    setForm(EMPTY_FORM)
    setClearKey(false)
    setShowKey(false)
    setCandidateSearch("")
    resetMessages()
  }
  const providerPayload = (): UpdateProviderConfig => {
    const provider: UpdateProviderConfig = {
      base_url: form.baseUrl.trim(),
      thinking_request_format: form.thinkingRequestFormat,
    }
    if (clearKey) provider.api_key = ""
    else if (form.apiKey.trim()) provider.api_key = form.apiKey.trim()
    return provider
  }
  const probePayload = (): ModelConfigProbe | null => {
    if (!form.baseUrl.trim() || !form.model.trim()) {
      toast.error("请填写服务地址和模型名称")
      return null
    }
    return {
      provider: providerPayload(),
      model_id: form.model.trim(),
      ...(selectedId ? { config_id: selectedId } : {}),
    }
  }
  const applyCollection = (collection: RuntimeModelConfigCollection) => {
    queryClient.setQueryData(QUERY_KEY, collection)
    void queryClient.invalidateQueries({ queryKey: ["model-config"] })
  }

  const saveMutation = useMutation({
    mutationFn: ({ payload, id }: { payload: UpdateRuntimeModelConfig; id: string | null }) =>
      id
        ? modelConfigApi.updateRuntimeModelConfig(id, payload)
        : modelConfigApi.createRuntimeModelConfig(payload),
    onSuccess: (collection, variables) => {
      applyCollection(collection)
      const saved = variables.id
        ? collection.items.find((item) => item.id === variables.id)
        : collection.items.find((item) => item.model.id === variables.payload.model.id)
      if (saved) {
        setForm(formFromConfig(saved))
        loadedSelectionRef.current = saved.id
      }
      setClearKey(false)
      setSelectedId(saved?.id ?? collection.default_config_id)
      toast.success(variables.id ? "模型配置已更新" : "模型配置已新建")
    },
    onError: (error: Error) => toast.error(error.message || "保存失败"),
  })
  const defaultMutation = useMutation({
    mutationFn: modelConfigApi.setDefaultRuntimeModelConfig,
    onSuccess: (collection) => {
      applyCollection(collection)
      toast.success("已设为新会话默认模型")
    },
    onError: (error: Error) => toast.error(error.message || "设置失败"),
  })
  const deleteMutation = useMutation({
    mutationFn: modelConfigApi.deleteRuntimeModelConfig,
    onSuccess: (collection) => {
      applyCollection(collection)
      setSelectedId(collection.default_config_id)
      toast.success("模型配置已删除")
    },
    onError: (error: Error) => toast.error(error.message || "删除失败"),
  })
  const detectMutation = useMutation({
    mutationFn: modelConfigApi.detectContextWindow,
    onMutate: () => setContextMessage(""),
    onSuccess: (result) => {
      setForm((value) => ({
        ...value,
        model: result.model_id,
        contextWindow: String(result.context_window),
      }))
      setContextMessage(
        `已识别 ${result.provider_name}：${result.context_window.toLocaleString()} token`,
      )
    },
    onError: (error: Error) => setContextMessage(error.message || "自动识别失败"),
  })
  const testMutation = useMutation({
    mutationFn: modelConfigApi.testRuntimeModelConfig,
    onMutate: () => setTestMessage(""),
    onSuccess: (result) =>
      setTestMessage(`${result.provider_name} 的 ${result.model_id} 连接和推理均正常`),
    onError: (error: Error) => setTestMessage(error.message || "配置测试失败"),
  })

  const save = () => {
    const contextWindow = Number(form.contextWindow)
    if (!form.baseUrl.trim() || !form.model.trim()) return toast.error("请填写服务地址和模型名称")
    if (!Number.isInteger(contextWindow) || contextWindow <= 0)
      return toast.error("请填写大于 0 的上下文上限")
    saveMutation.mutate({
      id: selectedId ?? null,
      payload: {
        provider: providerPayload(),
        model: {
          id: form.model.trim(),
          context_window: contextWindow,
          supports_vision: form.supportsVision,
        },
      },
    })
  }

  if (query.isLoading)
    return (
      <div className="flex min-h-64 items-center justify-center">
        <Loader2 className="animate-spin" size={20} />
      </div>
    )
  if (query.isError || !query.data)
    return (
      <div className="p-6 text-center text-sm text-[hsl(var(--destructive))]">
        模型服务配置加载失败
      </div>
    )

  const busy = saveMutation.isPending || defaultMutation.isPending || deleteMutation.isPending

  return (
    <div className="grid items-start gap-6 lg:grid-cols-[260px_minmax(0,1fr)]">
      <aside className="space-y-4 lg:sticky lg:top-24">
        <section className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
          <div className="mb-3 flex items-center gap-2">
            <Star size={15} className="text-[hsl(var(--muted-foreground))]" />
            <h2 className="text-sm font-semibold">全局配置</h2>
          </div>
          <label className="block space-y-1.5 text-xs font-medium" htmlFor="default-model-config">
            新会话默认模型
            <select
              id="default-model-config"
              value={query.data.default_config_id}
              disabled={defaultMutation.isPending}
              onChange={(event) => defaultMutation.mutate(event.target.value)}
              className="h-9 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2.5 text-xs font-normal disabled:opacity-50"
            >
              {query.data.items.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.model.id}
                </option>
              ))}
            </select>
          </label>
          <p className="mt-2 text-[11px] leading-4 text-[hsl(var(--muted-foreground))]">
            仅影响之后新建的会话。
          </p>
        </section>

        <section className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3">
          <div className="mb-2 flex items-center justify-between px-1">
            <h2 className="text-sm font-semibold">模型配置</h2>
            <span className="text-[11px] text-[hsl(var(--muted-foreground))]">
              {query.data.items.length} 个
            </span>
          </div>
          <div className="space-y-1">
            {query.data.items.map((item) => {
              const active = selectedId === item.id
              const defaultItem = query.data.default_config_id === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => choose(item.id)}
                  className={`w-full rounded-lg px-3 py-2.5 text-left transition-colors ${
                    active
                      ? "bg-[hsl(var(--accent))] text-[hsl(var(--accent-foreground))]"
                      : "hover:bg-[hsl(var(--muted))]"
                  }`}
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate text-xs font-medium">{item.model.id}</span>
                    {defaultItem ? (
                      <span className="shrink-0 rounded bg-[hsl(var(--primary)/0.12)] px-1.5 py-0.5 text-[10px] text-[hsl(var(--primary))]">
                        默认
                      </span>
                    ) : null}
                  </span>
                  <span className="mt-1 block truncate text-[11px] text-[hsl(var(--muted-foreground))]">
                    {item.provider.name}
                  </span>
                </button>
              )
            })}
            {selectedId === null ? (
              <div className="rounded-lg bg-[hsl(var(--accent))] px-3 py-2.5 text-xs font-medium">
                新模型配置
              </div>
            ) : null}
          </div>
          <button
            type="button"
            onClick={createNew}
            className="mt-3 inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-md border border-dashed border-[hsl(var(--border))] text-xs font-medium hover:bg-[hsl(var(--accent))]"
          >
            <Plus size={14} />
            新建模型配置
          </button>
        </section>
      </aside>

      <div className="min-w-0 space-y-5">
        <div>
          <h2 className="text-base font-semibold">
            {selectedId === null ? "新建模型配置" : selected?.model.id || "模型配置"}
          </h2>
          <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
            {selectedId === null
              ? "为一个模型配置独立的供应商连接和能力。"
              : "修改只会影响当前模型配置。"}
          </p>
        </div>

        <Card
          title="模型供应商"
          description="每个模型独立配置服务地址、访问凭据和思考接口格式。"
          badge={identifyProvider(form.baseUrl, form.model)}
        >
          <Field
            label="服务地址"
            value={form.baseUrl}
            placeholder="https://example.com/v1"
            help="输入后会自动读取该服务的模型列表；优先根据地址识别供应商。"
            onChange={(baseUrl) => {
              setForm((value) => ({ ...value, baseUrl }))
              setCandidateSearch("")
              resetMessages()
            }}
          />
          <div className="space-y-1.5">
            <label className="text-xs font-medium" htmlFor="runtime-model-api-key">
              API Key
            </label>
            <div className="flex gap-2">
              <div className="relative flex-1">
                <input
                  id="runtime-model-api-key"
                  type={showKey ? "text" : "password"}
                  value={form.apiKey}
                  disabled={clearKey}
                  placeholder={
                    selected?.provider.api_key_configured
                      ? "已保存，留空则保持不变"
                      : "请输入 API Key"
                  }
                  onChange={(event) =>
                    setForm((value) => ({ ...value, apiKey: event.target.value }))
                  }
                  className="h-9 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 pr-9 text-xs"
                />
                <button
                  type="button"
                  aria-label={showKey ? "隐藏 API Key" : "显示 API Key"}
                  onClick={() => setShowKey((value) => !value)}
                  className="absolute right-2 top-1/2 -translate-y-1/2"
                >
                  {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
              {selected?.provider.api_key_configured ? (
                <ActionButton onClick={() => setClearKey((value) => !value)}>
                  {clearKey ? "取消清除" : "清除密钥"}
                </ActionButton>
              ) : null}
            </div>
            <p className="text-[11px] text-[hsl(var(--muted-foreground))]">
              已保存的密钥不会显示在页面中。
            </p>
          </div>
          <ThinkingFormatField
            value={form.thinkingRequestFormat}
            effectiveValue={selected?.provider.effective_thinking_request_format}
            onChange={(thinkingRequestFormat) =>
              setForm((value) => ({ ...value, thinkingRequestFormat }))
            }
          />
        </Card>

        <Card title="模型能力" description="从候选列表选择模型，或直接输入模型名称。">
          <div className="space-y-1.5">
            <label className="text-xs font-medium" htmlFor="runtime-model-name">
              模型名称
            </label>
            <div className="relative">
              <input
                id="runtime-model-name"
                value={form.model}
                placeholder="选择候选模型或手动输入"
                autoComplete="off"
                onChange={(event) => {
                  setForm((value) => ({ ...value, model: event.target.value }))
                  resetMessages()
                }}
                className="h-9 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 pr-9 text-xs"
              />
              {isLoadingCandidates ? (
                <Loader2
                  size={14}
                  className="absolute right-3 top-1/2 -translate-y-1/2 animate-spin text-[hsl(var(--muted-foreground))]"
                />
              ) : null}
            </div>
            {candidateModels.length > 0 ? (
              <div className="overflow-hidden rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))]">
                <label
                  className="relative block border-b border-[hsl(var(--border))]"
                  htmlFor="runtime-model-candidate-search"
                >
                  <Search
                    size={14}
                    className="absolute left-3 top-1/2 -translate-y-1/2 text-[hsl(var(--muted-foreground))]"
                  />
                  <input
                    id="runtime-model-candidate-search"
                    value={candidateSearch}
                    placeholder={`搜索 ${candidateModels.length} 个候选模型`}
                    autoComplete="off"
                    onChange={(event) => setCandidateSearch(event.target.value)}
                    className="h-9 w-full bg-transparent pl-9 pr-3 text-xs outline-none"
                  />
                </label>
                <ul className="max-h-52 overflow-y-auto p-1" aria-label="候选模型">
                  {visibleCandidateModels.length > 0 ? (
                    visibleCandidateModels.map((model) => {
                      const isSelected = form.model === model
                      return (
                        <li key={model}>
                          <button
                            type="button"
                            aria-pressed={isSelected}
                            onClick={() => {
                              setForm((value) => ({ ...value, model }))
                              setCandidateSearch("")
                              resetMessages()
                            }}
                            className={`block w-full rounded px-2.5 py-2 text-left text-xs break-all ${
                              isSelected
                                ? "bg-[hsl(var(--accent))] font-medium"
                                : "hover:bg-[hsl(var(--accent))]"
                            }`}
                          >
                            {model}
                          </button>
                        </li>
                      )
                    })
                  ) : (
                    <li className="px-2.5 py-4 text-center text-xs text-[hsl(var(--muted-foreground))]">
                      没有匹配的模型
                    </li>
                  )}
                </ul>
              </div>
            ) : null}
            <p className="text-[11px] leading-4 text-[hsl(var(--muted-foreground))]">
              {candidateError
                ? `${candidateError}，仍可手动输入模型名称。`
                : candidateModels.length > 0
                  ? `已从 ${candidateProvider} 读取 ${candidateModels.length} 个候选模型，也可手动输入。`
                  : form.baseUrl.trim()
                    ? "正在等待服务返回候选模型，也可直接手动输入。"
                    : "填写服务地址后自动加载候选模型，也可直接手动输入。"}
            </p>
          </div>
          <div className="space-y-1.5">
            <label className="text-xs font-medium" htmlFor="runtime-model-context-window">
              上下文上限
            </label>
            <div className="flex gap-2">
              <input
                id="runtime-model-context-window"
                value={form.contextWindow}
                inputMode="numeric"
                placeholder="请输入 token 数量"
                onChange={(event) =>
                  setForm((value) => ({ ...value, contextWindow: event.target.value }))
                }
                className="h-9 min-w-0 flex-1 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 text-xs"
              />
              <ActionButton
                disabled={detectMutation.isPending}
                onClick={() => {
                  const payload = probePayload()
                  if (payload) detectMutation.mutate(payload)
                }}
              >
                {detectMutation.isPending ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <Sparkles size={13} />
                )}
                自动识别
              </ActionButton>
            </div>
            {contextMessage ? (
              <p className="text-[11px] text-[hsl(var(--muted-foreground))]">
                {contextMessage}
              </p>
            ) : null}
          </div>
          <label className="flex items-center justify-between rounded-lg border border-[hsl(var(--border))] p-3 text-xs">
            <span>
              <span className="block font-medium">图片理解</span>
              <span className="text-[11px] text-[hsl(var(--muted-foreground))]">
                允许该模型接收图片和截图
              </span>
            </span>
            <input
              type="checkbox"
              checked={form.supportsVision}
              onChange={(event) =>
                setForm((value) => ({ ...value, supportsVision: event.target.checked }))
              }
            />
          </label>
        </Card>

        <div className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
          {testMessage ? (
            <p className="mb-3 text-[11px] text-[hsl(var(--muted-foreground))]">
              {testMessage}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {selectedId ? (
              <ActionButton
                disabled={query.data.items.length === 1 || busy}
                danger
                onClick={() => {
                  if (window.confirm(`确认删除模型“${selected?.model.id ?? ""}”的配置？`)) {
                    deleteMutation.mutate(selectedId)
                  }
                }}
              >
                <Trash2 size={13} />
                删除
              </ActionButton>
            ) : null}
            <ActionButton
              disabled={testMutation.isPending || busy}
              onClick={() => {
                const payload = probePayload()
                if (payload) testMutation.mutate(payload)
              }}
            >
              测试配置
            </ActionButton>
            <button
              type="button"
              disabled={busy || testMutation.isPending}
              onClick={save}
              className="inline-flex h-9 items-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-4 text-xs font-medium text-[hsl(var(--primary-foreground))] disabled:opacity-50"
            >
              {saveMutation.isPending ? <Loader2 size={13} className="animate-spin" /> : null}
              {selectedId === null ? "新建并生效" : "保存并生效"}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

function Card({
  title,
  description,
  badge,
  children,
}: { title: string; description: string; badge?: string; children: React.ReactNode }) {
  return (
    <section className="space-y-4 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5">
      <div className="flex justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold">{title}</h2>
          <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">{description}</p>
        </div>
        {badge ? (
          <span className="h-fit shrink-0 rounded-full bg-[hsl(var(--muted))] px-2.5 py-1 text-[11px]">
            {badge}
          </span>
        ) : null}
      </div>
      {children}
    </section>
  )
}

function ActionButton({
  children,
  onClick,
  disabled,
  danger = false,
}: { children: React.ReactNode; onClick: () => void; disabled?: boolean; danger?: boolean }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-md border px-3 text-xs font-medium disabled:opacity-50 ${danger ? "border-[hsl(var(--destructive))] text-[hsl(var(--destructive))]" : "border-[hsl(var(--border))] hover:bg-[hsl(var(--accent))]"}`}
    >
      {children}
    </button>
  )
}

function Field({
  label,
  value,
  placeholder,
  help,
  onChange,
}: {
  label: string
  value: string
  placeholder: string
  help: string
  onChange: (value: string) => void
}) {
  return (
    <label className="block space-y-1.5 text-xs font-medium">
      {label}
      <input
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        className="h-9 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 text-xs font-normal"
      />
      <span className="block text-[11px] font-normal text-[hsl(var(--muted-foreground))]">
        {help}
      </span>
    </label>
  )
}

const THINKING_OPTIONS: Array<{ value: ThinkingRequestFormat; label: string; help: string }> = [
  { value: "auto", label: "自动识别（推荐）", help: "根据供应商地址和模型名称选择接口格式" },
  { value: "none", label: "不发送思考开关", help: "适用于固定思考模式的服务" },
  { value: "openai_reasoning_effort", label: "OpenAI", help: "写入 reasoning_effort" },
  { value: "openrouter_reasoning", label: "OpenRouter", help: "写入 reasoning.effort" },
  { value: "deepseek_thinking", label: "DeepSeek", help: "写入 thinking.type" },
  { value: "together_reasoning", label: "Together", help: "写入 reasoning.enabled" },
  { value: "zai_thinking", label: "智谱 Z.AI", help: "写入 thinking.type" },
  { value: "qwen_enable_thinking", label: "通义千问", help: "写入 enable_thinking" },
  {
    value: "sglang_chat_template",
    label: "SGLang / vLLM",
    help: "写入 chat_template_kwargs.enable_thinking",
  },
]

function ThinkingFormatField({
  value,
  effectiveValue,
  onChange,
}: {
  value: ThinkingRequestFormat
  effectiveValue?: Exclude<ThinkingRequestFormat, "auto">
  onChange: (value: ThinkingRequestFormat) => void
}) {
  const effective = THINKING_OPTIONS.find((item) => item.value === effectiveValue)
  const selected = THINKING_OPTIONS.find((item) => item.value === value)
  return (
    <label className="block space-y-1.5 text-xs font-medium">
      思考接口格式
      <select
        value={value}
        onChange={(event) => onChange(event.target.value as ThinkingRequestFormat)}
        className="h-9 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 text-xs font-normal"
      >
        {THINKING_OPTIONS.map((item) => (
          <option key={item.value} value={item.value}>
            {item.label}
          </option>
        ))}
      </select>
      <span className="block text-[11px] font-normal text-[hsl(var(--muted-foreground))]">
        {value === "auto" && effective
          ? `当前识别为：${effective.label}；${effective.help}`
          : selected?.help}
      </span>
    </label>
  )
}
