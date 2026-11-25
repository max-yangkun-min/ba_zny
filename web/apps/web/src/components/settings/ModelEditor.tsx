import type { RuntimeModelConfig, RuntimeModelConfigCollection, RuntimeProviderConfig } from "@/agent"
import { reasoningLevelLabel } from "@blade-hq/agent-react/rich-input"
import { Button } from "@blade-hq/ui/composites/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@blade-hq/ui/composites/tabs"
import { Loader2, Pencil, Search, Sparkles } from "lucide-react"
import { useMemo } from "react"
import { CapabilityCard, Card, SelectField, SwitchRow, TextField } from "./ModelConfigFields"
import { ModelProbeReport, type ProbeDraftMetadata, type ProbeDraftPatch } from "./ModelProbeReport"
import {
  type getModelAvailabilityPresentation,
  type ModelFormState,
  type ModelSettingsTab,
  REASONING_LEVELS,
  type resolveThinkingOffPresentation,
  updateParams,
} from "./model-config-logic"
import { filterModelCandidates } from "./model-candidate-search"
import type { RequestParamsFormState } from "./model-request-params"

export interface ModelEditorProps {
  collection: RuntimeModelConfigCollection
  currentProvider: RuntimeProviderConfig | undefined
  providerName: string
  selectedId: string | null | undefined
  selected: RuntimeModelConfig | undefined
  selectedAvailability: ReturnType<typeof getModelAvailabilityPresentation> | null
  selectedEnabled: boolean
  modelForm: ModelFormState
  onModelFormChange: (updater: (value: ModelFormState) => ModelFormState) => void
  modelDirty: boolean
  modelBusy: boolean
  saving: boolean
  onSave: () => void
  settingsTab: ModelSettingsTab
  onSettingsTabChange: (tab: ModelSettingsTab) => void
  candidateModels: string[]
  candidateSearch: string
  onCandidateSearchChange: (value: string) => void
  probeModelId: string
  probeStartRequestId: number
  /** The user surface cannot reach the administrator probe/dry-run routes. */
  canRunProbe: boolean
  onStartProbe: () => void
  onApplyProbeDraft: (patch: ProbeDraftPatch, metadata: ProbeDraftMetadata) => void
  onCollection: (collection: RuntimeModelConfigCollection) => void
  onOpenProvider: (providerId: string) => void
  offPresentation: ReturnType<typeof resolveThinkingOffPresentation>
  effectiveReasoningEffortMap: Record<string, string | null>
}

