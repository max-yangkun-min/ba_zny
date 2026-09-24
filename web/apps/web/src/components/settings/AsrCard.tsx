import {
  getAsrSettings,
  updateAsrSettings,
  type AsrInput,
  type AsrSettings,
} from "@/agent/api/asr"
import { useRuntimeFeaturesStore } from "@/agent/stores/runtime-features-store"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2, Mic } from "lucide-react"
import { queryKeys } from "@/lib/query-keys"
import { Button } from "@blade-hq/ui/composites/button"
import { useEffect, useId, useRef, useState } from "react"
import { toast } from "sonner"
import { OptionSelect, type SelectOption } from "./OptionSelect"

const PROVIDER_OPTIONS: SelectOption<NonNullable<AsrInput["provider"]>>[] = [
  { value: "volcengine", label: "豆包 Seed-ASR" },
  { value: "qwen", label: "Qwen ASR" },
]

const API_MODE_OPTIONS: SelectOption<NonNullable<AsrInput["api_mode"]>>[] = [
  { value: "audio_transcriptions", label: "文件转写" },
  { value: "chat_completions", label: "对话音频" },
]

const SELECT_CLASS =
  "h-auto w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground dark:bg-background"

const INITIAL_FORM: AsrInput = {
  provider: "volcengine",
  base_url: "",
  model: "qwen3-asr",
  language: "zh",
  api_mode: "audio_transcriptions",
  stream: true,
  resource_id: "volc.seedasr.sauc.duration",
}

