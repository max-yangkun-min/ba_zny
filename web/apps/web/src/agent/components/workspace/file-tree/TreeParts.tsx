import { TouchMoreActions } from "@/components/common/HoverRowActions"
import { FileTreeActions } from "../../ai-elements/file-tree"
import { useIsTouchDevice } from "@/hooks/use-is-touch-device"
import type { ReactNode, RefObject } from "react"
import { getFolderIcon } from "./file-icons"

export const TREE_ROW_CLASS =
  "group flex h-7 w-full items-center gap-1 overflow-hidden rounded-md px-1.5 text-left transition-colors hover:bg-muted/50"
const FOLDER_PATH_MAX_LENGTH = 36

export function getFolderPath(path: string) {
  const normalizedPath = path.replace(/\/+$/, "")
  const slashIndex = normalizedPath.lastIndexOf("/")
  if (slashIndex <= 0) {
    return slashIndex === 0 ? "/" : ""
  }
  return normalizedPath.slice(0, slashIndex)
}

function shortenFolderPath(path: string) {
  if (path.length <= FOLDER_PATH_MAX_LENGTH) {
    return path
  }
  return `...${path.slice(-FOLDER_PATH_MAX_LENGTH)}`
}

/**
 * 文件树行尾「悬停才出现」的操作。能悬停时照旧在悬停时排进行内；触屏上没有悬停，
 * 五六个按钮常显会把文件名挤没，所以换成一个「更多」按钮，点开再给出同样的操作。
 */
export function TreeRowActions({ className, children }: { className?: string; children: ReactNode }) {
  const isTouch = useIsTouchDevice()
  if (isTouch) {
    return <TouchMoreActions triggerClassName="ml-auto h-5 w-5 shrink-0">{children}</TouchMoreActions>
  }
  return <FileTreeActions className={className}>{children}</FileTreeActions>
}

export function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) {
    return error.message
  }
  return fallback
}

export function FolderPathHoverLabel({ path }: { path: string }) {
  if (!path) return null
  return (
    <span
      className="ml-2 hidden min-w-0 max-w-[12rem] shrink truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] leading-4 text-muted-foreground group-hover:inline-block group-focus-within:inline-block"
      title={path}
    >
      {shortenFolderPath(path)}
    </span>
  )
}

export function TreeActionButton({
  children,
  disabled = false,
  onClick,
  title,
}: {
  children: ReactNode
  disabled?: boolean
  onClick: () => void
  title: string
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation()
        onClick()
      }}
      title={title}
      className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-[hsl(var(--muted-foreground))/10] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
    >
      {children}
    </button>
  )
}

export function RenameInput({
  inputRef,
  value,
  disabled,
  onChange,
  onCommit,
  onCancel,
}: {
  inputRef: RefObject<HTMLInputElement | null>
  value: string
  disabled: boolean
  onChange: (value: string) => void
  onCommit: () => void
  onCancel: () => void
}) {
  return (
    <input
      ref={inputRef}
      value={value}
      className="h-6 min-w-0 flex-1 rounded border border-border bg-background px-2 text-xs outline-none ring-offset-background focus-visible:ring-1 focus-visible:ring-ring"
      disabled={disabled}
      onBlur={onCommit}
      onChange={(event) => onChange(event.target.value)}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation()
        if (event.key === "Enter") {
          event.preventDefault()
          onCommit()
        } else if (event.key === "Escape") {
          event.preventDefault()
          onCancel()
        }
      }}
    />
  )
}

export function EmptyState({ title, description }: { title: string; description: string }) {
  return (
    <div className="flex h-full min-h-[12rem] flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="flex h-10 w-10 items-center justify-center text-muted-foreground">
        {getFolderIcon()}
      </div>
      <div className="space-y-1">
        <div className="text-sm font-medium text-foreground">{title}</div>
        <div className="text-sm text-muted-foreground">{description}</div>
      </div>
    </div>
  )
}
