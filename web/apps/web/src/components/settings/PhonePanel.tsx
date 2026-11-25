import { phoneState, sortPhones, type PhoneDevice } from "@blade-hq/agent-client/internal"
import { Button } from "@blade-hq/ui/composites/button"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Check, Copy, Loader2, QrCode, Smartphone, Trash2 } from "lucide-react"
import { useEffect, useState } from "react"
import { toast } from "sonner"
import { getClient } from "@/agent/api/client"
import { copyToClipboard } from "@/lib/utils"
import { ACCOUNT_PHONES_QUERY_KEY } from "@/agent/components/chat/PhonePickerPanel"
import { CODE_BLOCK_STYLE, InlineLoading } from "./runtime-shared"

/**
 * 「设备与连接」里的手机区块：接入密钥、设备清单。
 *
 * 和「添加电脑」并列：电脑是用户装连接程序的机器，手机是接进沙盒的一台 adb 设备。
 * 手机接入不用连接码——用户把这里的密钥填进 App，第一次连上就登记好了；
 * 密钥没作废就一直有效。
 */
export function PhonePanel() {
  const queryClient = useQueryClient()
  const [copied, setCopied] = useState<"key" | "url" | null>(null)
  const [downloadQrOpen, setDownloadQrOpen] = useState(false)
  // 服务端推导的地址在本地开发时手机够不到（`agent.ba.test` 只在本机 hosts 里），
  // 所以允许用户改一次并记住：手机要填的是**它能访问到的那台机器**。
  const [serverOverride, setServerOverride] = useState(() => readServerOverride())
  const [editingServer, setEditingServer] = useState(false)

  const devices = useQuery({
    queryKey: ACCOUNT_PHONES_QUERY_KEY,
    queryFn: () => getClient().phones.listAccount(),
    // 手机在线与否由隧道服务实时回答，设置页开着时让它保持新鲜。
    refetchInterval: 10_000,
  })

  const accessKey = useQuery({
    queryKey: ["phone-key"],
    queryFn: () => getClient().phones.getKey(),
  })

  const resetKey = useMutation({
    mutationFn: () => getClient().phones.resetKey(),
    onSuccess: (data) => {
      queryClient.setQueryData(["phone-key"], (prev: { hub_url?: string } | undefined) => ({
        key: data.key,
        hub_url: prev?.hub_url ?? "",
      }))
      toast.success("已生成新密钥，之前的密钥立即失效")
    },
    onError: (error) => toast.error("生成失败", { description: error.message || "请稍后重试" }),
  })

  const revokeKey = useMutation({
    mutationFn: () => getClient().phones.revokeKey(),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["phone-key"] })
      toast.success("密钥已作废，已连接的手机会断开")
    },
    onError: (error) => toast.error("作废失败", { description: error.message || "请稍后重试" }),
  })

  const remove = useMutation({
    mutationFn: (phoneId: string) => getClient().phones.remove(phoneId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ACCOUNT_PHONES_QUERY_KEY })
      toast.success("手机已移除")
    },
    onError: (error) => toast.error("移除失败", { description: error.message || "请稍后重试" }),
  })

  const copy = async (kind: "key" | "url", value: string) => {
    const ok = await copyToClipboard(value)
    if (!ok) {
      toast.error("复制失败，请手动选中")
      return
    }
    setCopied(kind)
    setTimeout(() => setCopied(null), 1200)
  }

  const phones = sortPhones(devices.data?.phones ?? [])
  // 手机要填的地址：用户改过的优先，否则用服务端推导的。
  const effectiveServer = (serverOverride || accessKey.data?.hub_url || "").trim()

  return (
    <div className="space-y-3 rounded-xl border border-border bg-card p-4">
      <div className="flex items-center justify-between">
        <div className="text-xs font-medium text-foreground">手机</div>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            onClick={() => resetKey.mutate()}
            disabled={resetKey.isPending}
            className="text-[11px] text-muted-foreground hover:text-foreground"
          >
            {resetKey.isPending ? <Loader2 size={12} className="animate-spin" /> : null}
            重置
          </Button>
          <span className="text-[11px] text-border">·</span>
          <Button
            type="button"
            onClick={() => revokeKey.mutate()}
            disabled={revokeKey.isPending}
            className="text-[11px] hover:text-destructive"
          >
            作废
          </Button>
        </div>
      </div>

      {devices.isPending ? (
        <InlineLoading label="读取手机列表" />
      ) : phones.length === 0 ? (
        <div className="text-[11px] text-muted-foreground">
          还没有连接手机。在手机的 Blade 连接器里填下面的服务器地址与密钥，连上即自动登记。
        </div>
      ) : (
        <ul className="space-y-1">
          {phones.map((phone) => (
            <PhoneRow
              key={phone.id}
              phone={phone}
              onRemove={() => remove.mutate(phone.id)}
              removing={remove.isPending}
            />
          ))}
        </ul>
      )}

      {accessKey.data ? (
        <div className="space-y-2 rounded-lg border border-border bg-background/40 p-3">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-foreground">还没装连接器？</span>
            <button
              type="button"
              onClick={() => setDownloadQrOpen((open) => !open)}
              className="flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground"
            >
              <QrCode size={11} />
              {downloadQrOpen ? "收起" : "扫码下载"}
            </button>
          </div>
          {downloadQrOpen ? (
            <>
              <PairingQr value={resolveConnectorUrl(accessKey.data.connector_url)} />
              <div className="break-all font-mono text-[10px] text-muted-foreground">
                {resolveConnectorUrl(accessKey.data.connector_url)}
              </div>
            </>
          ) : null}
        </div>
      ) : null}

      {accessKey.data ? (
        <div className="space-y-2 rounded-lg border border-border bg-background/40 p-3">
          {/* 左右布局：左边是用户要抄/要改的两项，右边是扫一下就能带走的二维码。
              二维码常驻——它就在这一格里，不需要展开；密钥每次打开设置页都一样，
              没有"扫完就该消失"的时效性。 */}
          <div className="flex gap-3">
            <div className="min-w-0 flex-1 space-y-2">
              <div className="text-[11px] font-medium text-foreground">在手机上填入这两项</div>
              <Field
                label="接入密钥"
                value={accessKey.data.key}
                copied={copied === "key"}
                onCopy={() => copy("key", accessKey.data!.key)}
                mono
              />
              {editingServer ? (
                <div className="space-y-1">
                  <div className="text-[10px] text-muted-foreground">
                    服务器地址（手机能访问到的那台机器）
                  </div>
                  <input
                    // biome-ignore lint/a11y/noAutofocus: 用户点「修改」就是要改这个值，抢焦点是意图本身
                    autoFocus
                    value={serverOverride || accessKey.data.hub_url}
                    onChange={(event) => setServerOverride(event.target.value)}
                    onBlur={() => {
                      writeServerOverride(serverOverride)
                      setEditingServer(false)
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        writeServerOverride(serverOverride)
                        setEditingServer(false)
                      }
                    }}
                    className="block w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs"
                  />
                </div>
              ) : (
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] text-muted-foreground">服务器地址（App 里填这个）</span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setServerOverride(effectiveServer)
                          setEditingServer(true)
                        }}
                        className="text-[10px] text-muted-foreground hover:text-foreground"
                      >
                        修改
                      </button>
                      <button
                        type="button"
                        onClick={() => copy("url", effectiveServer)}
                        className="flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground"
                      >
                        {copied === "url" ? <Check size={11} /> : <Copy size={11} />}
                        {copied === "url" ? "已复制" : "复制"}
                      </button>
                    </div>
                  </div>
                  <code
                    className="block truncate rounded px-2 py-1 font-mono text-xs"
                    style={CODE_BLOCK_STYLE}
                    title={effectiveServer}
                  >
                    {effectiveServer}
                  </code>
                  {serverOverride && serverOverride !== accessKey.data.hub_url ? (
                    <div className="text-[10px] text-muted-foreground">
                      本机默认是 {accessKey.data.hub_url}，已改为手机可达的地址。
                    </div>
                  ) : null}
                </div>
              )}
              <div className="text-[10px] text-muted-foreground">
                密钥没作废就一直有效。作废或重置后，已连接的手机需要在 App 里换成新密钥。
              </div>
            </div>

            <div className="flex shrink-0 flex-col items-center gap-1">
              <PairingQr
                value={pairingPayload(effectiveServer, accessKey.data.key)}
                size={132}
              />
              <span className="text-[10px] text-muted-foreground">App 里扫这个</span>
            </div>
          </div>
        </div>
      ) : null}

      {devices.isError ? (
        <div className="text-[11px] text-destructive">
          读取手机列表失败。
          <button type="button" className="ml-1 underline" onClick={() => void devices.refetch()}>
            重试
          </button>
        </div>
      ) : null}
    </div>
  )
}

