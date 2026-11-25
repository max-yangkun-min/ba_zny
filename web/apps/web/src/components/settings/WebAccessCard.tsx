import {
  getWebAccessSettings,
  testWebAccessSettings,
  updateWebAccessSettings,
  type WebAccessInput,
  type WebAccessSettings,
  type WebProvider,
} from "@/agent/api/web-access"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Globe, Loader2 } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"
import { queryKeys } from "@/lib/query-keys"
import { Button } from "@blade-hq/ui/composites/button"

import { OptionSelect } from "./OptionSelect"

interface Draft {
  provider: WebProvider
  apiKey: string | null
  proxy: string
}

export function WebAccessCard() {
  const queryClient = useQueryClient()
  const [draft, setDraft] = useState<Draft | null>(null)

  const settingsQuery = useQuery({
    queryKey: queryKeys.admin.webAccess,
    queryFn: getWebAccessSettings,
  })

  const settings = settingsQuery.data
  const current: Draft = draft ?? {
    provider: settings?.provider ?? "exa",
    apiKey: null,
    proxy: settings?.proxy ?? "",
  }
  const providerName = current.provider === "deepseek" ? "DeepSeek" : "Exa"
  const savedKey = current.provider === settings?.provider ? settings?.api_key_preview : ""

  const buildInput = (): WebAccessInput => ({
    provider: current.provider,
    ...(current.apiKey === null ? {} : { api_key: current.apiKey }),
    proxy: current.proxy,
  })

  const saveMutation = useMutation({
    mutationFn: (input: WebAccessInput) => updateWebAccessSettings(input),
    onSuccess: (data: WebAccessSettings) => {
      setDraft(null)
      queryClient.setQueryData(queryKeys.admin.webAccess, data)
      toast.success(
        data.enabled
          ? "已保存，智能体现在可以搜索和读取网页"
          : "已保存，智能体的搜索和网页读取已关闭",
      )
    },
    onError: (error: Error) => toast.error(error.message || "保存失败"),
  })

  const testMutation = useMutation({
    mutationFn: () => testWebAccessSettings(buildInput()),
    onSuccess: (result) => {
      if (result.ok) toast.success("连接正常，搜索可以使用")
      else toast.error(result.detail)
    },
    onError: (error: Error) => toast.error(error.message || "测试失败"),
  })

  const update = (patch: Partial<Draft>) => setDraft({ ...current, ...patch })
  const busy = saveMutation.isPending || testMutation.isPending

  return (
    <div className="space-y-3 rounded-xl border border-border bg-card p-4">
      <div>
        <div className="flex items-center gap-2">
          <Globe size={14} className="shrink-0 text-muted-foreground" />
          <div className="text-xs font-medium text-foreground">联网检索</div>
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
          选择搜索服务并填入 API Key，智能体就能搜索互联网、读取网页正文。没配置时它拿不到这两个工具，
          会明确告诉用户查不了外部资料，而不是凭印象作答。
        </div>
      </div>

      {settingsQuery.isLoading ? (
        <div className="flex items-center gap-2 py-2 text-[11px] text-muted-foreground">
          <Loader2 size={12} className="animate-spin" /> 加载联网检索配置
        </div>
      ) : (
        <>
          <div className="space-y-1">
            <label htmlFor="web-access-provider" className="text-[11px] text-foreground">搜索服务</label>
            <OptionSelect<WebProvider>
              id="web-access-provider"
              value={current.provider}
              options={[{ value: "exa", label: "Exa" }, { value: "deepseek", label: "DeepSeek" }]}
              onValueChange={(provider) => update({ provider, apiKey: "" })}
              disabled={busy}
              className="w-full text-xs"
            />
          </div>
          <label className="space-y-1 block">
            <div className="text-[11px] text-foreground">{providerName} API Key</div>
            <input
              type="password"
              value={current.apiKey ?? ""}
              placeholder={savedKey || `填入 ${providerName} API Key`}
              disabled={busy}
              onChange={(e) => update({ apiKey: e.target.value })}
              className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground outline-none focus:border-ring"
            />
            <div className="text-[10px] text-muted-foreground">
              {savedKey && current.apiKey === null
                ? `已配置 ${savedKey}，不改就留空`
                : "填入密钥并保存即可开启"}
            </div>
          </label>

          <label className="space-y-1 block">
            <div className="text-[11px] text-foreground">代理地址</div>
            <input
              type="text"
              value={current.proxy}
              disabled={busy}
              placeholder="http://127.0.0.1:7890，能直连就留空"
              onChange={(e) => update({ proxy: e.target.value })}
              className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground outline-none focus:border-ring"
            />
            <div className="text-[10px] text-muted-foreground">
              只影响搜索和网页读取，不影响模型调用。先点测试连接，不通再填这里。
            </div>
          </label>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-[11px] text-muted-foreground">
              保存后立即生效，无需重启。
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {settings?.enabled ? (
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => saveMutation.mutate({ api_key: "" })}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-swf-danger transition-colors hover:bg-swf-danger-soft disabled:opacity-50"
                >
                  关闭联网检索
                </Button>
              ) : null}
              <Button
                type="button"
                disabled={busy}
                onClick={() => testMutation.mutate()}
                className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
              >
                {testMutation.isPending ? <Loader2 size={12} className="animate-spin" /> : null}
                测试连接
              </Button>
              <Button
                type="button"
                disabled={busy || draft === null}
                onClick={() => saveMutation.mutate(buildInput())}
                className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-swf-primary-hover disabled:opacity-50"
              >
                {saveMutation.isPending ? <Loader2 size={12} className="animate-spin" /> : null}
                保存
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  )
}
