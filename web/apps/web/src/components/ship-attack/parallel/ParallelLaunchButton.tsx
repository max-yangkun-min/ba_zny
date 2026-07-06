import {
  getSocket,
  type PrimarySkillParallelMode,
  sessionsApi,
  skillsApi,
  useSessionStore,
} from "@blade-hq/agent-kit/react"
import { useQuery } from "@tanstack/react-query"
import { GitBranch, Sparkles } from "lucide-react"
import { useMemo, useState } from "react"
import { toast } from "sonner"
import { useSearch } from "wouter"
import { useChatDraftStore } from "../chat-draft-store"
import { useSessionSkillMeta } from "../hooks/use-session-skill-meta"
import { ParallelLaunchDialog } from "./ParallelLaunchDialog"

/**
 * 成果表标题右侧的"方案拟制 / 并行拟制"按钮组（R2）。
 *
 * variant:
 * - "single"   → 方案拟制（单选 1 个维度，新建 1 个 session）
 * - "parallel" → 并行拟制（多选 N 个维度，新建 N 个 session）
 *
 * 可见性（v2 修复）：
 * - 已绑定 session → 从 useSessionSkillMeta 的 snapshot 读 parallel_modes
 * - 还没有 session，但 URL 带 `?skill=xxx`（用户刚从 SkillPicker 进来） → 直接
 *   拉 /api/skills/{id} 拿 parallel_modes；按钮在"等待输入"页面也可见
 * - 两者都没有 → return null
 */
interface Props {
  variant?: "single" | "parallel"
}

export function ParallelLaunchButton({ variant = "parallel" }: Props = {}) {
  const { snapshot } = useSessionSkillMeta()
  const [open, setOpen] = useState(false)

  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const currentSession = useSessionStore((s) =>
    activeSessionId ? s.sessions.find((ss) => ss.id === activeSessionId) : undefined,
  )
  const templateId = currentSession?.template_id ?? undefined

  const draftKey = activeSessionId ?? "__draft__"
  const initialText = useChatDraftStore((s) => s.drafts[draftKey] ?? "")

  // 无 snapshot 时退回读 URL ?skill=xxx + 直接拉 skill detail。
  // 注意：listSkills 的 summary 不含 parallel_modes，只有 getSkill 的 detail 才有
  const searchString = useSearch()
  const urlSkillId = useMemo(
    () => new URLSearchParams(searchString).get("skill") ?? null,
    [searchString],
  )
  const needsFallback = !snapshot && urlSkillId !== null
  const fallbackQuery = useQuery({
    queryKey: ["skill-detail", urlSkillId],
    queryFn: ({ signal }) => skillsApi.getSkill(urlSkillId!, { signal }),
    enabled: needsFallback,
  })

  const skillId = snapshot?.skill_id ?? fallbackQuery.data?.skill_id ?? null
  const modes = snapshot?.parallel_modes ?? fallbackQuery.data?.parallel_modes
  if (!skillId || !modes || modes.length === 0) {
    return null
  }

  const skillName = skillId
  const primarySkillId = skillId

  const handleLaunch = async (picks: PrimarySkillParallelMode[], baseText: string) => {
    const trimmedBase = baseText.trim() || `使用 ${skillName} 规划一套方案`
    const sessionStore = useSessionStore.getState()

    // Dialog 立刻关闭：让用户感觉响应快，创建过程在后台串行/并发执行。
    // 成果表会在每条 session 创建成功后被 registerCreatedSession 实时追加。
    setOpen(false)

    // 后端 create_session 会做 workspace 初始化（复制 skill、索引等），单条
    // 可能数十秒。改串行 await 为 Promise.all：N 条 session 并发创建，总耗时
    // 贴近单条耗时，避免 UI 在等最后一条返回时整体卡分钟级。
    await Promise.all(
      picks.map(async (mode) => {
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
          const socket = getSocket()
          // 并行创建的 session 不会成为 active 订阅（用户当前视图不变），
          // 必须 attachSession 把 sid 也加进新 session 的 room，否则后端
          // 广播的 chat:start/chat:end/task:updated 在这个 client 收不到，
          // 成果表里这几条卡片会卡在"进行中"。
          socket.attachSession(session_id)
          const message = `${mode.prompt_hint}\n\n${trimmedBase}`
          socket.send(session_id, message, "executing")
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          // 单次失败不影响其他方案；非阻塞 toast 提示。
          toast.error(`启动 ${mode.name} 方案失败`, { description: reason })
        }
      }),
    )

    // 并行创建完成后异步拉服务器最新列表，让可能的服务端字段（plan_summary 等）就位
    sessionStore.fetchAllSessions().catch(() => {})
  }

  const isSingle = variant === "single"
  const label = isSingle ? "方案拟制" : "并行拟制"
  const Icon = isSingle ? Sparkles : GitBranch

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title={label}
        className="flex h-6 items-center gap-1 rounded-md border border-[hsl(var(--border))] px-1.5 text-[10px] text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring)/0.5)] hover:text-[hsl(var(--foreground))]"
      >
        <Icon size={11} />
        <span>{label}</span>
      </button>
      {open && (
        <ParallelLaunchDialog
          modes={modes}
          initialText={initialText}
          onLaunch={handleLaunch}
          onClose={() => setOpen(false)}
          singleSelect={isSingle}
        />
      )}
    </>
  )
}