function PhoneRow({
  phone,
  onRemove,
  removing,
}: {
  phone: PhoneDevice
  onRemove: () => void
  removing: boolean
}) {
  const state = phoneState(phone)
  return (
    <li className="flex items-center gap-2 py-1">
      <Smartphone size={14} className="shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1 truncate text-xs" title={phone.label}>
        {phone.label}
      </span>
      {/* 手机只有一个连接状态：daemon 连着就是在线。不再有 adb 概念。 */}
      <Lamp on={phone.online} onLabel="手机已连接" offLabel="手机未连接" text="在线" />
      {state === "enabled" ? (
        <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
          本次对话在用
        </span>
      ) : null}
      <button
        type="button"
        onClick={onRemove}
        disabled={removing}
        aria-label={`移除 ${phone.label}`}
        title="移除"
        className="shrink-0 rounded p-1 text-muted-foreground hover:text-destructive disabled:opacity-50"
      >
        <Trash2 size={12} />
      </button>
    </li>
  )
}

function Field({
  label,
  value,
  copied,
  onCopy,
  mono = false,
}: {
  label: string
  value: string
  copied: boolean
  onCopy: () => void
  mono?: boolean
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <span className="text-[10px] text-muted-foreground">{label}</span>
        <button
          type="button"
          onClick={onCopy}
          className="flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground"
        >
          {copied ? <Check size={11} /> : <Copy size={11} />}
          {copied ? "已复制" : "复制"}
        </button>
      </div>
      <code
        className={`block truncate rounded px-2 py-1 text-xs ${mono ? "font-mono" : ""}`}
        style={CODE_BLOCK_STYLE}
        title={value}
      >
        {value}
      </code>
    </div>
  )
}

