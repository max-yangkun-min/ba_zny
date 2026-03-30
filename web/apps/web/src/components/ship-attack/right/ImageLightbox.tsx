import { Minus, Plus, RotateCcw, X } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"

interface ImageLightboxProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  src: string
  alt: string
}

export function ImageLightbox({ open, onOpenChange, src, alt }: ImageLightboxProps) {
  const [scale, setScale] = useState(1)
  const [translate, setTranslate] = useState({ x: 0, y: 0 })
  const dragging = useRef(false)
  const dragStart = useRef({ x: 0, y: 0 })
  const translateStart = useRef({ x: 0, y: 0 })
  const imgRef = useRef<HTMLImageElement>(null)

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

  // ESC to close
  useEffect(() => {
    if (!open) return
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close()
    }
    document.addEventListener("keydown", handleKey)
    return () => document.removeEventListener("keydown", handleKey)
  }, [open, close])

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

  if (!open) return null

  return createPortal(
    // biome-ignore lint/a11y/useKeyWithClickEvents: ESC handler is registered via useEffect
    <div
      className="fixed inset-0 z-50 bg-black/80"
      onClick={handleAreaClick}
    >
      {/* Close button */}
      <button
        type="button"
        onClick={close}
        className="absolute right-4 top-4 z-10 rounded-full bg-black/50 p-2 text-white/80 transition-colors hover:bg-black/70 hover:text-white"
      >
        <X size={20} />
      </button>

      {/* Zoom controls */}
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
        <img
          ref={imgRef}
          src={src}
          alt={alt}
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
