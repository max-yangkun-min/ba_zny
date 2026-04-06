import { buildMessageContent, type MessageContent } from "@agent/core"
import { ArrowUp, Lightbulb, Paperclip, Sparkles, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"

interface HomeInputProps {
  onSend: (message: MessageContent, isPlanningMode: boolean) => Promise<void> | void
  value?: string
  onValueChange?: (text: string) => void
}

const MAX_TEXTAREA_HEIGHT = 160
const FILE_SIZE_LIMIT_BYTES = 20 * 1024 * 1024
const TEXT_FILE_EXTENSIONS = new Set([
  "c",
  "cc",
  "conf",
  "cpp",
  "css",
  "csv",
  "env",
  "go",
  "h",
  "hpp",
  "html",
  "htm",
  "ini",
  "java",
  "js",
  "json",
  "jsx",
  "kt",
  "less",
  "log",
  "lua",
  "map",
  "markdown",
  "md",
  "mdx",
  "mjs",
  "py",
  "rb",
  "rs",
  "sass",
  "scss",
  "sh",
  "sql",
  "svg",
  "toml",
  "ts",
  "tsx",
  "txt",
  "xml",
  "yaml",
  "yml",
  "zsh",
])
const TEXT_FILE_NAMES = new Set([
  ".env",
  ".env.example",
  ".env.local",
  ".gitignore",
  ".npmrc",
  "dockerfile",
  "makefile",
  "readme",
  "readme.md",
])

type ImageAttachment = {
  id: string
  kind: "image"
  name: string
  data: string
  size: number
  mimeType: string
}

type FileAttachment = {
  id: string
  kind: "file"
  name: string
  size: number
  mimeType: string
  textContent: string | null
}

type HomeAttachment = ImageAttachment | FileAttachment

function ShortcutHint({ trigger, label }: { trigger: string; label: string }) {
  return (
    <div className="flex items-center gap-1 text-[11px] text-[#71717A]">
      <span className="rounded-[4px] bg-[#252525] px-1.5 py-0.5 leading-none text-[#71717A]">
        {trigger}
      </span>
      <span>{label}</span>
    </div>
  )
}

function formatFileSize(size: number) {
  if (size < 1024) {
    return `${size} B`
  }
  if (size < 1024 * 1024) {
    return `${(size / 1024).toFixed(size >= 100 * 1024 ? 0 : 1)} KB`
  }
  return `${(size / (1024 * 1024)).toFixed(size >= 10 * 1024 * 1024 ? 0 : 1)} MB`
}

function readFileAsDataUrl(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ""))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}

function isTextAttachmentFile(file: File) {
  const mimeType = file.type.toLowerCase()
  if (
    mimeType.startsWith("text/") ||
    mimeType === "application/json" ||
    mimeType === "application/xml" ||
    mimeType.endsWith("+json") ||
    mimeType.endsWith("+xml") ||
    mimeType === "image/svg+xml"
  ) {
    return true
  }

  const lowerName = file.name.trim().toLowerCase()
  if (TEXT_FILE_NAMES.has(lowerName)) {
    return true
  }

  const extension = lowerName.split(".").pop()
  return Boolean(extension && TEXT_FILE_EXTENSIONS.has(extension))
}

async function readTextAttachmentContent(file: File) {
  if (!isTextAttachmentFile(file)) {
    return null
  }

  try {
    return await file.text()
  } catch {
    return null
  }
}

