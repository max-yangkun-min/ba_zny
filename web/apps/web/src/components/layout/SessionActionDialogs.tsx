import {
  REPLAY_SPEED_OPTIONS,
  sessionsApi,
  startReplaySessionOnce,
  trackEvent,
  copyToClipboard,
} from "@/agent"
import type { ReplaySpeed } from "@blade-hq/agent-client"
import { DEFAULT_REPLAY_SPEED } from "@blade-hq/agent-client"
import { Check, Copy, Link2, Loader2, Play, Rocket, Star } from "lucide-react"
import { useCallback, useEffect, useState } from "react"
import { toast } from "sonner"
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
      // TODO: 当前压缩规则仍偏粗糙（仅基于长度/工具名），后续可改为结构化解析与按 token 预算动态裁剪。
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
      toast.error("提取技能失败")
    } finally {
      setLoading(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onClick={onClose}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose()
      }}
    >
      <div
        className="w-full max-w-md rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-[var(--swf-shadow-overlay)]"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        <div className="border-b border-[hsl(var(--border))] px-5 py-4">
          <h3 className="text-base font-semibold text-[hsl(var(--foreground))]">
            基于当前对话提取技能
          </h3>
          <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
            将当前对话内容作为参考，创建一个新的技能
          </p>
        </div>

        <div className="px-5 py-4">
          <label
            htmlFor="extract-skill-extra"
            className="block text-sm font-medium text-[hsl(var(--foreground))] mb-1.5"
          >
            补充要求（可选）
          </label>
          <textarea
            id="extract-skill-extra"
            value={extraRequirements}
            onChange={(e) => setExtraRequirements(e.target.value)}
            placeholder="例如：只提取数据分析相关的步骤..."
            rows={3}
            className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] outline-none focus-visible:border-[hsl(var(--ring))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] resize-none"
          />
        </div>

        <div className="flex justify-end gap-2 border-t border-[hsl(var(--border))] px-5 py-4">
          <button
            type="button"
            onClick={onClose}
            disabled={loading}
            className="rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-sm text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={loading}
            className="flex items-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-3 py-1.5 text-sm text-[hsl(var(--primary-foreground))] transition-colors hover:opacity-90 disabled:opacity-50"
          >
            <Star size={14} />
            {loading ? "提取中..." : "确认提取"}
          </button>
        </div>
      </div>
    </div>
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
      toast.error("生成应用失败")
    } finally {
      setLoading(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onClick={onClose}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose()
      }}
    >
      <div
        className="w-full max-w-md rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-[var(--swf-shadow-overlay)]"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        <div className="border-b border-[hsl(var(--border))] px-5 py-4">
          <h3 className="text-base font-semibold text-[hsl(var(--foreground))]">
            基于当前对话生成应用
          </h3>
          <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
            将当前对话内容作为参考，创建新的应用开发会话
          </p>
        </div>

        <div className="space-y-3 px-5 py-4">
          <div>
            <label
              htmlFor="generate-app-extra"
              className="mb-1.5 block text-sm font-medium text-[hsl(var(--foreground))]"
            >
              补充说明（可选）
            </label>
            <textarea
              id="generate-app-extra"
              value={extraRequirements}
              onChange={(e) => setExtraRequirements(e.target.value)}
              placeholder="例如：优先移动端，支持登录和数据看板..."
              rows={3}
              className="w-full resize-none rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] outline-none focus-visible:border-[hsl(var(--ring))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))]"
            />
          </div>
        </div>

        <div className="flex justify-end gap-2 border-t border-[hsl(var(--border))] px-5 py-4">
          <button
            type="button"
            onClick={onClose}
            disabled={loading}
            className="rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-sm text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={loading}
            className="flex items-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-3 py-1.5 text-sm text-[hsl(var(--primary-foreground))] transition-colors hover:opacity-90 disabled:opacity-50"
          >
            <Rocket size={14} />
            {loading ? "创建中..." : "确认创建"}
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * 回放这个对话。
 *
 * 回放是小众功能，入口收在输入框的加号菜单里；点开才在这里选倍速。
 * 它会派生一个新会话，源会话原样不动。
 */
