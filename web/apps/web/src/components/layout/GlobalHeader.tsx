import {
  resolveEffectiveTheme,
  sessionsApi,
  trackEvent,
  useAuthStore,
  useConnectionStore,
  useRuntimeFeaturesStore,
  useSessionStore,
  useUiStore,
  copyToClipboard,
} from "@blade-hq/agent-kit/react"
import { createVibeCodingSession } from "@blade-hq/agent-kit/api/vibe-coding"
import { Check, Copy, Lightbulb, Loader2, Pencil, Rocket, Star } from "lucide-react"
import { useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { Link } from "wouter"
import { HeaderActions } from "./HeaderActions"
import { VersionBadge } from "./VersionBadge"

function getConnectionMeta(
  status: "connecting" | "connected" | "disconnected",
  reconnectAttempt: number,
  hasEverConnected: boolean,
) {
  if (status === "connected") {
    return {
      dotClass: "bg-emerald-400",
      label: "已连接",
      pillClass:
        "border-emerald-500/25 bg-emerald-500/10 text-emerald-300",
    }
  }

  if (status === "connecting") {
    return {
      dotClass: "bg-amber-400 animate-pulse",
      label:
        reconnectAttempt > 0 ? `重连中 ${reconnectAttempt}` : "连接中",
      pillClass:
        "border-amber-500/25 bg-amber-500/10 text-amber-300",
    }
  }

  return {
    dotClass: "bg-rose-400",
    label: hasEverConnected ? "已断开" : "未连接",
    pillClass: "border-rose-500/25 bg-rose-500/10 text-rose-300",
  }
}

const CONTEXT_INLINE_THRESHOLD = 200

function sanitizeContextFolderName(raw: string): string {
  const normalized = raw.trim().toLowerCase()
  const safe = normalized.replace(/[^\w\-.\u4e00-\u9fa5]+/g, "_").replace(/^_+|_+$/g, "")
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
      // 1. 创建 skill_editor 会话
      const { session_id: newSessionId } = await sessionsApi.createSession(
        "技能提取",
        "skill_editor",
      )

      // 2. 获取当前对话并做长工具结果压缩（写入新会话 workspace/context）
      const turns = await sessionsApi.getSessionTurns(sessionId)
      const contextLabel = "对话提取技能"
      const conversationText = await buildConversationText(
        turns,
        newSessionId,
        contextLabel,
      )

      // 3. 将上下文和补充要求存入 localStorage，新窗口打开后由 Skill Editor 读取并注入
      const contextContent = `以下是原始对话记录，请基于此提取技能：\n\n${conversationText}`
      localStorage.setItem(
        `extract_skill:${newSessionId}`,
        JSON.stringify({
          context: { label: contextLabel, content: contextContent },
          draftAppend: extraRequirements.trim() || null,
        }),
      )

      // 4. 在新窗口打开 Skill Editor solution 页面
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
        className="w-full max-w-md rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-2xl"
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
            className="flex items-center gap-1.5 rounded-md bg-blue-500 px-3 py-1.5 text-sm text-white transition-colors hover:bg-blue-600 disabled:opacity-50"
          >
            <Star size={14} />
            {loading ? "提取中..." : "确认提取"}
          </button>
        </div>
      </div>
    </div>
  )
}

const APP_TEMPLATES: Array<{ id: string; label: string }> = [
  { id: "basic-app", label: "基本应用" },
  { id: "electron-app", label: "桌面应用" },
]

