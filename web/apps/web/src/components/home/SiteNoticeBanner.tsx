import { useEffect, useState } from "react"
import { Megaphone } from "lucide-react"
import { useSiteNotice } from "./use-site-notice"

const HIDDEN_ANIMATION_MS = 160

/**
 * 首页顶部的全站通知条。管理员在运营中心"通知配置"里写内容，所有用户都能看到；
 * 用户点"不再显示"后，同一条通知不再出现在自己这里。
 */
export function SiteNoticeBanner({
  className = "",
  scrollBody = false,
}: {
  className?: string
  /** 正文限高并可滚动。移动端的视口高度不受外层滚动控制时需要它。 */
  scrollBody?: boolean
}) {
  const notice = useSiteNotice()
  const [closing, setClosing] = useState(false)

  useEffect(() => {
    if (notice) setClosing(false)
  }, [notice])

  if (!notice) return null

  const close = () => {
    setClosing(true)
    window.setTimeout(notice.dismiss, HIDDEN_ANIMATION_MS)
  }

  return (
    <div
      role="note"
      data-closing={closing ? "true" : undefined}
      className={`flex items-start gap-3 rounded-xl border border-border bg-card px-4 py-3 text-left transition-opacity duration-150 data-[closing=true]:opacity-0 ${className}`}
    >
      <Megaphone size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        {notice.title ? (
          <p className="text-[13px] font-medium text-foreground">{notice.title}</p>
        ) : null}
        {notice.body ? (
          <p
            className={`mt-0.5 whitespace-pre-wrap break-words text-[12.5px] leading-5 text-muted-foreground ${
              scrollBody ? "max-h-[30vh] overflow-y-auto" : ""
            }`}
          >
            {notice.body}
          </p>
        ) : null}
      </div>
      <button
        type="button"
        onClick={close}
        className="shrink-0 rounded-md px-2 py-1 text-[12px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        不再显示
      </button>
    </div>
  )
}
