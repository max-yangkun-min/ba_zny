import {
  buildMessageContent,
  getSocket,
  sessionsApi,
  solutionsApi,
  type QuickScenario,
  type Solution,
  uploadFiles,
  useSessionStore,
} from "@agent/core"
import { createVibeCodingSession } from "@agent/core/api/vibe-coding"
import { useQuery } from "@tanstack/react-query"
import { Code2, Layers3, Loader2, PenTool } from "lucide-react"
import { useEffect } from "react"
import { useLocation } from "wouter"
import { HomeContent } from "../components/home/HomeContent"
import type { HomeAttachment } from "../components/home/HomeInput"
import { HomeSidebar } from "../components/home/HomeSidebar"
import { HeaderActions } from "../components/layout/HeaderActions"

export function HomePage() {
  const clearActiveSession = useSessionStore((state) => state.clearActiveSession)
  const createSession = useSessionStore((state) => state.createSession)
  const registerCreatedSession = useSessionStore((state) => state.registerCreatedSession)
  const updateSessionIntent = useSessionStore((state) => state.updateSessionIntent)
  const setMode = useSessionStore((state) => state.setMode)
  const [, navigate] = useLocation()
  const { data: solutions = [], isLoading: isLoadingSolutions } = useQuery({
    queryKey: ["solutions"],
    queryFn: solutionsApi.fetchSolutions,
  })
  const visibleSolutions = solutions.filter((solution) => solution.id !== "default")

  useEffect(() => {
    clearActiveSession()
  }, [clearActiveSession])

  const renderScenarioPrompt = (scenario: QuickScenario | null, userInput: string): string => {
    if (!scenario) return userInput
    const input = userInput.trim()
    const template = (scenario.prompt_template || "").trim()
    if (!template) return input
    if (template.includes("{user_input}")) {
      return template.replaceAll("{user_input}", input)
    }
    return `${template}\n${input}`.trim()
  }

  const writeSupportedSkillsFile = async (sessionId: string, scenario: QuickScenario) => {
    const payload = {
      scenario: {
        // id: scenario.id,
        name: scenario.name,
        // icon: scenario.icon,
      },
      skills: scenario.skills,
      preview_urls: scenario.preview_urls,
      init_script: scenario.init_script,
      generated_at: new Date().toISOString(),
    }
    await sessionsApi.writeFile(
      sessionId,
      ".agent/scenario/config.json",
      JSON.stringify(payload, null, 2),
    )
  }

  const handleLaunchSolution = async (solution: Solution) => {
    const { session_id: sessionId } = await sessionsApi.createSessionWithRequest({
      intent: solution.name,
      solution_id: solution.id,
    })
    const now = new Date().toISOString()
    registerCreatedSession(
      {
        id: sessionId,
        intent: solution.name,
        status: "created",
        created_at: now,
        updated_at: now,
        solution_id: solution.id,
        solution,
      },
      solution.initial_mode === "planning" ? "planning" : "executing",
    )
    navigate(`/sol/${solution.id}/sess/${sessionId}`)
  }

  const handleLaunchTemplate = async (templateId: "vibe_coding" | "ship_attack") => {
    const template = LEGACY_TEMPLATES.find((item) => item.id === templateId)
    const intent = template?.name ?? "经典模板"
    const { session_id: sessionId } = await sessionsApi.createSession(intent, templateId, null)
    const now = new Date().toISOString()
    registerCreatedSession(
      {
        id: sessionId,
        intent,
        status: "created",
        created_at: now,
        updated_at: now,
        template_id: templateId,
      },
      "executing",
    )
    navigate(`/chat/${sessionId}`)
  }

  const handleSend = async (
    text: string,
    attachments: HomeAttachment[],
    isPlanningMode: boolean,
    isAppDevMode: boolean,
    selectedScenario: QuickScenario | null,
  ) => {
    const rawIntent = text.trim() || "新会话"
    const intent = Array.from(rawIntent).slice(0, 20).join("")
    const mode = isPlanningMode ? "planning" : "executing"

    try {
      let sessionId: string

      if (isAppDevMode) {
        const result = await createVibeCodingSession({ name: intent, coding_template: "basic-app" })
        sessionId = result.session_id
        const now = new Date().toISOString()
        registerCreatedSession(
          { id: sessionId, intent, status: "created", created_at: now, updated_at: now, template_id: "vibe_coding" },
          mode,
        )
      } else {
        sessionId = await createSession(intent)
      }

      let uploadedFilePaths = new Map<string, string>()

      if (attachments.length > 0) {
        const result = await uploadFiles(
          sessionId,
          ".",
          attachments.map((attachment) => attachment.file),
        )
        const failedCounts = new Map<string, number>()
        for (const failedName of result.failed) {
          failedCounts.set(failedName, (failedCounts.get(failedName) ?? 0) + 1)
        }
        const uploadedQueue = [...result.uploaded]
        uploadedFilePaths = new Map(
          attachments.flatMap((attachment) => {
            const failedCount = failedCounts.get(attachment.name) ?? 0
            if (failedCount > 0) {
              failedCounts.set(attachment.name, failedCount - 1)
              return []
            }
            const uploadedPath = uploadedQueue.shift()
            return uploadedPath ? [[attachment.id, uploadedPath] as const] : []
          }),
        )
      }

      if (selectedScenario) {
        await writeSupportedSkillsFile(sessionId, selectedScenario)
      }

      const scenarioRenderedText = renderScenarioPrompt(selectedScenario, text)
      const finalText = isAppDevMode
        ? `阅读当前项目框架内《开发规范》然后开发应用：${scenarioRenderedText}`
        : scenarioRenderedText
      const message = buildMessageContent(
        finalText,
        attachments.map((attachment) => ({
          kind: "file" as const,
          name: attachment.name,
          mimeType: attachment.mimeType,
          uploadedPath: uploadedFilePaths.get(attachment.id),
        })),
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
      <main className="relative flex min-w-0 flex-1 items-center justify-center bg-[hsl(var(--background))] px-6 py-10">
        <div className="absolute right-6 top-6 z-10 flex max-w-[calc(100%-3rem)] items-center gap-3">
          <HeaderActions />
        </div>
        <HomeContent
          launcher={
            <LauncherSection
              solutions={visibleSolutions}
              isLoadingSolutions={isLoadingSolutions}
              onLaunchSolution={handleLaunchSolution}
              onLaunchTemplate={handleLaunchTemplate}
            />
          }
          onSendMessage={handleSend}
        />
      </main>
    </div>
  )
}

const LEGACY_TEMPLATES = [
  {
    id: "vibe_coding",
    name: "应用开发",
    description: "沿用经典模板创建一个应用开发会话",
    icon: Code2,
  },
  {
    id: "ship_attack",
    name: "Ship Attack",
    description: "沿用经典模板创建一个推演会话",
    icon: Layers3,
  },
] as const

function LauncherSection({
  solutions,
  isLoadingSolutions,
  onLaunchSolution,
  onLaunchTemplate,
}: {
  solutions: Solution[]
  isLoadingSolutions: boolean
  onLaunchSolution: (solution: Solution) => void
  onLaunchTemplate: (templateId: "vibe_coding" | "ship_attack") => void
}) {
  return (
    <section className="flex flex-col gap-5">
      <LauncherGroup title="工作环境">
        {isLoadingSolutions ? (
          <div className="flex items-center gap-2 text-sm text-[hsl(var(--muted-foreground))]">
            <Loader2 size={16} className="animate-spin" />
            <span>正在加载工作环境...</span>
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            {solutions.map((solution) => (
              <SolutionCard
                key={solution.id}
                solution={solution}
                onClick={() => {
                  void onLaunchSolution(solution)
                }}
              />
            ))}
          </div>
        )}
      </LauncherGroup>
      <LauncherGroup title="经典模板" label="legacy">
        <div className="grid gap-3 sm:grid-cols-2">
          {LEGACY_TEMPLATES.map((template) => (
            <TemplateCard
              key={template.id}
              template={template}
              onClick={() => {
                void onLaunchTemplate(template.id)
              }}
            />
          ))}
        </div>
      </LauncherGroup>
    </section>
  )
}

function LauncherGroup({
  title,
  label,
  children,
}: {
  title: string
  label?: string
  children: React.ReactNode
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <h2 className="text-sm font-medium text-[hsl(var(--foreground))]">{title}</h2>
        {label ? (
          <span className="rounded-full border border-[hsl(var(--border))] px-2 py-0.5 text-[10px] uppercase tracking-wide text-[hsl(var(--muted-foreground))]">
            {label}
          </span>
        ) : null}
      </div>
      {children}
    </div>
  )
}

function SolutionCard({ solution, onClick }: { solution: Solution; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="group flex min-h-24 items-start gap-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 text-left transition-colors hover:border-[hsl(var(--ring)/0.6)] hover:bg-[hsl(var(--accent)/0.45)]"
    >
      <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-[hsl(var(--primary)/0.12)] text-[hsl(var(--primary))]">
        <PenTool size={18} />
      </span>
      <span className="min-w-0">
        <span className="block text-sm font-medium text-[hsl(var(--foreground))]">
          {solution.name}
        </span>
        <span className="mt-1 line-clamp-2 block text-xs leading-5 text-[hsl(var(--muted-foreground))]">
          {solution.description || "打开一个专属工作环境"}
        </span>
      </span>
    </button>
  )
}

function TemplateCard({
  template,
  onClick,
}: {
  template: (typeof LEGACY_TEMPLATES)[number]
  onClick: () => void
}) {
  const Icon = template.icon
  return (
    <button
      type="button"
      onClick={onClick}
      className="group flex min-h-24 items-start gap-3 rounded-lg border border-dashed border-[hsl(var(--border))] bg-transparent p-4 text-left opacity-80 transition-colors hover:border-[hsl(var(--ring)/0.45)] hover:bg-[hsl(var(--muted)/0.35)] hover:opacity-100"
    >
      <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]">
        <Icon size={18} />
      </span>
      <span className="min-w-0">
        <span className="block text-sm font-medium text-[hsl(var(--foreground))]">
          {template.name}
        </span>
        <span className="mt-1 line-clamp-2 block text-xs leading-5 text-[hsl(var(--muted-foreground))]">
          {template.description}
        </span>
      </span>
    </button>
  )
}
