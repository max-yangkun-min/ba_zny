import {
  chatGroupsApi,
  deleteSessionEverywhere,
  patchSessionCaches,
  pinSessionEverywhere,
  reconcileSidebarSessionPage,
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
import { useSidebarPreference } from "../components/layout/use-sidebar-preference";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@blade-hq/ui/composites/dialog";
import { Button } from "@blade-hq/ui/components/button";
import type { QuickScenario } from "@/agent";

export function ChatGroupPage() {
  const { groupId = "" } = useParams<{ groupId: string }>();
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
  const groupQuery = useQuery({
    queryKey: ["chat-groups", groupId],
    queryFn: () =>
      chatGroupsApi
        .listChatGroups()
        .then((items) => items.find((item) => item.id === groupId) ?? null),
    enabled: Boolean(groupId),
  });
  const sessionsQuery = useInfiniteQuery({
    queryKey: ["chat-groups", "sessions", groupId],
    queryFn: ({ pageParam }) =>
      reconcileSidebarSessionPage(sessionsApi.listSessionsPaginated({
        limit: 50,
        offset: pageParam,
        chat_group_id: groupId,
      })),
    initialPageParam: 0,
    getNextPageParam: (lastPage, pages) => {
      const loaded = pages.reduce(
        (total, page) => total + page.items.length,
        0,
      );
      return loaded < lastPage.total ? loaded : undefined;
    },
    enabled: Boolean(groupId),
  });
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteWorkspace, setDeleteWorkspace] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [name, setName] = useState("");
  const [groupNameSaving, setGroupNameSaving] = useState(false);
  const [instructions, setInstructions] = useState("");
  const [instructionsSaving, setInstructionsSaving] = useState(false);
  const [instructionsDirty, setInstructionsDirty] = useState(false);
  const [draftGroupId, setDraftGroupId] = useState<string | null>(null);
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState("");
  const [titleSavingId, setTitleSavingId] = useState<string | null>(null);
  useEffect(() => {
    if (!groupQuery.data) return;
    if (draftGroupId !== groupId) {
      setName(groupQuery.data.name);
      setInstructions(groupQuery.data.instructions ?? "");
      setInstructionsDirty(false);
      setDraftGroupId(groupId);
    } else if (!instructionsDirty) {
      setName(groupQuery.data.name);
      setInstructions(groupQuery.data.instructions ?? "");
    }
  }, [groupId, groupQuery.data, instructionsDirty, draftGroupId]);
  async function saveInstructions() {
    const group = groupQuery.data;
    const savingGroupId = groupId;
    if (!group || instructionsSaving) return;
    const next = instructions.trim();
    if (next === (group.instructions ?? "").trim()) return;
    setInstructionsSaving(true);
    try {
      const updated = await chatGroupsApi.updateChatGroup(groupId, {
        instructions: next,
      });
      queryClient.setQueryData(["chat-groups", groupId], updated);
      setInstructionsDirty(false);
      await queryClient.invalidateQueries({ queryKey: ["chat-groups"] });
    } catch (error) {
      if (groupId === savingGroupId) setInstructions(group.instructions ?? "");
      toast.error(
        `保存分组指令失败：${error instanceof Error ? error.message : "请稍后再试"}`,
      );
    } finally {
      setInstructionsSaving(false);
    }
  }
  async function deleteGroup() {
    const group = groupQuery.data;
    if (!group || deleting) return;
    setDeleting(true);
    try {
      await chatGroupsApi.deleteChatGroup(groupId, { deleteWorkspace });
      await queryClient.invalidateQueries({ queryKey: ["chat-groups"] });
      navigate("/chat");
    } catch (error) {
      toast.error(`删除分组失败：${error instanceof Error ? error.message : "请先停止运行中的对话后重试"}`);
    } finally {
      setDeleting(false);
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
      chatGroupId: groupId,
    });
  async function saveGroupName() {
    const group = groupQuery.data;
    const next = name.trim();
    if (!group || groupNameSaving) return;
    if (!next || next === group.name) {
      setName(group.name);
      return;
    }
    setGroupNameSaving(true);
    try {
      const updated = await chatGroupsApi.updateChatGroup(groupId, {
        name: next,
      });
      queryClient.setQueryData(["chat-groups", groupId], updated);
      await queryClient.invalidateQueries({ queryKey: ["chat-groups"] });
    } catch (error) {
      setName(group.name);
      toast.error(
        `保存分组名称失败：${error instanceof Error ? error.message : "请稍后再试"}`,
      );
    } finally {
      setGroupNameSaving(false);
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
      patchSessionCaches(session.id, { intent: next });
      await queryClient.invalidateQueries({
        queryKey: ["chat-groups", "sessions", groupId],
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
  async function moveSession(session: SessionInfo, targetGroupId: string | null) {
    const updated = await sessionsApi.updateSession(session.id, { chat_group_id: targetGroupId });
    patchSessionCaches(session.id, updated);
    await queryClient.invalidateQueries({ queryKey: ["chat-groups", "sessions", groupId] });
    await queryClient.invalidateQueries({ queryKey: ["chat-groups"] });
    await queryClient.invalidateQueries({ queryKey: ["sessions"] });
  }
  if (groupQuery.isPending)
    return (
      <div className="flex h-screen items-center justify-center">
        <Loader2 className="animate-spin" />
      </div>
    );
  if (groupQuery.isError)
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3">
        <p>分组加载失败，请检查网络</p>
        <button type="button" onClick={() => void groupQuery.refetch()}>
          重试
        </button>
      </div>
    );
  if (!groupQuery.data)
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3">
        <p>分组不存在</p>
        <button type="button" onClick={() => navigate("/chat")}>
          返回对话
        </button>
      </div>
    );
  const groupSessions =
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
              <button type="button" aria-label="永久删除分组" title="永久删除分组" onClick={() => { setDeleteWorkspace(false); setDeleteOpen(true); }} className="rounded-md p-2 text-destructive hover:bg-destructive/10"><Trash2 size={18} /></button>
              <input
                aria-label="分组名称"
                value={name}
                disabled={groupNameSaving}
                onChange={(event) => setName(event.target.value)}
                onBlur={() => void saveGroupName()}
                className="min-w-0 flex-1 bg-transparent text-2xl font-semibold outline-none"
              />
            </header>
            <section className="rounded-xl border p-4">
              <div className="mb-2 flex items-center justify-between">
                <h2 className="font-semibold">分组指令</h2>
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
                aria-label="分组指令"
                value={instructions}
                disabled={instructionsSaving}
                onChange={(event) => {
                  setInstructions(event.target.value);
                  setInstructionsDirty(true);
                }}
                placeholder="告诉智能体在这个分组中需要遵循的规则"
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
              ) : groupSessions.length ? (
                <div className="space-y-1">
                  {groupSessions.map((session) => (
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
                        await pinSessionEverywhere(session.id, !session.is_pinned);
                        await queryClient.invalidateQueries({
                          queryKey: ["chat-groups", "sessions", groupId],
                        });
                      }}
                      onConfirmDelete={async (deleteWorkspace) => {
                        await deleteSessionEverywhere(session.id, { deleteWorkspace });
                        // 旧的 deleteSession 删掉当前会话时会切到下一个会话或清空当前会话；
                        // 会话缓存版只管数据，界面状态在这里保持（没有全量列表了，从本页已加载的会话里挑）。
                        const sessionStore = useSessionStore.getState();
                        if (sessionStore.activeSessionId === session.id) {
                          const nextId = groupSessions.find((item) => item.id !== session.id)?.id;
                          if (nextId) sessionStore.setActiveSession(nextId);
                          else sessionStore.clearActiveSession();
                        }
                        await queryClient.invalidateQueries({
                          queryKey: ["chat-groups", "sessions", groupId],
                        });
                        await queryClient.invalidateQueries({
                          queryKey: ["chat-groups"],
                        });
                      }}
                      currentGroupId={groupId}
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
      </div>
      <Dialog open={deleteOpen} onOpenChange={(open) => { if (!deleting) setDeleteOpen(open); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>删除分组“{groupQuery.data?.name}”？</DialogTitle>
            <DialogDescription>分组和其中的全部对话将被删除，无法恢复。默认保留工作文件。</DialogDescription>
          </DialogHeader>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={deleteWorkspace} disabled={deleting} onChange={(event) => setDeleteWorkspace(event.target.checked)} />
            <span>同时删除工作文件。使用共享目录的其他会话也会失去这些文件。</span>
          </label>
          <DialogFooter>
            <Button variant="outline" disabled={deleting} onClick={() => setDeleteOpen(false)}>取消</Button>
            <Button variant="destructive" disabled={deleting} onClick={() => void deleteGroup()}>{deleting ? "正在删除…" : "删除"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </UnifiedShell>
  );
}
