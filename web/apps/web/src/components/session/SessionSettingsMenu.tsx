import { Popover, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import { sessionsApi, useBladeClient, useSessionStore } from "@/agent"
import type { SessionInfo } from "@/agent"
import { SessionMemoryToggle } from "@blade-hq/agent-react"
import { useQueryClient } from "@tanstack/react-query"
import { Check, Download, Loader2, Settings } from "lucide-react"
import { useEffect, useState } from "react"
import { toast } from "sonner"

type PopoverSide = "top" | "right" | "bottom" | "left"

export function SessionSettingsMenu({
  session,
  side = "top",
}: { session: SessionInfo; side?: PopoverSide }) {
  const [open, setOpen] = useState(false)
  const [nameDraft, setNameDraft] = useState(session.intent || "")
  const [isSavingName, setIsSavingName] = useState(false)
  const [isExporting, setIsExporting] = useState(false)
  const client = useBladeClient()
  const queryClient = useQueryClient()
  const patchSession = useSessionStore((state) => state.patchSession)

  useEffect(() => {
    setNameDraft(session.intent || "")
  }, [session.intent])

  async function saveName() {
    const nextName = nameDraft.trim()
    if (isSavingName || nextName === (session.intent || "")) return
    setIsSavingName(true)
    try {
      const updated = await sessionsApi.updateSession(session.id, { intent: nextName })
      patchSession(session.id, {
        intent: updated.intent,
        updated_at: updated.updated_at,
      })
      await queryClient.invalidateQueries({ queryKey: ["sessions"] })
    } finally {
      setIsSavingName(false)
    }
  }

  async function exportSession() {
    if (isExporting) return
    setIsExporting(true)
    try {
      await sessionsApi.exportSession(session.id)
    } catch (error) {
      toast.error(error instanceof Error ? `导出失败: ${error.message}` : "导出会话失败")
    } finally {
      setIsExporting(false)
    }
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          aria-haspopup="menu"
          aria-label="当前会话设置"
          title="当前会话设置"
        >
          <Settings size={14} />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side={side}
        align="end"
        sideOffset={10}
        collisionPadding={12}
        onOpenAutoFocus={(event) => event.preventDefault()}
        className="z-50 w-72 max-w-[calc(100vw-24px)] rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-3 text-[hsl(var(--popover-foreground))] shadow-[var(--swf-shadow-overlay)]"
      >
        <div className="space-y-2">
          <label
            htmlFor="current-session-name"
            className="text-[11px] font-medium text-[hsl(var(--muted-foreground))]"
          >
            重命名对话
          </label>
          <div className="flex gap-2">
            <input
              id="current-session-name"
              value={nameDraft}
              onChange={(event) => setNameDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault()
                  void saveName()
                }
                if (event.key === "Escape") {
                  event.preventDefault()
                  setOpen(false)
                }
              }}
              className="min-w-0 flex-1 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-1.5 text-xs outline-none transition-colors focus:border-[hsl(var(--ring))]"
              placeholder="输入对话名称"
              disabled={isSavingName}
            />
            <button
              type="button"
              onClick={() => void saveName()}
              disabled={isSavingName || nameDraft.trim() === (session.intent || "")}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
              aria-label="保存名称"
            >
              {isSavingName ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <Check size={14} />
              )}
            </button>
          </div>
        </div>

        <div className="mt-3 border-t border-[hsl(var(--border))] pt-3">
          <SessionMemoryToggle
            client={client}
            sessionId={session.id}
            enabled={session.memory_enabled !== false}
            className="rounded-md px-1 py-1.5"
            labelClassName="text-xs text-[hsl(var(--foreground))]"
            inputClassName="h-4 w-4 rounded border-[hsl(var(--border))]"
            onSaved={(sessionId, enabled) => {
              patchSession(sessionId, { memory_enabled: enabled })
            }}
            onError={(error) => {
              toast.error(error instanceof Error ? `保存失败: ${error.message}` : "保存记忆设置失败")
            }}
          />
        </div>

        <div className="mt-3 border-t border-[hsl(var(--border))] pt-3">
          <button
            type="button"
            onClick={() => void exportSession()}
            disabled={isExporting}
            className="flex h-8 w-full items-center justify-center gap-1.5 rounded-md border border-[hsl(var(--border))] text-[11px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isExporting ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
            导出会话
          </button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
