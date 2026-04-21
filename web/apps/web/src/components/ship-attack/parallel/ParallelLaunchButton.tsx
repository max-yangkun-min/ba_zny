import {
  getSocket,
  type PrimarySkillParallelMode,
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
 * 可见性：主 skill 快照的 parallel_modes 非空才渲染。
 *
 * 启动逻辑（v2）：
 * 1. 读 useSessionSkillMeta 拿 snapshot.parallel_modes + skill_id
 * 2. 打开 Dialog，initialText 从 useChatDraftStore 读当前会话草稿
 * 3. 勾选 N 个维度 + 确认 → 循环 sessionsApi.createSession(intent, template_id, primary_skill_id)
 *    每个新 session 继承当前主 skill 和 template_id，保证 ship-attack 页面的骨架一致
 * 4. 对每个新 session 立即 getSocket().send(prompt_hint + baseText, "executing")
 * 5. 某个 session 创建失败 → toast + 继续后续；不回滚已成功的
 */
export function ParallelLaunchButton() {
  const { snapshot } = useSessionSkillMeta()
  const [open, setOpen] = useState(false)

  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const currentSession = useSessionStore((s) =>
    activeSessionId ? s.sessions.find((ss) => ss.id === activeSessionId) : undefined,
  )
  const templateId = currentSession?.template_id ?? undefined

  const draftKey = activeSessionId ?? "__draft__"
  const initialText = useChatDraftStore((s) => s.drafts[draftKey] ?? "")

  const modes = snapshot?.parallel_modes
  if (!modes || modes.length === 0) {
    return null
  }

  const skillName = snapshot.skill_id || "skill"
  const primarySkillId = snapshot.skill_id

  const handleLaunch = async (picks: PrimarySkillParallelMode[], baseText: string) => {
    const trimmedBase = baseText.trim() || `使用 ${skillName} 规划一套方案`
    const sessionStore = useSessionStore.getState()

    for (const mode of picks) {
      const intent = `${mode.name}方案`
      try {
        // 直接走 raw API，避免 useSessionStore.createSession 自动 setActiveSession
        // （会把最后一个并行 session 变成 active，打断用户当前会话的上下文）。
        // v2：带上 primary_skill_id，保证并行 session 的 ship-attack 页面骨架一致
        const { session_id } = await sessionsApi.createSession(
          intent,
          templateId,
          primarySkillId,
        )
        const now = new Date().toISOString()
        // 手动注册到 SessionStore，让成果表 ResultList 立刻看到新 session
        sessionStore.registerCreatedSession({
          id: session_id,
          intent,
          status: "created",
          created_at: now,
          updated_at: now,
          template_id: templateId ?? null,
          primary_skill_id: primarySkillId,
        })
        const message = `${mode.prompt_hint}\n\n${trimmedBase}`
        getSocket().send(session_id, message, "executing")
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        // 单次失败不回滚其他方案，保持已创建的 session
        alert(`启动 ${mode.name} 方案失败: ${reason}`)
      }
    }

    // 并行创建完成后异步拉服务器最新列表，让可能的服务端字段（plan_summary 等）就位
    sessionStore.fetchSessions().catch(() => {})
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
