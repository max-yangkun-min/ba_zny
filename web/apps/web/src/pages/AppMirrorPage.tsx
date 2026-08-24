// 「电脑镜像」独立浏览器页面：从 RightPanel 里的标签页"拿出来"单独开一个窗口/
// 标签页看——用户可以把这个窗口拖到另一块显示器上做双屏协作，也可以不受聊天
// 侧边栏宽度限制、开到接近或超过虚拟屏幕本身分辨率（1920x1080）查看，这是解决
// "字太小看不清"最根本的办法（画面被压缩显示是物理限制，拉大到接近原始分辨率
// 才能真正看清细节文字）。
//
// 结构照抄 pages/DebugLogPage.tsx 的既有模式："/debug/:sessionId" 同一类独立
// 路由页——不带 RightPanel/SolutionShell 这些主 UI 外壳，组件自己就是整个页面。
// 鉴权不需要特殊处理：AppMirrorViewer 内部用的 getAuthedUrl 是从内存态 token
// 拼 URL query，跟挂在哪个路由无关，只要处于已登录的 MainApp 环境下就天然可用。
import { Suspense, lazy } from "react"
import { useRoute } from "wouter"

const AppMirrorViewer = lazy(() =>
  import("../components/app-mirror/AppMirrorViewer").then((m) => ({ default: m.AppMirrorViewer })),
)

export function AppMirrorPage() {
  const [matched, params] = useRoute("/app-mirror/:sessionId")
  const sessionId = matched ? params?.sessionId : null

  if (!sessionId) {
    return (
      <div className="flex h-screen items-center justify-center bg-[#1a1a1a] text-[13px] text-[#9aa4ae]">
        电脑镜像地址无效
      </div>
    )
  }

  return (
    <div className="h-screen min-h-0 bg-[#1a1a1a]">
      <Suspense
        fallback={
          <div className="flex h-full items-center justify-center text-[13px] text-[#9aa4ae]">
            加载电脑镜像中…
          </div>
        }
      >
        <AppMirrorViewer sessionId={sessionId} standalone />
      </Suspense>
    </div>
  )
}
