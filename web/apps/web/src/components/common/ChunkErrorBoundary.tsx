import { isStaleChunkError, reloadForStaleChunk } from "@/lib/stale-chunk-reload"
import { Component, type ReactNode } from "react"

interface Props {
  /** 局部提示里出现的名字，例如「预览」「电脑镜像」。 */
  label: string
  children: ReactNode
}

interface State {
  failed: boolean
}

/**
 * 按需加载的局部错误边界。
 *
 * 这些能力（Excel / Docx / PPT / Monaco / 电脑镜像 / 设置）原本是静态 import，进了应用
 * 就不会再失败；改成按需加载之后多了一种失败：发版后旧标签页去拉已经删掉的 chunk。没有
 * 局部边界时，这个失败会一路冒到应用根部的 AppCrashBoundary，把整个应用（会话列表、正在
 * 编辑的内容）换成崩溃页——只是打开一个表格预览而已。
 *
 * 这里先按既有的一次刷新保护试一次静默刷新（发版场景就恢复了），刷新被防抖挡住（真正持续
 * 的 404）时停在下面这块局部提示上，用户刷新页面即可，不影响应用其余部分。
 */
export class ChunkErrorBoundary extends Component<Props, State> {
  state: State = { failed: false }

  static getDerivedStateFromError(): State {
    return { failed: true }
  }

  componentDidCatch(error: unknown): void {
    // 只有「旧标签页拉不到新 chunk」才值得整页刷新一次。其它渲染/生命周期错误刷新只会
    // 重演一次，还会丢掉用户没保存的内容——那类错误停在下面这块局部提示上就够。
    if (isStaleChunkError(error)) {
      reloadForStaleChunk()
    }
  }

  render(): ReactNode {
    if (!this.state.failed) {
      return this.props.children
    }
    return (
      <div className="flex h-full min-h-24 items-center justify-center px-6 py-8 text-sm text-[hsl(var(--muted-foreground))]">
        <p>{this.props.label}加载失败，刷新页面后重试。</p>
      </div>
    )
  }
}