export function HomeInput({ onSend, value, onValueChange }: HomeInputProps) {
  const [uncontrolledValue, setUncontrolledValue] = useState("")
  const [attachments, setAttachments] = useState<HomeAttachment[]>([])
  const [isPlanningMode, setIsPlanningMode] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const isControlled = value !== undefined
  const draft = value ?? uncontrolledValue

  const resizeTextarea = (textarea = textareaRef.current) => {
    if (!textarea) {
      return
    }

    textarea.style.height = "0px"
    textarea.style.height = `${Math.min(textarea.scrollHeight, MAX_TEXTAREA_HEIGHT)}px`
    textarea.style.overflowY = textarea.scrollHeight > MAX_TEXTAREA_HEIGHT ? "auto" : "hidden"
  }

  const syncValue = (nextValue: string) => {
    if (!isControlled) {
      setUncontrolledValue(nextValue)
      requestAnimationFrame(() => resizeTextarea())
    }
    onValueChange?.(nextValue)
  }

  useEffect(() => {
    if (isControlled) {
      const textarea = textareaRef.current
      if (!textarea || textarea.value !== (value ?? "")) {
        return
      }

      textarea.style.height = "0px"
      textarea.style.height = `${Math.min(textarea.scrollHeight, MAX_TEXTAREA_HEIGHT)}px`
      textarea.style.overflowY = textarea.scrollHeight > MAX_TEXTAREA_HEIGHT ? "auto" : "hidden"
    }
  }, [isControlled, value])

  const appendFiles = async (files: FileList | File[]) => {
    const nextFiles = Array.from(files).filter((file) => file.size <= FILE_SIZE_LIMIT_BYTES)
    if (nextFiles.length === 0) {
      return
    }

    const nextAttachments = await Promise.all(
      nextFiles.map(async (file): Promise<HomeAttachment> => {
        const id = `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2)}`
        const name = file.name || "未命名文件"

        if (file.type.startsWith("image/")) {
          return {
            id,
            kind: "image",
            name,
            data: await readFileAsDataUrl(file),
            size: file.size,
            mimeType: file.type,
          }
        }

        return {
          id,
          kind: "file",
          name,
          size: file.size,
          mimeType: file.type,
          textContent: await readTextAttachmentContent(file),
        }
      }),
    )

    setAttachments((current) => [...current, ...nextAttachments])
  }

  const handleSend = async () => {
    if (isSubmitting) {
      return
    }

    const text = draft.trim()
    if (!text && attachments.length === 0) {
      return
    }

    const message = buildMessageContent(text, attachments)
    setIsSubmitting(true)
    try {
      await onSend(message, isPlanningMode)
      syncValue("")
      setAttachments([])
    } catch {
      return
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <div className="flex w-full flex-col gap-3">
      <div className="flex w-full flex-col gap-2.5 rounded-[20px] border border-[#2A2A2A] bg-[#1A1A1A] px-[18px] py-[14px]">
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-2 border-b border-[#2A2A2A] pb-3">
            {attachments.map((attachment) => (
              <div
                key={attachment.id}
                className="flex max-w-full items-center gap-2 rounded-full border border-[#2A2A2A] bg-[#202020] px-3 py-1.5 text-xs text-[#D4D4D8]"
              >
                <span className="truncate">{attachment.name}</span>
                <span className="shrink-0 text-[#71717A]">{formatFileSize(attachment.size)}</span>
                <button
                  type="button"
                  onClick={() =>
                    setAttachments((current) =>
                      current.filter((item) => item.id !== attachment.id),
                    )
                  }
                  className="flex h-4 w-4 items-center justify-center rounded-full text-[#71717A] transition-colors hover:bg-[#2A2A2A] hover:text-white"
                  aria-label={`移除 ${attachment.name}`}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        )}

        <textarea
          ref={textareaRef}
          value={draft}
          rows={1}
          onChange={(event) => {
            syncValue(event.target.value)
            resizeTextarea(event.currentTarget)
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              void handleSend()
            }
          }}
          placeholder="描述你想完成的任务..."
          className="min-h-[22px] w-full resize-none border-0 bg-transparent p-0 text-[15px] leading-[1.45] text-white outline-none placeholder:text-[#71717A]"
        />

        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-1.5">
            <input
              ref={fileInputRef}
              type="file"
              className="hidden"
              tabIndex={-1}
              aria-hidden="true"
              multiple
              onChange={(event) => {
                const files = event.target.files
                if (files?.length) {
                  void appendFiles(files)
                }
                event.target.value = ""
              }}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={isSubmitting}
              className="flex items-center justify-center gap-1 rounded-lg p-1.5 text-[#71717A] transition-colors hover:bg-[#202020] hover:text-[#A1A1AA]"
            >
              <Paperclip size={18} aria-hidden="true" />
              <span className="text-xs">附件</span>
            </button>

            <button
              type="button"
              onClick={() => setIsPlanningMode((current) => !current)}
              aria-pressed={isPlanningMode}
              disabled={isSubmitting}
              className={`flex items-center gap-1.5 rounded-lg px-2.5 py-[5px] text-xs font-medium transition-colors ${
                isPlanningMode
                  ? "bg-[#2D2D2D] text-white"
                  : "bg-[#252525] text-[#A1A1AA] hover:bg-[#2C2C2C]"
              }`}
            >
              <Lightbulb size={14} className="text-[#F97316]" aria-hidden="true" />
              <span>规划模式</span>
            </button>
          </div>

          <div className="flex items-center gap-2">
            <div className="flex items-center gap-1 rounded-lg px-2.5 py-[5px] text-[#71717A]">
              <Sparkles size={14} aria-hidden="true" />
              <span className="text-xs">MiniMax</span>
            </div>

            <button
              type="button"
              onClick={() => void handleSend()}
              disabled={(!draft.trim() && attachments.length === 0) || isSubmitting}
              className="flex h-[34px] w-[34px] items-center justify-center rounded-full bg-[#A855F7] text-[#0A0A0A] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <ArrowUp size={18} aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>

      <div className="flex w-full flex-wrap items-center justify-center gap-x-4 gap-y-2">
        <ShortcutHint trigger="Enter" label="发送" />
        <ShortcutHint trigger="@" label="引用文件" />
        <ShortcutHint trigger="/" label="技能" />
      </div>
    </div>
  )
}
