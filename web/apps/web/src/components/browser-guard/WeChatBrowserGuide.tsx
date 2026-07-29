import { Check, ChevronDown, Copy, MoreHorizontal, X } from "lucide-react"
import { useCallback, useEffect, useState } from "react"
import { createPortal } from "react-dom"
import { copyToClipboard } from "@/agent/lib/utils"
import { detectCurrentWeChatEnvironment, shouldShowWeChatGuide } from "@/lib/wechat-browser"

const DISMISSED_KEY = "blade:wechat-browser-guide-dismissed"

function readDismissed(): boolean {
  try {
    return sessionStorage.getItem(DISMISSED_KEY) === "1"
  } catch {
    return false
  }
}

function rememberDismissed() {
  try {
    sessionStorage.setItem(DISMISSED_KEY, "1")
  } catch {
    // 隐私模式下写入会失败，忽略即可，最多本次会话再提示一次
  }
}

/**
 * 用户常把链接转发到微信，收到的人直接在微信自带的窗口里打开，体验受限。
 * 检测到微信窗口时弹一次引导，教用户换到 Chrome / Edge。
 *
 * 微信不允许网页主动跳出自带窗口（自定义 scheme 会被拦截），所以只能引导，不能自动跳转。
 */
export function WeChatBrowserGuide() {
  const [visible, setVisible] = useState(() => {
    if (typeof window === "undefined") {
      return false
    }
    return shouldShowWeChatGuide({
      userAgent: navigator.userAgent,
      inIframe: window.self !== window.top,
      dismissed: readDismissed(),
    })
  })

  if (!visible) {
    return null
  }

  return <WeChatBrowserGuideDialog onDismiss={() => setVisible(false)} />
}

function WeChatBrowserGuideDialog({ onDismiss }: { onDismiss: () => void }) {
  const [copied, setCopied] = useState(false)
  const [settingOpen, setSettingOpen] = useState(false)
  const { isWeCom, platform } = detectCurrentWeChatEnvironment()
  const appName = isWeCom ? "企业微信" : "微信"
  const openMenuLabel = platform === "mobile" ? "在浏览器打开" : "在默认浏览器打开"

  const dismiss = useCallback(() => {
    rememberDismissed()
    onDismiss()
  }, [onDismiss])

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        dismiss()
      }
    }
    window.addEventListener("keydown", handleKey)
    return () => window.removeEventListener("keydown", handleKey)
  }, [dismiss])

  const handleCopy = async () => {
    const ok = await copyToClipboard(window.location.href)
    if (ok) {
      setCopied(true)
      setTimeout(() => setCopied(false), 3000)
    }
  }

  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 p-4"
      // biome-ignore lint/a11y/useSemanticElements: 需要盖住整页的 backdrop,<dialog> 不便控制层级
      role="dialog"
      aria-modal="true"
      aria-labelledby="wechat-browser-guide-title"
    >
      {/* 指向窗口右上角的「···」，微信在各平台都把这个菜单放在右上角 */}
      <div className="pointer-events-none absolute top-3 right-4 flex items-center gap-2 text-white">
        <span className="text-sm font-medium">从这里打开</span>
        <MoreHorizontal size={28} className="animate-bounce" />
      </div>

      <div className="w-full max-w-md overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] shadow-2xl">
        <div className="flex items-start justify-between gap-3 px-5 pt-5">
          <h3
            id="wechat-browser-guide-title"
            className="text-lg font-semibold text-[hsl(var(--foreground))]"
          >
            请用 Chrome 或 Edge 浏览器打开
          </h3>
          <button
            type="button"
            onClick={dismiss}
            title="关闭"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          >
            <X size={14} />
          </button>
        </div>

        <div className="px-5 pt-2 pb-4">
          <p className="text-sm leading-6 text-[hsl(var(--muted-foreground))]">
            {appName}自带的窗口无法完整运行本页面，可能出现显示异常或部分功能不可用。
          </p>

          <ol className="mt-4 space-y-2.5 text-sm text-[hsl(var(--foreground))]">
            <li className="flex gap-2.5">
              <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--muted))] text-xs font-semibold">
                1
              </span>
              <span>
                点击窗口右上角的
                <span className="mx-1 rounded border border-[hsl(var(--border))] px-1.5 py-0.5 font-semibold">
                  ···
                </span>
              </span>
            </li>
            <li className="flex gap-2.5">
              <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--muted))] text-xs font-semibold">
                2
              </span>
              <span>
                选择「<span className="font-semibold">{openMenuLabel}</span>」
              </span>
            </li>
          </ol>

          <p className="mt-4 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
            如果默认浏览器不是 Chrome 或 Edge，可以复制链接后自己粘贴到浏览器地址栏打开。
          </p>
        </div>

        <div className="px-5 pb-4">
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-3 py-2 text-sm font-semibold text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90"
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
            <span>{copied ? "已复制，粘贴到浏览器地址栏打开" : "复制本页链接"}</span>
          </button>
        </div>

        {platform === "desktop" && (
          <div className="border-t border-[hsl(var(--border))] px-5 py-3">
            <button
              type="button"
              onClick={() => setSettingOpen((open) => !open)}
              className="flex w-full items-center justify-between gap-2 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
            >
              <span>希望以后每次都直接用浏览器打开？</span>
              <ChevronDown
                size={14}
                className={settingOpen ? "rotate-180 transition-transform" : "transition-transform"}
              />
            </button>
            {settingOpen && (
              <p className="mt-2 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
                打开{appName}的「设置 → 通用设置」，勾选「使用系统默认浏览器打开网页」，之后{appName}
                里的所有链接都会直接用浏览器打开。
              </p>
            )}
          </div>
        )}

        <div className="border-t border-[hsl(var(--border))] px-5 py-3 text-center">
          <button
            type="button"
            onClick={dismiss}
            className="text-xs text-[hsl(var(--muted-foreground))] underline-offset-2 transition-colors hover:text-[hsl(var(--foreground))] hover:underline"
          >
            仍在{appName}中继续
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