/**
 * 二维码里放的东西。
 *
 * 一个 JSON 而不是拼字符串：手机端要同时拿到地址和密钥，中间还可能出现冒号
 * 之类字符，用固定格式拼串解析起来必然出错。`v` 留给以后加字段。
 */
export function pairingPayload(hubUrl: string, key: string): string {
  return JSON.stringify({ v: 1, hub: hubUrl, key })
}

/**
 * 二维码**只在用户点「显示二维码」时出现**。
 *
 * 密钥是一把长期凭据，常驻在屏幕上就意味着它会被拍进截图、被身后的人看到；
 * 而扫码是一次性动作，扫完就不需要它了。
 */
function PairingQr({ value, size = 168 }: { value: string; size?: number }) {
  const [svg, setSvg] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let alive = true
    // 动态引入：qrcode 只在用户点开二维码时才需要，不该进首屏。
    void import("qrcode")
      .then((mod) =>
        mod.toString(value, {
          type: "svg",
          margin: 1,
          width: size,
          errorCorrectionLevel: "M",
        }),
      )
      .then((markup) => {
        if (alive) setSvg(markup)
      })
      .catch(() => {
        if (alive) setFailed(true)
      })
    return () => {
      alive = false
    }
  }, [value, size])

  if (failed) {
    return <div className="text-[10px] text-destructive">二维码生成失败，请改用复制密钥。</div>
  }
  if (!svg) {
    return (
      <div className="flex items-center justify-center rounded bg-white" style={{ width: size, height: size }}>
        <Loader2 size={16} className="animate-spin text-muted-foreground" />
      </div>
    )
  }
  // 白底 + 内边距是扫码的硬要求：深色底或贴边的条码在多数相机上扫不出来。
  return (
    <div
      className="w-fit rounded bg-white p-2 [&>svg]:block"
      // biome-ignore lint/security/noDangerouslySetInnerHtml: svg 由本地 qrcode 库按固定模板生成，没有外部输入
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  )
}

const SERVER_OVERRIDE_KEY = "blade-phone-server-override"

/**
 * 用户改过的服务器地址。
 *
 * 存本机而不是存库：它描述的是"这台浏览器所在网络里，手机怎么找到 BA"，
 * 换一台机器就不成立，也不该跟账号走。
 */
function readServerOverride(): string {
  try {
    return window.localStorage.getItem(SERVER_OVERRIDE_KEY) ?? ""
  } catch {
    return ""
  }
}

function writeServerOverride(value: string): void {
  try {
    const trimmed = value.trim()
    // 与默认值相同时不存，避免后续默认值变了还被旧覆盖值压住。
    if (!trimmed) window.localStorage.removeItem(SERVER_OVERRIDE_KEY)
    else window.localStorage.setItem(SERVER_OVERRIDE_KEY, trimmed)
  } catch {
    // 隐私模式下 localStorage 不可用；不记住也不影响本次使用。
  }
}

/**
 * 一个状态灯。
 *
 * 灯旁边写字而不只靠颜色：只用颜色区分状态时，色觉障碍用户看不出差别，
 * 而这里"能不能用"是要拿去做判断的信息。
 */
function Lamp({
  on,
  onLabel,
  offLabel,
  text,
}: {
  on: boolean
  onLabel: string
  offLabel: string
  text: string
}) {
  return (
    <span
      className="flex shrink-0 items-center gap-1 text-[10px] text-muted-foreground"
      title={on ? onLabel : offLabel}
    >
      <span
        aria-hidden
        className={`size-1.5 rounded-full ${on ? "bg-emerald-500" : "bg-muted-foreground/40"}`}
      />
      {text}
    </span>
  )
}

/**
 * 连接器的下载地址。
 *
 * 管理员可以把它配成绝对地址（自己的静态文件位置）；默认是服务端的相对路径，
 * 这里按当前 origin 展开——二维码里必须是手机能直接打开的完整 URL。
 */
function resolveConnectorUrl(raw: string): string {
  const value = (raw || "").trim()
  if (!value) return `${window.location.origin}/api/phone/connector.apk`
  if (value.startsWith("http://") || value.startsWith("https://")) return value
  return new URL(value, window.location.origin).toString()
}
