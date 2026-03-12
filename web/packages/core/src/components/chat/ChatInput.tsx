import { ImagePlus, Lightbulb, Send, Square, X } from "lucide-react"
import { useRef, useState } from "react"
import { useSkills } from "../../hooks/use-skills"
import { buildMessageContent, transformSlashCommand } from "../../lib/chat"
import type { MessageContent } from "../../schemas/message"
import type { SessionMode } from "../../stores/session-store"
import { SlashCommandMenu, filterSkills } from "./SlashCommandMenu"

interface Props {
  onSend: (message: MessageContent) => void
  onStop: () => void
  isStreaming: boolean
  mode?: SessionMode
  onToggleMode?: () => void
}

export function ChatInput({
  onSend,
  onStop,
  isStreaming,
  mode = "executing",
  onToggleMode,
}: Props) {
  const [input, setInput] = useState("")
  const [imageUrls, setImageUrls] = useState<string[]>([])
  const [dragging, setDragging] = useState(false)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [activeSkill, setActiveSkill] = useState<string | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const skills = useSkills()

  // Slash command state — only show menu when input is exactly `/query` (no space yet)
  const slashMatch = input.match(/^\/(\S*)$/)
  const showMenu = slashMatch !== null && !isStreaming
  const slashQuery = slashMatch?.[1] ?? ""
  const filteredSkills = showMenu ? filterSkills(skills, slashQuery) : []

  const handleSubmit = () => {
    const text = activeSkill ? transformSlashCommand(activeSkill, input) : input
    const payload = buildMessageContent(text, imageUrls)
    if ((typeof payload === "string" ? !payload.trim() : payload.length === 0) || isStreaming) {
      return
    }
    onSend(payload)
    setInput("")
    setImageUrls([])
    setSelectedIndex(0)
    setActiveSkill(null)
    if (textareaRef.current) textareaRef.current.style.height = "auto"
  }

  const handleSelectSkill = (skill: { name: string }) => {
    setInput(`/${skill.name} `)
    setActiveSkill(skill.name)
    setSelectedIndex(0)
    textareaRef.current?.focus()
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (showMenu && filteredSkills.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault()
        setSelectedIndex((prev) => (prev + 1) % filteredSkills.length)
        return
      }
      if (e.key === "ArrowUp") {
        e.preventDefault()
        setSelectedIndex((prev) => (prev - 1 + filteredSkills.length) % filteredSkills.length)
        return
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault()
        handleSelectSkill(filteredSkills[selectedIndex])
        return
      }
      if (e.key === "Escape") {
        e.preventDefault()
        setInput("")
        return
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault()
      handleSubmit()
    }
  }

  const handleInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value
    setInput(value)
    setSelectedIndex(0)
    // Clear active skill if user edited away the `/skillname ` prefix
    if (activeSkill && !value.startsWith(`/${activeSkill} `)) {
      setActiveSkill(null)
    }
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
          className="relative"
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
        >
          {showMenu && filteredSkills.length > 0 && (
            <SlashCommandMenu
              skills={filteredSkills}
              query={slashQuery}
              selectedIndex={selectedIndex}
              onSelect={handleSelectSkill}
            />
          )}
          <div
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
              placeholder="输入消息，/ 调用技能，或粘贴/拖拽图片..."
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
                <button
                  type="button"
                  onClick={onToggleMode}
                  disabled={isStreaming}
                  className={`flex h-7 items-center gap-1 rounded-lg border px-2 text-[10px] transition-colors ${
                    mode === "planning"
                      ? "border-amber-500/50 bg-amber-500/10 text-amber-400"
                      : "border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--foreground))]"
                  } disabled:opacity-50`}
                >
                  <Lightbulb size={12} />
                  <span>开启规划</span>
                </button>
                <span className="text-[10px] text-[hsl(var(--muted-foreground))]">
                  Enter 发送 · Shift+Enter 换行 · / 调用技能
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
    </div>
  )
}
