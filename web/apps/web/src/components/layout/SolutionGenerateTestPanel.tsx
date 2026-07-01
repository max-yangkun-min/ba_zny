import { apiFetch, useChatStore, useSessionStore } from "@blade-hq/agent-kit/react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { FlaskConical, Loader2, RefreshCw, AlertCircle, CheckCircle2, ChevronDown, ChevronRight, User, BookOpen, MessageSquare, FileText, Download, Tag } from "lucide-react"
import { useEffect, useState, useCallback } from "react"
import { useSolutionGenerateStore } from "../../stores/solution-generate-store"

type SkillMeta = {
  name?: string
  description?: string
  summary?: string
}

type SolutionRole = {
  id: string
  name?: string
  description?: string
  initial_message?: string
  local_skills?: string[]
  imported_skills?: string[]
  local_skill_info?: Record<string, SkillMeta>
  imported_skill_info?: Record<string, SkillMeta>
  has_prompt?: boolean
  prompt_summary?: string
  skill_count?: number
}

type SolutionInfo = {
  solution_id?: string
  solution_name?: string
  description?: string
  roles?: SolutionRole[]
  solution_test_session_id?: string
  solution_test_biz_role_id?: string
}

/**
 * Solution 测试面板。
 *
 * 交互核心：把"选/换角色"和"后端交互"解耦。
 * - 选/换角色：只更新本地 selectedRoleId，不调后端，UI 立即响应。
 * - 「进入测试环境」：首次创建 test session，携带当前 selectedRoleId。
 * - 「重新加载测试」：用当前 selectedRoleId 调后端 reset + 清空聊天；selectedRoleId 保持不变。
 * - 「返回编辑」：仅切 tab，不动后端。
 *
 * selectedRoleId 只在「切换 Solution」或「role 列表变化导致选中项失效」时才被重置。
 */
