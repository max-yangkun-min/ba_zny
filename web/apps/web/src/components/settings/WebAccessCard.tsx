import {
  getWebAccessSettings,
  testWebAccessSettings,
  updateWebAccessSettings,
  type WebAccessInput,
  type WebAccessSettings,
} from "@/agent/api/web-access"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Globe, Loader2 } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"

interface Draft {
  /** null 表示没动过密钥输入框，保存时不回传，服务端保留原值。 */
  apiKey: string | null
  proxy: string
}

export function WebAccessCard() {
  const queryClient = useQueryClient()
  const [draft, setDraft] = useState<Draft | null>(null)

  const settingsQuery = useQuery({
    queryKey: ["web-access"],
    queryFn: getWebAccessSettings,
  })

  const settings = settingsQuery.data
  // 服务端的值只做初值，之后交给本地草稿，免得后台刷新把正在输入的内容冲掉。
  const current: Draft = draft ?? { apiKey: null, proxy: settings?.proxy ?? "" }

  const buildInput = (): WebAccessInput => ({
    ...(current.apiKey === null ? {} : { api_key: current.apiKey }),
    proxy: current.proxy,
  })

  const saveMutation = useMutation({
    mutationFn: (input: WebAccessInput) => updateWebAccessSettings(input),
    onSuccess: (data: WebAccessSettings) => {
      setDraft(null)
      queryClient.setQueryData(["web-access"], data)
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
    <div className="space-y-3 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
      <div>
        <div className="flex items-center gap-2">
          <Globe size={14} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
          <div className="text-xs font-medium text-[hsl(var(--foreground))]">联网检索</div>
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
          填入 Exa 的 API Key，智能体就能搜索互联网、读取网页正文。没配置时它拿不到这两个工具，
          会明确告诉用户查不了外部资料，而不是凭印象作答。
        </div>
      </div>

      {settingsQuery.isLoading ? (
        <div className="flex items-center gap-2 py-2 text-[11px] text-[hsl(var(--muted-foreground))]">
          <Loader2 size={12} className="animate-spin" /> 加载联网检索配置
        </div>
      ) : (
        <>
          <label className="space-y-1 block">
            <div className="text-[11px] text-[hsl(var(--foreground))]">Exa API Key</div>
            <input
              type="password"
              value={current.apiKey ?? ""}
              placeholder={settings?.api_key_preview || "在 exa.ai 申请后填入"}
              onChange={(e) => update({ apiKey: e.target.value })}
              className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1.5 text-xs text-[hsl(var(--foreground))] outline-none focus:border-[hsl(var(--ring))]"
            />
            <div className="text-[10px] text-[hsl(var(--muted-foreground))]">
              {settings?.enabled && current.apiKey === null
                ? `已配置 ${settings.api_key_preview}，不改就留空`
                : "填入密钥并保存即可开启"}
            </div>
          </label>

          <label className="space-y-1 block">
            <div className="text-[11px] text-[hsl(var(--foreground))]">代理地址</div>
            <input
              type="text"
              value={current.proxy}
              placeholder="http://127.0.0.1:7890，能直连就留空"
              onChange={(e) => update({ proxy: e.target.value })}
              className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1.5 text-xs text-[hsl(var(--foreground))] outline-none focus:border-[hsl(var(--ring))]"
            />
            <div className="text-[10px] text-[hsl(var(--muted-foreground))]">
              只影响搜索和网页读取，不影响模型调用。先点测试连接，不通再填这里。
            </div>
          </label>

          <div className="flex items-center justify-between gap-3">
            <div className="text-[11px] text-[hsl(var(--muted-foreground))]">
              保存后立即生效，无需重启。
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {settings?.enabled ? (
                // 密钥框对已配置的密钥显示为空，删不动也就触发不了保存，
                // 所以关闭必须有自己的入口。
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => saveMutation.mutate({ api_key: "" })}
                  className="inline-flex items-center gap-1.5 rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--swf-danger))] transition-colors hover:bg-[hsl(var(--swf-danger-soft))] disabled:opacity-50"
                >
                  关闭联网检索
                </button>
              ) : null}
              <button
                type="button"
                disabled={busy}
                onClick={() => testMutation.mutate()}
                className="inline-flex items-center gap-1.5 rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
              >
                {testMutation.isPending ? <Loader2 size={12} className="animate-spin" /> : null}
                测试连接
              </button>
              <button
                type="button"
                disabled={busy || draft === null}
                onClick={() => saveMutation.mutate(buildInput())}
                className="inline-flex items-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--primary-foreground))] transition-colors hover:bg-[hsl(var(--swf-primary-hover))] disabled:opacity-50"
              >
                {saveMutation.isPending ? <Loader2 size={12} className="animate-spin" /> : null}
                保存
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  )
}