export function AsrCard() {
  const queryClient = useQueryClient()
  const [apiKey, setApiKey] = useState<string | null>(null)
  const [baseUrlDirty, setBaseUrlDirty] = useState(false)
  const [form, setForm] = useState<AsrInput>(INITIAL_FORM)
  const initializedRef = useRef(false)
  const providerSelectId = useId()
  const apiModeSelectId = useId()
  const settingsQuery = useQuery({
    queryKey: queryKeys.admin.asrSettings,
    queryFn: getAsrSettings,
  })
  const settings = settingsQuery.data

  useEffect(() => {
    if (!settings || initializedRef.current) return
    initializedRef.current = true
    setForm({
      provider: settings.provider,
      base_url: settings.base_url,
      model: settings.model,
      language: settings.language,
      api_mode: settings.api_mode,
      stream: settings.stream,
      resource_id: settings.resource_id,
    })
    setBaseUrlDirty(false)
  }, [settings])

  const saveMutation = useMutation({
    mutationFn: (input: AsrInput) => updateAsrSettings(input),
    onSuccess: (data: AsrSettings) => {
      setApiKey(null)
      setBaseUrlDirty(false)
      setForm({
        provider: data.provider,
        base_url: data.base_url,
        model: data.model,
        language: data.language,
        api_mode: data.api_mode,
        stream: data.stream,
        resource_id: data.resource_id,
      })
      queryClient.setQueryData(queryKeys.admin.asrSettings, data)
      useRuntimeFeaturesStore.getState().setFeatures({
        asrEnabled: data.enabled,
        asrProvider: data.provider,
      })
      toast.success(data.enabled ? "配置已保存，语音输入立即生效" : "配置已保存，语音输入已关闭")
    },
    onError: (error: Error) => toast.error(error.message || "保存失败"),
  })

  const busy = saveMutation.isPending
  const updateField = <K extends keyof AsrInput>(key: K, value: AsrInput[K]) => {
    setForm((current) => ({ ...current, [key]: value }))
  }
  const changeProvider = (provider: AsrInput["provider"]) => {
    const returningToSavedProvider = provider === settings?.provider
    const savedBaseUrl = settings?.base_url ?? ""
    setApiKey(null)
    setBaseUrlDirty(!returningToSavedProvider)
    setForm((current) => ({
      ...current,
      provider,
      // 两个 provider 的地址协议不同，切换时不能沿用另一家的地址。
      base_url: returningToSavedProvider ? savedBaseUrl : "",
    }))
  }
  const submit = () => {
    // GET 返回的是脱敏地址；未编辑时不要把脱敏值写回，保留服务端的完整路由信息。
    const { base_url: _baseUrl, ...formWithoutBaseUrl } = form
    const input: AsrInput = baseUrlDirty ? { ...form } : formWithoutBaseUrl
    if (apiKey !== null) input.api_key = apiKey
    else if (settings && form.provider !== settings.provider) input.api_key = ""
    saveMutation.mutate(input)
  }
  const disable = () => {
    const input: AsrInput = {
      ...form,
      api_key: "",
    }
    // Qwen 以服务地址判断是否开启；豆包则只清密钥，未编辑的脱敏地址不能写回。
    if (form.provider === "qwen") input.base_url = ""
    else if (!baseUrlDirty) {
      const { base_url: _baseUrl, ...inputWithoutBaseUrl } = input
      saveMutation.mutate(inputWithoutBaseUrl)
      return
    }
    saveMutation.mutate(input)
  }

  return (
    <div className="space-y-3 rounded-xl border border-border bg-card p-4">
      <div>
        <div className="flex items-center gap-2">
          <Mic size={14} className="shrink-0 text-muted-foreground" />
          <div className="text-xs font-medium text-foreground">语音输入</div>
          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
            仅管理员可见
          </span>
          {settings ? (
            <span
              className={`rounded px-1.5 py-0.5 text-[10px] ${
                settings.enabled
                  ? "bg-swf-success-soft text-swf-success"
                  : "bg-muted text-muted-foreground"
              }`}
            >
              {settings.enabled ? "已开启" : "未开启"}
            </span>
          ) : null}
        </div>
        <div className="mt-1 text-[11px] leading-4 text-muted-foreground">
          配置语音服务和识别方式。保存后新录音立即生效，无需重启服务。
        </div>
      </div>

      {settingsQuery.isLoading ? (
        <div className="flex items-center gap-2 py-2 text-[11px] text-muted-foreground">
          <Loader2 size={12} className="animate-spin" /> 加载语音输入配置
        </div>
      ) : settingsQuery.isError ? (
        <div className="space-y-2 py-2 text-[11px] text-muted-foreground">
          <div>语音输入配置加载失败，请重试。</div>
          <Button
            type="button"
            onClick={() => settingsQuery.refetch()}
            className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
          >
            重新加载
          </Button>
        </div>
      ) : (
        <>
          <label htmlFor={providerSelectId} className="block space-y-1">
            <div className="text-[11px] text-foreground">语音服务</div>
            <OptionSelect
              id={providerSelectId}
              value={form.provider ?? "volcengine"}
              options={PROVIDER_OPTIONS}
              onValueChange={changeProvider}
              className={SELECT_CLASS}
            />
          </label>

          <label className="block space-y-1">
            <div className="text-[11px] text-foreground">服务密钥</div>
            <input
              type="password"
              value={apiKey ?? ""}
              placeholder={settings?.api_key_preview || "输入服务密钥（不修改请留空）"}
              onChange={(event) => setApiKey(event.target.value)}
              className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground outline-none focus:border-ring"
            />
          </label>

          <label className="block space-y-1">
            <div className="text-[11px] text-foreground">服务地址</div>
            <input
              type="text"
              value={form.base_url ?? ""}
              onChange={(event) => {
                setBaseUrlDirty(true)
                updateField("base_url", event.target.value)
              }}
              placeholder="填写服务地址（如需自定义）"
              className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground outline-none focus:border-ring"
            />
          </label>

          {form.provider === "qwen" ? (
            <>
              <div className="grid grid-cols-2 gap-2">
                <label className="block space-y-1">
                  <div className="text-[11px] text-foreground">识别模型</div>
                  <input
                    type="text"
                    value={form.model ?? ""}
                    onChange={(event) => updateField("model", event.target.value)}
                    className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground"
                  />
                </label>
                <label className="block space-y-1">
                  <div className="text-[11px] text-foreground">识别语言</div>
                  <input
                    type="text"
                    value={form.language ?? ""}
                    onChange={(event) => updateField("language", event.target.value)}
                    className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground"
                  />
                </label>
              </div>
              <label htmlFor={apiModeSelectId} className="block space-y-1">
                <div className="text-[11px] text-foreground">提交方式</div>
                <OptionSelect
                  id={apiModeSelectId}
                  value={form.api_mode ?? "audio_transcriptions"}
                  options={API_MODE_OPTIONS}
                  onValueChange={(value) => updateField("api_mode", value)}
                  className={SELECT_CLASS}
                />
              </label>
              <label className="flex items-center gap-2 text-[11px] text-foreground">
                <input
                  type="checkbox"
                  checked={form.stream ?? true}
                  onChange={(event) => updateField("stream", event.target.checked)}
                />
                实时显示识别结果（私有化 Qwen 默认开启）
              </label>
            </>
          ) : (
            <label className="block space-y-1">
              <div className="text-[11px] text-foreground">服务方案</div>
              <input
                type="text"
                value={form.resource_id ?? ""}
                onChange={(event) => updateField("resource_id", event.target.value)}
                className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground"
              />
            </label>
          )}

          <div className="flex items-center justify-end gap-2">
            {settings?.enabled ? (
              <Button
                type="button"
                disabled={busy}
                onClick={disable}
                className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-swf-danger transition-colors hover:bg-swf-danger-soft disabled:opacity-50"
              >
                关闭语音输入
              </Button>
            ) : null}
            <Button
              type="button"
              disabled={busy}
              onClick={submit}
              className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-swf-primary-hover disabled:opacity-50"
            >
              {busy ? <Loader2 size={12} className="animate-spin" /> : null}
              保存
            </Button>
          </div>
        </>
      )}
    </div>
  )
}
