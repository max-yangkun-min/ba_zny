import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@blade-hq/ui/composites/dropdown-menu"
import { Ellipsis } from "lucide-react"
import type { ReactNode, RefObject } from "react"
import { getFolderIcon } from "./file-icons"

export const TREE_ROW_CLASS =
  "group flex h-7 w-full items-center gap-1 overflow-hidden rounded-md px-1.5 text-left transition-colors hover:bg-muted/50"
export function TreeRowMenu({
  children,
  disabled,
  label,
}: {
  children: ReactNode
  disabled: boolean
  label: string
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={`${label}的更多操作`}
          className="ml-auto flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <Ellipsis size={16} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-40" onClick={(event) => event.stopPropagation()}>
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) {
    return error.message
  }
  return fallback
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
