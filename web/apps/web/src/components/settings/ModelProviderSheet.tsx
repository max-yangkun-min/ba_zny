import type {
  ModelAuthMode,
  RuntimeModelConfigCollection,
  UpdateRuntimeModelService,
  UpdateRuntimeProvider,
} from "@/agent"
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@blade-hq/ui/composites/alert-dialog"
import { Button } from "@blade-hq/ui/composites/button"
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@blade-hq/ui/composites/sheet"
import { useMutation } from "@tanstack/react-query"
import { Eye, EyeOff, Loader2, Server, Trash2, X } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"
import { ActionButton, Field, SwitchRow, ThinkingFormatField } from "./ModelConfigFields"
import type { ModelConfigApi } from "./model-config-api"
import { OptionSelect } from "./OptionSelect"
import type { ServiceFormState } from "./model-config-logic"
import { isValidJsonObject } from "./model-request-params"

const AUTH_MODE_OPTIONS: Array<{ value: ModelAuthMode; label: string }> = [
  { value: "current_user", label: "使用当前用户身份（Blade Gateway）" },
  { value: "fixed_key", label: "使用固定 API Key" },
  { value: "none", label: "无需鉴权" },
]

export function ModelProviderSheet({
  collection,
  providerId,
  api,
  allowLastProviderDelete = false,
  allowedAuthModes,
  onClose,
  onCollection,
  onSaved,
  onDeleted,
  onCandidates,
}: {
  collection: RuntimeModelConfigCollection
  providerId: string | null
  /** Whose configuration to edit. Defaults to the administrator surface. */
  api: ModelConfigApi
  /** A user's last provider can be deleted; the platform always keeps one. */
  allowLastProviderDelete?: boolean
  /** Omit modes the caller's route rejects (the personal surface has no gateway auth). */
  allowedAuthModes?: readonly ModelAuthMode[]
  onClose: () => void
  onCollection: (collection: RuntimeModelConfigCollection) => void
  onSaved: (providerId: string) => void
  onDeleted: (collection: RuntimeModelConfigCollection) => void
  onCandidates: (result: { models: string[]; service_name: string } | null) => void
}) {
  const provider = collection.providers?.find((item) => item.id === providerId)
  const authModeOptions = allowedAuthModes
    ? AUTH_MODE_OPTIONS.filter((option) => allowedAuthModes.includes(option.value))
    : AUTH_MODE_OPTIONS
  const [providerEnabledForm, setProviderEnabledForm] = useState(provider?.enabled ?? true)
  const [providerNameForm, setProviderNameForm] = useState(provider?.name ?? "")
  const [providerHeadersForm, setProviderHeadersForm] = useState(
    JSON.stringify(provider?.headers || {}, null, 2),
  )
  const [serviceForm, setServiceForm] = useState<ServiceFormState>({
    baseUrl: provider?.service.base_url ?? "",
    apiKey: "",
    thinkingRequestFormat: provider?.service.thinking_request_format ?? "auto",
    authMode: provider?.service.auth_mode ?? "fixed_key",
  })
  const [showKey, setShowKey] = useState(false)
  const [clearKey, setClearKey] = useState(false)
  const [serviceMessage, setServiceMessage] = useState("")
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)

  const markServiceChanged = (update: (value: ServiceFormState) => ServiceFormState) => {
    setServiceForm(update)
    setServiceMessage("")
  }

  const editingProviderOwnsAdminDefault = collection.items.some(
    (item) => item.id === collection.admin_default_model_id && item.provider_id === providerId,
  )
  const providerDeleteBlockedReason =
    !allowLastProviderDelete && (collection.providers?.length ?? 1) <= 1
      ? "至少需要保留一个 Provider"
      : editingProviderOwnsAdminDefault
        ? "该 Provider 包含当前平台默认模型，请先更换默认模型"
        : undefined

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

  const providerPayload = (): UpdateRuntimeProvider | null => {
    const service = servicePayload()
    if (!service) return null
    if (!providerNameForm.trim()) {
      toast.error("请填写 Provider 名称")
      return null
    }
    if (!isValidJsonObject(providerHeadersForm)) {
      toast.error("Provider 请求头必须是合法的 JSON 对象")
      return null
    }
    return {
      name: providerNameForm.trim(),
      service,
      headers: JSON.parse(providerHeadersForm),
      enabled: providerEnabledForm,
    }
  }

  const serviceTestMutation = useMutation({
    mutationFn: api.listCandidates,
    onSuccess: (result) => {
      onCandidates(result)
      setServiceMessage(`连接正常，已读取 ${result.models.length} 个模型`)
    },
    onError: (error: Error) => {
      onCandidates(null)
      setServiceMessage(error.message || "模型服务连接失败")
    },
  })

  const serviceSaveMutation = useMutation({
    mutationFn: ({ id, payload }: { id: string | null; payload: UpdateRuntimeProvider }) =>
      id
        ? api.updateProvider(id, payload)
        : api.createProvider(payload),
    onSuccess: (saved, variables) => {
      onCollection(saved)
      const savedProvider = variables.id
        ? saved.providers?.find((item) => item.id === variables.id)
        : saved.providers?.find((item) => item.name === variables.payload.name)
      if (savedProvider) onSaved(savedProvider.id)
      onClose()
      toast.success("模型服务连接已保存")
    },
    onError: (error: Error) => toast.error(error.message || "模型服务连接保存失败"),
  })

  const providerDeleteMutation = useMutation({
    mutationFn: api.deleteProvider,
    onSuccess: (next) => {
      onCollection(next)
      onDeleted(next)
      onClose()
      toast.success("Provider 已删除")
    },
    onError: (error: Error) => toast.error(error.message || "Provider 删除失败"),
  })

  return (
    <>
      <Sheet
        open
        onOpenChange={(open) => {
          if (!open) onClose()
        }}
      >
        <SheetContent
          side="right"
          showCloseButton={false}
          className="gap-0 bg-background p-0 shadow-2xl data-[side=right]:w-full data-[side=right]:max-w-xl data-[side=right]:sm:max-w-xl"
        >
          <div className="flex items-start justify-between border-b border-border p-6">
            <div>
              <SheetTitle className="text-lg font-bold">{providerId ? "编辑 Provider" : "添加 Provider"}</SheetTitle>
              <SheetDescription className="mt-1 text-xs text-muted-foreground">保存连接后自动刷新模型目录。</SheetDescription>
            </div>
            <Button type="button" aria-label="关闭 Provider 设置" onClick={onClose} className="rounded-lg p-2 hover:bg-accent"><X size={18} /></Button>
          </div>
          <div className="flex-1 space-y-5 overflow-y-auto p-6">
            <Field label="显示名称" value={providerNameForm} placeholder="例如：OpenRouter 内网代理" help="用于区分提供同名模型的不同服务。" onChange={setProviderNameForm} />
            {providerId ? (
              <div className="space-y-1.5 text-xs font-medium">
                Provider 状态
                <SwitchRow
                  checked={providerEnabledForm}
                  onCheckedChange={setProviderEnabledForm}
                  className="flex min-h-10 w-full items-center justify-between gap-3 rounded-md border border-border px-3 py-2 text-left text-xs font-normal hover:border-ring"
                >
                  <span className="min-w-0 leading-5">{providerEnabledForm ? "已启用，其下模型可供选择" : "已停用，其下模型整组隐藏（各模型开关状态保留）"}</span>
                </SwitchRow>
                <span className="block text-[11px] font-normal text-muted-foreground">保存连接后生效；重新启用即恢复原有模型。</span>
              </div>
            ) : null}
            <Field label="服务地址" value={serviceForm.baseUrl} placeholder="https://example.com/v1" help="支持 OpenAI 兼容的模型服务。" onChange={(baseUrl) => markServiceChanged((value) => ({ ...value, baseUrl }))} />
            <label htmlFor="runtime-model-auth-mode" className="block space-y-1.5 text-xs font-medium">
              访问方式
              <OptionSelect
                id="runtime-model-auth-mode"
                aria-label="访问方式"
                value={serviceForm.authMode}
                options={authModeOptions}
                onValueChange={(authMode) => markServiceChanged((value) => ({ ...value, authMode }))}
                className="h-10 w-full rounded-lg border border-border bg-transparent px-3 text-xs font-normal"
              />
            </label>
            {serviceForm.authMode === "fixed_key" ? (
              <div className="space-y-1.5"><label className="text-xs font-medium" htmlFor="runtime-model-api-key">API Key</label><div className="flex flex-wrap gap-2"><div className="relative min-w-48 flex-1"><input id="runtime-model-api-key" type={showKey ? "text" : "password"} value={serviceForm.apiKey} disabled={clearKey} placeholder={provider?.service.api_key_configured ? "已保存，留空则保持不变" : "请输入 API Key"} onChange={(event) => markServiceChanged((value) => ({ ...value, apiKey: event.target.value }))} className="h-10 w-full rounded-lg border border-border bg-transparent px-3 pr-9 text-xs" /><Button type="button" aria-label={showKey ? "隐藏 API Key" : "显示 API Key"} onClick={() => setShowKey((value) => !value)} className="absolute right-3 top-1/2 -translate-y-1/2">{showKey ? <EyeOff size={14} /> : <Eye size={14} />}</Button></div>{provider?.service.api_key_configured ? <ActionButton onClick={() => setClearKey((value) => !value)}>{clearKey ? "取消清除" : "清除密钥"}</ActionButton> : null}</div></div>
            ) : null}
            <ThinkingFormatField value={serviceForm.thinkingRequestFormat} effectiveValue={provider?.service.effective_thinking_request_format ?? "none"} onChange={(thinkingRequestFormat) => markServiceChanged((value) => ({ ...value, thinkingRequestFormat }))} />
            <label className="block space-y-1.5 text-xs font-medium">
              请求头
              <textarea
                value={providerHeadersForm}
                rows={4}
                placeholder='{"X-Tenant": "team-a"}'
                onChange={(event) => setProviderHeadersForm(event.target.value)}
                className="w-full rounded-md border border-border bg-background p-3 font-mono text-xs font-normal"
              />
              <span className="block text-[11px] font-normal text-muted-foreground">随发往此 Provider 的每个请求发送；X-Title、X-Session-ID 与认证头由运行时补充。</span>
            </label>
            {serviceMessage ? <p className="rounded-lg bg-muted p-3 text-xs text-muted-foreground">{serviceMessage}</p> : null}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border p-5 max-[640px]:p-4">
            <ActionButton title="测试连接并读取该服务的模型列表，不会保存配置" disabled={serviceTestMutation.isPending || serviceSaveMutation.isPending} onClick={() => { const service = servicePayload(); if (service && isValidJsonObject(providerHeadersForm)) serviceTestMutation.mutate({ service, headers: JSON.parse(providerHeadersForm), provider_id: providerId }); else if (service) toast.error("Provider 请求头必须是合法的 JSON 对象") }}>{serviceTestMutation.isPending ? <Loader2 size={13} className="animate-spin" /> : <Server size={13} />}<span className="whitespace-nowrap">测试并获取模型</span></ActionButton>
            {providerId ? (
              <>
                {providerDeleteBlockedReason ? (
                  <span className="order-first w-full text-left text-[10px] leading-4 text-swf-warning">
                    {providerDeleteBlockedReason}
                  </span>
                ) : null}
                <ActionButton
                  danger
                  disabled={providerDeleteMutation.isPending}
                  onClick={() => setDeleteConfirmOpen(true)}
                >
                  <Trash2 size={13} /> <span className="whitespace-nowrap">删除</span>
                </ActionButton>
              </>
            ) : null}
            <Button type="button" disabled={serviceSaveMutation.isPending} onClick={() => { const payload = providerPayload(); if (payload) serviceSaveMutation.mutate({ id: providerId, payload }) }} className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-lg bg-primary px-5 text-xs font-semibold text-primary-foreground disabled:opacity-50">{serviceSaveMutation.isPending ? <Loader2 size={13} className="animate-spin" /> : null}保存连接</Button>
          </div>
        </SheetContent>
      </Sheet>

      <AlertDialog open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}>
        <AlertDialogContent
          onEscapeKeyDown={(event) => event.preventDefault()}
          className="block w-[calc(100%_-_2rem)] gap-0 rounded-2xl border border-border bg-background p-6 shadow-2xl ring-0 focus:outline-none data-[size=default]:max-w-md data-[size=default]:sm:max-w-md max-[480px]:p-5"
        >
          <AlertDialogTitle className="text-base font-bold">
            {providerDeleteBlockedReason
              ? `无法删除 Provider“${providerNameForm}”`
              : `删除 Provider“${providerNameForm}”？`}
          </AlertDialogTitle>
          <AlertDialogDescription className="mt-2 text-xs leading-5 text-muted-foreground">
            {providerDeleteBlockedReason
              ? providerDeleteBlockedReason
              : "它下面的模型配置会一并移除。正在使用这些模型的会话将无法继续使用该模型，此操作无法撤销。"}
          </AlertDialogDescription>
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              onClick={() => setDeleteConfirmOpen(false)}
              className="inline-flex h-9 items-center rounded-md border border-border px-4 text-xs font-semibold hover:bg-accent"
            >
              {providerDeleteBlockedReason ? "关闭" : "取消"}
            </Button>
            {!providerDeleteBlockedReason ? (
              <Button
                type="button"
                disabled={providerDeleteMutation.isPending}
                onClick={() => {
                  setDeleteConfirmOpen(false)
                  if (providerId) providerDeleteMutation.mutate(providerId)
                }}
                className="inline-flex h-9 items-center gap-1.5 rounded-md bg-destructive px-4 text-xs font-semibold text-destructive-foreground disabled:opacity-50"
              >
                确认删除
              </Button>
            ) : null}
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
