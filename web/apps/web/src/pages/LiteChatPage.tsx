import { apiFetch, buildMessageContent, registerCreatedSession } from "@/agent"
import { GENERAL_CHAT_SOLUTION_ID } from "@/components/session/session-list-utils"
import { HomeContent } from "../components/home/HomeContent"
import type { HomeAttachment } from "../components/home/HomeInput"
import { SiteNoticeBanner } from "../components/home/SiteNoticeBanner"
import { useAuthStore } from "@/agent/stores/auth-store"
import { useCallback } from "react"
import { useLocation } from "wouter"

interface LiteSessionResponse {
  session_id: string
  run_id: string
  status: "queued" | "created"
}

/**
 * Lite chat: the home page's composer, backed by a runtime with files and no
 * sandbox.
 *
 * It reuses HomeContent rather than redrawing the composer, so the two entry
 * points look and behave the same and a composer change lands in one place. What
 * differs is only where the message goes: `/api/lite/sessions`, which writes the
 * session and queues the run in Go. The regular session API would create a
 * sandbox-shaped session and prepare a container this runtime does not have.
 *
 * Attachments are uploaded to the session's own workspace right after it is
 * created, then folded into the message the same way the home page does it, so
 * the model receives file paths rather than an opaque attachment id. Planning
 * mode and app-dev mode remain unsupported: they change what the run is meant to
 * produce, not just what it is told, and the lite runtime has no path for them.
 */
export function LiteChatPage() {
  const [, navigate] = useLocation()
  const userId = useAuthStore((state) => state.user?.id ?? null)

  const create = useCallback(
    async (text: string, attachments: HomeAttachment[], model: string | null) => {
      const message = text.trim()
      if (!message || !userId) return { status: "discarded" as const }

      const hasAttachments = attachments.length > 0
      // An attachment has to be stored under the session id, so the session is
      // created first and the run is queued after the upload. `defer_run` keeps
      // the create request from queueing a run that cannot see the files yet.
      const response = await apiFetch<LiteSessionResponse>("/api/lite/sessions", {
        method: "POST",
        body: JSON.stringify({
          message,
          ...(model ? { model } : {}),
          ...(hasAttachments ? { defer_run: true } : {}),
        }),
      })

      if (hasAttachments) {
        const formData = new FormData()
        for (const attachment of attachments) {
          formData.append("files", attachment.file)
        }
        const result = await apiFetch<{ results: Array<{ index: number; path: string }> }>(
          `/api/lite/sessions/${encodeURIComponent(response.session_id)}/upload`,
          { method: "POST", body: formData },
        )
        const uploadedPaths = new Map<string, string>()
        for (const [index, entry] of result.results.entries()) {
          const attachment = attachments[index]
          if (attachment && entry.path) uploadedPaths.set(attachment.id, entry.path)
        }
        if (uploadedPaths.size !== attachments.length) return { status: "discarded" as const }

        // Same content shape the home page builds, so the model receives file
        // paths rather than an attachment id it has no way to resolve.
        const content = buildMessageContent(
          message,
          attachments.map((attachment) => ({
            kind: "file" as const,
            name: attachment.name,
            mimeType: attachment.mimeType,
            uploadedPath: uploadedPaths.get(attachment.id),
          })),
        )
        await apiFetch(`/api/lite/sessions/${response.session_id}/messages`, {
          method: "POST",
          body: JSON.stringify({
            message: content,
            ...(model ? { model } : {}),
          }),
        })
      }

      const now = new Date().toISOString()
      registerCreatedSession({
        id: response.session_id,
        intent: message.slice(0, 80),
        status: "created",
        created_at: now,
        updated_at: now,
        is_persistent: true,
        solution_id: GENERAL_CHAT_SOLUTION_ID,
        // The list uses this to explain why the conversation has no workspace or
        // terminal, so it is set at creation rather than read back later.
        runtime_kind: "lite",
      })
      navigate(`/chat/${response.session_id}`)
      return { status: "sent" as const, sessionId: response.session_id }
    },
    [navigate, userId],
  )

  return (
    // `/lite-chat` is a shell route, so it renders without UnifiedShell and
    // inherits no height. HomePage can rely on `h-full` because UnifiedShell's
    // `h-screen` root is its ancestor; here the root has to supply that height
    // itself, otherwise `min-h-full` inside collapses to content height and the
    // composer sits at the top instead of the middle.
    <main className="relative flex h-screen min-w-0 flex-1 items-start justify-center overflow-y-auto bg-background px-6 py-8">
      <div className="flex min-h-full w-full flex-col items-center justify-center gap-4">
        <SiteNoticeBanner className="w-full max-w-[810px]" />
        <HomeContent
          brandBadge="轻量对话"
          onSendMessage={(text, attachments, isPlanningMode, isAppDevMode, model) => {
            // Planning and app-dev modes reshape the run itself, which the lite
            // runtime does not implement. Reporting them is better than accepting
            // the choice and quietly running something else.
            if (isPlanningMode || isAppDevMode) {
              return Promise.reject(new Error("轻量对话暂不支持规划模式"))
            }
            return create(text, attachments, model)
          }}
        />
      </div>
    </main>
  )
}