export function ModelEditor({
  collection,
  currentProvider,
  providerName,
  selectedId,
  selected,
  selectedAvailability,
  selectedEnabled,
  modelForm,
  onModelFormChange,
  modelDirty,
  modelBusy,
  saving,
  onSave,
  settingsTab,
  onSettingsTabChange,
  candidateModels,
  candidateSearch,
  onCandidateSearchChange,
  probeModelId,
  probeStartRequestId,
  canRunProbe,
  onStartProbe,
  onApplyProbeDraft,
  onCollection,
  onOpenProvider,
  offPresentation,
  effectiveReasoningEffortMap,
}: ModelEditorProps) {
  const offSelectable = offPresentation.selectable
  const visibleCandidateModels = useMemo(
    () => filterModelCandidates(candidateModels, candidateSearch),
    [candidateModels, candidateSearch],
  )

  return (
        <main className="min-w-0 overflow-y-auto p-5 max-[640px]:p-3">
          <div className="mb-3 flex flex-wrap items-center gap-2.5 px-1 text-[11px] text-muted-foreground">
            <span className="shrink-0">
              Provider：<b className="font-semibold text-foreground">{currentProvider?.name || "默认 Provider"}</b>
            </span>
            <span className="text-border max-[640px]:hidden">|</span>
            <span className="min-w-0 flex-1 truncate font-mono text-[10px] max-[640px]:basis-full">{currentProvider?.service.base_url || "尚未设置服务地址"}</span>
            {currentProvider?.last_sync_error ? (
              <span className="shrink-0 font-semibold text-swf-warning">连接需要检查</span>
            ) : null}
            <Button
              type="button"
              onClick={() => onOpenProvider(currentProvider?.id ?? collection.active_provider_id ?? "default")}
              className="ml-auto inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] font-semibold text-primary hover:underline"
            >
              <Pencil size={11} /> 编辑 Provider
            </Button>
          </div>
          <section className="mb-4 overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
            <div className="flex items-start justify-between gap-4 p-5 max-[760px]:flex-col max-[640px]:p-4">
              <div className="min-w-0">
                <p className="truncate text-[11px] font-semibold text-primary">{providerName} / {modelForm.model || "新模型"}</p>
                <div className="mt-1 flex items-center gap-2">
                  <h2 className="min-w-0 flex-1 truncate text-2xl font-bold max-[640px]:text-xl">{selectedId === null ? "添加模型" : modelForm.displayName || selected?.model.label || modelForm.model || "配置模型"}</h2>
                  <span className={`shrink-0 rounded-full px-2 py-1 text-[10px] font-semibold ${selectedEnabled ? "bg-swf-success-soft text-swf-success" : "bg-muted text-muted-foreground"}`}>{selectedEnabled ? "已启用" : "已停用"}</span>
                </div>
                <p className="mt-1 truncate text-xs text-muted-foreground">
                  模型 ID 与目录信息来自 Provider
                  {canRunProbe
                    ? ` · ${selectedAvailability?.probePassed ? "自动检测已通过" : selected?.model.probed_at ? "自动检测未通过" : "尚未检测"}`
                    : null}
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 max-[760px]:w-full max-[760px]:justify-start">
                {modelDirty ? (
                  <span className="text-[11px] font-semibold text-swf-warning">有未保存的修改</span>
                ) : null}
                {canRunProbe ? (
                  <Button
                    type="button"
                    disabled={!modelForm.model.trim()}
                    title="向模型发起 9 项检测请求并给出兼容设置建议，可能产生少量费用"
                    onClick={() => {
                      onStartProbe()
                    }}
                    className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-lg px-4 text-xs font-semibold disabled:opacity-50 bg-primary text-primary-foreground transition-colors duration-[120ms] ease-out hover:bg-swf-primary-hover"
                  >
                    <Sparkles size={13} /> 自动检测兼容设置
                  </Button>
                ) : null}
                <Button
                  type="button"
                  disabled={!modelDirty || modelBusy}
                  title={modelDirty ? "保存当前模型的修改，不影响 Provider 连接" : "当前没有未保存的修改"}
                  onClick={onSave}
                  className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-lg bg-primary px-5 text-xs font-semibold text-primary-foreground disabled:opacity-45"
                >
                  {saving ? <Loader2 size={13} className="animate-spin" /> : null}
                  保存
                </Button>
              </div>
            </div>
            <Tabs value={settingsTab} onValueChange={(value) => onSettingsTabChange(value as ModelSettingsTab)}>
            <TabsList
              aria-label="模型设置"
              className="relative flex shrink-0 gap-8 border-b border-border px-5"
            >
              {([
                ["basic", "基本信息"],
                ["request", "思考与请求"],
                ["compat", "兼容设置"],
              ] as const).map(([value, label]) => (
                <TabsTrigger
                  key={value}
                  value={value}
                  className={`relative shrink-0 whitespace-nowrap px-0.5 py-3 text-xs font-semibold transition-colors ${settingsTab === value ? "text-primary after:absolute after:inset-x-0 after:-bottom-px after:z-10 after:h-0.5 after:bg-primary" : "text-muted-foreground hover:text-foreground"}`}
                >
                  {label}
                </TabsTrigger>
              ))}
            </TabsList>

            {canRunProbe ? <ModelProbeReport
            key={probeModelId}
            modelId={probeModelId}
            disabled={!modelForm.model.trim()}
            onApplied={onCollection}
            onApplyDraft={onApplyProbeDraft}
            startRequestId={probeStartRequestId}
            hideActions
            showReport={settingsTab === "request"}
            currentValues={{
              dialect: modelForm.params.dialect,
              maxTokensField: modelForm.params.maxTokensField,
              sendToolChoice: modelForm.params.toolChoice === "auto",
              supportsText: modelForm.supportsText,
              supportsVision: modelForm.supportsVision,
              supportsReasoning: modelForm.supportsReasoning,
              supportsStreamUsage: modelForm.supportsStreamUsage,
              reasoningEffortMap: effectiveReasoningEffortMap,
            }}
            dialectReasoningMaps={Object.fromEntries(
              collection.dialects.map((item) => [item.id, item.reasoning_effort_map]),
            )}
          /> : null}

          <TabsContent value="basic">
              <Card title="模型身份" description="模型 ID 来自 Provider；显示名称和启用状态属于本地配置。">
                <div className="grid gap-4 sm:grid-cols-2">
                  <label className="space-y-1.5 text-xs font-medium">
                    模型 ID
                    <input
                      value={modelForm.model}
                      readOnly={selectedId !== null}
                      placeholder="选择候选模型或手动输入"
                      onChange={(event) => onModelFormChange((value) => ({ ...value, model: event.target.value }))}
                      className="h-10 w-full rounded-lg border border-border bg-muted/25 px-3 font-mono text-xs read-only:text-muted-foreground"
                    />
                    <span className="block text-[10px] font-normal text-muted-foreground">由 /models 返回，不在这里改写。</span>
                  </label>
                  <label className="space-y-1.5 text-xs font-medium">
                    显示名称
                    <input
                      value={modelForm.displayName}
                      placeholder={modelForm.model || "模型显示名称"}
                      onChange={(event) => onModelFormChange((value) => ({ ...value, displayName: event.target.value }))}
                      className="h-10 w-full rounded-lg border border-border bg-transparent px-3 text-xs"
                    />
                  </label>
                  <label className="space-y-1.5 text-xs font-medium">
                    上下文上限
                    <div className="flex">
                      <input
                        value={modelForm.contextWindow}
                        inputMode="numeric"
                        placeholder="留空则沿用服务返回值"
                        onChange={(event) => onModelFormChange((value) => ({ ...value, contextWindow: event.target.value }))}
                        className="h-10 min-w-0 flex-1 rounded-l-lg border border-border bg-transparent px-3 text-xs"
                      />
                      <span className="flex items-center rounded-r-lg border border-l-0 border-border px-3 text-[10px] text-muted-foreground">tokens</span>
                    </div>
                  </label>
                  <div className="space-y-1.5 text-xs font-medium">
                    模型状态
                    <SwitchRow
                      checked={selectedEnabled}
                      disabled={
                        !modelForm.model.trim() || Boolean(selectedAvailability && !selectedAvailability.canEnable)
                      }
                      onCheckedChange={() => onModelFormChange((value) => ({ ...value, enabled: !value.enabled }))}
                      className="flex h-10 w-full items-center justify-between rounded-lg border border-border px-3 text-left text-xs font-normal has-[:disabled]:opacity-60"
                    >
                      <span>
                        {selectedId === null
                          ? modelForm.enabled
                            ? "保存后可供用户选择"
                            : "保存后保持停用"
                          : selectedAvailability?.label}
                      </span>
                    </SwitchRow>
                  </div>
                </div>
                {candidateModels.length > 0 && selectedId === null ? (
                  <div className="rounded-xl border border-border">
                    <label className="relative block border-b border-border">
                      <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
                      <input value={candidateSearch} placeholder={`搜索 ${candidateModels.length} 个候选模型`} onChange={(event) => onCandidateSearchChange(event.target.value)} className="h-9 w-full bg-transparent pl-8 pr-3 text-xs" />
                    </label>
                    <div className="max-h-48 overflow-y-auto p-1">
                      {visibleCandidateModels.map((model) => (
                        <Button key={model} type="button" onClick={() => onModelFormChange((value) => ({ ...value, model }))} className="block w-full rounded-lg px-3 py-2 text-left font-mono text-xs hover:bg-accent">{model}</Button>
                      ))}
                    </div>
                  </div>
                ) : null}
              </Card>

              <Card title="能力" description="这些字段描述模型本身能接收或生成什么。">
                <div className="grid gap-3 sm:grid-cols-3">
                  <CapabilityCard label="文本输入" checked={modelForm.supportsText} onChange={(checked) => onModelFormChange((value) => ({ ...value, supportsText: checked }))} />
                  <CapabilityCard label="图片输入" checked={modelForm.supportsVision} onChange={(checked) => onModelFormChange((value) => ({ ...value, supportsVision: checked }))} />
                  {modelForm.supportsReasoning ? (
                    <CapabilityCard label="思考能力（已检测或由服务声明）" checked readOnly />
                  ) : null}
                </div>
              </Card>
          </TabsContent>

          <TabsContent value="request">
              <Card title="每次请求的默认值" description="会话可以临时覆盖；这里定义当前模型的起始值。">
                <div className="grid gap-5 sm:grid-cols-2">
                  <SelectField label="默认思考强度" value={modelForm.params.reasoningLevel} onChange={(reasoningLevel) => updateParams(onModelFormChange, { reasoningLevel })} options={[{ value: "", label: "跟随服务默认" }, ...(offSelectable ? [{ value: "off", label: reasoningLevelLabel("off") }] : []), ...REASONING_LEVELS.filter((level) => {
                    if (level === "off") return false
                    const mapped = effectiveReasoningEffortMap[level]
                    return typeof mapped === "string" && mapped.trim() && mapped.trim().toLowerCase() !== "null"
                  }).map((value) => ({ value, label: reasoningLevelLabel(value) }))]} />
                    <TextField label="最大回复长度" value={modelForm.params.maxTokens} inputMode="numeric" onChange={(maxTokens) => updateParams(onModelFormChange, { maxTokens })} />
                  <TextField label="Temperature" value={modelForm.params.temperature} inputMode="decimal" placeholder="留空：不发送" onChange={(temperature) => updateParams(onModelFormChange, { temperature })} />
                  <TextField label="Top P" value={modelForm.params.topP} inputMode="decimal" placeholder="留空：不发送" onChange={(topP) => updateParams(onModelFormChange, { topP })} />
                  <SelectField label="工具选择" value={modelForm.params.toolChoice} onChange={(toolChoice) => updateParams(onModelFormChange, { toolChoice: toolChoice as RequestParamsFormState["toolChoice"] })} options={[{ value: "omit", label: "不发送（默认）" }, { value: "auto", label: "auto" }, { value: "required", label: "required" }, { value: "none", label: "none" }]} />
                </div>
                <p className={`mt-4 rounded-lg border px-3 py-2 text-xs ${offSelectable ? "border-border text-muted-foreground" : "border-destructive/40 text-destructive"}`} data-testid="off-mode-notice">
                  <b className="font-medium">关闭思考的方式：</b>
                  {offPresentation.notice}
                </p>
                <label className="mt-5 block space-y-1.5 text-xs font-medium">
                  额外请求体 JSON
                  <textarea value={modelForm.params.extraBody} rows={5} onChange={(event) => updateParams(onModelFormChange, { extraBody: event.target.value })} className="w-full rounded-lg border border-border bg-transparent p-3 font-mono text-xs" />
                  <span className="block text-[10px] font-normal text-muted-foreground">用于兼容代理自定义参数；与标准字段冲突时，以标准表单字段为准。</span>
                </label>
              </Card>
              <Card title="思考强度映射" description="只有填写了实际发送值的档位才会提供给用户；留空表示该模型不支持。这里只描述开启思考后的档位，「关」由上面的关闭思考方式决定。">
                <div className="grid grid-cols-3 gap-3 px-3 pb-2 text-[10px] font-bold uppercase text-muted-foreground"><span>应用档位</span><span>发送给 API</span><span>运行结果</span></div>
                <div className="divide-y divide-border overflow-hidden rounded-xl border border-border">
                  <div className="grid grid-cols-3 items-center gap-3 bg-accent/40 p-3" data-testid="off-mode-row">
                    <span className="text-xs"><b>{reasoningLevelLabel("off")}</b><span className="ml-1.5 font-mono text-[10px] text-muted-foreground">off</span></span>
                    <span className="font-mono text-[10px] text-muted-foreground">{offPresentation.requestSummary}</span>
                    <span className="text-xs text-muted-foreground">{offSelectable ? "用户可选择" : "用户不可选择"}</span>
                  </div>
                  {REASONING_LEVELS.filter((level) => level !== "off").map((level) => {
                    const customized = Object.hasOwn(modelForm.reasoningEffortMap, level)
                    const mapped = effectiveReasoningEffortMap[level] ?? ""
                    const unavailable = !mapped || mapped.trim().toLowerCase() === "null"
                    return <div key={level} className="grid grid-cols-3 items-center gap-3 p-3"><span className="text-xs"><b>{reasoningLevelLabel(level)}</b><span className="ml-1.5 font-mono text-[10px] text-muted-foreground">{level}</span></span><input value={mapped} placeholder="不支持（留空或 null）" onChange={(event) => onModelFormChange((value) => ({ ...value, reasoningEffortMap: { ...(Object.keys(value.reasoningEffortMap).length > 0 ? value.reasoningEffortMap : Object.fromEntries(Object.entries(effectiveReasoningEffortMap).map(([key, inherited]) => [key, inherited ?? ""]))), [level]: event.target.value } }))} className="h-9 rounded-lg border border-border bg-transparent px-3 font-mono text-xs" /><span className="text-xs text-muted-foreground">{unavailable ? "用户不可选择" : mapped === level ? customized ? "原样映射" : "沿用当前映射" : customized ? `映射为 ${mapped}` : `当前映射为 ${mapped}`}</span></div>
                  })}
                </div>
              </Card>
          </TabsContent>

          <TabsContent value="compat">
              <Card title="API 字段兼容" description="通常由自动检测给出建议；你仍可手动修改。仅影响当前模型。">
                <div className="grid gap-5 sm:grid-cols-2">
                  <SelectField label="思考内容格式" value={modelForm.params.dialect} onChange={(dialect) => updateParams(onModelFormChange, { dialect })} options={[{ value: "", label: `自动（${selected?.model.effective_dialect || "default"}）` }, ...collection.dialects.map((item) => ({ value: item.id, label: item.label }))]} />
                  <SelectField label="回复上限字段" value={modelForm.params.maxTokensField} onChange={(maxTokensField) => updateParams(onModelFormChange, { maxTokensField })} options={[{ value: "", label: `自动（${selected?.model.effective_max_tokens_field || "max_completion_tokens"}）` }, { value: "max_completion_tokens", label: "max_completion_tokens" }, { value: "max_tokens", label: "max_tokens" }]} />
                </div>
                <div className="mt-5 grid gap-4 sm:grid-cols-2">
                  <CapabilityCard label="支持 developer 角色" checked={modelForm.supportsDeveloperRole} onChange={(checked) => onModelFormChange((value) => ({ ...value, supportsDeveloperRole: checked }))} />
                  <CapabilityCard label="支持 reasoning_effort" checked={modelForm.supportsReasoningEffort} onChange={(checked) => onModelFormChange((value) => ({ ...value, supportsReasoningEffort: checked }))} />
                  <CapabilityCard label="支持流式用量统计（stream_options）" checked={modelForm.supportsStreamUsage} onChange={(checked) => onModelFormChange((value) => ({ ...value, supportsStreamUsage: checked }))} />
                </div>
              </Card>
              <Card title="连接级设置" description="请求头、访问方式、思考接口格式属于 Provider 连接，对其下所有模型生效。">
                <div className="rounded-lg bg-muted/40 p-3 text-xs text-muted-foreground">
                  在{" "}
                  <Button
                    type="button"
                    onClick={() => onOpenProvider(currentProvider?.id ?? collection.active_provider_id ?? "default")}
                    className="font-semibold text-primary hover:underline"
                  >
                    编辑 Provider
                  </Button>{" "}
                  中修改连接配置。
                </div>
              </Card>
          </TabsContent>
          </Tabs>
          </section>
        </main>
  )
}
