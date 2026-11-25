import {
  modelConfigApi,
  type ModelAuthMode,
  type RuntimeModelConfig,
  type RuntimeModelConfigCollection,
  type UpdateRuntimeModelConfig,
} from "@/agent"
import { queryKeys } from "@/lib/query-keys"
import { Button } from "@blade-hq/ui/components/button"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@blade-hq/ui/composites/alert-dialog"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2 } from "lucide-react"
import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"

import { adminModelConfigApi, type ModelConfigApi } from "./model-config-api"
import { ModelCatalogSidebar } from "./ModelCatalogSidebar"
import { ModelEditor } from "./ModelEditor"
import { ModelInspectorPanel } from "./ModelInspectorPanel"
import type { ProbeDraftMetadata, ProbeDraftPatch } from "./ModelProbeReport"
import { ModelProviderSheet } from "./ModelProviderSheet"
import {
  buildEffectiveConfig,
  EMPTY_MODEL_FORM,
  getModelAvailabilityPresentation,
  isModelEnabledForDisplay,
  modelCatalogFailureReasons,
  type ModelSettingsTab,
  modelFormFromConfig,
  modelSavePayload,
  modelTogglePayload,
  resolveReasoningEffortMap,
  resolveThinkingOffPresentation,
  runtimeProvidersFromCollection,
  withOptimisticDefaultModel,
} from "./model-config-logic"
import { isValidJsonObject } from "./model-request-params"
import { PanelWidthHandle, useModelPanelWidths } from "./ModelPanelWidthHandle"

type ProviderSheetState = { providerId: string | null } | null

