import { ChunkErrorBoundary } from "@/components/common/ChunkErrorBoundary"
import { requireChunkModule, withChunkLoadTimeout } from "@/lib/stale-chunk-reload"
import { Suspense, lazy } from "react"
import { PanelLoading } from "./panel-states"

// 「电脑镜像」用 noVNC（`@novnc/novnc`），只有用户在右侧面板点开这个页签才需要。
// 静态 import 会把它拉进普通对话页的入口依赖图，所以必须是动态 import——这里的
// 信息不是「模块在哪」，而是「什么时候下载」。
const LazyAppMirrorViewer = lazy(async () => ({
  default: requireChunkModule(
    await withChunkLoadTimeout(import("../../app-mirror/AppMirrorViewer"), "AppMirrorViewer"),
  ).AppMirrorViewer,
}))

/** 「电脑镜像」页签内容：懒加载 AppMirrorViewer，加载失败走分包错误兜底。 */
export function AppMirrorTab({ sessionId }: { sessionId: string }) {
  return (
    <ChunkErrorBoundary label="电脑镜像">
      <Suspense fallback={<PanelLoading label="正在加载电脑镜像..." />}>
        <LazyAppMirrorViewer key={sessionId} sessionId={sessionId} />
      </Suspense>
    </ChunkErrorBoundary>
  )
}
