import { apiFetch, sessionsApi } from "@agent/core"
import { useQuery } from "@tanstack/react-query"
import { useLocation } from "wouter"
import { useState } from "react"
import { FileText, Loader2, Plus, X } from "lucide-react"
import { useSkillCreatorStore } from "@/stores/skill-creator-store"
import { SkillsLeftPanel } from "./SkillsLeftPanel"

type TabType = "developing" | "published"

export function SkillsPage() {
  const [, setLocation] = useLocation()
  const setSkillInfo = useSkillCreatorStore((state) => state.setSkillInfo)
  const [showDialog, setShowDialog] = useState(false)
  const [skillName, setSkillName] = useState("")
  const [skillDescription, setSkillDescription] = useState("")
  const [isCreating, setIsCreating] = useState(false)
  const [selectedSkill, setSelectedSkill] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<TabType>("developing")

  // Fetch sessions with skill_data
  const { data: devSessions, isLoading: isLoadingDevSessions } = useQuery({
    queryKey: ["sessions-with-skill-data"],
    queryFn: () => sessionsApi.listSessionsWithSkillData(),
  })

  const handleOpenDialog = () => {
    setSkillName("")
    setSkillDescription("")
    setShowDialog(true)
  }

  const handleConfirm = async () => {
    if (!skillName.trim()) {
      alert("请输入技能名称")
      return
    }

    setIsCreating(true)
    try {
      // Create a new session
      const response = await sessionsApi.createSession(`SKILL Creator: ${skillName}`)
      const sessionId = response.session_id

      // Initialize skill_data directory structure with name and description
      await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/init-skill-creator`, {
        method: "POST",
        body: JSON.stringify({
          name: skillName,
          description: skillDescription,
        }),
      })

      // Store skill info for initial message
      setSkillInfo(sessionId, {
        skillId: skillName,
        description: skillDescription,
      })

      // Navigate to SkillCreatorPage
      setLocation(`/skill_creator?session_id=${encodeURIComponent(sessionId)}`)
    } catch (error) {
      console.error("Failed to create skill:", error)
      alert("Failed to create skill")
    } finally {
      setIsCreating(false)
      setShowDialog(false)
    }
  }

  const handleOpenDevSession = (sessionId: string) => {
    setLocation(`/skill_creator?session_id=${encodeURIComponent(sessionId)}`)
  }

  return (
    <div className="flex h-[calc(100vh-3.5rem)] bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      {/* Left Panel - Skills List */}
      <div className="w-64 shrink-0">
        <SkillsLeftPanel
          selectedSkill={selectedSkill}
          onSelectSkill={setSelectedSkill}
          onCreateSkill={handleOpenDialog}
        />
      </div>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col overflow-hidden">
        {/* Centered Tab Bar */}
        <div className="flex justify-center border-b border-[hsl(var(--border))] bg-black/20 px-4">
          <div className="flex">
            <button
              type="button"
              onClick={() => setActiveTab("developing")}
              className={`relative px-6 py-3 text-sm font-medium transition-colors ${
                activeTab === "developing"
                  ? "text-[hsl(var(--foreground))]"
                  : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
              }`}
            >
              开发中技能
              {activeTab === "developing" && (
                <span className="absolute inset-x-2 bottom-0 h-0.5 bg-[hsl(var(--studio-primary))]" />
              )}
            </button>
            <button
              type="button"
              onClick={() => setActiveTab("published")}
              className={`relative px-6 py-3 text-sm font-medium transition-colors ${
                activeTab === "published"
                  ? "text-[hsl(var(--foreground))]"
                  : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
              }`}
            >
              已发布技能
              {activeTab === "published" && (
                <span className="absolute inset-x-2 bottom-0 h-0.5 bg-[hsl(var(--studio-primary))]" />
              )}
            </button>
          </div>
        </div>

        {/* Tab Content */}
        <div className="flex-1 overflow-auto p-6">
          {activeTab === "developing" ? (
            <div>
              {/* Header with Create Button */}
              <div className="mb-6 flex items-center justify-between">
                <h2 className="text-lg font-semibold text-white">开发中技能</h2>
                <button
                  type="button"
                  onClick={handleOpenDialog}
                  className="flex items-center gap-2 rounded-md bg-[hsl(var(--studio-primary))] px-4 py-2 text-sm font-medium text-[hsl(var(--studio-primary-fg))] transition-colors hover:bg-[hsl(265_70%_50%)]"
                >
                  <Plus size={16} />
                  新建技能
                </button>
              </div>

              {/* Loading State */}
              {isLoadingDevSessions && (
                <div className="flex items-center justify-center py-12">
                  <Loader2 className="animate-spin text-[hsl(var(--muted-foreground))]" size={24} />
                </div>
              )}

              {/* Sessions Grid */}
              {!isLoadingDevSessions && devSessions && devSessions.length > 0 && (
                <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
                  {devSessions.map((item) => (
                    <button
                      type="button"
                      key={item.session.id}
                      onClick={() => handleOpenDevSession(item.session.id)}
                      className="flex flex-col items-start text-left rounded-lg border border-white/12 bg-[hsl(var(--card))] p-4 cursor-pointer transition-colors hover:border-[hsl(var(--studio-primary))]/50 hover:bg-[hsl(var(--card))]/80"
                    >
                      <div className="mb-3 flex items-start gap-3">
                        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-purple-500/20 text-purple-400">
                          <FileText size={20} />
                        </div>
                        <div className="min-w-0 flex-1">
                          <h3 className="text-sm font-semibold text-white truncate">
                            {item.skill_id || "未命名技能"}
                          </h3>
                          <p className="text-xs text-white/50 truncate">
                            {item.session.intent || item.session.id}
                          </p>
                        </div>
                      </div>

                      {item.skill_description && (
                        <p className="mb-3 text-xs text-white/65 line-clamp-2">
                          {item.skill_description}
                        </p>
                      )}

                      <div className="mt-auto flex items-center justify-between text-xs text-white/40">
                        <span>
                          {new Date(item.session.created_at).toLocaleDateString("zh-CN")}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded ${
                            item.session.status === "running"
                              ? "bg-green-500/20 text-green-400"
                              : "bg-gray-500/20 text-gray-400"
                          }`}
                        >
                          {item.session.status === "running" ? "运行中" : "空闲"}
                        </span>
                      </div>
                    </button>
                  ))}
                </div>
              )}

              {/* Empty State */}
              {!isLoadingDevSessions && (!devSessions || devSessions.length === 0) && (
                <div className="flex flex-col items-center justify-center py-16 text-center">
                  <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
                    <FileText size={28} className="text-[hsl(var(--muted-foreground))]" />
                  </div>
                  <h3 className="text-lg font-medium text-white">暂无开发中的技能</h3>
                  <p className="mt-2 text-sm text-white/50">
                    点击"新建技能"开始创建您的第一个技能
                  </p>
                  <button
                    type="button"
                    onClick={handleOpenDialog}
                    className="mt-6 flex items-center gap-2 rounded-md bg-[hsl(var(--studio-primary))] px-4 py-2 text-sm font-medium text-[hsl(var(--studio-primary-fg))] transition-colors hover:bg-[hsl(265_70%_50%)]"
                  >
                    <Plus size={16} />
                    新建技能
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center py-16 text-center">
              <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
                <FileText size={28} className="text-[hsl(var(--muted-foreground))]" />
              </div>
              <h3 className="text-lg font-medium text-white">暂无已发布的技能</h3>
              <p className="mt-2 text-sm text-white/50">
                技能开发完成后可以发布到技能库
              </p>
            </div>
          )}
        </div>
      </div>

      {/* Create Skill Dialog */}
      {showDialog && (
        <div className="fixed inset-0 flex items-center justify-center bg-black/50 z-50">
          <div className="rounded-lg bg-[hsl(var(--card))] p-6 w-full max-w-md shadow-lg">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-semibold text-white">新建技能</h3>
              <button
                type="button"
                onClick={() => setShowDialog(false)}
                disabled={isCreating}
                className="text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
              >
                <X size={20} />
              </button>
            </div>

            <div className="space-y-4">
              <div>
                <label
                  htmlFor="skill-name"
                  className="block text-sm font-medium text-[hsl(var(--foreground))] mb-1"
                >
                  技能名称
                </label>
                <input
                  id="skill-name"
                  type="text"
                  value={skillName}
                  onChange={(e) => setSkillName(e.target.value)}
                  disabled={isCreating}
                  placeholder="输入技能名称..."
                  className="w-full px-3 py-2 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] text-[hsl(var(--foreground))] placeholder-[hsl(var(--muted-foreground))] focus:outline-none focus:ring-2 focus:ring-[hsl(var(--studio-primary))] disabled:opacity-50"
                />
              </div>

              <div>
                <label
                  htmlFor="skill-description"
                  className="block text-sm font-medium text-[hsl(var(--foreground))] mb-1"
                >
                  技能描述
                </label>
                <textarea
                  id="skill-description"
                  value={skillDescription}
                  onChange={(e) => setSkillDescription(e.target.value)}
                  disabled={isCreating}
                  placeholder="输入技能描述..."
                  rows={3}
                  className="w-full px-3 py-2 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] text-[hsl(var(--foreground))] placeholder-[hsl(var(--muted-foreground))] focus:outline-none focus:ring-2 focus:ring-[hsl(var(--studio-primary))] disabled:opacity-50 resize-none"
                />
              </div>
            </div>

            <div className="flex justify-end gap-3 mt-6">
              <button
                type="button"
                onClick={() => setShowDialog(false)}
                disabled={isCreating}
                className="px-4 py-2 rounded-md border border-[hsl(var(--border))] text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))] transition-colors disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleConfirm}
                disabled={isCreating || !skillName.trim()}
                className="px-4 py-2 rounded-md bg-[hsl(var(--studio-primary))] text-[hsl(var(--studio-primary-fg))] font-medium hover:bg-[hsl(265_70%_50%)] transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isCreating ? "创建中..." : "确认"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