export function SkillTestPanel({
  editorSessionId,
}: {
  editorSessionId?: string
}) {
  const globalActiveSessionId = useSessionStore((state) => state.activeSessionId)
  const effectiveSessionId = editorSessionId ?? globalActiveSessionId
  const queryClient = useQueryClient()

  const solutionTestSessionId = useSolutionGenerateStore((s) => s.solutionTestSessionId)
  const setSolutionTestSessionId = useSolutionGenerateStore((s) => s.setSolutionTestSessionId)
  const incrementTestSessionResetVersion = useSolutionGenerateStore(
    (s) => s.incrementTestSessionResetVersion,
  )
  const activeWorkspaceTab = useSolutionGenerateStore((s) => s.activeWorkspaceTab)
  const setActiveWorkspaceTab = useSolutionGenerateStore((s) => s.setActiveWorkspaceTab)

  // 拉 solution-info: roles + 已有 test session id
  const { data: solutionInfo } = useQuery({
    queryKey: ["sessions", effectiveSessionId, "solution-info"],
    queryFn: async () => {
      return (await apiFetch(
        `/api/sessions/${encodeURIComponent(effectiveSessionId!)}/solution-info`,
      )) as SolutionInfo
    },
    enabled: !!effectiveSessionId,
  })

  const roles: SolutionRole[] = solutionInfo?.roles ?? []
  const isMultiRole = roles.length > 1

  // 当前选中的角色。始终保持,直到切换 Solution 或角色列表变化导致选项失效。
  const [selectedRoleId, setSelectedRoleId] = useState<string | null>(null)

  const resolveEffectiveRoleId = useCallback((preferredRoleId: string | null = selectedRoleId) => {
    if (preferredRoleId && roles.some((role) => role.id === preferredRoleId)) {
      return preferredRoleId
    }
    const savedRoleId = solutionInfo?.solution_test_biz_role_id?.trim()
    if (savedRoleId && roles.some((role) => role.id === savedRoleId)) {
      return savedRoleId
    }
    return roles[0]?.id ?? null
  }, [roles, selectedRoleId, solutionInfo?.solution_test_biz_role_id])

  useEffect(() => {
    if (roles.length === 0) {
      if (selectedRoleId !== null) setSelectedRoleId(null)
      return
    }
    if (selectedRoleId && !roles.some((r) => r.id === selectedRoleId)) {
      setSelectedRoleId(null)
      return
    }
    // 默认选第一个角色；若已有测试会话则优先恢复上次保存的 biz_role_id。
    if (selectedRoleId === null) {
      setSelectedRoleId(resolveEffectiveRoleId(null))
    }
  }, [roles, selectedRoleId, resolveEffectiveRoleId])

  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // 当前展开详情的角色 id（单选，多角色列表里只允许同时展开一个）
  const [expandedRoleId, setExpandedRoleId] = useState<string | null>(null)

  const isInTestMode = activeWorkspaceTab === "test"
  const hasTestSession = !!solutionTestSessionId
  const selectedRole = roles.find((r) => r.id === selectedRoleId) ?? null

  // ===== Actions =====

  /** 选/换角色:仅本地更新,UI radio 立即反映。 */
  const handleRoleChange = (roleId: string) => {
    if (roleId === selectedRoleId) return
    setSelectedRoleId(roleId)
    setError(null)
  }

  /** 进入测试环境:首次创建 test session,带上当前选中的角色。 */
  const handleEnterTest = async () => {
    if (!effectiveSessionId) return
    const roleId = resolveEffectiveRoleId()
    if (!roleId) return

    setIsLoading(true)
    setError(null)
    try {
      const result = (await apiFetch(
        `/api/sessions/${encodeURIComponent(effectiveSessionId)}/create-solution-test-session`,
        {
          method: "POST",
          body: JSON.stringify({ biz_role_id: roleId }),
        },
      )) as { test_session_id: string }
      setSolutionTestSessionId(result.test_session_id)
      setActiveWorkspaceTab("test")
      // 让 solution-info 重新拉,这样"已有 test session id"会被后端填上
      queryClient.invalidateQueries({
        queryKey: ["sessions", effectiveSessionId, "solution-info"],
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建测试环境失败")
    } finally {
      setIsLoading(false)
    }
  }

  /**
   * 重新加载测试:
   * - 用当前 selectedRoleId 重置后端 test session
   * - 清空本地聊天记录
   * - 触发 SolutionGeneratePage 重新 attach test session room
   * selectedRoleId 保持不变(用户可能选了同一个角色点 reload,或新选了一个再 reload)
   */
  const handleReloadTest = async () => {
    if (!effectiveSessionId || !solutionTestSessionId) return
    const roleId = resolveEffectiveRoleId()

    setIsLoading(true)
    setError(null)
    try {
      await apiFetch(
        `/api/sessions/${encodeURIComponent(solutionTestSessionId)}/reset-solution-test`,
        {
          method: "POST",
          body: JSON.stringify({
            source_session_id: effectiveSessionId,
            ...(roleId ? { biz_role_id: roleId } : {}),
          }),
        },
      )
      useChatStore.getState().clearMessages(solutionTestSessionId)
      incrementTestSessionResetVersion()
    } catch (err) {
      setError(err instanceof Error ? err.message : "重新加载失败")
    } finally {
      setIsLoading(false)
    }
  }

  const handleBackToEdit = () => {
    setActiveWorkspaceTab("solution")
  }

  // ===== Render =====

  if (!effectiveSessionId) {
    return (
      <div className="flex h-full items-center justify-center px-6 text-sm text-[hsl(var(--muted-foreground))]">
        <p>选择一个会话以测试 Solution</p>
      </div>
    )
  }

  // 初始加载时（roles 还没拉到，test session 也没创建）显示 loading
  if (isLoading && !selectedRole && isMultiRole && !hasTestSession) {
    return (
      <div className="flex h-full items-center justify-center">
        <p className="flex items-center gap-2 text-sm text-[hsl(var(--muted-foreground))]">
          <Loader2 size={14} className="animate-spin" />
          加载中…
        </p>
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col gap-4 p-5">
      {/* 状态概览 */}
      <section
        className={`rounded-xl border p-4 transition-colors ${
          isInTestMode
            ? "border-violet-500/30 bg-violet-500/5"
            : "border-[hsl(var(--border))] bg-[hsl(var(--card))]"
        }`}
      >
        <div className="flex items-center gap-3">
          <div
            className={`flex h-10 w-10 items-center justify-center rounded-xl ${
              isInTestMode ? "bg-violet-500/20 text-violet-400" : "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]"
            }`}
          >
            <FlaskConical size={18} />
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-[hsl(var(--foreground))]">Solution 测试</h3>
            <p className="mt-0.5 truncate text-xs text-[hsl(var(--muted-foreground))]">
              {isInTestMode ? "当前在测试工作区" : "准备好后点击下方按钮进入测试环境"}
            </p>
          </div>
          <div
            className={`flex h-6 shrink-0 items-center gap-1 rounded-full px-2 ${
              isInTestMode ? "bg-violet-500/15 text-violet-400" : "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]"
            }`}
          >
            <span className="text-[10px] font-medium">
              {isInTestMode ? "测试中" : "就绪"}
            </span>
          </div>
        </div>

        {/* 当前激活角色（如果已创建 test session 且当前选中的 role 跟后端一致） */}
        {isMultiRole && selectedRole && (
          <div className="mt-3 flex items-center gap-2 border-t border-[hsl(var(--border))]/60 pt-3 text-xs">
            <span className="text-[hsl(var(--muted-foreground))]">当前测试角色</span>
            <span className="inline-flex items-center gap-1 rounded-full bg-violet-500/15 px-2 py-0.5 font-medium text-violet-300">
              <User size={10} />
              {selectedRole.name || selectedRole.id}
            </span>
          </div>
        )}
      </section>

      {/* 角色选择:多角色时始终显示,单角色不显示 */}
      {isMultiRole && (
        <section className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3">
          <div className="mb-2 flex items-center justify-between">
            <h4 className="text-xs font-medium text-[hsl(var(--muted-foreground))]">
              选择要测试的角色
            </h4>
            {selectedRole && (
              <span className="text-[10px] text-[hsl(var(--muted-foreground))]/70">
                点「重新加载测试」生效
              </span>
            )}
          </div>
          <div className="flex flex-col gap-1.5">
            {roles.map((role) => {
              const isSelected = selectedRoleId === role.id
              const isExpanded = expandedRoleId === role.id
              return (
                <div
                  key={role.id}
                  className={`overflow-hidden rounded-lg border transition-colors ${
                    isSelected
                      ? "border-violet-500 bg-violet-500/10"
                      : "border-[hsl(var(--border))] hover:border-[hsl(var(--ring))]/40"
                  }`}
                >
                  <div className="flex items-center gap-2.5 px-3 py-2 text-xs">
                    <input
                      type="radio"
                      name="solution-test-role"
                      value={role.id}
                      checked={isSelected}
                      onChange={() => handleRoleChange(role.id)}
                      disabled={isLoading}
                      className="accent-violet-500"
                      aria-label={`选择角色 ${role.name || role.id}`}
                    />
                    <button
                      type="button"
                      onClick={() => setExpandedRoleId(isExpanded ? null : role.id)}
                      disabled={isLoading}
                      aria-expanded={isExpanded}
                      aria-label={isExpanded ? "收起详情" : "展开详情"}
                      className="flex flex-1 items-center gap-1.5 text-left text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
                    >
                      <span
                        className={`flex-1 truncate ${
                          isSelected ? "text-[hsl(var(--foreground))]" : ""
                        }`}
                      >
                        {role.name || role.id}
                      </span>
                      {(role.skill_count ?? 0) > 0 && (
                        <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-amber-500/10 px-1.5 py-0.5 text-[9px] font-medium text-amber-400">
                          <BookOpen size={9} />
                          {role.skill_count}
                        </span>
                      )}
                      {isSelected && (
                        <CheckCircle2 size={12} className="shrink-0 text-violet-400" />
                      )}
                      <ChevronDown
                        size={12}
                        className={`shrink-0 text-[hsl(var(--muted-foreground))] transition-transform ${
                          isExpanded ? "rotate-180" : ""
                        }`}
                      />
                    </button>
                  </div>
                  {isExpanded && <RoleDetailPanel role={role} />}
                </div>
              )
            })}
          </div>
        </section>
      )}

      {/* 操作按钮 */}
      <section className="flex flex-col gap-2">
        {!isInTestMode ? (
          <button
            type="button"
            onClick={handleEnterTest}
            disabled={isLoading || !resolveEffectiveRoleId()}
            className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-violet-500 px-4 text-sm font-medium text-white transition-colors hover:bg-violet-600 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isLoading ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <FlaskConical size={14} />
            )}
            进入测试环境
          </button>
        ) : (
          <button
            type="button"
            onClick={handleBackToEdit}
            disabled={isLoading}
            className="inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-[hsl(var(--border))] px-4 text-sm font-medium text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
          >
            返回编辑
          </button>
        )}

        <button
          type="button"
          onClick={handleReloadTest}
          disabled={isLoading || !hasTestSession}
          title={hasTestSession ? "用当前 Solution + 当前选中角色刷新测试会话" : "请先进入测试环境"}
          className="inline-flex h-9 items-center justify-center gap-2 rounded-lg border border-[hsl(var(--border))] px-4 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isLoading ? (
            <Loader2 size={12} className="animate-spin" />
          ) : (
            <RefreshCw size={12} />
          )}
          重新加载测试
        </button>
      </section>

      {/* 错误提示 */}
      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">
          <AlertCircle size={14} className="mt-0.5 shrink-0" />
          <span className="leading-relaxed">{error}</span>
        </div>
      )}

      {/* 使用说明 */}
      <section className="mt-auto rounded-xl border border-[hsl(var(--border))]/60 bg-[hsl(var(--card))]/60 p-4">
        <h4 className="mb-2 text-[10px] font-semibold uppercase tracking-[0.16em] text-[hsl(var(--muted-foreground))]">
          使用说明
        </h4>
        <ul className="space-y-1.5 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
          <li className="flex items-start gap-2">
            <ChevronRight size={12} className="mt-0.5 shrink-0 text-violet-400" />
            <span>选择/更换角色后点「重新加载测试」生效</span>
          </li>
          <li className="flex items-start gap-2">
            <ChevronRight size={12} className="mt-0.5 shrink-0 text-violet-400" />
            <span>点击「进入测试环境」，左侧工作区切换到测试会话</span>
          </li>
          <li className="flex items-start gap-2">
            <ChevronRight size={12} className="mt-0.5 shrink-0 text-violet-400" />
            <span>中间聊天区切换到测试会话，可上传测试文件后提需求</span>
          </li>
          <li className="flex items-start gap-2">
            <ChevronRight size={12} className="mt-0.5 shrink-0 text-violet-400" />
            <span>测试完成后点击「返回编辑」继续修改 Solution</span>
          </li>
        </ul>
      </section>
    </div>
  )
}

