import {
  modelConfigApi,
  type ModelAuthMode,
  type ModelConfigProbe,
  type RuntimeModelConfig,
  type RuntimeModelConfigCollection,
  type ThinkingRequestFormat,
  type UpdateRuntimeModelConfig,
  type UpdateRuntimeModelService,
} from "@blade-hq/agent-kit/react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Eye, EyeOff, Loader2, Plus, Search, Server, Sparkles, Star, Trash2 } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"

import { filterModelCandidates } from "./model-candidate-search"

const QUERY_KEY = ["admin-model-config"] as const

interface ServiceFormState {
  baseUrl: string
  apiKey: string
  thinkingRequestFormat: ThinkingRequestFormat
  authMode: ModelAuthMode
}

interface ModelFormState {
  model: string
  contextWindow: string
  supportsVision: boolean
}

const EMPTY_MODEL_FORM: ModelFormState = {
  model: "",
  contextWindow: "",
  supportsVision: true,
}

function modelFormFromConfig(config: RuntimeModelConfig): ModelFormState {
  return {
    model: config.model.id,
    contextWindow: config.model.context_window > 0 ? String(config.model.context_window) : "",
    supportsVision: config.model.supports_vision,
  }
}

export function ModelConfigPanel({ active = true }: { active?: boolean }) {
  const queryClient = useQueryClient()
  const loadedSelectionRef = useRef<string | null | undefined>(undefined)
  const [selectedId, setSelectedId] = useState<string | null | undefined>()
  const [serviceForm, setServiceForm] = useState<ServiceFormState>({
    baseUrl: "",
    apiKey: "",
    thinkingRequestFormat: "auto",
    authMode: "fixed_key",
  })
  const [serviceDirty, setServiceDirty] = useState(false)
  const [showKey, setShowKey] = useState(false)
  const [clearKey, setClearKey] = useState(false)
  const [serviceMessage, setServiceMessage] = useState("")
  const [candidateModels, setCandidateModels] = useState<string[]>([])
  const [candidateService, setCandidateService] = useState("")
  const [candidateSearch, setCandidateSearch] = useState("")
  const [modelForm, setModelForm] = useState(EMPTY_MODEL_FORM)
  const [contextMessage, setContextMessage] = useState("")
  const [testMessage, setTestMessage] = useState("")
  const [pendingDefault, setPendingDefault] = useState("")
  const [defaultSearch, setDefaultSearch] = useState("")
  const [defaultOpen, setDefaultOpen] = useState(false)
  const [defaultHighlight, setDefaultHighlight] = useState(0)
  const [catalogSearch, setCatalogSearch] = useState("")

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
    if (!query.data || serviceDirty) return
    setServiceForm({
      baseUrl: query.data.service.base_url,
      apiKey: "",
      thinkingRequestFormat: query.data.service.thinking_request_format,
      authMode: query.data.service.auth_mode,
    })
    setClearKey(false)
  }, [query.data, serviceDirty])

  useEffect(() => {
    if (query.data) setPendingDefault(query.data.default_model_id)
  }, [query.data])

  useEffect(() => {
    if (!query.data) return
    if (selectedId === undefined) {
      setSelectedId(query.data.default_model_id)
      return
    }
    if (selectedId === null) return
    if (loadedSelectionRef.current === selectedId) return
    const selected = query.data.items.find((item) => item.id === selectedId)
    if (!selected) {
      setSelectedId(query.data.default_model_id)
      return
    }
    setModelForm(modelFormFromConfig(selected))
    setCandidateSearch("")
    loadedSelectionRef.current = selectedId
  }, [query.data, selectedId])

  const selected =
    selectedId == null ? undefined : query.data?.items.find((item) => item.id === selectedId)

  const applyCollection = (collection: RuntimeModelConfigCollection) => {
    queryClient.setQueryData(QUERY_KEY, collection)
    void queryClient.invalidateQueries({ queryKey: ["model-config"] })
  }

  const servicePayload = (): UpdateRuntimeModelService | null => {
    if (!serviceForm.baseUrl.trim()) {
      toast.error("请填写模型服务地址")
      return null
    }
    const service: UpdateRuntimeModelService = {
      base_url: serviceForm.baseUrl.trim(),
      thinking_request_format: serviceForm.thinkingRequestFormat,
      auth_mode: serviceForm.authMode,
    }
    if (clearKey) service.api_key = ""
    else if (serviceForm.apiKey.trim()) service.api_key = serviceForm.apiKey.trim()
    return service
  }

  const serviceTestMutation = useMutation({
    mutationFn: modelConfigApi.listModelCandidates,
    onSuccess: (result) => {
      setCandidateModels(result.models)
      setCandidateService(result.service_name)
      setCandidateSearch("")
      setServiceMessage(`连接正常，已读取 ${result.models.length} 个模型`)
    },
    onError: (error: Error) => {
      setCandidateModels([])
      setCandidateService("")
      setServiceMessage(error.message || "模型服务连接失败")
    },
  })

  const serviceSaveMutation = useMutation({
    mutationFn: modelConfigApi.updateRuntimeModelService,
    onSuccess: (collection) => {
      applyCollection(collection)
      setServiceForm({
        baseUrl: collection.service.base_url,
        apiKey: "",
        thinkingRequestFormat: collection.service.thinking_request_format,
        authMode: collection.service.auth_mode,
      })
      setServiceDirty(false)
      setClearKey(false)
      setShowKey(false)
      toast.success("模型服务连接已保存")
    },
    onError: (error: Error) => toast.error(error.message || "模型服务连接保存失败"),
  })

  const modelSaveMutation = useMutation({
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
        setModelForm(modelFormFromConfig(saved))
        loadedSelectionRef.current = saved.id
      }
      setSelectedId(saved?.id ?? collection.default_model_id)
      toast.success(variables.id ? "模型配置已更新" : "模型配置已新建")
    },
    onError: (error: Error) => toast.error(error.message || "保存失败"),
  })

  const defaultMutation = useMutation({
    mutationFn: (modelId: string) =>
      modelId
        ? modelConfigApi.setDefaultRuntimeModelConfig(modelId)
        : modelConfigApi.clearDefaultRuntimeModelConfig(),
    onSuccess: (collection) => {
      applyCollection(collection)
      toast.success("已设为新会话默认模型")
    },
    onError: (error: Error) => toast.error(error.message || "设置默认模型失败"),
  })

  const deleteMutation = useMutation({
    mutationFn: modelConfigApi.deleteRuntimeModelConfig,
    onSuccess: (collection) => {
      applyCollection(collection)
      loadedSelectionRef.current = undefined
      setSelectedId(collection.default_model_id)
      toast.success("模型配置已删除")
    },
    onError: (error: Error) => toast.error(error.message || "删除失败"),
  })

  const detectMutation = useMutation({
    mutationFn: modelConfigApi.detectContextWindow,
    onSuccess: (result) => {
      setModelForm((value) => ({
        ...value,
        model: result.model_id,
        contextWindow: String(result.context_window),
      }))
      setContextMessage(`${result.service_name} 返回 ${result.context_window.toLocaleString()} tokens`)
    },
    onError: (error: Error) => setContextMessage(error.message || "未能识别上下文上限"),
  })

  const modelTestMutation = useMutation({
    mutationFn: modelConfigApi.testRuntimeModelConfig,
    onSuccess: (result) =>
      setTestMessage(`${result.service_name} 的 ${result.model_id} 连接和推理均正常`),
    onError: (error: Error) => setTestMessage(error.message || "模型测试失败"),
  })

  const markServiceChanged = (update: (value: ServiceFormState) => ServiceFormState) => {
    setServiceForm(update)
    setServiceDirty(true)
    setServiceMessage("")
  }

  const resetModelMessages = () => {
    setContextMessage("")
    setTestMessage("")
  }

  const choose = (id: string) => {
    setSelectedId(id)
    resetModelMessages()
  }

  const createNew = () => {
    loadedSelectionRef.current = null
    setSelectedId(null)
    setModelForm(EMPTY_MODEL_FORM)
    setCandidateSearch("")
    resetModelMessages()
  }

  const probePayload = (): ModelConfigProbe | null => {
    if (serviceDirty) {
      toast.error("请先保存模型服务连接")
      return null
    }
    if (!query.data?.service.base_url.trim()) {
      toast.error("请先保存模型服务连接")
      return null
    }
    if (!modelForm.model.trim()) {
      toast.error("请选择或填写模型名称")
      return null
    }
    return { model_id: modelForm.model.trim() }
  }

  const saveModel = () => {
    if (serviceDirty) {
      toast.error("请先保存模型服务连接")
      return
    }
    if (!query.data?.service.base_url.trim()) {
      toast.error("请先保存模型服务连接")
      return
    }
    const modelId = modelForm.model.trim()
    const rawContextWindow = modelForm.contextWindow.trim()
    const contextWindow = rawContextWindow ? Number(rawContextWindow) : null
    const catalogModel = query.data.items.find((item) => item.model.id === modelId)
    if (
      !modelId ||
      (contextWindow !== null && (!Number.isInteger(contextWindow) || contextWindow <= 0)) ||
      (contextWindow === null && !catalogModel)
    ) {
      toast.error("新增模型时请填写有效的上下文上限")
      return
    }
    modelSaveMutation.mutate({
      id: selectedId ?? null,
      payload: {
        model: {
          id: modelId,
          context_window: contextWindow,
          supports_vision: modelForm.supportsVision,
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

  const modelBusy =
    modelSaveMutation.isPending || defaultMutation.isPending || deleteMutation.isPending
  const normalizedDefaultSearch = defaultSearch.trim().toLowerCase()
  const matchingDefaultOptions = query.data.items.filter(
    (item) =>
      !normalizedDefaultSearch ||
      item.model.id.toLowerCase().includes(normalizedDefaultSearch) ||
      item.model.label.toLowerCase().includes(normalizedDefaultSearch),
  )
  const defaultOptions = matchingDefaultOptions
  const normalizedCatalogSearch = catalogSearch.trim().toLowerCase()
  const visibleCatalogItems = query.data.items
    .filter(
      (item) =>
        !normalizedCatalogSearch ||
        item.model.id.toLowerCase().includes(normalizedCatalogSearch) ||
        item.model.label.toLowerCase().includes(normalizedCatalogSearch),
    )
  const defaultSourceLabel = {
    admin: "管理员设置",
    startup: "启动配置",
    gateway: "自动兜底",
    none: "未配置",
  }[query.data.default_source]
  const unavailableAdminDefault =
    query.data.admin_default_model_id && !query.data.admin_default_available
      ? query.data.admin_default_model_id
      : null

  return (
    <div className="space-y-6">
      <Card
        title="服务连接"
        description="所有模型共用这一份服务地址和访问凭据。"
        badge={candidateService || query.data.service.name}
      >
        <div className="grid gap-4 lg:grid-cols-2">
          <Field
            label="服务地址"
            value={serviceForm.baseUrl}
            placeholder="https://example.com/v1"
            help="支持 OpenAI 兼容的模型服务。"
            onChange={(baseUrl) =>
              markServiceChanged((value) => ({ ...value, baseUrl }))
            }
          />
          <label className="block space-y-1.5 text-xs font-medium">
            访问方式
            <select
              value={serviceForm.authMode}
              onChange={(event) =>
                markServiceChanged((value) => ({
                  ...value,
                  authMode: event.target.value as ModelAuthMode,
                }))
              }
              className="h-9 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 text-xs font-normal"
            >
              <option value="current_user">使用当前用户身份（Blade Gateway）</option>
              <option value="fixed_key">使用固定 API Key</option>
              <option value="none">无需鉴权</option>
            </select>
            <span className="block text-[11px] font-normal text-[hsl(var(--muted-foreground))]">
              Blade Gateway 会使用每个会话所属用户自己的访问令牌。
            </span>
          </label>
          {serviceForm.authMode === "fixed_key" ? (
          <div className="space-y-1.5">
            <label className="text-xs font-medium" htmlFor="runtime-model-api-key">
              API Key
            </label>
            <div className="flex gap-2">
              <div className="relative flex-1">
                <input
                  id="runtime-model-api-key"
                  type={showKey ? "text" : "password"}
                  value={serviceForm.apiKey}
                  disabled={clearKey}
                  placeholder={
                    query.data.service.api_key_configured
                      ? "已保存，留空则保持不变"
                      : "请输入 API Key"
                  }
                  onChange={(event) =>
                    markServiceChanged((value) => ({ ...value, apiKey: event.target.value }))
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
              {query.data.service.api_key_configured ? (
                <ActionButton
                  onClick={() => {
                    setClearKey((value) => !value)
                    setServiceDirty(true)
                  }}
                >
                  {clearKey ? "取消清除" : "清除密钥"}
                </ActionButton>
              ) : null}
            </div>
            <p className="text-[11px] text-[hsl(var(--muted-foreground))]">
              已保存的密钥不会显示在页面中。
            </p>
          </div>
          ) : null}
        </div>
        <ThinkingFormatField
          value={serviceForm.thinkingRequestFormat}
          effectiveValue={query.data.service.effective_thinking_request_format}
          onChange={(thinkingRequestFormat) =>
            markServiceChanged((value) => ({ ...value, thinkingRequestFormat }))
          }
        />
        {serviceMessage ? (
          <p className="text-[11px] text-[hsl(var(--muted-foreground))]">{serviceMessage}</p>
        ) : null}
        <div className="flex flex-wrap justify-end gap-2">
          <ActionButton
            disabled={serviceTestMutation.isPending || serviceSaveMutation.isPending}
            onClick={() => {
              const service = servicePayload()
              if (service) serviceTestMutation.mutate({ service })
            }}
          >
            {serviceTestMutation.isPending ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <Server size={13} />
            )}
            测试并获取模型
          </ActionButton>
          <button
            type="button"
            disabled={serviceSaveMutation.isPending}
            onClick={() => {
              const service = servicePayload()
              if (service) serviceSaveMutation.mutate(service)
            }}
            className="inline-flex h-9 items-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-4 text-xs font-medium text-[hsl(var(--primary-foreground))] disabled:opacity-50"
          >
            {serviceSaveMutation.isPending ? <Loader2 size={13} className="animate-spin" /> : null}
            保存连接
          </button>
        </div>
      </Card>

      <div className="grid items-start gap-6 lg:grid-cols-[260px_minmax(0,1fr)]">
        <aside className="space-y-4 lg:sticky lg:top-24">
          <section className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
            <div className="mb-3 flex items-center gap-2">
              <Star size={15} className="text-[hsl(var(--muted-foreground))]" />
              <h2 className="text-sm font-semibold">默认模型</h2>
            </div>
            <div className="relative">
              <Search
                size={13}
                className="absolute left-2.5 top-1/2 z-10 -translate-y-1/2 text-[hsl(var(--muted-foreground))]"
              />
              <input
                role="combobox"
                aria-label="搜索新会话默认模型"
                aria-expanded={defaultOpen}
                aria-controls="runtime-default-model-options"
                value={defaultOpen ? defaultSearch : pendingDefault}
                placeholder={`搜索 ${query.data.items.length} 个模型`}
                onFocus={() => {
                  setDefaultOpen(true)
                  setDefaultSearch("")
                  setDefaultHighlight(0)
                }}
                onChange={(event) => {
                  setDefaultSearch(event.target.value)
                  setDefaultOpen(true)
                  setDefaultHighlight(0)
                }}
                onBlur={() => setDefaultOpen(false)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    setDefaultOpen(false)
                    return
                  }
                  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                    event.preventDefault()
                    const direction = event.key === "ArrowDown" ? 1 : -1
                    setDefaultHighlight((value) =>
                      Math.max(0, Math.min(defaultOptions.length - 1, value + direction)),
                    )
                    return
                  }
                  if (event.key === "Enter" && defaultOptions[defaultHighlight]) {
                    event.preventDefault()
                    setPendingDefault(defaultOptions[defaultHighlight].model.id)
                    setDefaultOpen(false)
                  }
                }}
                className="h-9 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] pl-8 pr-2.5 text-xs"
              />
              {defaultOpen ? (
                <ul
                  id="runtime-default-model-options"
                  className="absolute z-20 mt-1 max-h-64 w-full overflow-y-auto rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-1 shadow-lg"
                >
                  <li className="px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))]">
                    命中 {matchingDefaultOptions.length} / {query.data.items.length} 个模型
                  </li>
                  {defaultOptions.map((item, index) => (
                    <li key={item.model.id}>
                      <button
                        type="button"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => {
                          setPendingDefault(item.model.id)
                          setDefaultOpen(false)
                        }}
                        className={`w-full rounded px-2 py-2 text-left text-xs break-all ${index === defaultHighlight ? "bg-[hsl(var(--accent))]" : "hover:bg-[hsl(var(--accent))]"}`}
                      >
                        <span className="block font-medium">{item.model.label}</span>
                        {item.model.label !== item.model.id ? (
                          <span className="mt-0.5 block text-[11px] text-[hsl(var(--muted-foreground))]">
                            {item.model.id}
                          </span>
                        ) : null}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
            <div className="mt-2 flex gap-2">
              <button
                type="button"
                disabled={
                  defaultMutation.isPending ||
                  pendingDefault === query.data.admin_default_model_id
                }
                onClick={() => defaultMutation.mutate(pendingDefault)}
                className="h-8 flex-1 rounded-md bg-[hsl(var(--primary))] px-2 text-xs text-[hsl(var(--primary-foreground))] disabled:opacity-50"
              >
                保存默认模型
              </button>
              {query.data.admin_default_model_id ? (
                <ActionButton
                  disabled={defaultMutation.isPending}
                  onClick={() => defaultMutation.mutate("")}
                >
                  恢复默认
                </ActionButton>
              ) : null}
            </div>
            <p className="mt-2 text-[11px] leading-4 text-[hsl(var(--muted-foreground))]">
              {defaultSourceLabel} · 仅影响之后新建的会话。
            </p>
            {unavailableAdminDefault ? (
              <p className="mt-2 break-all rounded-md bg-[hsl(var(--destructive)/0.08)] px-2 py-1.5 text-[11px] leading-4 text-[hsl(var(--destructive))]">
                管理员设置的“{unavailableAdminDefault}”当前不可用，现已使用下一级默认模型。
              </p>
            ) : null}
          </section>

          <section className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3">
            <div className="mb-2 flex items-center justify-between px-1">
              <h2 className="text-sm font-semibold">可用模型</h2>
              <span className="text-[11px] text-[hsl(var(--muted-foreground))]">
                {query.data.items.filter((item) => item.model.id).length} 个
              </span>
            </div>
            <label className="relative mb-2 block">
              <Search
                size={13}
                className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[hsl(var(--muted-foreground))]"
              />
              <input
                aria-label="搜索可用模型"
                value={catalogSearch}
                placeholder="搜索模型"
                onChange={(event) => setCatalogSearch(event.target.value)}
                className="h-8 w-full rounded-md border border-[hsl(var(--border))] bg-transparent pl-8 pr-2 text-xs"
              />
            </label>
            <div className="max-h-[32rem] space-y-1 overflow-y-auto">
              {visibleCatalogItems.map((item) => {
                const selectedItem = selectedId === item.id
                const defaultItem = query.data.default_model_id === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => choose(item.id)}
                    className={`w-full rounded-lg px-3 py-2.5 text-left transition-colors ${
                      selectedItem
                        ? "bg-[hsl(var(--accent))] text-[hsl(var(--accent-foreground))]"
                        : "hover:bg-[hsl(var(--muted))]"
                    }`}
                  >
                    <span className="flex items-center justify-between gap-2">
                      <span className="min-w-0 truncate text-xs font-medium">
                        {item.model.label || "尚未配置模型"}
                      </span>
                      {defaultItem ? (
                        <span className="shrink-0 rounded bg-[hsl(var(--primary)/0.12)] px-1.5 py-0.5 text-[10px] text-[hsl(var(--primary))]">
                          默认
                        </span>
                      ) : null}
                    </span>
                    <span className="mt-1 block text-[11px] text-[hsl(var(--muted-foreground))]">
                      {item.model.context_window > 0
                        ? `${item.model.context_window.toLocaleString()} tokens`
                        : "上下文上限未知"}
                      {item.overridden ? " · 已覆盖" : item.source === "admin" ? " · BA 新增" : ""}
                    </span>
                  </button>
                )
              })}
              {selectedId === null ? (
                <div className="rounded-lg bg-[hsl(var(--accent))] px-3 py-2.5 text-xs font-medium">
                  新模型
                </div>
              ) : null}
            </div>
            <button
              type="button"
              onClick={createNew}
              className="mt-3 inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-md border border-dashed border-[hsl(var(--border))] text-xs font-medium hover:bg-[hsl(var(--accent))]"
            >
              <Plus size={14} />
              添加模型
            </button>
          </section>
        </aside>

        <div className="min-w-0 space-y-5">
          <div>
            <h2 className="text-base font-semibold">
              {selectedId === null ? "添加模型" : selected?.model.id || "配置模型"}
            </h2>
            <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
              这里只设置模型名称和能力；所有模型共用上方服务连接。
            </p>
          </div>

          <Card title="模型能力" description="从服务返回的列表选择模型，或直接输入名称。">
            <div className="space-y-1.5">
              <label className="text-xs font-medium" htmlFor="runtime-model-name">
                模型名称
              </label>
              <input
                id="runtime-model-name"
                value={modelForm.model}
                placeholder="选择候选模型或手动输入"
                autoComplete="off"
                onChange={(event) => {
                  setModelForm((value) => ({ ...value, model: event.target.value }))
                  resetModelMessages()
                }}
                className="h-9 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 text-xs"
              />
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
                      visibleCandidateModels.map((model) => (
                        <li key={model}>
                          <button
                            type="button"
                            aria-pressed={modelForm.model === model}
                            onClick={() => {
                              setModelForm((value) => ({ ...value, model }))
                              setCandidateSearch("")
                              resetModelMessages()
                            }}
                            className={`block w-full rounded px-2.5 py-2 text-left text-xs break-all ${
                              modelForm.model === model
                                ? "bg-[hsl(var(--accent))] font-medium"
                                : "hover:bg-[hsl(var(--accent))]"
                            }`}
                          >
                            {model}
                          </button>
                        </li>
                      ))
                    ) : (
                      <li className="px-2.5 py-4 text-center text-xs text-[hsl(var(--muted-foreground))]">
                        没有匹配的模型
                      </li>
                    )}
                  </ul>
                </div>
              ) : null}
              <p className="text-[11px] leading-4 text-[hsl(var(--muted-foreground))]">
                {candidateModels.length > 0
                  ? `已从 ${candidateService} 读取 ${candidateModels.length} 个候选模型。`
                  : "可先在上方测试服务连接并获取候选模型，也可以手动输入。"}
              </p>
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium" htmlFor="runtime-model-context-window">
                上下文上限
              </label>
              <div className="flex gap-2">
                <input
                  id="runtime-model-context-window"
                  value={modelForm.contextWindow}
                  inputMode="numeric"
                  placeholder="留空则沿用模型服务返回值"
                  onChange={(event) =>
                    setModelForm((value) => ({ ...value, contextWindow: event.target.value }))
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
                checked={modelForm.supportsVision}
                onChange={(event) =>
                  setModelForm((value) => ({ ...value, supportsVision: event.target.checked }))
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
              {selectedId && (selected?.overridden || selected?.source === "admin") ? (
                <ActionButton
                  disabled={modelBusy}
                  danger
                  onClick={() => {
                    if (
                      window.confirm(
                        selected?.source === "admin"
                          ? `确认删除 BA 新增模型“${selected.model.id}”？`
                          : `确认删除“${selected?.model.id ?? ""}”的属性覆盖？`,
                      )
                    ) {
                      deleteMutation.mutate(selectedId)
                    }
                  }}
                >
                  <Trash2 size={13} />
                  删除
                </ActionButton>
              ) : null}
              <ActionButton
                disabled={modelTestMutation.isPending || modelBusy}
                onClick={() => {
                  const payload = probePayload()
                  if (payload) modelTestMutation.mutate(payload)
                }}
              >
                测试模型
              </ActionButton>
              <button
                type="button"
                disabled={modelBusy || modelTestMutation.isPending}
                onClick={saveModel}
                className="inline-flex h-9 items-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-4 text-xs font-medium text-[hsl(var(--primary-foreground))] disabled:opacity-50"
              >
                {modelSaveMutation.isPending ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : null}
                {selectedId === null ? "添加并生效" : "保存并生效"}
              </button>
            </div>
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
  { value: "auto", label: "自动识别（推荐）", help: "根据服务地址和模型名称选择接口格式" },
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
