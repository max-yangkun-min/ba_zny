import { apiFetch, getSocket, useUiStore } from "@/agent"
import { revealWorkspaceArtifact } from "@/agent/lib/artifact-reveal"
import { useCallback, useEffect, useRef } from "react"
import { buildProjectFileArtifact } from "../project-file-artifact"

type AgentBoardFileOpEvent = {
  project_id: number
  session_id: string
  tool_call_id?: string | null
  action: string
  file_path: string
  description?: string | null
  content_preview?: string | null
  final_content?: string | null
  content_delta?: boolean | null
  is_final?: boolean | null
  created_at: string
}

type AgentBoardProjectFileResponse = {
  path: string
  name: string
  content: string
}

async function fetchAgentBoardProjectFileContent(projectId: number, filePath: string) {
  const data = await apiFetch<AgentBoardProjectFileResponse>(
    `/api/agent-board/projects/${projectId}/files/${encodeURIComponent(filePath)}`,
  )
  return data.content
}

/**
 * 订阅会话关联看板的实时事件：任务变化标记看板页签未读，文件操作在文件区展示。
 * 从 RightPanel 原样搬出。
 */
export function useAgentBoardFileReveal(
  projectId: number | undefined,
  appDevBoardTabId: string | null,
) {
  const projectFileContentsRef = useRef<Map<string, string>>(new Map())
  const projectFileLastOpRef = useRef<Map<string, string>>(new Map())

  const revealAgentBoardFileOp = useCallback(async (event: AgentBoardFileOpEvent) => {
    const projectId = Number(event.project_id)
    const filePath = event.file_path?.trim()
    if (!projectId || !filePath) return

    const artifactKey = filePath
    const opKey = [
      event.session_id,
      event.tool_call_id ?? "",
      event.action,
    ].join(":")
    const isSameOp = projectFileLastOpRef.current.get(artifactKey) === opKey
    const previousContent = projectFileContentsRef.current.get(artifactKey) ?? ""
    let nextContent: string | null = null

    if (typeof event.final_content === "string") {
      nextContent = event.final_content
    } else if (typeof event.content_preview === "string" && event.content_preview) {
      const baseContent = event.content_delta && isSameOp ? previousContent : ""
      nextContent = baseContent + event.content_preview
    } else if (event.is_final) {
      try {
        nextContent = await fetchAgentBoardProjectFileContent(projectId, filePath)
      } catch {
        nextContent = previousContent || null
      }
    }

    if (nextContent == null) return
    projectFileContentsRef.current.set(artifactKey, nextContent)
    projectFileLastOpRef.current.set(artifactKey, opKey)

    const previewType =
      event.is_final !== false || event.action === "Write"
        ? undefined
        : "file"
    const target = buildProjectFileArtifact(filePath, nextContent, Date.now(), previewType)
    // 同一次编辑的后续片段只刷新内容，不重新切换用户选中的文件。
    revealWorkspaceArtifact(target, artifactKey, {
      silentUpdate: Boolean(event.content_delta),
    })
  }, [])

  useEffect(() => {
    if (!projectId) return
    const socket = getSocket()
    socket.subscribeAgentBoardProject(projectId)
    const offTaskChanged = socket.onAgentBoardTaskChanged((event) => {
      if (event.project_id !== projectId) return
      const uiStore = useUiStore.getState()
      const boardTabId = appDevBoardTabId ?? "vibe-board"
      uiStore.markRightPanelTabUnread(boardTabId)
    })
    const offFileOp = socket.onAgentBoardFileOp((event) => {
      if (event.project_id !== projectId) return
      void revealAgentBoardFileOp(event)
    })
    return () => {
      offTaskChanged()
      offFileOp()
      socket.unsubscribeAgentBoardProject(projectId)
    }
  }, [projectId, appDevBoardTabId, revealAgentBoardFileOp])
}
