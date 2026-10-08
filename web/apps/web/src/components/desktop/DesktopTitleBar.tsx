import { useEffect, useState } from "react"
import { Minus, Square, Copy, X } from "lucide-react"
import {
  closeWindow,
  getDesktopServer,
  isDesktopClient,
  isWindowMaximized,
  minimizeWindow,
  onWindowMaximizedChanged,
  toggleMaximizeWindow,
} from "@/agent/lib/desktop-bridge"
import { BrandLogos } from "@/components/layout/BrandLogos"

/**
 * 桌面客户端（Electron）的自绘标题栏。
 *
 * 主窗口是 frame:false，系统边框被去掉；这里提供拖拽区 + 最小化/最大化/关闭。
 * 只挂在桌面客户端内（`window.desktop` 存在），普通浏览器里渲染 null——这条
 * 判断在主进程 preload 侧同样兜底：窗口控制 IPC 只对 Blade 顶层页面放行。
 *
 * 拖拽区用 `-webkit-app-region: drag`：该区域天然不触发 click，不会挡住下面
 * 页面的可点击控件；按钮区 `no-drag` 恢复点击。组件是常驻的 fixed overlay，
 * 覆盖登录页/设置弹窗等没有 GlobalHeader 的页面，保证这些页面仍能拖动窗口。
 */
export function DesktopTitleBar() {
  const [enabled] = useState(() => isDesktopClient())
  const [maximized, setMaximized] = useState(false)
  const [serverHost, setServerHost] = useState<string | null>(null)

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    void isWindowMaximized().then((value) => {
      if (!cancelled) setMaximized(value)
    })
    const unsubscribe = onWindowMaximizedChanged(setMaximized)
    void getDesktopServer().then((server) => {
      if (!server || cancelled) return
      const { url } = server
      try {
        setServerHost(new URL(url).host)
      } catch {
        setServerHost(url)
      }
    }).catch(() => {
      if (!cancelled) setServerHost(null)
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [enabled])

  if (!enabled) return null

  return (
    <div
      className="fixed inset-x-0 top-0 z-[100] flex h-[var(--desktop-titlebar-height)] items-stretch border-b border-[hsl(var(--border)/0.72)] shadow-[0_1px_10px_hsl(var(--foreground)/0.07)]"
      style={{
        WebkitAppRegion: "drag",
        background: "color-mix(in srgb, hsl(var(--header-bg)) 88%, transparent)",
        backdropFilter: "blur(18px) saturate(1.08)",
        WebkitBackdropFilter: "blur(18px) saturate(1.08)",
      } as React.CSSProperties}
    >
      <div className="flex min-w-0 items-center gap-2.5 pl-4">
        <BrandLogos variant="header" className="h-5" />
        {serverHost ? (
          <span className="hidden max-w-[min(42vw,520px)] truncate rounded-full border border-[hsl(var(--border)/0.7)] bg-[hsl(var(--background)/0.45)] px-2 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))] sm:inline" title={serverHost}>
            服务器 · {serverHost}
          </span>
        ) : null}
      </div>
      <div className="min-w-0 flex-1" />
      <div
        className="flex shrink-0 items-stretch border-l border-[hsl(var(--border)/0.55)]"
        style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
      >
        <WindowButton label="最小化" onClick={() => void minimizeWindow()}>
          <Minus size={15} />
        </WindowButton>
        <WindowButton
          label={maximized ? "还原" : "最大化"}
          onClick={() => void toggleMaximizeWindow()}
        >
          {maximized ? <Copy size={13} /> : <Square size={12} />}
        </WindowButton>
        <WindowButton label="关闭" close onClick={() => void closeWindow()}>
          <X size={15} />
        </WindowButton>
      </div>
    </div>
  )
}

function WindowButton({
  label,
  close = false,
  onClick,
  children,
}: {
  label: string
  close?: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      className={`grid h-[var(--desktop-titlebar-height)] w-11 place-items-center text-[hsl(var(--muted-foreground))] transition-colors ${
        close
          ? "hover:bg-[hsl(var(--destructive))] hover:text-[hsl(var(--destructive-foreground))]"
          : "hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
      }`}
    >
      {children}
    </button>
  )
}