function ReplaySessionDialog({
  sessionId,
  onClose,
}: {
  sessionId: string
  onClose: () => void
}) {
  const [speed, setSpeed] = useState<ReplaySpeed>(DEFAULT_REPLAY_SPEED)
  const [starting, setStarting] = useState(false)
  const [linkCopied, setLinkCopied] = useState(false)
  const [preview, setPreview] = useState<{ supported: boolean; reason: string | null } | null>(
    null,
  )

  useEffect(() => {
    let alive = true
    sessionsApi
      .getReplayPreview(sessionId)
      .then((result) => {
        if (alive) setPreview({ supported: result.supported, reason: result.reason ?? null })
      })
      .catch(() => {
        // 查不到就放行，让真正创建那步把关
        if (alive) setPreview({ supported: true, reason: null })
      })
    return () => {
      alive = false
    }
  }, [sessionId])

  const blocked = preview?.supported === false

  const handleStart = async () => {
    setStarting(true)
    try {
      const replaySessionId = await startReplaySessionOnce(sessionId, speed)
      if (!replaySessionId) return
      onClose()
      // 带方案的会话进 /chat 会被 ChatRouteBridge 自动转到 /sol/.../sess/...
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
    if (!(await copyToClipboard(url.toString()))) return
    setLinkCopied(true)
    window.setTimeout(() => setLinkCopied(false), 2000)
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onClick={onClose}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose()
      }}
    >
      <div
        className="w-full max-w-md rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-[var(--swf-shadow-overlay)]"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        <div className="border-b border-[hsl(var(--border))] px-5 py-4">
          <h3 className="text-base font-semibold text-[hsl(var(--foreground))]">回放这个对话</h3>
          <p className="mt-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
            新开一个对话，把这次的过程原样重现一遍——用的是当时已经生成好的内容，
            不会重新生成，所以每次结果都一样。适合演示和彩排。原对话不受影响。
          </p>
        </div>

        <div className="space-y-4 px-5 py-4">
          {blocked ? (
            <p className="rounded-md bg-[hsl(var(--swf-danger-soft))] px-3 py-2 text-xs leading-5 text-[hsl(var(--swf-danger))]">
              {preview?.reason || "这个对话不能回放"}
            </p>
          ) : (
            <>
              <div>
                <div className="mb-2 text-sm font-medium text-[hsl(var(--foreground))]">
                  播放速度
                </div>
                <div className="grid grid-cols-3 gap-1 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-0.5">
                  {REPLAY_SPEED_OPTIONS.map((option) => (
                    <button
                      key={option}
                      type="button"
                      onClick={() => setSpeed(option)}
                      aria-pressed={speed === option}
                      className={`h-7 rounded text-xs font-medium transition-colors ${
                        speed === option
                          ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                          : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                      }`}
                    >
                      {option}x
                    </button>
                  ))}
                </div>
                <p className="mt-2 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
                  进去之后照着原对话的问题问，就会逐句重现当时的回答；速度随时能改。
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleCopyLink()}
                className="flex items-center gap-1.5 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
              >
                {linkCopied ? <Check size={13} /> : <Link2 size={13} />}
                {linkCopied ? "已复制" : "复制链接，打开即按这个速度回放"}
              </button>
            </>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-[hsl(var(--border))] px-5 py-4">
          <button
            type="button"
            onClick={onClose}
            disabled={starting}
            className="rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-sm text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => void handleStart()}
            disabled={starting || blocked || preview === null}
            className="flex items-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-3 py-1.5 text-sm text-[hsl(var(--primary-foreground))] transition-colors hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {starting ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
            {starting ? "创建中..." : "开始回放"}
          </button>
        </div>
      </div>
    </div>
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
          trackEvent("session_shared", { session_id: sessionId })
        }
      })
      .catch((error) => {
        console.error("Failed to create share link:", error)
        toast.error("生成分享链接失败")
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
      toast.error("撤销分享链接失败")
    } finally {
      setRevoking(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onClick={onClose}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose()
      }}
    >
      <div
        className="w-full max-w-md rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-[var(--swf-shadow-overlay)]"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        <div className="border-b border-[hsl(var(--border))] px-5 py-4">
          <h3 className="text-base font-semibold text-[hsl(var(--foreground))]">
            生成分享链接
          </h3>
        </div>

        <div className="space-y-3 px-5 py-4">
          {loading ? (
            <div className="flex items-center gap-2 text-sm text-[hsl(var(--muted-foreground))]">
              <Loader2 size={14} className="animate-spin" />
              正在生成链接...
            </div>
          ) : shareUrl ? (
            <div className="flex items-center gap-2">
              <input
                readOnly
                value={shareUrl}
                className="min-w-0 flex-1 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none"
              />
              <button
                type="button"
                onClick={handleCopyShareLink}
                className="inline-flex h-9 w-9 items-center justify-center rounded-md border border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                title="复制链接"
              >
                {copied ? <Check size={14} /> : <Copy size={14} />}
              </button>
            </div>
          ) : (
            <p className="text-sm text-[hsl(var(--muted-foreground))]">
              分享链接生成失败
            </p>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-[hsl(var(--border))] px-5 py-4">
          <button
            type="button"
            onClick={onClose}
            disabled={revoking}
            className="rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-sm text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
          >
            关闭
          </button>
          <button
            type="button"
            onClick={() => void handleRevokeShare()}
            disabled={!share || revoking}
            className="inline-flex items-center gap-1.5 rounded-md border border-[hsl(var(--swf-danger)/0.3)] px-3 py-1.5 text-sm text-[hsl(var(--swf-danger))] transition-colors hover:bg-[hsl(var(--swf-danger-soft))] disabled:opacity-50"
          >
            {revoking ? <Loader2 size={14} className="animate-spin" /> : null}
            撤销链接
          </button>
        </div>
      </div>
    </div>
  )
}

export function SessionActionDialogs({
  sessionId,
  isOwner,
  publicSharingEnabled,
}: {
  sessionId: string | null | undefined
  isOwner: boolean
  publicSharingEnabled: boolean
}) {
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
