import {
  REPLAY_SPEED_OPTIONS,
  sessionsApi,
  startReplaySessionOnce,
  copyToClipboard,
} from "@/agent"
import type { ReplaySpeed } from "@blade-hq/agent-client/internal"
import type { ReplayMode, ReplayPreset } from "@blade-hq/agent-client"
import { DEFAULT_REPLAY_SPEED } from "@blade-hq/agent-client/internal"
import { Check, Copy, Link2, Loader2, Play, Rocket, Star } from "lucide-react"
import { useCallback, useEffect, useState } from "react"
import { toast } from "sonner"
import { Button } from "@blade-hq/ui/composites/button"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { createSkillExtractionSession } from "./session-action-requests"

const CONTEXT_INLINE_THRESHOLD = 200

function sanitizeContextFolderName(raw: string): string {
  const normalized = raw.trim().toLowerCase()
  const safe = normalized.replace(/[^\w\-.一-龥]+/g, "_").replace(/^_+|_+$/g, "")
  return safe || "untitled"
}

async function buildConversationText(
  turns: Awaited<ReturnType<typeof sessionsApi.getSessionTurns>>,
  targetSessionId: string,
  contextLabel: string,
) {
  const folder = sanitizeContextFolderName(contextLabel)
  let contextFileIndex = 1
  const segments: string[] = []

  for (const turn of turns.filter((t) => t.role === "user" || t.role === "assistant")) {
    const textParts = turn.blocks
      .filter((b) => b.type === "text")
      .map((b) => (typeof b.content === "string" ? b.content : ""))
      .filter(Boolean)

    const toolParts: string[] = []
    for (const tc of (turn.tool_calls ?? []).filter((item) => item.status === "done")) {
      const rawResultStr =
        typeof tc.result === "string"
          ? tc.result
          : tc.result != null
            ? JSON.stringify(tc.result, null, 2)
            : ""

      const toolName = (tc.tool_name || "").toLowerCase()
      const looksLikeReadFile = toolName.includes("read") || toolName.includes("file")
      const shouldCompress =
        rawResultStr.length > CONTEXT_INLINE_THRESHOLD ||
        (looksLikeReadFile && rawResultStr.length > CONTEXT_INLINE_THRESHOLD)

      let resultText = rawResultStr
      if (shouldCompress) {
        const fileName = `tool-result-${String(contextFileIndex).padStart(3, "0")}.txt`
        contextFileIndex += 1
        const filePath = `context/${folder}/${fileName}`
        try {
          await sessionsApi.writeFile(targetSessionId, filePath, rawResultStr)
          resultText = `[内容已转存到工作区文件: ${filePath}]`
        } catch (error) {
          const reason = error instanceof Error ? error.message : "unknown error"
          resultText = `[转存失败，保留原文片段]\n原因: ${reason}\n${rawResultStr.slice(0, CONTEXT_INLINE_THRESHOLD)}...`
        }
      }

      toolParts.push(
        `[工具调用: ${tc.display_name || tc.tool_name}]\n参数: ${tc.arguments}\n结果: ${resultText}`,
      )
    }

    segments.push(`[${turn.role}]: ${[...textParts, ...toolParts].join("\n\n")}`)
  }

  return segments.join("\n\n")
}

