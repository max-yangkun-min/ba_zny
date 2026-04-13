import { buildMessageContent, getSocket, uploadFiles, useSessionStore } from "@agent/core"
import { useEffect } from "react"
import { useLocation } from "wouter"
import { HomeContent } from "../components/home/HomeContent"
import type { HomeAttachment } from "../components/home/HomeInput"
import { HomeSidebar } from "../components/home/HomeSidebar"

export function HomePage() {
  const clearActiveSession = useSessionStore((state) => state.clearActiveSession)
  const createSession = useSessionStore((state) => state.createSession)
  const updateSessionIntent = useSessionStore((state) => state.updateSessionIntent)
  const setMode = useSessionStore((state) => state.setMode)
  const [, navigate] = useLocation()

  useEffect(() => {
    clearActiveSession()
  }, [clearActiveSession])

  const handleSend = async (
    text: string,
    attachments: HomeAttachment[],
    isPlanningMode: boolean,
  ) => {
    const rawIntent = text.trim() || "新会话"
    const intent = Array.from(rawIntent).slice(0, 20).join("")
    const mode = isPlanningMode ? "planning" : "executing"

    try {
      const sessionId = await createSession(intent)
      const fileAttachments = attachments.filter(
        (attachment): attachment is Extract<HomeAttachment, { kind: "file" }> =>
          attachment.kind === "file",
      )
      let uploadedFilePaths = new Map<string, string>()

      if (fileAttachments.length > 0) {
        try {
          const result = await uploadFiles(
            sessionId,
            ".",
            fileAttachments.map((attachment) => attachment.file),
          )
          const failedCounts = new Map<string, number>()
          for (const failedName of result.failed) {
            failedCounts.set(failedName, (failedCounts.get(failedName) ?? 0) + 1)
          }
          const uploadedQueue = [...result.uploaded]
          uploadedFilePaths = new Map(
            fileAttachments.flatMap((attachment) => {
              const failedCount = failedCounts.get(attachment.name) ?? 0
              if (failedCount > 0) {
                failedCounts.set(attachment.name, failedCount - 1)
                return []
              }
              const uploadedPath = uploadedQueue.shift()
              return uploadedPath ? [[attachment.id, uploadedPath] as const] : []
            }),
          )
        } catch (error) {
          console.error("[home] failed to upload attachments", error)
        }
      }

      const message = buildMessageContent(
        text,
        attachments.map((attachment) =>
          attachment.kind === "image"
            ? attachment
            : {
                kind: "file" as const,
                name: attachment.name,
                uploadedPath: uploadedFilePaths.get(attachment.id),
              },
        ),
      )
      updateSessionIntent(sessionId, intent)
      setMode(sessionId, mode)
      getSocket().send(sessionId, message, mode)
      navigate(`/chat/${sessionId}`)
    } catch (error) {
      console.error("[home] failed to create session", error)
      throw error
    }
  }

  return (
    <div className="flex h-screen w-full overflow-hidden bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <HomeSidebar />
      <main className="flex min-w-0 flex-1 items-center justify-center bg-[hsl(var(--background))] px-6 py-10">
        <HomeContent onSendMessage={handleSend} />
      </main>
    </div>
  )
}
