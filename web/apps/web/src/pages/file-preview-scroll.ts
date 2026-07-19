type ScrollContainer = Pick<HTMLElement, "scrollHeight" | "scrollTop">

export type FilePreviewScrollTarget = {
  path: string
  content: string
  mode: "writing" | "done"
}

export function shouldScrollFilePreview(
  previous: FilePreviewScrollTarget,
  current: FilePreviewScrollTarget,
) {
  return (
    previous.path !== current.path ||
    previous.content !== current.content ||
    previous.mode !== current.mode
  )
}

export function scrollFilePreviewToBottom(scroller: ScrollContainer) {
  scroller.scrollTop = scroller.scrollHeight
}
