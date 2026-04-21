import {
  getSocket,
  type ParallelMode,
  sessionsApi,
  useSessionStore,
} from "@agent/core"
import { GitBranch } from "lucide-react"
import { useState } from "react"
import { useChatDraftStore } from "../chat-draft-store"
import { useSessionSkillMeta } from "../hooks/use-session-skill-meta"
import { ParallelLaunchDialog } from "./ParallelLaunchDialog"

/**
 * 左栏"对话窗"标题右侧的"多方案并行"按钮（R2）。
 *
 * 可见性：skill.parallel_modes 非空才渲染，为空时整段 null，不影响布局。
 *
 * 启动逻辑：
 * 1. 读 useSessionSkillMeta 拿 skill.parallel_modes
 * 2. 打开 Dialog，initialText 从 useChatDraftStore 读当前会话草稿
 * 3. 勾选 N 个维度 + 确认 → 循环 sessionsApi.createSession(intent, template_id)
 *    每个新 session 继承当前 session 的 template_id
 * 4. 对每个新 session 立即 getSocket().send(prompt_hint + baseText, "executing")
 * 5. 某个 session 创建失败 → toast + 继续后续；不回滚已成功的
 */
export function ParallelLaunchButton() {
  const { skill } = useSessionSkillMeta()
  const [open, setOpen] = useState(false)

  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const currentSession = useSessionStore((s) =>
    activeSessionId ? s.sessions.find((ss) => ss.id === activeSessionId) : undefined,
  )
  const templateId = currentSession?.template_id ?? undefined

  const draftKey = activeSessionId ?? "__draft__"
  const initialText = useChatDraftStore((s) => s.drafts[draftKey] ?? "")

  const modes = skill?.parallel_modes
  if (!modes || modes.length === 0) {
    return null
  }

  const skillName = skill.skill_id || "skill"

  const handleLaunch = async (picks: ParallelMode[], baseText: string) => {
    const trimmedBase = baseText.trim() || `使用 ${skillName} 规划一套方案`
    let firstCreatedSessionId: string | null = null

    for (const mode of picks) {
      const intent = `${mode.name}方案`
      try {
        const { session_id } = await sessionsApi.createSession(intent, templateId)
        const message = `${mode.prompt_hint}\n\n${trimmedBase}`
        getSocket().send(session_id, message, "executing")
        if (firstCreatedSessionId == null) firstCreatedSessionId = session_id
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        // 单次失败不回滚其他方案，保持已创建的 session
        alert(`启动 ${mode.name} 方案失败: ${reason}`)
      }
    }

    setOpen(false)
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title="多方案并行"
        className="flex h-6 items-center gap-1 rounded-md border border-[hsl(var(--border))] px-1.5 text-[10px] text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring)/0.5)] hover:text-[hsl(var(--foreground))]"
      >
        <GitBranch size={11} />
        <span>多方案并行</span>
      </button>
      {open && (
        <ParallelLaunchDialog
          modes={modes}
          initialText={initialText}
          onLaunch={handleLaunch}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}
