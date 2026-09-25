/**
 * 按文件扩展名决定预览渲染方式（R6）。
 *
 * 为什么按扩展名不按 MIME：当前消息 schema 里 FileContentPart / TextAttachment
 * 都只存 `name` + `uploadedPath`，没有 mime_type（见 design.md §3.6）。
 * 改 schema 面太大，扩展名在实际数据里足够稳定（前端上传时就是文件名）。
 *
 * 动图（.gif/.webp/.apng/.avif）归为 image，因为浏览器 `<img>` 原生播放。
 * video 类扩展名本期不覆盖（见 design.md §3.6 决策："只动图，不视频"）。
 */

const IMAGE_EXTS = [
  // 静态
  ".png",
  ".jpg",
  ".jpeg",
  ".bmp",
  ".svg",
  ".heic",
  // 动图（<img> 原生播放）
  ".gif",
  ".webp",
  ".apng",
  ".avif",
] as const

const TEXT_EXTS = [".md", ".json", ".txt", ".yaml", ".yml"] as const

export type PreviewKind = "image" | "text" | "default"

export interface PreviewDescriptor {
  kind: PreviewKind
  filename: string
  url: string
}

function lower(filename: string): string {
  return filename.toLowerCase()
}

function endsWithAny(name: string, exts: readonly string[]): boolean {
  const n = lower(name)
  for (const ext of exts) {
    if (n.endsWith(ext)) return true
  }
  return false
}

/**
 * 判断扩展名能不能用 `<img>` 预览（含动图）。
 * 独立导出是为了让调用方可以在不走完整 dispatchPreview 的场景（如 UserMessageBubble
 * 已经在 render 时把图片渲染成 <img>，不需要再走 kind 分派）直接查一次。
 */
export function isImageFilename(filename: string): boolean {
  return endsWithAny(filename, IMAGE_EXTS)
}

export function isTextFilename(filename: string): boolean {
  return endsWithAny(filename, TEXT_EXTS)
}

export function dispatchPreview(filename: string, url: string): PreviewDescriptor {
  if (isImageFilename(filename)) return { kind: "image", filename, url }
  if (isTextFilename(filename)) return { kind: "text", filename, url }
  return { kind: "default", filename, url }
}
