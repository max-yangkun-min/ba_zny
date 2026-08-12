import { ChevronDown, FolderGit2, MessageSquare, Monitor, Plug, Smartphone } from "lucide-react"
import { QRCodeSVG } from "qrcode.react"
import { useRef, useState } from "react"
import { apiFetch, getBaseUrl } from "../../api/client"

type AndroidRelease = {
  version: string | null
  url: string
  sha256: string | null
}

type MobileRelease = {
  android: AndroidRelease | null
  ios: { min_version?: string; testflight_url?: string } | null
}

const COMING_SOON: Array<{
  icon: typeof Monitor
  label: string
  hint?: string
}> = [
  { icon: Monitor, label: "连接到我的电脑" },
  { icon: FolderGit2, label: "连接代码仓库", hint: "GitHub / GitLab / Gitea" },
  { icon: MessageSquare, label: "连接飞书" },
]

function toAbsoluteUrl(path: string): string {
  // 二维码要被手机扫，必须是完整地址；getBaseUrl() 为空时退回当前页面来源
  return new URL(path, getBaseUrl() || window.location.origin).toString()
}

/**
 * 输入框工具条的「连接」入口。
 *
 * 实现上刻意只用 `agent/` 内部依赖（details 浮层 + 相对路径 import）：这一层同时被
 * `apps/web` 和 `browser-extension` 消费，后者的 `#blade-agent-ui` 别名只映射到
 * `src/agent/`，反向依赖 `@/components/` 会让扩展编译不过。
 *
 * 手机端整个入口隐藏（`hidden md:flex`，断点与 `useIsMobile` 的 767px 对齐）：
 * 「连接到手机」在手机上是自指的，去掉后剩下全是「敬请期待」，占位没有价值。
 */
export function ConnectButton() {
  const detailsRef = useRef<HTMLDetailsElement>(null)
  const [phoneExpanded, setPhoneExpanded] = useState(false)
  const [release, setRelease] = useState<MobileRelease | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [loaded, setLoaded] = useState(false)

  const loadRelease = async () => {
    try {
      setRelease(await apiFetch<MobileRelease>("/api/mobile/release"))
    } catch {
      // 接口不可用时不阻断面板，下面按「安装包准备中」降级展示
      setLoadFailed(true)
    } finally {
      setLoaded(true)
    }
  }

  const android = release?.android ?? null
  const testflightUrl = release?.ios?.testflight_url

  return (
    <details
      ref={detailsRef}
      className="relative hidden md:block"
      onToggle={(event) => {
        if (event.currentTarget.open && !loaded) {
          void loadRelease()
        }
      }}
    >
      <summary
        aria-label="连接"
        title="连接"
        className="flex h-9 w-9 shrink-0 cursor-pointer list-none items-center justify-center rounded-full border border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--foreground))] [&::-webkit-details-marker]:hidden"
      >
        <Plug size={14} />
      </summary>

      <div className="absolute bottom-full left-0 z-30 mb-2 w-[min(340px,calc(100vw-2rem))] rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--popover))] py-1 text-[11px] text-[hsl(var(--popover-foreground))] shadow-[var(--swf-shadow-overlay)]">
        <div className="px-3 pt-1 pb-1 text-[10px] text-[hsl(var(--muted-foreground))]">可用</div>

        <button
          type="button"
          onClick={() => setPhoneExpanded((value) => !value)}
          // w-full：button 宽度按 fit-content 算，不加会被内容顶出弹层
          className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
        >
          <Smartphone size={14} className="shrink-0" />
          <span className="flex-1 truncate">连接到手机</span>
          <ChevronDown
            size={12}
            className={`shrink-0 transition-transform ${phoneExpanded ? "rotate-180" : ""}`}
          />
        </button>

        {phoneExpanded ? (
          <div className="mx-3 mb-2 rounded border border-[hsl(var(--border))] p-3">
            {!loaded ? (
              <div className="text-[hsl(var(--muted-foreground))]">正在读取安装包信息…</div>
            ) : android ? (
              <div className="flex flex-col items-center gap-2">
                {/* 二维码需要白底才能被稳定识别，深色主题下不能透传背景 */}
                <div className="rounded bg-white p-2">
                  <QRCodeSVG value={toAbsoluteUrl(android.url)} size={132} />
                </div>
                <div className="text-[hsl(var(--muted-foreground))]">
                  安卓手机扫码下载{android.version ? ` · ${android.version}` : ""}
                </div>
                <ol className="w-full list-decimal space-y-0.5 pl-4 text-[hsl(var(--muted-foreground))]">
                  <li>用系统相机或浏览器扫码，不要用微信扫</li>
                  <li>下载后按提示允许「安装未知应用」</li>
                  <li>小米需关闭「安装监控」，华为需关闭「纯净模式」</li>
                </ol>
              </div>
            ) : (
              <div className="text-[hsl(var(--muted-foreground))]">
                {loadFailed ? "暂时读取不到安装包信息" : "安卓安装包准备中"}
              </div>
            )}

            <div className="mt-3 border-t border-[hsl(var(--border))] pt-2 text-[hsl(var(--muted-foreground))]">
              iPhone 用户：
              {testflightUrl ? (
                <a
                  href={testflightUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="underline underline-offset-2"
                >
                  通过 TestFlight 安装
                </a>
              ) : (
                "请联系管理员通过 TestFlight 邀请安装"
              )}
            </div>
          </div>
        ) : null}

        <div className="px-3 pt-2 pb-1 text-[10px] text-[hsl(var(--muted-foreground))]">
          即将支持
        </div>

        {COMING_SOON.map(({ icon: Icon, label, hint }) => (
          <div
            key={label}
            className="flex w-full cursor-default items-center gap-2 px-3 py-2 text-left opacity-60"
          >
            <Icon size={14} className="shrink-0" />
            <span className="flex-1 truncate">
              {label}
              {hint ? (
                <span className="ml-1 text-[10px] text-[hsl(var(--muted-foreground))]">{hint}</span>
              ) : null}
            </span>
            <span className="shrink-0 rounded border border-[hsl(var(--border))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
              敬请期待
            </span>
          </div>
        ))}
      </div>
    </details>
  )
}
