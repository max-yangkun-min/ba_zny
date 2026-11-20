import { requireChunkModule, withChunkLoadTimeout } from "@/lib/stale-chunk-reload"
import { lazy } from "react"

/**
 * 重预览器的共用加载定义。
 *
 * 这类库动辄几百 KB（`xlsx-js-style`、`docx-preview`、`@jvmr/pptx-to-html`），而
 * 「首页 + 普通文本对话」根本用不到。写不写动态 import 不是关键——关键是**所有**
 * 消费入口都指向这一份定义：`ReadOnlyPreview`、`PreviewPanel`、移动端预览各写一份
 * 的话，只要有一处漏了，重库就又回到入口的静态依赖图里，首屏白下载。
 *
 * 图片、音视频、Markdown 这些小组件继续直接渲染，不为拆 chunk 而拆。
 *
 * 这里不能用静态 import：静态 import 会把整条重库依赖重新拉回入口的静态依赖图，
 * 首页冷启动就会下载它们——这正是要拆掉的东西。模块地址虽然写在源码里，但「什么时候
 * 下载」才是这里要表达的信息，只有 `import()` 能表达。
 *
 * 每次加载都套 `withChunkLoadTimeout`：半开连接下请求可能永不 settle，没有上界时
 * Suspense 会一直显示局部等待、局部边界也收不到错误，等于静默卡住。
 */
export const LazyExcelPreview = lazy(async () => ({
  default: requireChunkModule(
    await withChunkLoadTimeout(import("./ExcelPreview"), "ExcelPreview"),
  ).ExcelPreview,
}))

export const LazyDocxPreview = lazy(async () => ({
  default: requireChunkModule(
    await withChunkLoadTimeout(import("./DocxPreview"), "DocxPreview"),
  ).DocxPreview,
}))

export const LazyPptPreview = lazy(async () => ({
  default: requireChunkModule(
    await withChunkLoadTimeout(import("./PptPreview"), "PptPreview"),
  ).PptPreview,
}))

export const LazyMonacoCodeView = lazy(async () => ({
  default: requireChunkModule(
    await withChunkLoadTimeout(import("./MonacoCodeView"), "MonacoCodeView"),
  ).MonacoCodeView,
}))

export const LazyFileOpenerPreview = lazy(async () => ({
  default: requireChunkModule(
    await withChunkLoadTimeout(import("./FileOpenerPreview"), "FileOpenerPreview"),
  ).FileOpenerPreview,
}))

export const LazyReadOnlyPreview = lazy(async () => ({
  default: (await withChunkLoadTimeout(import("./ReadOnlyPreview"), "ReadOnlyPreview")).ReadOnlyPreview,
}))

export const LazyCsvPreview = lazy(async () => ({
  default: (await withChunkLoadTimeout(import("./CsvPreview"), "CsvPreview")).CsvPreview,
}))

export const LazyDiffPreview = lazy(async () => ({
  default: (await withChunkLoadTimeout(import("./DiffPreview"), "DiffPreview")).DiffPreview,
}))
