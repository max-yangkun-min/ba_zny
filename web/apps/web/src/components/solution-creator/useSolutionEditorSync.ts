import { getSocket, useChatStore, type ChatMessage } from "@blade-hq/agent-kit/react"
import { useCallback, useEffect, useRef } from "react"
import {
  useSolutionCreatorStore,
} from "../../stores/solution-creator-store"
import { isSolutionRelatedPath, SOLUTION_BRIDGE_EVENT } from "./solution-workspace"

const WRITE_TOOLS = new Set(["Write", "Edit", "write", "edit"])
const EMPTY_MESSAGES: ChatMessage[] = []

function parseToolPath(argumentsJson: string | null | undefined): string | null {
  if (!argumentsJson) return null
  try {
    const args = JSON.parse(argumentsJson) as { file_path?: unknown; path?: unknown }
    const path = args.file_path ?? args.path
    return typeof path === "string" ? path : null
  } catch {
    return null
  }
}

export function useSolutionEditorSync(sessionId: string) {
  const isStreaming = useChatStore((s) => s.isStreaming[sessionId] ?? false)
  const messages = useChatStore((s) => s.messages[sessionId] ?? EMPTY_MESSAGES)
  const lastSyncedToolRef = useRef<string | null>(null)

  // 防抖：防止短时间内重复同步
  const debouncedSync = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scheduleSync = useCallback((silent = true) => {
    if (debouncedSync.current) clearTimeout(debouncedSync.current)
    debouncedSync.current = setTimeout(() => {
      void useSolutionCreatorStore.getState().syncFromWorkspace(sessionId, { silent }).catch(() => {})
    }, 500)
  }, [sessionId])

  useEffect(() => {
    const onBridge = (event: Event) => {
      const detail = (event as CustomEvent<{
        sessionId: string
        action: string
        payload?: Record<string, unknown>
      }>).detail
      if (!detail || detail.sessionId !== sessionId) return
      useSolutionCreatorStore.getState().handleBridgeAction(sessionId, detail.action, detail.payload)
    }

    window.addEventListener(SOLUTION_BRIDGE_EVENT, onBridge as EventListener)
    return () => window.removeEventListener(SOLUTION_BRIDGE_EVENT, onBridge as EventListener)
  }, [sessionId])

  // 监听 DOM 事件 blade:workspace-files-changed（来自 turn:patch.workspace_changed）
  useEffect(() => {
    const onWorkspaceFilesChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId: string; filePath?: string }>).detail
      if (!detail || detail.sessionId !== sessionId) return
      if (!detail.filePath || isSolutionRelatedPath(detail.filePath)) {
        scheduleSync(true)
      }
    }

    window.addEventListener("blade:workspace-files-changed", onWorkspaceFilesChanged as EventListener)
    return () => window.removeEventListener("blade:workspace-files-changed", onWorkspaceFilesChanged as EventListener)
  }, [sessionId, scheduleSync])

  useEffect(() => {
    const socket = getSocket()

    const onChatEnd = (data?: { session_id?: string; status?: string }) => {
      if (data?.session_id && data.session_id !== sessionId) return
      scheduleSync(true)
    }

    const onSocketWorkspaceFilesChanged = (data: { session_id?: string; file_path?: string | null }) => {
      if (data.session_id && data.session_id !== sessionId) return
      if (!data.file_path || isSolutionRelatedPath(data.file_path)) {
        scheduleSync(true)
      }
    }

    socket.on("chat:end", onChatEnd)
    socket.on("workspace:files_changed", onSocketWorkspaceFilesChanged)
    return () => {
      socket.off("chat:end", onChatEnd)
      socket.off("workspace:files_changed", onSocketWorkspaceFilesChanged)
      if (debouncedSync.current) clearTimeout(debouncedSync.current)
    }
  }, [sessionId, scheduleSync])

  // 检测 AI 的 Write/Edit 工具调用完成后触发同步
  useEffect(() => {
    if (isStreaming) return

    for (const message of [...messages].reverse()) {
      if (message.role !== "assistant") continue
      for (const toolCall of message.tool_calls ?? []) {
        if (toolCall.status !== "done") continue
        if (!WRITE_TOOLS.has(toolCall.name)) continue
        const path = parseToolPath(toolCall.arguments)
        if (!path) continue
        // 放宽路径检测：不再要求路径匹配 isSolutionRelatedPath，
        // 只要 agent 调用了 Write/Edit 工具就尝试同步
        const signature = `${toolCall.id}:${path}`
        if (lastSyncedToolRef.current === signature) continue
        lastSyncedToolRef.current = signature
        scheduleSync(true)
        return
      }
    }
  }, [isStreaming, messages, scheduleSync])
}

export function buildSolutionEditorAgentContext(): string {
  const state = useSolutionCreatorStore.getState()
  const stepLabel =
    {
      "basic-config": "基本信息",
      "skill-config": "技能配置",
      "role-definition": "角色定义",
      "prompt-design": "提示词设计",
      "health-check": "验证测试",
    }[state.currentStep] ?? state.currentStep

  const root = state.solutionRoot ? `${state.solutionRoot}/` : "example-solution/"

  return `[Solution 编辑器上下文]
- 当前步骤：${stepLabel}（${state.currentStep}）
- Solution 工作目录：${root}（初始为 example-solution 模板，确定 id 后重命名文件夹，不要另建目录）
- 标准文件：solution.yaml、roles/default/role.yaml、roles/default/AGENTS.md.j2、skills/
- 已填 ID：${state.basicInfo.id || "（未填）"}
- 已填名称：${state.basicInfo.name || "（未填）"}
- 已选共享技能：${state.skillConfig.imported_skills.join("、") || "（无）"}
- 私有技能：${state.skillConfig.local_skills.join("、") || "（无）"}

请按步骤协助用户：先理解需求，用 Write 工具写入/修改工作区文件。
前端会自动检测文件变化并同步到右侧向导表单，**不需要额外输出 bridge JSON**。
每完成一步，只需告知用户当前步骤已完成，询问是否进入下一步。`
}