/** 角色详情面板：展开后展示该角色的完整基本信息 */
function RoleDetailPanel({ role }: { role: SolutionRole }) {
  const localSkills = role.local_skills ?? []
  const importedSkills = role.imported_skills ?? []
  const localInfo = role.local_skill_info ?? {}
  const importedInfo = role.imported_skill_info ?? {}
  const description = role.description?.trim() ?? ""
  const initialMessage = role.initial_message?.trim() ?? ""
  const promptSummary = role.prompt_summary?.trim() ?? ""

  return (
    <div className="space-y-2.5 border-t border-[hsl(var(--border))]/60 bg-[hsl(var(--background))]/40 px-3 py-2.5 text-xs">
      {/* ID + 名称 */}
      <div className="flex items-center gap-1.5 text-[10px] text-[hsl(var(--muted-foreground))]">
        <Tag size={10} />
        <span className="font-mono">id</span>
        <code className="rounded bg-[hsl(var(--muted))] px-1 py-px font-mono text-[10px] text-[hsl(var(--foreground))]">
          {role.id}
        </code>
      </div>

      {/* 描述 */}
      <Section icon={<FileText size={11} />} title="职责描述">
        {description ? (
          <p className="text-[11px] leading-relaxed text-[hsl(var(--foreground))]/85">
            {description}
          </p>
        ) : (
          <p className="text-[11px] italic text-[hsl(var(--muted-foreground))]/70">暂无描述</p>
        )}
      </Section>

      {/* 提示词摘要 */}
      <Section icon={<MessageSquare size={11} />} title="角色提示词">
        {role.has_prompt ? (
          <>
            <div className="mb-1 flex items-center gap-1.5">
              <span className="inline-flex items-center gap-0.5 rounded-full bg-emerald-500/10 px-1.5 py-0.5 text-[9px] font-medium text-emerald-400">
                <CheckCircle2 size={8} />
                已配置
              </span>
              <span className="text-[10px] text-[hsl(var(--muted-foreground))]/70">
                AGENTS.md.j2
              </span>
            </div>
            {promptSummary && (
              <pre className="max-h-32 overflow-y-auto whitespace-pre-wrap rounded-md border border-[hsl(var(--border))]/40 bg-[hsl(var(--background))] p-2 font-mono text-[10px] leading-relaxed text-[hsl(var(--foreground))]/80">
{promptSummary}
              </pre>
            )}
          </>
        ) : (
          <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-400">
            <AlertCircle size={9} />
            尚未配置角色提示词
          </span>
        )}
      </Section>

      {/* 关联技能 */}
      {(localSkills.length > 0 || importedSkills.length > 0) && (
        <Section icon={<BookOpen size={11} />} title="关联技能">
          <div className="space-y-2">
            {localSkills.length > 0 && (
              <SkillCardGroup
                icon={<BookOpen size={11} className="text-amber-400" />}
                label="工作区"
                skillIds={localSkills}
                skillInfo={localInfo}
                accent="amber"
              />
            )}
            {importedSkills.length > 0 && (
              <SkillCardGroup
                icon={<Download size={11} className="text-violet-400" />}
                label="BladeHub"
                skillIds={importedSkills}
                skillInfo={importedInfo}
                accent="violet"
              />
            )}
          </div>
        </Section>
      )}

      {/* 初始消息 */}
      {initialMessage && (
        <Section icon={<MessageSquare size={11} />} title="初始消息">
          <div className="rounded-md border border-[hsl(var(--border))]/50 bg-[hsl(var(--background))] p-2">
            <p className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-[hsl(var(--foreground))]/80">
              {initialMessage}
            </p>
          </div>
        </Section>
      )}
    </div>
  )
}

