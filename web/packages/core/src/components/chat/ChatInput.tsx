import { ImagePlus, Send, Square, X } from "lucide-react"
import { useRef, useState } from "react"
import { buildMessageContent } from "../../lib/chat"
import type { MessageContent } from "../../schemas/message"

interface Props {
  onSend: (message: MessageContent) => void
  onStop: () => void
  isStreaming: boolean
}

export function ChatInput({ onSend, onStop, isStreaming }: Props) {
  const [input, setInput] = useState("")
  const [imageUrls, setImageUrls] = useState<string[]>([])
  const [dragging, setDragging] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const handleSubmit = () => {
    const payload = buildMessageContent(input, imageUrls)
    if ((typeof payload === "string" ? !payload.trim() : payload.length === 0) || isStreaming) {
      return
    }
    onSend(payload)
    setInput("")
    setImageUrls([])
    if (textareaRef.current) textareaRef.current.style.height = "auto"
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault()
      handleSubmit()
    }
  }

  const handleInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setInput(e.target.value)
    const el = e.target
    el.style.height = "auto"
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`
  }

  const appendFiles = async (files: FileList | File[]) => {
    const nextUrls: string[] = []
    for (const file of Array.from(files)) {
      if (!file.type.startsWith("image/")) continue
      if (file.size > 5 * 1024 * 1024) continue
      nextUrls.push(
        await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result ?? ""))
          reader.onerror = () => reject(reader.error)
          reader.readAsDataURL(file)
        }),
      )
    }
    if (nextUrls.length > 0) {
      setImageUrls((prev) => [...prev, ...nextUrls])
    }
  }

  const removeImage = (url: string) => {
    setImageUrls((prev) => prev.filter((item) => item !== url))
  }

  return (
    <div className="bg-[hsl(var(--background))] px-4 py-3">
      <div className="mx-auto max-w-3xl">
        <div
          onDragOver={(event) => {
            event.preventDefault()
            setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault()
            setDragging(false)
            void appendFiles(event.dataTransfer.files)
          }}
          className={`overflow-hidden rounded-2xl border bg-[hsl(var(--card))] transition-colors focus-within:border-[hsl(var(--ring))] ${
            dragging ? "border-[hsl(var(--ring))]" : "border-[hsl(var(--border))]"
          }`}
        >
          {imageUrls.length > 0 && (
            <div className="grid grid-cols-3 gap-2 border-b border-[hsl(var(--border))] px-3 py-3">
              {imageUrls.map((url) => (
                <div
                  key={url}
                  className="relative overflow-hidden rounded-xl border border-[hsl(var(--border))]"
                >
                  <img src={url} alt="图片预览" className="h-24 w-full object-cover" />
                  <button
                    type="button"
                    onClick={() => removeImage(url)}
                    aria-label="移除图片"
                    className="absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-black/70 text-white"
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <textarea
            ref={textareaRef}
            value={input}
            onChange={handleInput}
            onPaste={(event) => {
              if (event.clipboardData.files.length > 0) {
                void appendFiles(event.clipboardData.files)
              }
            }}
            onKeyDown={handleKeyDown}
            aria-label="输入消息"
            placeholder="输入消息，或粘贴/拖拽图片..."
            rows={2}
            className="w-full resize-none bg-transparent px-4 py-3 text-sm leading-relaxed text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] focus:outline-none"
          />
          <div className="flex items-center justify-between border-t border-[hsl(var(--border))] px-3 py-1.5">
            <div className="flex items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                onChange={(event) => {
                  if (event.target.files) {
                    void appendFiles(event.target.files)
                    event.target.value = ""
                  }
                }}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="flex h-7 items-center gap-1 rounded-lg border border-[hsl(var(--border))] px-2 text-[10px] text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--foreground))]"
              >
                <ImagePlus size={12} />
                <span>图片</span>
              </button>
              <span className="text-[10px] text-[hsl(var(--muted-foreground))]">
                Enter 发送 · Shift+Enter 换行
              </span>
            </div>
            {isStreaming ? (
              <button
                type="button"
                onClick={onStop}
                aria-label="停止生成"
                className="flex h-7 w-7 items-center justify-center rounded-lg bg-[hsl(var(--destructive))] text-[hsl(var(--destructive-foreground))] transition-opacity hover:opacity-80"
              >
                <Square size={13} />
              </button>
            ) : (
              <button
                type="button"
                onClick={handleSubmit}
                disabled={!input.trim() && imageUrls.length === 0}
                aria-label="发送消息"
                className="flex h-7 w-7 items-center justify-center rounded-lg bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-80 disabled:opacity-25"
              >
                <Send size={13} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
