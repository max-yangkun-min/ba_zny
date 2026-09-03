import { chatProjectsApi, sessionsApi, useSessionStore, type SessionInfo } from "@/agent"
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query"
import { Folder, Loader2 } from "lucide-react"
import { useEffect, useState } from "react"
import { toast } from "sonner"
import { useLocation, useParams } from "wouter"
import { HomeInput, type HomeAttachment, type HomeSendExtras } from "../components/home/HomeInput"
import { HomeSessionItem } from "../components/home/HomeSessionItem"
import { useCreateSession } from "../components/home/use-create-session"
import { UnifiedShell } from "../components/layout/UnifiedShell"
import { useSidebarPreference } from "../components/layout/use-sidebar-preference"
import type { QuickScenario } from "@/agent"

export function ChatProjectPage() {
  const { projectId = "" } = useParams<{ projectId: string }>()
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const createSession = useCreateSession()
  const { isCompactScreen, sidebarMode, desktopSidebarMode, desktopSidebarExpandedSize, handleSidebarModeChange, handleSidebarExpandedSizeChange } = useSidebarPreference()
  const projectQuery = useQuery({ queryKey: ["chat-projects", projectId], queryFn: () => chatProjectsApi.listChatProjects().then((items) => items.find((item) => item.id === projectId) ?? null), enabled: Boolean(projectId) })
  const sessionsQuery = useInfiniteQuery({ queryKey: ["chat-projects", "sessions", projectId], queryFn: ({ pageParam }) => sessionsApi.listSessionsPaginated({ limit: 50, offset: pageParam, chat_project_id: projectId }), initialPageParam: 0, getNextPageParam: (lastPage, pages) => { const loaded = pages.reduce((total, page) => total + page.items.length, 0); return loaded < lastPage.total ? loaded : undefined }, enabled: Boolean(projectId) })
  const [name, setName] = useState("")
  const [projectNameSaving, setProjectNameSaving] = useState(false)
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null)
  const [titleDraft, setTitleDraft] = useState("")
  const [titleSavingId, setTitleSavingId] = useState<string | null>(null)
  useEffect(() => { if (projectQuery.data) setName(projectQuery.data.name) }, [projectQuery.data])
  const send = (text: string, attachments: HomeAttachment[], isPlanningMode: boolean, isAppDevMode: boolean, selectedScenario: QuickScenario | null, model: string | null, thinkingEnabled?: boolean, reasoningLevel?: string, onUploadProgress?: (progress: number) => void, extras?: HomeSendExtras) => createSession({ text, attachments, isPlanningMode, isAppDevMode, selectedScenario, model, thinkingEnabled, reasoningLevel, onUploadProgress, kbIds: extras?.kbIds, chatProjectId: projectId })
  async function saveProjectName() {
    const project = projectQuery.data
    const next = name.trim()
    if (!project || projectNameSaving) return
    if (!next || next === project.name) {
      setName(project.name)
      return
    }
    setProjectNameSaving(true)
    try {
      const updated = await chatProjectsApi.updateChatProject(projectId, { name: next })
      queryClient.setQueryData(["chat-projects", projectId], updated)
      await queryClient.invalidateQueries({ queryKey: ["chat-projects"] })
    } catch (error) {
      setName(project.name)
      toast.error(`保存项目名称失败：${error instanceof Error ? error.message : "请稍后再试"}`)
    } finally {
      setProjectNameSaving(false)
    }
  }
  async function saveSessionTitle(session: SessionInfo) {
    if (titleSavingId) return
    const next = titleDraft.trim()
    if (next === (session.intent ?? "").trim()) {
      setEditingSessionId(null)
      return
    }
    setTitleSavingId(session.id)
    try {
      await sessionsApi.updateSession(session.id, { intent: next })
      useSessionStore.getState().updateSessionIntent(session.id, next)
      await queryClient.invalidateQueries({ queryKey: ["chat-projects", "sessions", projectId] })
      setEditingSessionId(null)
    } catch (error) {
      toast.error(`保存会话标题失败：${error instanceof Error ? error.message : "请稍后再试"}`)
    } finally {
      setTitleSavingId(null)
    }
  }
  if (projectQuery.isPending) return <div className="flex h-screen items-center justify-center"><Loader2 className="animate-spin" /></div>
  if (projectQuery.isError) return <div className="flex h-screen flex-col items-center justify-center gap-3"><p>项目加载失败，请检查网络</p><button type="button" onClick={() => void projectQuery.refetch()}>重试</button></div>
  if (!projectQuery.data) return <div className="flex h-screen flex-col items-center justify-center gap-3"><p>项目不存在</p><button type="button" onClick={() => navigate("/chat")}>返回对话</button></div>
  const projectSessions = sessionsQuery.data?.pages.flatMap((page) => page.items) ?? []
  return <UnifiedShell variant="home" showHeader={false} sidebarMode={isCompactScreen ? sidebarMode : desktopSidebarMode} desktopSidebarMode={desktopSidebarMode} desktopSidebarExpandedSize={desktopSidebarExpandedSize} onSidebarModeChange={handleSidebarModeChange} onSidebarExpandedSizeChange={handleSidebarExpandedSizeChange}><main className="flex h-full min-w-0 flex-1 flex-col overflow-y-auto bg-[hsl(var(--background))] px-6 py-8"><section className="mx-auto w-full max-w-4xl space-y-6"><header className="flex items-center gap-3"><div className="grid h-11 w-11 place-items-center rounded-xl bg-[hsl(var(--muted))]"><Folder size={20} /></div><input aria-label="项目名称" value={name} disabled={projectNameSaving} onChange={(event) => setName(event.target.value)} onBlur={() => void saveProjectName()} className="min-w-0 flex-1 bg-transparent text-2xl font-semibold outline-none" /></header><HomeInput onSend={send} /><div><h2 className="mb-3 text-lg font-semibold">会话</h2>{sessionsQuery.isPending ? <Loader2 className="animate-spin" /> : sessionsQuery.isError ? <div className="space-y-2 text-sm"><p>会话加载失败，请检查网络</p><button type="button" onClick={() => void sessionsQuery.refetch()} className="rounded-md border px-3 py-1.5">重试</button></div> : projectSessions.length ? <div className="space-y-1">{projectSessions.map((session) => <HomeSessionItem key={session.id} session={session} isActive={false} isEditing={editingSessionId === session.id} titleDraft={titleDraft} titleSaving={titleSavingId === session.id} onNavigate={() => navigate(`/chat/${session.id}`)} onBeginEdit={() => { setEditingSessionId(session.id); setTitleDraft(session.intent ?? "") }} onCancelEdit={() => setEditingSessionId(null)} onDraftChange={setTitleDraft} onSaveTitle={() => saveSessionTitle(session)} onTogglePin={async () => { await useSessionStore.getState().pinSession(session.id, !session.is_pinned); await queryClient.invalidateQueries({ queryKey: ["chat-projects", "sessions", projectId] }) }} onConfirmDelete={async (deleteWorkspace) => { await useSessionStore.getState().deleteSession(session.id, { deleteWorkspace }); await queryClient.invalidateQueries({ queryKey: ["chat-projects", "sessions", projectId] }); await queryClient.invalidateQueries({ queryKey: ["chat-projects"] }) }} />)}{sessionsQuery.hasNextPage ? <button type="button" onClick={() => void sessionsQuery.fetchNextPage()} className="mt-2 w-full rounded-md border px-3 py-2 text-sm">加载更多</button> : null}</div> : <p className="text-sm text-[hsl(var(--muted-foreground))]">还没有会话，从上面的输入框开始</p>}</div></section></main></UnifiedShell>
}