function GenerateAppDialog({
  sessionId,
  onClose,
}: {
  sessionId: string
  onClose: () => void
}) {
  const [extraRequirements, setExtraRequirements] = useState("")
  const [softwareType, setSoftwareType] = useState("basic-app")
  const [loading, setLoading] = useState(false)

  const handleConfirm = async () => {
    setLoading(true)
    try {
      const { session_id: newSessionId } = await createVibeCodingSession({
        name: "应用生成",
        coding_template: softwareType,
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
      window.open(`/chat/${encodeURIComponent(newSessionId)}`, "_blank")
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
        className="w-full max-w-md rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-2xl"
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
              htmlFor="generate-app-type"
              className="mb-1.5 block text-sm font-medium text-[hsl(var(--foreground))]"
            >
              软件类型
            </label>
            <select
              id="generate-app-type"
              value={softwareType}
              onChange={(e) => setSoftwareType(e.target.value)}
              className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none focus-visible:border-[hsl(var(--ring))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))]"
            >
              {APP_TEMPLATES.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
          </div>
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
            className="flex items-center gap-1.5 rounded-md bg-blue-500 px-3 py-1.5 text-sm text-white transition-colors hover:bg-blue-600 disabled:opacity-50"
          >
            <Rocket size={14} />
            {loading ? "创建中..." : "确认创建"}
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
        className="w-full max-w-md rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-2xl"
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
            className="inline-flex items-center gap-1.5 rounded-md border border-rose-500/30 px-3 py-1.5 text-sm text-rose-400 transition-colors hover:bg-rose-500/10 disabled:opacity-50"
          >
            {revoking ? <Loader2 size={14} className="animate-spin" /> : null}
            撤销链接
          </button>
        </div>
      </div>
    </div>
  )
}

export function GlobalHeader() {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const session = useSessionStore((state) =>
    state.sessions.find((item) => item.id === activeSessionId),
  )
  const patchSession = useSessionStore((state) => state.patchSession)
  const mode = useSessionStore((state) =>
    activeSessionId ? (state.modes[activeSessionId] ?? "executing") : "executing",
  )
  const queryClient = useQueryClient()
  const user = useAuthStore((state) => state.user)
  const logout = useAuthStore((state) => state.logout)
  const publicSharingEnabled = useRuntimeFeaturesStore(
    (state) => state.publicSharingEnabled,
  )
  const theme = useUiStore((state) => state.theme)
  const effectiveTheme = resolveEffectiveTheme(theme)
  const [handledReconnectAt, setHandledReconnectAt] = useState<number | null>(
    () => useConnectionStore.getState().lastConnectedAt,
  )
  const connectionStatus = useConnectionStore((state) => state.status)
  const reconnectAttempt = useConnectionStore((state) => state.reconnectAttempt)
  const hasEverConnected = useConnectionStore((state) => state.hasEverConnected)
  const lastConnectedAt = useConnectionStore((state) => state.lastConnectedAt)
  const lastDisconnectedAt = useConnectionStore((state) => state.lastDisconnectedAt)

  const [showExtractSkill, setShowExtractSkill] = useState(false)
  const [showGenerateApp, setShowGenerateApp] = useState(false)
  const [showShareDialog, setShowShareDialog] = useState(false)
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState("")
  const [titleSaving, setTitleSaving] = useState(false)
  const titleInputRef = useRef<HTMLInputElement | null>(null)
  const saveTitleGenRef = useRef(0)

  const title = session?.intent?.trim() || "Blade"
  const isOwner = session?.viewer_role !== "viewer"
  const bizRoleName = useMemo(() => {
    const bizRoleId = session?.biz_role_id?.trim()
    if (!bizRoleId) return null
    return (
      session?.solution?.roles?.find((role) => role.id === bizRoleId)?.name?.trim() ||
      bizRoleId
    )
  }, [session?.biz_role_id, session?.solution?.roles])
  const connectionMeta = getConnectionMeta(
    connectionStatus,
    reconnectAttempt,
    hasEverConnected,
  )

  useEffect(() => {
    if (
      connectionStatus !== "connected" ||
      lastConnectedAt == null ||
      lastDisconnectedAt == null ||
      lastConnectedAt <= lastDisconnectedAt ||
      lastConnectedAt === handledReconnectAt
    ) {
      return
    }

    toast.success("连接已恢复")
    setHandledReconnectAt(lastConnectedAt)
  }, [
    lastConnectedAt,
    lastDisconnectedAt,
    connectionStatus,
    handledReconnectAt,
  ])

  const handleDownloadSession = useCallback(async () => {
    if (!activeSessionId) return
    try {
      await sessionsApi.exportSession(activeSessionId)
    } catch (err) {
      toast.error(`导出失败: ${(err as Error).message}`)
    }
  }, [activeSessionId])

  const beginEditTitle = useCallback(() => {
    if (!session || !isOwner) return
    setTitleDraft(session.intent?.trim() ?? "")
    setEditingTitle(true)
  }, [isOwner, session])

  const cancelEditTitle = useCallback(() => {
    setEditingTitle(false)
    setTitleDraft("")
  }, [])

  const saveTitle = useCallback(async () => {
    if (!session || titleSaving) return
    const savedSessionId = session.id
    const gen = ++saveTitleGenRef.current
    const next = titleDraft.trim()
    if (next === (session.intent ?? "").trim()) {
      cancelEditTitle()
      return
    }

    setTitleSaving(true)
    try {
      const updated = await sessionsApi.updateSession(savedSessionId, { intent: next })
      patchSession(savedSessionId, {
        intent: updated.intent,
        updated_at: updated.updated_at,
      })
      await queryClient.invalidateQueries({ queryKey: ["sessions"] })
      if (saveTitleGenRef.current === gen) {
        cancelEditTitle()
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "请稍后再试"
      toast.error(`标题保存失败：${message}`)
    } finally {
      if (saveTitleGenRef.current === gen) {
        setTitleSaving(false)
      }
    }
  }, [cancelEditTitle, patchSession, queryClient, session, titleDraft, titleSaving])

  useEffect(() => {
    if (!editingTitle) return
    titleInputRef.current?.focus()
    titleInputRef.current?.select()
  }, [editingTitle])

  useEffect(() => {
    setEditingTitle(false)
    setTitleDraft("")
    setTitleSaving(false)
  }, [activeSessionId])

  useEffect(() => {
    const handleSessionAction = (event: Event) => {
      const detail = (event as CustomEvent<{ commandId?: string; sessionId?: string }>).detail
      if (!detail?.commandId || detail.sessionId !== activeSessionId || !isOwner) {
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
      }
    }

    window.addEventListener("blade:session-action", handleSessionAction)
    return () => window.removeEventListener("blade:session-action", handleSessionAction)
  }, [activeSessionId, handleDownloadSession, isOwner, publicSharingEnabled])

  return (
    <>
      <header className="flex h-14 items-center justify-between border-b border-[hsl(var(--border))] bg-header-bg px-5">
        <div className="flex items-center gap-2.5">
          <Link
            href="/chat"
            className="flex items-center gap-1.5 transition-opacity hover:opacity-80"
          >
            <img src={effectiveTheme === "dark" ? "/images/logo-dark.png" : "/images/logo.png"} alt="Blade AI" className="h-7" />
          </Link>
          <VersionBadge />
        </div>

        <div className="flex min-w-0 items-center gap-2 px-4">
          {activeSessionId && mode === "planning" && (
            <span className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-amber-500/35 bg-amber-500/12 px-3 font-mono text-[11px] text-amber-300">
              <Lightbulb size={12} />
              规划模式
            </span>
          )}
          {activeSessionId && session?.is_persistent ? (
            <span className="inline-flex h-8 shrink-0 items-center rounded-full border border-[hsl(var(--primary))/0.35] bg-[hsl(var(--primary))/0.12] px-3 font-mono text-[11px] text-[hsl(var(--primary))]">
              我的电脑
            </span>
          ) : null}
          {editingTitle ? (
            <input
              ref={titleInputRef}
              type="text"
              value={titleDraft}
              disabled={titleSaving}
              onChange={(event) => setTitleDraft(event.target.value)}
              onBlur={() => void saveTitle()}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault()
                  void saveTitle()
                }
                if (event.key === "Escape") {
                  event.preventDefault()
                  cancelEditTitle()
                }
              }}
              className="h-8 min-w-0 max-w-[min(44vw,520px)] rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2.5 font-mono text-[13px] text-[hsl(var(--foreground))] outline-none transition-colors focus:border-[hsl(var(--ring))] disabled:opacity-60"
              aria-label="编辑对话标题"
            />
          ) : (
            <div className="group/title flex min-w-0 items-center gap-1.5">
              <div className="truncate font-mono text-[13px] text-[hsl(var(--muted-foreground))]">
                {title}
              </div>
              {activeSessionId && isOwner ? (
                <button
                  type="button"
                  onClick={beginEditTitle}
                  className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] opacity-0 transition-[opacity,background-color,color] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none group-hover/title:opacity-100"
                  aria-label="编辑对话标题"
                  title="编辑标题"
                >
                  <Pencil size={13} aria-hidden="true" />
                </button>
              ) : null}
            </div>
          )}
        </div>

        <div className="flex items-center gap-3 text-[13px] text-[hsl(var(--foreground))]">
          <div
            className={`inline-flex h-8 items-center gap-1.5 rounded-full border px-2.5 font-mono text-[11px] ${connectionMeta.pillClass}`}
            title={connectionMeta.label}
          >
            <span className={`inline-block h-2 w-2 rounded-full ${connectionMeta.dotClass}`} />
            <span className="hidden sm:inline">{connectionMeta.label}</span>
          </div>
          <HeaderActions
            avatarUrl={user?.avatar_url}
            displayName={user?.display_name || user?.username}
            bizRoleName={bizRoleName}
            sessionId={activeSessionId}
            sessionMemoryEnabled={session?.memory_enabled}
            onLogout={logout}
          />
        </div>
      </header>
      {showExtractSkill && activeSessionId && (
        <ExtractSkillDialog
          sessionId={activeSessionId}
          onClose={() => setShowExtractSkill(false)}
        />
      )}
      {showGenerateApp && activeSessionId && (
        <GenerateAppDialog
          sessionId={activeSessionId}
          onClose={() => setShowGenerateApp(false)}
        />
      )}
      {showShareDialog && activeSessionId && (
        <PublicShareDialog
          sessionId={activeSessionId}
          onClose={() => setShowShareDialog(false)}
        />
      )}
    </>
  )
}
