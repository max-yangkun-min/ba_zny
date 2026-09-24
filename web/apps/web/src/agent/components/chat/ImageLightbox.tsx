import { getClient } from "../../api/client"
import { MessageImage } from "@blade-hq/agent-react/internal"
import { ChevronLeft, ChevronRight, Download, ExternalLink, Minus, Plus, RotateCcw, X } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"

interface ImageLightboxProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  images: { src: string; alt: string }[]
  initialIndex?: number
}

export function ImageLightbox({ open, onOpenChange, images, initialIndex = 0 }: ImageLightboxProps) {
  const [currentIndex, setCurrentIndex] = useState(initialIndex)
  const [scale, setScale] = useState(1)
  const [translate, setTranslate] = useState({ x: 0, y: 0 })
  const dragging = useRef(false)
  const dragStart = useRef({ x: 0, y: 0 })
  const translateStart = useRef({ x: 0, y: 0 })
  const imgRef = useRef<HTMLImageElement>(null)
  const [loadedSource, setLoadedSource] = useState<string | null>(null)

  const reset = useCallback(() => {
    setScale(1)
    setTranslate({ x: 0, y: 0 })
  }, [])

  const close = useCallback(() => {
    reset()
    onOpenChange(false)
  }, [onOpenChange, reset])

  const zoomIn = useCallback(() => setScale((s) => Math.min(s + 0.5, 5)), [])
  const zoomOut = useCallback(() => setScale((s) => Math.max(s - 0.5, 0.5)), [])

  const goPrev = useCallback(() => {
    setLoadedSource(null)
    setCurrentIndex((i) => Math.max(0, i - 1))
    reset()
  }, [reset])

  const goNext = useCallback(() => {
    setLoadedSource(null)
    setCurrentIndex((i) => Math.min(images.length - 1, i + 1))
    reset()
  }, [images.length, reset])

  // Reset state only on closed→open transition
  const prevOpenRef = useRef(false)
  useEffect(() => {
    if (open && !prevOpenRef.current) {
      setLoadedSource(null)
      setCurrentIndex(initialIndex)
      reset()
    }
    prevOpenRef.current = open
  }, [open, initialIndex, reset])

  // Keyboard: ESC to close, arrow keys to navigate
  useEffect(() => {
    if (!open) return
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close()
      if (images.length > 1) {
        if (e.key === "ArrowLeft") goPrev()
        if (e.key === "ArrowRight") goNext()
      }
    }
    document.addEventListener("keydown", handleKey)
    return () => document.removeEventListener("keydown", handleKey)
  }, [open, close, goPrev, goNext, images.length])

  // Prevent body scroll when open
  useEffect(() => {
    if (!open) return
    const prev = document.body.style.overflow
    document.body.style.overflow = "hidden"
    return () => {
      document.body.style.overflow = prev
    }
  }, [open])

  const handleWheel = useCallback((e: React.WheelEvent) => {
    e.preventDefault()
    setScale((s) => {
      const delta = e.deltaY > 0 ? -0.2 : 0.2
      return Math.min(Math.max(s + delta, 0.5), 5)
    })
  }, [])

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (scale <= 1) return
      e.preventDefault()
      dragging.current = true
      dragStart.current = { x: e.clientX, y: e.clientY }
      translateStart.current = { ...translate }
    },
    [scale, translate],
  )

  const handleMouseMove = useCallback((e: React.MouseEvent) => {
    if (!dragging.current) return
    setTranslate({
      x: translateStart.current.x + e.clientX - dragStart.current.x,
      y: translateStart.current.y + e.clientY - dragStart.current.y,
    })
  }, [])

  const handleMouseUp = useCallback(() => {
    dragging.current = false
  }, [])

  const handleDoubleClick = useCallback(() => {
    reset()
  }, [reset])

  // Close when clicking outside the image (on the padding area)
  const handleAreaClick = useCallback(
    (e: React.MouseEvent) => {
      if (imgRef.current && !imgRef.current.contains(e.target as Node)) {
        close()
      }
    },
    [close],
  )

  const handleDownload = useCallback(() => {
    const img = images[currentIndex] ?? images[0]
    const source = imgRef.current?.getAttribute("src")
    if (!img || !source) return
    const a = document.createElement("a")
    a.href = source
    a.download = img.alt || "image.png"
    a.click()
  }, [images, currentIndex])

  const handleOpenInNewTab = useCallback(() => {
    const source = imgRef.current?.getAttribute("src")
    if (source) window.open(source, "_blank", "noopener,noreferrer")
  }, [])

  if (!open) return null

  // Show loading state when open but images not yet ready
  if (images.length === 0) {
    return createPortal(
      // biome-ignore lint/a11y/useKeyWithClickEvents: ESC handler is registered via useEffect
      <div
        className="fixed inset-0 z-50 flex animate-in items-center justify-center bg-black/80 fade-in-0 duration-(--motion-duration-fast)"
        onClick={close}
      >
        <button
          type="button"
          onClick={close}
          className="absolute right-4 top-4 z-10 rounded-full bg-black/50 p-2 text-white/80 transition-colors hover:bg-black/70 hover:text-white"
        >
          <X size={20} />
        </button>
        <span className="text-sm text-white/60">加载中...</span>
      </div>,
      document.body,
    )
  }

  const current = images[currentIndex] ?? images[0]
  const showNav = images.length > 1

  return createPortal(
    // biome-ignore lint/a11y/useKeyWithClickEvents: ESC handler is registered via useEffect
    <div
      className="fixed inset-0 z-50 animate-in bg-black/80 fade-in-0 duration-(--motion-duration-fast)"
      onClick={handleAreaClick}
    >
      {/* Top-right actions — stopPropagation prevents handleAreaClick from closing the lightbox */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: only used to stop event propagation */}
      <div
        className="absolute right-4 top-4 z-10 flex items-center gap-1.5"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={handleDownload}
          disabled={loadedSource !== current.src}
          title={loadedSource === current.src ? "下载图片" : "原图加载中"}
          className="rounded-full bg-black/50 p-2 text-white/80 transition-colors hover:bg-black/70 hover:text-white"
        >
          <Download size={18} />
        </button>
        <button
          type="button"
          onClick={handleOpenInNewTab}
          disabled={loadedSource !== current.src}
          title={loadedSource === current.src ? "新标签页打开" : "原图加载中"}
          className="rounded-full bg-black/50 p-2 text-white/80 transition-colors hover:bg-black/70 hover:text-white"
        >
          <ExternalLink size={18} />
        </button>
        <button
          type="button"
          onClick={close}
          className="rounded-full bg-black/50 p-2 text-white/80 transition-colors hover:bg-black/70 hover:text-white"
        >
          <X size={20} />
        </button>
      </div>

      {/* Prev arrow */}
      {showNav && currentIndex > 0 && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            goPrev()
          }}
          className="absolute left-4 top-1/2 z-10 -translate-y-1/2 rounded-full bg-black/50 p-2 text-white/80 transition-colors hover:bg-black/70 hover:text-white"
        >
          <ChevronLeft size={24} />
        </button>
      )}

      {/* Next arrow */}
      {showNav && currentIndex < images.length - 1 && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            goNext()
          }}
          className="absolute right-4 top-1/2 z-10 -translate-y-1/2 rounded-full bg-black/50 p-2 text-white/80 transition-colors hover:bg-black/70 hover:text-white"
        >
          <ChevronRight size={24} />
        </button>
      )}

      {/* Zoom controls + image counter */}
      <div className="absolute bottom-6 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 rounded-full bg-black/50 px-2 py-1">
        <button
          type="button"
          onClick={zoomOut}
          className="rounded-full p-1.5 text-white/80 transition-colors hover:bg-white/10 hover:text-white"
        >
          <Minus size={16} />
        </button>
        <span className="min-w-[3rem] text-center text-xs text-white/80">
          {Math.round(scale * 100)}%
        </span>
        <button
          type="button"
          onClick={zoomIn}
          className="rounded-full p-1.5 text-white/80 transition-colors hover:bg-white/10 hover:text-white"
        >
          <Plus size={16} />
        </button>
        <button
          type="button"
          onClick={reset}
          className="rounded-full p-1.5 text-white/80 transition-colors hover:bg-white/10 hover:text-white"
        >
          <RotateCcw size={16} />
        </button>
        {showNav && (
          <>
            <div className="mx-1 h-4 w-px bg-white/20" />
            <span className="min-w-[3rem] text-center text-xs text-white/80">
              {currentIndex + 1} / {images.length}
            </span>
          </>
        )}
      </div>

      {/* Image area */}
      <div
        className="flex h-full w-full items-center justify-center overflow-hidden p-12"
        style={{ cursor: scale > 1 ? "grab" : "default" }}
        onWheel={handleWheel}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onMouseLeave={handleMouseUp}
        onDoubleClick={handleDoubleClick}
      >
        <MessageImage
          client={current.src.startsWith("/api/") ? getClient() : undefined}
          original
          ref={imgRef}
          src={current.src}
          onLoad={() => setLoadedSource(current.src)}
          alt={current.alt}
          draggable={false}
          className="max-h-full max-w-full select-none object-contain"
          style={{
            transform: `scale(${scale}) translate(${translate.x / scale}px, ${translate.y / scale}px)`,
            transition: dragging.current ? "none" : "transform 0.2s ease",
          }}
        />
      </div>
    </div>,
    document.body,
  )
}
