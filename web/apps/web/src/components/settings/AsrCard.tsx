import {
  getAsrSettings,
  updateAsrSettings,
  type AsrSettings,
} from "@/agent/api/asr"
import { useRuntimeFeaturesStore } from "@/agent/stores/runtime-features-store"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2, Mic } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"

export function AsrCard() {
  const queryClient = useQueryClient()
  const [apiKey, setApiKey] = useState<string | null>(null)
  const asrProvider = useRuntimeFeaturesStore((state) => state.asrProvider)

  const settingsQuery = useQuery({
    queryKey: ["asr-settings"],
    queryFn: getAsrSettings,
    enabled: asrProvider === "volcengine",
  })
  const settings = settingsQuery.data

  const saveMutation = useMutation({
    mutationFn: (value: string) => updateAsrSettings({ api_key: value }),
    onSuccess: (data: AsrSettings) => {
      setApiKey(null)
      queryClient.setQueryData(["asr-settings"], data)
      if (asrProvider === "volcengine") {
        useRuntimeFeaturesStore.getState().setFeatures({ asrEnabled: data.enabled })
      }
      toast.success(data.enabled ? "已保存，语音输入立即生效" : "已保存，语音输入已关闭")
    },
    onError: (error: Error) => toast.error(error.message || "保存失败"),
  })

  const busy = saveMutation.isPending

  // Qwen 语音服务使用另一组部署配置，这张 API Key 卡片不适用于它。
  if (asrProvider !== "volcengine") return null

  return (
    <div className="space-y-3 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
      <div>
        <div className="flex items-center gap-2">
          <Mic size={14} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
          <div className="text-xs font-medium text-[hsl(var(--foreground))]">语音输入</div>
          <span className="rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
            仅管理员可见
          </span>
          {settings ? (
            <span
              className={`rounded px-1.5 py-0.5 text-[10px] ${
                settings.enabled
                  ? "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]"
                  : "bg-slate-500/10 text-slate-600"
              }`}
            >
              {settings.enabled ? "已开启" : "未开启"}
            </span>
          ) : null}
        </div>
        <div className="mt-1 text-[11px] leading-4 text-[hsl(var(--muted-foreground))]">
          配置豆包 Seed-ASR 的 API Key。保存后新录音立即使用，无需重启服务。
        </div>
      </div>

      {settingsQuery.isLoading ? (
        <div className="flex items-center gap-2 py-2 text-[11px] text-[hsl(var(--muted-foreground))]">
          <Loader2 size={12} className="animate-spin" /> 加载语音输入配置
        </div>
      ) : (
        <>
          <label className="block space-y-1">
            <div className="text-[11px] text-[hsl(var(--foreground))]">ASR API Key</div>
            <input
              type="password"
              value={apiKey ?? ""}
              placeholder={settings?.api_key_preview || "输入 API Key"}
              onChange={(event) => setApiKey(event.target.value)}
              className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1.5 text-xs text-[hsl(var(--foreground))] outline-none focus:border-[hsl(var(--ring))]"
            />
            <div className="text-[10px] text-[hsl(var(--muted-foreground))]">
              {settings?.enabled && apiKey === null
                ? `已配置 ${settings.api_key_preview}，不修改请留空`
                : "填入密钥并保存即可开启"}
            </div>
          </label>

          <div className="flex items-center justify-between gap-3">
            <div className="text-[11px] text-[hsl(var(--muted-foreground))]">
              已打开的其他网页刷新后会显示最新状态。
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {settings?.enabled ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => saveMutation.mutate("")}
                  className="inline-flex items-center gap-1.5 rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--swf-danger))] transition-colors hover:bg-[hsl(var(--swf-danger-soft))] disabled:opacity-50"
                >
                  关闭语音输入
                </button>
              ) : null}
              <button
                type="button"
                disabled={busy || apiKey === null || !apiKey.trim()}
                onClick={() => saveMutation.mutate(apiKey ?? "")}
                className="inline-flex items-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--primary-foreground))] transition-colors hover:bg-[hsl(var(--swf-primary-hover))] disabled:opacity-50"
              >
                {busy ? <Loader2 size={12} className="animate-spin" /> : null}
                保存
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  )
}