function ExtractSkillDialog({
  sessionId,
  onClose,
}: {
  sessionId: string
  onClose: () => void
}) {
  const [extraRequirements, setExtraRequirements] = useState("")
  const [loading, setLoading] = useState(false)

  const handleConfirm = async () => {
    setLoading(true)
    try {
      const { session_id: newSessionId } = await createSkillExtractionSession(sessionsApi)

      const turns = await sessionsApi.getSessionTurns(sessionId)
      const contextLabel = "对话提取技能"
      const conversationText = await buildConversationText(
        turns,
        newSessionId,
        contextLabel,
      )

      const contextContent = `以下是原始对话记录，请基于此提取技能：\n\n${conversationText}`
      localStorage.setItem(
        `extract_skill:${newSessionId}`,
        JSON.stringify({
          context: { label: contextLabel, content: contextContent },
          draftAppend: extraRequirements.trim() || null,
        }),
      )

      onClose()
      window.open(
        `/sol/skill_editor/sess/${encodeURIComponent(newSessionId)}`,
        "_blank",
      )
    } catch (error) {
      console.error("Failed to extract skill:", error)
      toast.error("提取技能失败", { description: error instanceof Error ? error.message : undefined })
    } finally {
      setLoading(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className="max-w-md gap-0 p-0">
        <div className="border-b border-border px-5 py-4">
          <DialogTitle className="text-base font-semibold text-foreground">
            基于当前对话提取技能
          </DialogTitle>
          <p className="mt-1 text-xs text-muted-foreground">
            将当前对话内容作为参考，创建一个新的技能
          </p>
        </div>

        <div className="px-5 py-4">
          <label
            htmlFor="extract-skill-extra"
            className="block text-sm font-medium text-foreground mb-1.5"
          >
            补充要求（可选）
          </label>
          <textarea
            id="extract-skill-extra"
            value={extraRequirements}
            onChange={(e) => setExtraRequirements(e.target.value)}
            placeholder="例如：只提取数据分析相关的步骤..."
            rows={3}
            className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring resize-none"
          />
        </div>

        <div className="flex justify-end gap-2 border-t border-border px-5 py-4">
          <Button
            type="button"
            onClick={onClose}
            disabled={loading}
            className="rounded-md border border-border px-3 py-1.5 text-sm text-foreground transition-colors hover:bg-accent disabled:opacity-50"
          >
            取消
          </Button>
          <Button
            type="button"
            onClick={handleConfirm}
            disabled={loading}
            className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground transition-colors hover:opacity-90 disabled:opacity-50"
          >
            <Star size={14} />
            {loading ? "提取中..." : "确认提取"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function GenerateAppDialog({
  sessionId,
  onClose,
}: {
  sessionId: string
  onClose: () => void
}) {
  const [extraRequirements, setExtraRequirements] = useState("")
  const [loading, setLoading] = useState(false)

  const handleConfirm = async () => {
    setLoading(true)
    try {
      const { session_id: newSessionId } = await sessionsApi.createSessionWithRequest({
        intent: "应用生成",
        solution_id: "app-dev",
      })

      const turns = await sessionsApi.getSessionTurns(sessionId)
      const contextLabel = "对话生成应用"
      const conversationText = await buildConversationText(
        turns,
        newSessionId,
        contextLabel,
      )

      const contextContent = `以下是原始对话记录，请基于此继续生成应用：\n\n${conversationText}`
      const draftPrompt = `阅读项目框架代码中的开发规范，参考历史对话中提到的业务逻辑开发应用。补充说明:${extraRequirements.trim()} `
      localStorage.setItem(
        `generate_app:${newSessionId}`,
        JSON.stringify({
          context: { label: contextLabel, content: contextContent },
          draftAppend: draftPrompt,
        }),
      )

      onClose()
      window.open(`/sol/app-dev/sess/${encodeURIComponent(newSessionId)}`, "_blank")
    } catch (error) {
      console.error("Failed to generate app from conversation:", error)
      toast.error("生成应用失败", { description: error instanceof Error ? error.message : undefined })
    } finally {
      setLoading(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className="max-w-md gap-0 p-0">
        <div className="border-b border-border px-5 py-4">
          <DialogTitle className="text-base font-semibold text-foreground">
            基于当前对话生成应用
          </DialogTitle>
          <p className="mt-1 text-xs text-muted-foreground">
            将当前对话内容作为参考，创建新的应用开发会话
          </p>
        </div>

        <div className="space-y-3 px-5 py-4">
          <div>
            <label
              htmlFor="generate-app-extra"
              className="mb-1.5 block text-sm font-medium text-foreground"
            >
              补充说明（可选）
            </label>
            <textarea
              id="generate-app-extra"
              value={extraRequirements}
              onChange={(e) => setExtraRequirements(e.target.value)}
              placeholder="例如：优先移动端，支持登录和数据看板..."
              rows={3}
              className="w-full resize-none rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring"
            />
          </div>
        </div>

        <div className="flex justify-end gap-2 border-t border-border px-5 py-4">
          <Button
            type="button"
            onClick={onClose}
            disabled={loading}
            className="rounded-md border border-border px-3 py-1.5 text-sm text-foreground transition-colors hover:bg-accent disabled:opacity-50"
          >
            取消
          </Button>
          <Button
            type="button"
            onClick={handleConfirm}
            disabled={loading}
            className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground transition-colors hover:opacity-90 disabled:opacity-50"
          >
            <Rocket size={14} />
            {loading ? "创建中..." : "确认创建"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function ReplaySessionDialog({
  sessionId,
  onClose,
}: {
  sessionId: string
  onClose: () => void
}) {
  const [speed, setSpeed] = useState<ReplaySpeed>(DEFAULT_REPLAY_SPEED)
  const [mode, setMode] = useState<ReplayMode>("sandbox_files_only")
  const [preset, setPreset] = useState<ReplayPreset>("formal")
  const [starting, setStarting] = useState(false)
  const [linkCopied, setLinkCopied] = useState(false)
  const [recording, setRecording] = useState<boolean | null>(null)
  const [savingRecording, setSavingRecording] = useState(false)
  const [preview, setPreview] = useState<{ supported: boolean; reason: string | null } | null>(
    null,
  )

  useEffect(() => {
    let alive = true
    setRecording(null)
    sessionsApi.getSession(sessionId).then((detail) => {
      if (alive && detail.replay_state?.status !== "replay") {
        setRecording(detail.replay_state?.record_workspace_snapshots === true)
      }
    }).catch(() => {})
    sessionsApi
      .getReplayPreview(sessionId)
      .then((result) => {
        if (alive) setPreview({ supported: result.supported, reason: result.reason ?? null })
      })
      .catch(() => {
        if (alive) setPreview({ supported: true, reason: null })
      })
    return () => {
      alive = false
    }
  }, [sessionId])

  const blocked = preview?.supported === false

  const updateRecording = async (enabled: boolean) => {
    setSavingRecording(true)
    try {
      await sessionsApi.updateReplaySession(sessionId, { record_workspace_snapshots: enabled })
      setRecording(enabled)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "保存文件录制设置失败")
    } finally {
      setSavingRecording(false)
    }
  }

  const handleStart = async () => {
    setStarting(true)
    try {
      const replaySessionId = await startReplaySessionOnce(sessionId, speed, { mode, preset })
      if (!replaySessionId) return
      onClose()
      window.location.href = `/chat/${replaySessionId}`
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "开启回放对话失败")
    } finally {
      setStarting(false)
    }
  }

  const handleCopyLink = async () => {
    const url = new URL(`/sess/${sessionId}/replay/new`, window.location.origin)
    url.searchParams.set("speed", String(speed))
    url.searchParams.set("mode", mode)
    url.searchParams.set("preset", preset)
    if (!(await copyToClipboard(url.toString()))) return
    setLinkCopied(true)
    window.setTimeout(() => setLinkCopied(false), 2000)
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className="max-w-md gap-0 p-0">
        <div className="border-b border-border px-5 py-4">
          <DialogTitle className="text-base font-semibold text-foreground">回放这个对话</DialogTitle>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            新开一个对话，用录制的台词演示。你可以只还原文件，或让工具在当前环境重新执行。
          </p>
        </div>

        <div className="space-y-4 px-5 py-4">
          {recording !== null && (
            <label className="flex items-center justify-between gap-3 text-sm">
              从后续对话开始录制工作区文件
              <input type="checkbox" checked={recording} disabled={savingRecording}
                onChange={(event) => void updateRecording(event.currentTarget.checked)} />
            </label>
          )}
          {blocked ? (
            <p className="rounded-md bg-[hsl(var(--swf-danger-soft))] px-3 py-2 text-xs leading-5 text-[hsl(var(--swf-danger))]">
              {preview?.reason || "这个对话不能回放"}
            </p>
          ) : (
            <>
              <label className="flex items-center justify-between gap-3 text-sm">
                回放方式
                <select value={mode} onChange={(event) => setMode(event.currentTarget.value === "live_tools" ? "live_tools" : "sandbox_files_only")}>
                  <option value="sandbox_files_only">只还原工作区文件</option>
                  <option value="live_tools">现场重跑工具</option>
                </select>
              </label>
              {mode === "live_tools" && <p className="text-xs text-muted-foreground">命令和外部工具将实际执行，可能修改文件或外部数据。</p>}
              <label className="flex items-center justify-between gap-3 text-sm">
                演示风格
                <select value={preset} onChange={(event) => setPreset(event.currentTarget.value === "technical" ? "technical" : "formal")}>
                  <option value="formal">大屏正式演示</option>
                  <option value="technical">技术演示</option>
                </select>
              </label>
              <div>
                <div className="mb-2 text-sm font-medium text-foreground">
                  播放速度
                </div>
                <div className="grid grid-cols-3 gap-1 rounded-md border border-border bg-background p-0.5">
                  {REPLAY_SPEED_OPTIONS.map((option) => (
                    <button
                      key={option}
                      type="button"
                      onClick={() => setSpeed(option)}
                      aria-pressed={speed === option}
                      className={`h-7 rounded text-xs font-medium transition-colors ${
                        speed === option
                          ? "bg-primary text-primary-foreground"
                          : "text-muted-foreground hover:bg-accent hover:text-foreground"
                      }`}
                    >
                      {option}x
                    </button>
                  ))}
                </div>
                <p className="mt-2 text-xs leading-5 text-muted-foreground">
                  进去之后照着原对话的问题问，就会逐句重现当时的回答；速度随时能改。
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleCopyLink()}
                className="flex items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
              >
                {linkCopied ? <Check size={13} /> : <Link2 size={13} />}
                {linkCopied ? "已复制" : "复制链接，打开即按这个速度回放"}
              </button>
            </>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-border px-5 py-4">
          <Button
            type="button"
            onClick={onClose}
            disabled={starting}
            className="rounded-md border border-border px-3 py-1.5 text-sm text-foreground transition-colors hover:bg-accent disabled:opacity-50"
          >
            取消
          </Button>
          <Button
            type="button"
            onClick={() => void handleStart()}
            disabled={starting || blocked || preview === null}
            className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground transition-colors hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {starting ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
            {starting ? "创建中..." : "开始回放"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function PublicShareDialog({
  sessionId,
  onClose,
}: {
  sessionId: string
  onClose: () => void
}) {
  const [share, setShare] = useState<sessionsApi.ShareLinkResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [copied, setCopied] = useState(false)
  const [revoking, setRevoking] = useState(false)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    sessionsApi
      .createShare(sessionId)
      .then((result) => {
        if (!cancelled) {
          setShare(result)
        }
      })
      .catch((error) => {
        console.error("Failed to create share link:", error)
        toast.error("生成分享链接失败", { description: error instanceof Error ? error.message : undefined })
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [sessionId])

  const shareUrl = share ? new URL(share.url, window.location.origin).toString() : ""

  const handleCopyShareLink = async () => {
    if (!shareUrl) return
    const ok = await copyToClipboard(shareUrl)
    if (ok) {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    }
  }

  const handleRevokeShare = async () => {
    if (!share) return
    setRevoking(true)
    try {
      await sessionsApi.revokeShare(sessionId, share.token)
      toast.success("分享链接已撤销")
      onClose()
    } catch (error) {
      console.error("Failed to revoke share link:", error)
      toast.error("撤销分享链接失败", { description: error instanceof Error ? error.message : undefined })
    } finally {
      setRevoking(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className="max-w-md gap-0 p-0">
        <div className="border-b border-border px-5 py-4">
          <DialogTitle className="text-base font-semibold text-foreground">
            生成分享链接
          </DialogTitle>
        </div>

        <div className="space-y-3 px-5 py-4">
          {loading ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 size={14} className="animate-spin" />
              正在生成链接...
            </div>
          ) : shareUrl ? (
            <div className="flex items-center gap-2">
              <input
                readOnly
                value={shareUrl}
                className="min-w-0 flex-1 rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground outline-none"
              />
              <button
                type="button"
                onClick={handleCopyShareLink}
                className="inline-flex h-9 w-9 items-center justify-center rounded-md border border-border text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                title="复制链接"
              >
                {copied ? <Check size={14} /> : <Copy size={14} />}
              </button>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              分享链接生成失败
            </p>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-border px-5 py-4">
          <Button
            type="button"
            onClick={onClose}
            disabled={revoking}
            className="rounded-md border border-border px-3 py-1.5 text-sm text-foreground transition-colors hover:bg-accent disabled:opacity-50"
          >
            关闭
          </Button>
          <Button
            type="button"
            onClick={() => void handleRevokeShare()}
            disabled={!share || revoking}
            className="inline-flex items-center gap-1.5 rounded-md border border-[hsl(var(--swf-danger)/0.3)] px-3 py-1.5 text-sm text-[hsl(var(--swf-danger))] transition-colors hover:bg-[hsl(var(--swf-danger-soft))] disabled:opacity-50"
          >
            {revoking ? <Loader2 size={14} className="animate-spin" /> : null}
            撤销链接
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

import { useRegisterSessionActionDialogs } from "../session/session-surface-registry"

export function SessionActionDialogs({
  sessionId,
  isOwner,
  publicSharingEnabled,
  variant = "external",
}: {
  sessionId: string | null | undefined
  isOwner: boolean
  publicSharingEnabled: boolean
  variant?: "external" | "fallback"
}) {
  useRegisterSessionActionDialogs(sessionId, variant === "external")
  const [showExtractSkill, setShowExtractSkill] = useState(false)
  const [showGenerateApp, setShowGenerateApp] = useState(false)
  const [showShareDialog, setShowShareDialog] = useState(false)
  const [showReplayDialog, setShowReplayDialog] = useState(false)

  const handleDownloadSession = useCallback(async () => {
    if (!sessionId) return
    try {
      await sessionsApi.exportSession(sessionId)
    } catch (err) {
      toast.error(`导出失败: ${(err as Error).message}`)
    }
  }, [sessionId])

  useEffect(() => {
    const handleSessionAction = (event: Event) => {
      const detail = (event as CustomEvent<{ commandId?: string; sessionId?: string }>).detail
      if (!detail?.commandId || detail.sessionId !== sessionId || !isOwner) {
        return
      }

      if (detail.commandId === "download_session") {
        void handleDownloadSession()
      } else if (detail.commandId === "extract_skill") {
        setShowExtractSkill(true)
      } else if (detail.commandId === "generate_app") {
        setShowGenerateApp(true)
      } else if (detail.commandId === "share_session" && publicSharingEnabled) {
        setShowShareDialog(true)
      } else if (detail.commandId === "replay_session") {
        setShowReplayDialog(true)
      }
    }

    window.addEventListener("blade:session-action", handleSessionAction)
    return () => window.removeEventListener("blade:session-action", handleSessionAction)
  }, [sessionId, handleDownloadSession, isOwner, publicSharingEnabled])

  return (
    <>
      {showExtractSkill && sessionId && (
        <ExtractSkillDialog
          sessionId={sessionId}
          onClose={() => setShowExtractSkill(false)}
        />
      )}
      {showGenerateApp && sessionId && (
        <GenerateAppDialog
          sessionId={sessionId}
          onClose={() => setShowGenerateApp(false)}
        />
      )}
      {showShareDialog && sessionId && (
        <PublicShareDialog
          sessionId={sessionId}
          onClose={() => setShowShareDialog(false)}
        />
      )}
      {showReplayDialog && sessionId && (
        <ReplaySessionDialog
          sessionId={sessionId}
          onClose={() => setShowReplayDialog(false)}
        />
      )}
    </>
  )
}
