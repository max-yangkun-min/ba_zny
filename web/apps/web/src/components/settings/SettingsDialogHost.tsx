import { ChunkErrorBoundary } from "@/components/common/ChunkErrorBoundary"
import { requireChunkModule, withChunkLoadTimeout } from "@/lib/stale-chunk-reload"
import { Suspense, lazy, useEffect, useState } from "react"
import { useSettingsDialog } from "./settings-dialog-store"

// 设置弹窗的正文只有真正打开时才需要。它挂在应用根部，静态 import 的代价是每次
// 冷启动都要下载并解析一遍——而绝大多数访问不会打开设置。
//
// 动态 import 在这里表达的是「什么时候下载」。加载失败会冒泡到 AppCrashBoundary，
// 和路由 chunk 走同一条错误路径。
const LazySettingsDialog = lazy(async () => ({
  default: requireChunkModule(
    await withChunkLoadTimeout(import("./SettingsDialog"), "SettingsDialog"),
  ).SettingsDialog,
}))

/**
 * 设置弹窗的唯一宿主，挂在 App 根部。所有入口（侧栏、顶栏、移动端抽屉、
 * 「连接电脑」等）都通过 settings-dialog-store 打开它，不再各自渲染一份。
 *
 * 打开过一次之后保持挂载：关闭动画由 Radix 在 `open=false` 时播放，卸载宿主会
 * 把它一起吃掉。模块本身已经加载在内存里，继续挂着不再有额外成本。
 */
export function SettingsDialogHost() {
  const { open, tab, nonce, setOpen } = useSettingsDialog()
  const [everOpened, setEverOpened] = useState(false)

  useEffect(() => {
    if (open) setEverOpened(true)
  }, [open])

  if (!open && !everOpened) return null

  return (
    <ChunkErrorBoundary label="设置">
      {/* 第一次冷缓存打开时正文 chunk 还在路上：给一层局部等待，
          否则点了「设置」什么都不出现，看起来像没反应。 */}
      <Suspense
        fallback={
          <div className="fixed inset-0 z-50 grid place-items-center bg-black/45 text-sm text-white">
            <p>正在打开设置...</p>
          </div>
        }
      >
        <LazySettingsDialog
          open={open}
          tab={tab}
          focusNonce={nonce}
          onOpenChange={setOpen}
        />
      </Suspense>
    </ChunkErrorBoundary>
  )
}