function Section({
  icon,
  title,
  children,
}: {
  icon: React.ReactNode
  title: string
  children: React.ReactNode
}) {
  return (
    <div>
      <div className="mb-1 flex items-center gap-1 text-[10px] font-semibold uppercase tracking-[0.1em] text-[hsl(var(--muted-foreground))]">
        <span className="text-[hsl(var(--muted-foreground))]">{icon}</span>
        <span>{title}</span>
      </div>
      {children}
    </div>
  )
}

/** 角色关联技能卡片组：每个技能一行,显示 name + description */
function SkillCardGroup({
  icon,
  label,
  skillIds,
  skillInfo,
  accent,
}: {
  icon: React.ReactNode
  label: string
  skillIds: string[]
  skillInfo: Record<string, SkillMeta>
  accent: "amber" | "violet"
}) {
  const groupCls =
    accent === "amber"
      ? "border-amber-500/20 bg-amber-500/5"
      : "border-violet-500/20 bg-violet-500/5"
  const nameCls = accent === "amber" ? "text-amber-300" : "text-violet-300"
  return (
    <div className={`rounded-md border p-2 ${groupCls}`}>
      <div className="mb-1.5 flex items-center gap-1 text-[10px] font-medium text-[hsl(var(--muted-foreground))]">
        {icon}
        <span>{label}</span>
        <span className="text-[hsl(var(--muted-foreground))]/60">({skillIds.length})</span>
      </div>
      <ul className="space-y-1.5">
        {skillIds.map((sid) => {
          const meta = skillInfo[sid] ?? {}
          const displayName = meta.name && meta.name !== sid ? meta.name : sid
          const desc = meta.description || meta.summary || ""
          return (
            <li key={sid} className="text-[11px]">
              <div className="flex items-baseline gap-1.5">
                <span className={`font-semibold ${nameCls}`}>{displayName}</span>
                {meta.name && meta.name !== sid && (
                  <code className="font-mono text-[9px] text-[hsl(var(--muted-foreground))]/60">
                    {sid}
                  </code>
                )}
              </div>
              {desc && (
                <p className="mt-0.5 line-clamp-2 text-[10px] leading-relaxed text-[hsl(var(--muted-foreground))]">
                  {desc}
                </p>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}