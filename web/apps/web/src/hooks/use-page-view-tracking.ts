import { reportPageView } from "@/lib/site-visits"
import { useEffect } from "react"
import { useLocation } from "wouter"

/**
 * 全站页面访问统计的唯一观察层：首屏加载与客户端导航都从这里上报。
 *
 * 依赖只有 pathname，所以查询参数、hash、组件重渲染、标签页重新可见、
 * 历史与流式渲染都不会计数；浏览器前进/后退改变了 pathname，会正常计数。
 * 重定向落地由清单处理（跳板页不在清单里），无需额外去抖。
 */
export function usePageViewTracking(): void {
  const [pathname] = useLocation()

  useEffect(() => {
    reportPageView(pathname)
  }, [pathname])
}
