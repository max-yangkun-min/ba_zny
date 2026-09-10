import {
  chatProjectsApi,
  sessionsApi,
  useSessionStore,
  type SessionInfo,
} from "@/agent";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Folder, Loader2, Save, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useLocation, useParams } from "wouter";
import {
  HomeInput,
  type HomeAttachment,
  type HomeSendExtras,
} from "../components/home/HomeInput";
import { HomeSessionItem } from "../components/home/HomeSessionItem";
import { useCreateSession } from "../components/home/use-create-session";
import { PendingConnectorConfigHost } from "../components/home/PendingConnectorConfigHost";
import { UnifiedShell } from "../components/layout/UnifiedShell";
import { SiteVisitsBadge } from "../components/layout/SiteVisitsBadge";
import { useSidebarPreference } from "../components/layout/use-sidebar-preference";
import type { QuickScenario } from "@/agent";

export function ChatProjectPage() {
  const { projectId = "" } = useParams<{ projectId: string }>();
  const [, navigate] = useLocation();
  const queryClient = useQueryClient();
  const createSession = useCreateSession();
  const {
    isCompactScreen,
    sidebarMode,
    desktopSidebarMode,
    desktopSidebarExpandedSize,
    handleSidebarModeChange,
    handleSidebarExpandedSizeChange,
  } = useSidebarPreference();
  const projectQuery = useQuery({
    queryKey: ["chat-projects", projectId],
    queryFn: () =>
      chatProjectsApi
        .listChatProjects()
        .then((items) => items.find((item) => item.id === projectId) ?? null),
    enabled: Boolean(projectId),
  });
  const sessionsQuery = useInfiniteQuery({
    queryKey: ["chat-projects", "sessions", projectId],
    queryFn: ({ pageParam }) =>
      sessionsApi.listSessionsPaginated({
        limit: 50,
        offset: pageParam,
        chat_project_id: projectId,
      }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, pages) => {
      const loaded = pages.reduce(
        (total, page) => total + page.items.length,
        0,
      );
      return loaded < lastPage.total ? loaded : undefined;
    },
    enabled: Boolean(projectId),
  });
  const [name, setName] = useState("");
  const [projectNameSaving, setProjectNameSaving] = useState(false);
  const [instructions, setInstructions] = useState("");
  const [instructionsSaving, setInstructionsSaving] = useState(false);
  const [instructionsDirty, setInstructionsDirty] = useState(false);
  const [draftProjectId, setDraftProjectId] = useState<string | null>(null);
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState("");
  const [titleSavingId, setTitleSavingId] = useState<string | null>(null);
  useEffect(() => {
    if (!projectQuery.data) return;
    if (draftProjectId !== projectId) {
      setName(projectQuery.data.name);
      setInstructions(projectQuery.data.instructions ?? "");
      setInstructionsDirty(false);
      setDraftProjectId(projectId);
    } else if (!instructionsDirty) {
      setName(projectQuery.data.name);
      setInstructions(projectQuery.data.instructions ?? "");
    }
  }, [projectId, projectQuery.data, instructionsDirty, draftProjectId]);
  async function saveInstructions() {
    const project = projectQuery.data;
    const savingProjectId = projectId;
    if (!project || instructionsSaving) return;
    const next = instructions.trim();
    if (next === (project.instructions ?? "").trim()) return;
    setInstructionsSaving(true);
    try {
      const updated = await chatProjectsApi.updateChatProject(projectId, {
        instructions: next,
      });
      queryClient.setQueryData(["chat-projects", projectId], updated);
      setInstructionsDirty(false);
      await queryClient.invalidateQueries({ queryKey: ["chat-projects"] });
    } catch (error) {
      if (projectId === savingProjectId) setInstructions(project.instructions ?? "");
      toast.error(
        `保存项目指令失败：${error instanceof Error ? error.message : "请稍后再试"}`,
      );
    } finally {
      setInstructionsSaving(false);
    }
  }
  async function deleteProject() {
    const project = projectQuery.data;
    if (!project || !window.confirm(`确定永久删除项目“${project.name}”及其中的全部会话和工作文件夹吗？此操作不可恢复。`)) return;
    try {
      await chatProjectsApi.deleteChatProject(projectId);
      await queryClient.invalidateQueries({ queryKey: ["chat-projects"] });
      navigate("/chat");
    } catch (error) {
      toast.error(`删除项目失败：${error instanceof Error ? error.message : "请先停止运行中的对话后重试"}`);
    }
  }
  const send = (
    text: string,
    attachments: HomeAttachment[],
    isPlanningMode: boolean,
    isAppDevMode: boolean,
    selectedScenario: QuickScenario | null,
    model: string | null,
    thinkingEnabled?: boolean,
    reasoningLevel?: string,
    onUploadProgress?: (progress: number) => void,
    extras?: HomeSendExtras,
  ) =>
    createSession({
      text,
      attachments,
      isPlanningMode,
      isAppDevMode,
      selectedScenario,
      model,
      thinkingEnabled,
      reasoningLevel,
      onUploadProgress,
      kbIds: extras?.kbIds,
      chatProjectId: projectId,
    });
  async function saveProjectName() {
    const project = projectQuery.data;
    const next = name.trim();
    if (!project || projectNameSaving) return;
    if (!next || next === project.name) {
      setName(project.name);
      return;
    }
    setProjectNameSaving(true);
    try {
      const updated = await chatProjectsApi.updateChatProject(projectId, {
        name: next,
      });
      queryClient.setQueryData(["chat-projects", projectId], updated);
      await queryClient.invalidateQueries({ queryKey: ["chat-projects"] });
    } catch (error) {
      setName(project.name);
      toast.error(
        `保存项目名称失败：${error instanceof Error ? error.message : "请稍后再试"}`,
      );
    } finally {
      setProjectNameSaving(false);
    }
  }
  async function saveSessionTitle(session: SessionInfo) {
    if (titleSavingId) return;
    const next = titleDraft.trim();
    if (next === (session.intent ?? "").trim()) {
      setEditingSessionId(null);
      return;
    }
    setTitleSavingId(session.id);
    try {
      await sessionsApi.updateSession(session.id, { intent: next });
      useSessionStore.getState().updateSessionIntent(session.id, next);
      await queryClient.invalidateQueries({
        queryKey: ["chat-projects", "sessions", projectId],
      });
      setEditingSessionId(null);
    } catch (error) {
      toast.error(
        `保存会话标题失败：${error instanceof Error ? error.message : "请稍后再试"}`,
      );
    } finally {
      setTitleSavingId(null);
    }
  }
  async function moveSession(session: SessionInfo, targetProjectId: string | null) {
    await sessionsApi.updateSession(session.id, { chat_project_id: targetProjectId });
    useSessionStore.getState().patchSession(session.id, { chat_project_id: targetProjectId });
    await queryClient.invalidateQueries({ queryKey: ["chat-projects", "sessions", projectId] });
    await queryClient.invalidateQueries({ queryKey: ["chat-projects"] });
    await queryClient.invalidateQueries({ queryKey: ["sessions"] });
  }
  if (projectQuery.isPending)
    return (
      <div className="flex h-screen items-center justify-center">
        <Loader2 className="animate-spin" />
      </div>
    );
  if (projectQuery.isError)
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3">
        <p>项目加载失败，请检查网络</p>
        <button type="button" onClick={() => void projectQuery.refetch()}>
          重试
        </button>
      </div>
    );
  if (!projectQuery.data)
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3">
        <p>项目不存在</p>
        <button type="button" onClick={() => navigate("/chat")}>
          返回对话
        </button>
      </div>
    );
  const projectSessions =
    sessionsQuery.data?.pages.flatMap((page) => page.items) ?? [];
  return (
    <UnifiedShell
      variant="home"
      showHeader={false}
      sidebarMode={isCompactScreen ? sidebarMode : desktopSidebarMode}
      desktopSidebarMode={desktopSidebarMode}
      desktopSidebarExpandedSize={desktopSidebarExpandedSize}
      onSidebarModeChange={handleSidebarModeChange}
      onSidebarExpandedSizeChange={handleSidebarExpandedSizeChange}
    >
      <div className="relative flex h-full min-w-0 flex-1 flex-col">
        <main className="flex min-w-0 flex-1 flex-col overflow-y-auto bg-[hsl(var(--background))] px-6 py-8">
          <section className="mx-auto w-full max-w-4xl space-y-6">
            <header className="flex items-center gap-3">
              <div className="grid h-11 w-11 place-items-center rounded-xl bg-[hsl(var(--muted))]">
                <Folder size={20} />
              </div>
              <button type="button" aria-label="永久删除项目" title="永久删除项目" onClick={() => void deleteProject()} className="rounded-md p-2 text-destructive hover:bg-destructive/10"><Trash2 size={18} /></button>
              <input
                aria-label="项目名称"
                value={name}
                disabled={projectNameSaving}
                onChange={(event) => setName(event.target.value)}
                onBlur={() => void saveProjectName()}
                className="min-w-0 flex-1 bg-transparent text-2xl font-semibold outline-none"
              />
            </header>
            <section className="rounded-xl border p-4">
              <div className="mb-2 flex items-center justify-between">
                <h2 className="font-semibold">项目指令</h2>
                <button
                  type="button"
                  onClick={() => void saveInstructions()}
                  disabled={instructionsSaving}
                  className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-sm"
                >
                  <Save size={14} />
                  {instructionsSaving ? "保存中…" : "保存"}
                </button>
              </div>
              <textarea
                aria-label="项目指令"
                value={instructions}
                disabled={instructionsSaving}
                onChange={(event) => {
                  setInstructions(event.target.value);
                  setInstructionsDirty(true);
                }}
                placeholder="告诉智能体在这个项目中需要遵循的规则"
                maxLength={2000}
                className="min-h-32 w-full resize-y rounded-md border bg-transparent p-2 text-sm outline-none"
              />
              <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                留空并保存即可清空。
              </p>
            </section>
            <HomeInput onSend={send} />
            <PendingConnectorConfigHost />
            <div>
              <h2 className="mb-3 text-lg font-semibold">会话</h2>
              {sessionsQuery.isPending ? (
                <Loader2 className="animate-spin" />
              ) : sessionsQuery.isError ? (
                <div className="space-y-2 text-sm">
                  <p>会话加载失败，请检查网络</p>
                  <button
                    type="button"
                    onClick={() => void sessionsQuery.refetch()}
                    className="rounded-md border px-3 py-1.5"
                  >
                    重试
                  </button>
                </div>
              ) : projectSessions.length ? (
                <div className="space-y-1">
                  {projectSessions.map((session) => (
                    <HomeSessionItem
                      key={session.id}
                      session={session}
                      isActive={false}
                      isEditing={editingSessionId === session.id}
                      titleDraft={titleDraft}
                      titleSaving={titleSavingId === session.id}
                      onNavigate={() => navigate(`/chat/${session.id}`)}
                      onBeginEdit={() => {
                        setEditingSessionId(session.id);
                        setTitleDraft(session.intent ?? "");
                      }}
                      onCancelEdit={() => setEditingSessionId(null)}
                      onDraftChange={setTitleDraft}
                      onSaveTitle={() => saveSessionTitle(session)}
                      onTogglePin={async () => {
                        await useSessionStore
                          .getState()
                          .pinSession(session.id, !session.is_pinned);
                        await queryClient.invalidateQueries({
                          queryKey: ["chat-projects", "sessions", projectId],
                        });
                      }}
                      onConfirmDelete={async (deleteWorkspace) => {
                        await useSessionStore
                          .getState()
                          .deleteSession(session.id, { deleteWorkspace });
                        await queryClient.invalidateQueries({
                          queryKey: ["chat-projects", "sessions", projectId],
                        });
                        await queryClient.invalidateQueries({
                          queryKey: ["chat-projects"],
                        });
                      }}
                      currentProjectId={projectId}
                      onMove={(target) => moveSession(session, target)}
                    />
                  ))}
                  {sessionsQuery.hasNextPage ? (
                    <button
                      type="button"
                      onClick={() => void sessionsQuery.fetchNextPage()}
                      className="mt-2 w-full rounded-md border px-3 py-2 text-sm"
                    >
                      加载更多
                    </button>
                  ) : null}
                </div>
              ) : (
                <p className="text-sm text-[hsl(var(--muted-foreground))]">
                  还没有会话，从上面的输入框开始
                </p>
              )}
            </div>
          </section>
        </main>
        {/* 顶部右侧：贴在面板顶部的留白里，不随内容滚动，也不挤占项目名 */}
        <SiteVisitsBadge className="absolute top-3 right-4" />
      </div>
    </UnifiedShell>
  );
}