export function ModelConfigPanel({
  active = true,
  compactAtAdmin = false,
  api,
  queryKey = queryKeys.models.adminConfig,
  initialProviderId,
  canRunProbe = true,
  showInspector = true,
  allowLastProviderDelete = false,
  allowedAuthModes,
  onProviderDeleted,
}: {
  active?: boolean
  compactAtAdmin?: boolean
  /** Whose configuration to edit. Defaults to the administrator surface. */
  api?: ModelConfigApi
  queryKey?: readonly unknown[]
  /** Open this provider's first model instead of the collection default. */
  initialProviderId?: string
  /** Probe runs and request previews live on administrator-only routes. */
  canRunProbe?: boolean
  showInspector?: boolean
  /** A user may delete their last provider; the platform always keeps one. */
  allowLastProviderDelete?: boolean
  /** Auth modes the caller's routes accept; omitted means every mode. */
  allowedAuthModes?: readonly ModelAuthMode[]
  /** Observe provider deletion; the user page leaves when the routed one is gone. */
  onProviderDeleted?: (
    collection: RuntimeModelConfigCollection,
    deletedProviderId?: string,
  ) => void
}) {
  const configApi = api ?? adminModelConfigApi
  const queryClient = useQueryClient()
  const loadedSelectionRef = useRef<string | null | undefined>(undefined)
  const [selectedId, setSelectedId] = useState<string | null | undefined>()
  const [candidateModels, setCandidateModels] = useState<string[]>([])
  const [candidateService, setCandidateService] = useState("")
  const [candidateSearch, setCandidateSearch] = useState("")
  const [modelForm, setModelForm] = useState(EMPTY_MODEL_FORM)
  const [settingsTab, setSettingsTab] = useState<ModelSettingsTab>("basic")
  const [providerSheet, setProviderSheet] = useState<ProviderSheetState>(null)
  const [modelProviderId, setModelProviderId] = useState("default")
  const [probeStartRequestId, setProbeStartRequestId] = useState(0)
  const [pendingProbeMetadata, setPendingProbeMetadata] =
    useState<ProbeDraftMetadata | null>(null)
  const [pendingDiscard, setPendingDiscard] = useState<(() => void) | null>(null)
  const { panelWidths, resizingPanel, beginPanelResize, handlePanelResizeKey } =
    useModelPanelWidths(compactAtAdmin)

  const query = useQuery({
    queryKey,
    queryFn: configApi.get,
    enabled: active,
  })

  const runtimeProviders = useMemo(() => {
    if (!query.data) return []
    return runtimeProvidersFromCollection(query.data, {
      // The user surface has no implicit platform service: an empty list means
      // the user has not added one yet.
      synthesizeDefault: api === undefined,
    })
  }, [api, query.data])

  const selectedItem =
    selectedId == null ? undefined : query.data?.items.find((item) => item.id === selectedId)
  const currentProvider = runtimeProviders.find(
    (provider) => provider.id === (selectedItem?.provider_id || modelProviderId || "default"),
  )
  const savedModelForm = selectedItem ? modelFormFromConfig(selectedItem) : EMPTY_MODEL_FORM
  const modelDirty =
    selectedId === null
      ? Boolean(modelForm.model.trim())
      : Boolean(selectedItem && JSON.stringify(savedModelForm) !== JSON.stringify(modelForm))

  useEffect(() => {
    if (!query.data) return
    if (selectedId === undefined) {
      // A deep link names a provider, not a model, so open its first model.
      const preferred = initialProviderId
        ? query.data.items.find((item) => (item.provider_id ?? "default") === initialProviderId)
        : undefined
      if (initialProviderId && !preferred) {
        // The deep-linked provider exists but has no models yet: open its
        // "add model" form instead of silently switching to another provider.
        setModelProviderId(initialProviderId)
        setModelForm(EMPTY_MODEL_FORM)
        setSelectedId(null)
        return
      }
      setSelectedId(preferred?.id ?? query.data.default_model_id)
      return
    }
    if (selectedId === null) return
    const selected = query.data.items.find((item) => item.id === selectedId)
    if (!selected) {
      setSelectedId(query.data.default_model_id)
      return
    }
    if (loadedSelectionRef.current === selectedId) {
      if (!selected.model.enabled && modelForm.enabled) {
        setModelForm((value) => ({ ...value, enabled: false }))
      }
      return
    }
    setModelForm(modelFormFromConfig(selected))
    setPendingProbeMetadata(null)
    setModelProviderId(selected.provider_id ?? "default")
    setCandidateSearch("")
    loadedSelectionRef.current = selectedId
  }, [initialProviderId, modelForm.enabled, query.data, selectedId])

  const selected = selectedItem
  const selectedAvailability = selected
    ? getModelAvailabilityPresentation({ ...selected.model, enabled: modelForm.enabled })
    : null
  const selectedEnabled = selected
    ? isModelEnabledForDisplay({ ...selected.model, enabled: modelForm.enabled })
    : modelForm.enabled

  const applyCollection = (collection: RuntimeModelConfigCollection) => {
    queryClient.setQueryData(queryKey, collection)
    void queryClient.refetchQueries({ queryKey: queryKeys.models.catalog, type: "all" })
    void queryClient.invalidateQueries({ queryKey: queryKeys.models.dryRunAll })
  }

  const applyProbeDraft = (patch: ProbeDraftPatch, metadata: ProbeDraftMetadata) => {
    setModelForm((value) => ({
      ...value,
      ...(patch.supportsText !== undefined ? { supportsText: patch.supportsText } : {}),
      ...(patch.supportsVision !== undefined ? { supportsVision: patch.supportsVision } : {}),
      ...(patch.supportsReasoning !== undefined
        ? { supportsReasoning: patch.supportsReasoning }
        : {}),
      ...(patch.supportsReasoning !== undefined
        ? { reasoningCapabilityProbed: true }
        : {}),
      ...(metadata.reasoningCapabilityProbed !== undefined
        ? { reasoningCapabilityProbed: metadata.reasoningCapabilityProbed }
        : {}),
      ...(patch.supportsStreamUsage !== undefined
        ? { supportsStreamUsage: patch.supportsStreamUsage }
        : {}),
      ...(patch.reasoningEffortMap
        ? { reasoningEffortMap: patch.reasoningEffortMap }
        : {}),
      params: {
        ...value.params,
        ...(patch.dialect ? { dialect: patch.dialect } : {}),
        ...(patch.maxTokensField ? { maxTokensField: patch.maxTokensField } : {}),
        ...(patch.sendToolChoice !== undefined
          ? {
              sendToolChoice: patch.sendToolChoice,
              toolChoice: patch.sendToolChoice ? ("auto" as const) : ("omit" as const),
            }
          : {}),
      },
    }))
    setPendingProbeMetadata(metadata)
  }

  const providerSyncMutation = useMutation({
    mutationFn: () => {
      if (!configApi.syncAllProviders) throw new Error("当前配置不支持同步目录")
      return configApi.syncAllProviders()
    },
    onSuccess: (collection) => {
      applyCollection(collection)
      const reasons = modelCatalogFailureReasons(collection.provider_errors)
      if (reasons || collection.catalog_stale) {
        toast.warning("部分模型服务的目录刷新失败", {
          description: reasons
            ? `${reasons}。部分服务仍可能显示上次的模型列表。`
            : "部分服务仍在显示上次的模型列表。",
        })
      } else if (collection.catalog_incomplete) {
        toast.warning("模型目录刷新后仍有缺失，部分模型可能未显示")
      } else {
        toast.success("所有 Provider 模型目录已刷新")
      }
    },
    onError: (error: Error) => toast.error(error.message || "模型目录刷新失败"),
  })

  const modelSaveMutation = useMutation({
    mutationFn: async ({
      payload,
      id,
    }: {
      payload: UpdateRuntimeModelConfig
      id: string | null
    }) => {
      const collection = id
        ? configApi.updateModel(id, payload)
        : configApi.createModel(payload)
      let resolved = await collection
      if (!pendingProbeMetadata) return resolved
      const savedId =
        id ??
        resolved.items.find(
          (item) =>
            item.model.id === payload.model.id &&
            (item.provider_id ?? "default") === payload.model.provider_id,
        )?.id
      if (!savedId) return resolved
      resolved = await configApi.applyProbeSuite({
        model_id: savedId,
        summary: pendingProbeMetadata.summary,
        chat_availability: pendingProbeMetadata.chatAvailability,
      })
      return resolved
    },
    onSuccess: (collection, variables) => {
      applyCollection(collection)
      const saved = variables.id
        ? collection.items.find((item) => item.id === variables.id)
        : collection.items.find(
            (item) =>
              item.model.id === variables.payload.model.id &&
              (item.provider_id ?? "default") === variables.payload.model.provider_id,
          )
      if (saved) {
        setModelForm(modelFormFromConfig(saved))
        loadedSelectionRef.current = saved.id
      }
      setPendingProbeMetadata(null)
      setSelectedId(saved?.id ?? collection.default_model_id)
      toast.success(variables.id ? "模型配置已更新" : "模型配置已新建")
    },
    onError: (error: Error) => toast.error(error.message || "保存失败"),
  })

  const modelEnabledMutation = useMutation({
    mutationFn: ({ item, enabled }: { item: RuntimeModelConfig; enabled: boolean }) =>
      configApi.updateModel(item.id, modelTogglePayload(item, enabled)),
    onSuccess: (collection, variables) => {
      applyCollection(collection)
      if (selectedId === variables.item.id) {
        setModelForm((value) => ({ ...value, enabled: variables.enabled }))
      }
      toast.success(variables.enabled ? "模型已启用" : "模型已停用")
    },
    onError: (error: Error) => toast.error(error.message || "模型状态更新失败"),
  })

  const defaultMutation = useMutation({
    mutationFn: (modelId: string) => {
      // The user surface has no platform default model at all.
      if (!configApi.setDefault) throw new Error("当前配置没有平台默认模型")
      if (!modelId) return modelConfigApi.clearDefaultRuntimeModelConfig()
      return configApi.setDefault(modelId)
    },
    onMutate: async (modelId) => {
      await queryClient.cancelQueries({ queryKey })
      const previous = queryClient.getQueryData<RuntimeModelConfigCollection>(queryKey)
      if (previous && modelId) {
        queryClient.setQueryData(queryKey, withOptimisticDefaultModel(previous, modelId))
      }
      return { previous }
    },
    onSuccess: (collection) => {
      applyCollection(collection)
      toast.success("已设为新会话默认模型")
    },
    onError: (error: Error, _modelId, context) => {
      if (context?.previous) queryClient.setQueryData(queryKey, context.previous)
      toast.error(error.message || "设置默认模型失败，已恢复原默认模型")
    },
  })

  const guardDiscardDraft = (action: () => void) => {
    if (!modelDirty) action()
    else setPendingDiscard(() => action)
  }

  const choose = (id: string) => {
    if (id === selectedId) return
    guardDiscardDraft(() => {
      const item = query.data?.items.find((value) => value.id === id)
      if (item) setModelProviderId(item.provider_id ?? "default")
      loadedSelectionRef.current = null
      setSelectedId(id)
      setSettingsTab("basic")
      setPendingProbeMetadata(null)
    })
  }

  const createNew = (providerId = modelProviderId || query.data?.active_provider_id || "default") => {
    guardDiscardDraft(() => {
      setModelProviderId(providerId)
      loadedSelectionRef.current = null
      setSelectedId(null)
      setModelForm(EMPTY_MODEL_FORM)
      setSettingsTab("basic")
      setCandidateSearch("")
      setPendingProbeMetadata(null)
    })
  }

  const saveModel = () => {
    if (!currentProvider?.service.base_url.trim()) {
      toast.error("请先保存 Provider 连接")
      return
    }
    const modelId = modelForm.model.trim()
    const rawContextWindow = modelForm.contextWindow.trim()
    const contextWindow = rawContextWindow ? Number(rawContextWindow) : null
    const catalogModel = query.data?.items.find(
        (item) =>
          item.model.id === modelId && (item.provider_id ?? "default") === modelProviderId,
    )
    if (
      !modelId ||
      (contextWindow !== null && (!Number.isInteger(contextWindow) || contextWindow <= 0)) ||
      (contextWindow === null && !catalogModel)
    ) {
      toast.error("新增模型时请填写有效的上下文上限")
      return
    }
    if (modelForm.params.extraBody.trim() && !isValidJsonObject(modelForm.params.extraBody)) {
      toast.error("请求体覆盖必须是合法的 JSON 对象")
      return
    }
    modelSaveMutation.mutate({
      id: selectedId ?? null,
      payload: modelSavePayload(modelId, modelProviderId, modelForm, contextWindow),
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
      <div className="space-y-2 p-6 text-center text-sm">
        <p role="alert" className="text-destructive">
          模型服务配置加载失败{query.error?.message ? `：${query.error.message}` : ""}
        </p>
        <Button type="button" variant="outline" disabled={query.isFetching} onClick={() => void query.refetch()}>
          重试
        </Button>
      </div>
    )

  const collection = query.data
  const modelBusy = modelSaveMutation.isPending || defaultMutation.isPending
  const providerName = candidateService || currentProvider?.name || "默认 Provider"
  const effectiveDialectId =
    modelForm.params.dialect || selected?.model.effective_dialect || "default"
  const effectiveDialectOption = collection.dialects.find(
    (item) => item.id === effectiveDialectId,
  )
  const effectiveReasoningEffortMap = resolveReasoningEffortMap(
    modelForm.reasoningEffortMap,
    selected?.model.effective_reasoning_effort_map,
    effectiveDialectOption?.reasoning_effort_map,
  )
  const offPresentation = resolveThinkingOffPresentation(
    selected?.model.effective_thinking_off_mode ?? effectiveDialectOption?.thinking_off_mode,
  )
  const effectiveConfigContext = {
    selected,
    collection,
    providerId: modelProviderId,
    providerName,
    provider: currentProvider,
  }
  const effectiveConfig = buildEffectiveConfig(modelForm, effectiveConfigContext)
  const savedEffectiveConfig =
    modelDirty && selected ? buildEffectiveConfig(savedModelForm, effectiveConfigContext) : null

  const draftModelId = modelForm.model.trim()
  const probeModelId =
    selectedId ??
    (draftModelId && modelProviderId && modelProviderId !== "default"
      ? `${modelProviderId}::${draftModelId}`
      : draftModelId)

  return (
    <div className="relative isolate min-h-[calc(100vh-3rem)] bg-muted/28">
      <div
        className={`grid h-[calc(100vh-3rem)] ${showInspector ? "grid-cols-[var(--model-catalog-width)_6px_minmax(420px,1fr)_6px_var(--model-inspector-width)]" : "grid-cols-[var(--model-catalog-width)_6px_minmax(420px,1fr)]"} ${compactAtAdmin ? "max-[1360px]:h-auto max-[1360px]:grid-cols-[270px_minmax(0,1fr)] max-[1000px]:grid-cols-1" : "max-[1120px]:h-auto max-[1120px]:grid-cols-[270px_minmax(0,1fr)] max-[760px]:grid-cols-1"}`}
        style={
          {
            "--model-catalog-width": `${panelWidths.catalog}px`,
            "--model-inspector-width": `${panelWidths.inspector}px`,
          } as CSSProperties
        }
      >
        <ModelCatalogSidebar
          collection={collection}
          runtimeProviders={runtimeProviders}
          compactAtAdmin={compactAtAdmin}
          selectedId={selectedId}
          modelProviderId={modelProviderId}
          defaultPending={defaultMutation.isPending}
          onSetDefault={(modelId) => defaultMutation.mutate(modelId)}
          canSetDefault={Boolean(configApi.setDefault)}
          syncPending={providerSyncMutation.isPending}
          onSync={() => providerSyncMutation.mutate()}
          canSync={Boolean(configApi.syncAllProviders)}
          enabledPending={modelEnabledMutation.isPending}
          onToggleEnabled={(item, enabled) => modelEnabledMutation.mutate({ item, enabled })}
          onOpenProvider={(providerId) => setProviderSheet({ providerId })}
          onSelectProvider={setModelProviderId}
          onCreateNew={createNew}
          onChoose={choose}
        />

        <PanelWidthHandle
          label="调整模型目录宽度"
          compactAtAdmin={compactAtAdmin}
          active={resizingPanel === "catalog"}
          onPointerDown={(event) => beginPanelResize("catalog", event)}
          onKeyDown={(event) => handlePanelResizeKey("catalog", event)}
        />

        <ModelEditor
          collection={collection}
          currentProvider={currentProvider}
          providerName={providerName}
          selectedId={selectedId}
          selected={selected}
          selectedAvailability={selectedAvailability}
          selectedEnabled={selectedEnabled}
          modelForm={modelForm}
          onModelFormChange={setModelForm}
          modelDirty={modelDirty}
          modelBusy={modelBusy}
          saving={modelSaveMutation.isPending}
          onSave={saveModel}
          settingsTab={settingsTab}
          onSettingsTabChange={setSettingsTab}
          candidateModels={candidateModels}
          candidateSearch={candidateSearch}
          onCandidateSearchChange={setCandidateSearch}
          probeModelId={probeModelId}
          probeStartRequestId={probeStartRequestId}
          canRunProbe={canRunProbe}
          onStartProbe={() => {
            setSettingsTab("request")
            setProbeStartRequestId((value) => value + 1)
          }}
          onApplyProbeDraft={applyProbeDraft}
          onCollection={applyCollection}
          onOpenProvider={(providerId) => setProviderSheet({ providerId })}
          offPresentation={offPresentation}
          effectiveReasoningEffortMap={effectiveReasoningEffortMap}
        />

        {showInspector ? (
          <>
            <PanelWidthHandle
              label="调整结果面板宽度"
              compactAtAdmin={compactAtAdmin}
              active={resizingPanel === "inspector"}
              onPointerDown={(event) => beginPanelResize("inspector", event)}
              onKeyDown={(event) => handlePanelResizeKey("inspector", event)}
            />

            <ModelInspectorPanel
              active={active}
              compactAtAdmin={compactAtAdmin}
              selectedId={selectedId}
              modelForm={modelForm}
              modelDirty={modelDirty}
              effectiveConfig={effectiveConfig}
              savedEffectiveConfig={savedEffectiveConfig}
            />
          </>
        ) : null}
      </div>

      {providerSheet ? (
        <ModelProviderSheet
          api={configApi}
          allowLastProviderDelete={allowLastProviderDelete}
          allowedAuthModes={allowedAuthModes}
          collection={collection}
          providerId={providerSheet.providerId}
          onClose={() => setProviderSheet(null)}
          onCollection={applyCollection}
          onSaved={setModelProviderId}
          onDeleted={(next) => {
            const removedProviderId = providerSheet?.providerId ?? undefined
            if (next.default_model_id) {
              setSelectedId(next.default_model_id)
            } else {
              setSelectedId(null)
              setModelForm(EMPTY_MODEL_FORM)
            }
            onProviderDeleted?.(next, removedProviderId)
          }}
          onCandidates={(result) => {
            setCandidateModels(result?.models ?? [])
            setCandidateService(result?.service_name ?? "")
            if (result) setCandidateSearch("")
          }}
        />
      ) : null}

      <AlertDialog
        open={pendingDiscard !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDiscard(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>放弃未保存的修改？</AlertDialogTitle>
            <AlertDialogDescription>
              当前模型有未保存的修改，切换后将丢失。确定切换吗？
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                pendingDiscard?.()
                setPendingDiscard(null)
              }}
            >
              确定切换
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
