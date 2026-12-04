import { useChatGroupsEnabled } from "@/agent/hooks/use-chat-groups-enabled"
import { getSessionTitleWithoutInternalId, withPersonalAgentIntentPrefix } from "@/components/session/session-list-utils"
import { sessionListQueryOptions } from "@/lib/session-list-query"
import {
  chatGroupsApi,
  deleteSessionEverywhere,
  patchSessionCaches,
  pinSessionEverywhere,
  reconcileSidebarSessionPage,
  sessionsApi,
  useAuthStore,
  type SessionInfo,
} from "@/agent"
import type { TopicAssetRef } from "@blade-hq/agent-client"
import type { ChatGroupAsset } from "@blade-hq/agent-client/internal"
import { MarkdownContent } from "@blade-hq/agent-react"
import { Button } from "@blade-hq/ui/composites/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@blade-hq/ui/composites/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@blade-hq/ui/composites/dropdown-menu"
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query"
import { Folder, Loader2, LogOut, MessageSquarePlus, MoreHorizontal, Pencil, Trash2 } from "lucide-react"
import { useCallback, useState } from "react"
import { toast } from "sonner"
import { Redirect, useLocation, useParams } from "wouter"
import { TopicAssets, TopicAssetPreview } from "../components/chat-groups/TopicAssets"
import { TopicMembers } from "../components/chat-groups/TopicMembers"
import { HomeInput } from "../components/home/HomeInput"
import { TopicAddToChat } from "../components/chat-groups/TopicAddToChat"
import { TopicTasks } from "../components/chat-groups/TopicTasks"
import {
  topicAssetsKey,
  topicButtonClass,
  topicInputClass,
  topicRoleName,
} from "../components/chat-groups/topic-utils"
import { HomeSessionItem } from "../components/home/HomeSessionItem"
import { useCreateSession, createSessionInGroupAndEnter } from "../components/home/use-create-session"

export function ChatGroupPage() {
  const { groupId = "" } = useParams<{ groupId: string }>()
  const groupsEnabled = useChatGroupsEnabled()
  if (!groupsEnabled) return <Redirect to="/chat" replace />
  return <ChatGroupContent key={groupId} groupId={groupId} />
}

function ChatGroupContent({ groupId }: { groupId: string }) {
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const userId = useAuthStore((state) => state.user?.id)
  const groupQuery = useQuery({
    queryKey: ["chat-groups", groupId],
    refetchOnWindowFocus: true,
    queryFn: () =>
      chatGroupsApi.listChatGroups().then((groups) => groups.find((group) => group.id === groupId) ?? null),
    enabled: Boolean(groupId),
  })
  const sessionsQuery = useInfiniteQuery({
    ...sessionListQueryOptions,
    queryKey: ["chat-groups", "sessions", groupId],
    refetchOnWindowFocus: true,
    queryFn: ({ pageParam }) =>
      reconcileSidebarSessionPage(
        sessionsApi.listSessionsPaginated({ limit: 50, offset: pageParam, chat_group_id: groupId }),
      ),
    initialPageParam: 0,
    getNextPageParam: (lastPage, pages) => {
      const loaded = pages.reduce((total, page) => total + page.items.length, 0)
      return loaded < lastPage.total ? loaded : undefined
    },
    enabled: Boolean(groupQuery.data),
  })
  const assetsQuery = useQuery({
    queryKey: topicAssetsKey(groupId),
    refetchOnWindowFocus: true,
    queryFn: () => chatGroupsApi.listAssets(groupId),
    enabled: Boolean(groupQuery.data),
  })
  const [editingName, setEditingName] = useState(false)
  const [name, setName] = useState("")
  const [nameSaving, setNameSaving] = useState(false)
  const [editingIntro, setEditingIntro] = useState(false)
  const [intro, setIntro] = useState("")
  const [introSaving, setIntroSaving] = useState(false)
  const [introExpanded, setIntroExpanded] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deleteWorkspace, setDeleteWorkspace] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [leaveOpen, setLeaveOpen] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const [creating, setCreating] = useState(false)
  const [selectedAsset, setSelectedAsset] = useState<ChatGroupAsset | null>(null)
  const createSession = useCreateSession()
  const [insertion, setInsertion] = useState<{ text?: string; asset?: TopicAssetRef } | null>(null)
  const consumeInsertion = useCallback(() => setInsertion(null), [])
  const addText = (text: string) => setInsertion({ text })
  const addAsset = (asset: ChatGroupAsset) => setInsertion({ asset: { topic_id: groupId, path: asset.path } })
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null)
  const [titleDraft, setTitleDraft] = useState("")
  const [titleSavingId, setTitleSavingId] = useState<string | null>(null)
  const group = groupQuery.data
  const sessions = sessionsQuery.data?.pages.flatMap((page) => page.items) ?? []
  const canEdit = group?.role === "owner" || group?.role === "editor"
  const preview =
    selectedAsset && assetsQuery.data
      ? (assetsQuery.data.items.find((asset) => asset.path === selectedAsset.path && !asset.is_dir) ?? null)
      : selectedAsset

  async function saveGroup(field: "name" | "instructions") {
    if (!group || (field === "name" ? nameSaving : introSaving)) return
    const value = field === "name" ? name.trim() : intro.trim()
    if (field === "name" && !value) return
    const setSaving = field === "name" ? setNameSaving : setIntroSaving
    setSaving(true)
    try {
      const updated = await chatGroupsApi.updateChatGroup(groupId, { [field]: value })
      queryClient.setQueryData(["chat-groups", groupId], updated)
      if (field === "name") setEditingName(false)
      else setEditingIntro(false)
      await queryClient.invalidateQueries({ queryKey: ["chat-groups"] })
    } catch (error) {
      toast.error(`保存失败：${error instanceof Error ? error.message : "请重试"}`)
    } finally {
      setSaving(false)
    }
  }
  async function deleteGroup() {
    if (deleting) return
    setDeleting(true)
    try {
      await chatGroupsApi.deleteChatGroup(groupId, { deleteWorkspace })
      await queryClient.invalidateQueries({ queryKey: ["chat-groups"] })
      await queryClient.invalidateQueries({ queryKey: ["sessions"] })
      navigate("/chat")
    } catch (error) {
      toast.error(`删除工作空间失败：${error instanceof Error ? error.message : "请先停止运行中的对话后重试"}`)
    } finally {
      setDeleting(false)
    }
  }
  async function leaveGroup() {
    if (leaving || !userId) return
    setLeaving(true)
    try {
      await chatGroupsApi.removeMember(groupId, userId)
      await queryClient.invalidateQueries({ queryKey: ["chat-groups"] })
      await queryClient.invalidateQueries({ queryKey: ["sessions"] })
      navigate("/chat")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "退出失败，请重试")
    } finally {
      setLeaving(false)
    }
  }
  async function newConversation() {
    if (creating) return
    setCreating(true)
    try {
      await createSessionInGroupAndEnter(groupId, (id) => navigate(`/chat/${id}`))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "新建对话失败，请重试")
    } finally {
      setCreating(false)
    }
  }
  async function saveSessionTitle(session: SessionInfo) {
    if (titleSavingId) return
    setTitleSavingId(session.id)
    try {
      const updated = await sessionsApi.updateSession(session.id, { intent: withPersonalAgentIntentPrefix(session, titleDraft) })
      patchSessionCaches(session.id, updated)
      setEditingSessionId(null)
      await queryClient.invalidateQueries({ queryKey: ["chat-groups", "sessions", groupId] })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "保存失败")
    } finally {
      setTitleSavingId(null)
    }
  }
  async function moveSession(session: SessionInfo, target: string | null) {
    const updated = await sessionsApi.updateSession(session.id, { chat_group_id: target })
    patchSessionCaches(session.id, updated)
    await queryClient.invalidateQueries({ queryKey: ["chat-groups"] })
    await queryClient.invalidateQueries({ queryKey: ["sessions"] })
  }

  if (groupQuery.isPending)
    return (
      <div className="grid h-full place-items-center">
        <Loader2 className="animate-spin" aria-label="加载工作空间中" />
      </div>
    )
  if (groupQuery.isError)
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3">
        <p>工作空间加载失败，请检查网络</p>
        <Button className={topicButtonClass} onClick={() => void groupQuery.refetch()}>
          重试
        </Button>
      </div>
    )
  if (!group)
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3">
        <p>工作空间不存在或你已不再是协作者</p>
        <Button className={topicButtonClass} onClick={() => navigate("/chat")}>
          返回对话
        </Button>
      </div>
    )

  return (
    <>
      <main className="h-full min-w-0 flex-1 overflow-y-auto bg-background p-4 md:p-6 xl:p-8">
        <div
          className={`mx-auto grid min-h-full w-full gap-6 ${preview ? "max-w-[1600px] xl:grid-cols-[minmax(0,1fr)_18rem_minmax(20rem,1fr)]" : "max-w-6xl lg:grid-cols-[minmax(0,1fr)_20rem]"}`}
        >
          <div className="flex min-w-0 flex-col gap-8">
            <header className="flex items-center gap-3">
              <span className="grid size-10 shrink-0 place-items-center rounded-xl border border-border bg-card">
                <Folder size={20} />
              </span>
              {canEdit && editingName ? (
                <form
                  className="flex min-w-0 flex-1 gap-2"
                  onSubmit={(event) => {
                    event.preventDefault()
                    void saveGroup("name")
                  }}
                >
                  <input
                    ref={(element) => {
                      element?.focus()
                    }}
                    aria-label="工作空间名称"
                    maxLength={80}
                    required
                    value={name}
                    disabled={nameSaving}
                    onChange={(event) => setName(event.target.value)}
                    className={topicInputClass}
                  />
                  <Button type="submit" className={topicButtonClass} disabled={nameSaving || !name.trim()}>
                    {nameSaving ? "保存中…" : "保存"}
                  </Button>
                  <Button
                    type="button"
                    className={topicButtonClass}
                    disabled={nameSaving}
                    onClick={() => setEditingName(false)}
                  >
                    取消
                  </Button>
                </form>
              ) : (
                <>
                  <div className="min-w-0 flex-1">
                    <h1 className="break-words text-xl font-semibold">{group.name}</h1>
                    <p className="mt-1 text-xs text-muted-foreground">{topicRoleName[group.role]}</p>
                  </div>
                  {canEdit ? (
                    <Button
                      aria-label="编辑工作空间名称"
                      title="编辑工作空间名称"
                      className="rounded p-2 text-muted-foreground hover:bg-accent"
                      onClick={() => {
                        setName(group.name)
                        setEditingName(true)
                      }}
                    >
                      <Pencil size={16} />
                    </Button>
                  ) : null}
                </>
              )}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    aria-label="工作空间更多操作"
                    className="rounded p-2 text-muted-foreground hover:bg-accent"
                  >
                    <MoreHorizontal size={18} />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {group.role === "owner" ? (
                    <DropdownMenuItem
                      className="text-destructive"
                      onSelect={() => {
                        setDeleteWorkspace(false)
                        setDeleteOpen(true)
                      }}
                    >
                      <Trash2 size={15} />
                      删除工作空间
                    </DropdownMenuItem>
                  ) : (
                    <DropdownMenuItem onSelect={() => setLeaveOpen(true)}>
                      <LogOut size={15} />
                      退出工作空间
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </header>
            <section className="hover-row space-y-3 [--hover-row-surface:hsl(var(--background))]" aria-label="工作空间介绍">
              {group.instructions && !editingIntro ? <TopicAddToChat onAdd={() => addText(group.instructions!)} /> : null}
              <h2 className="text-base font-semibold">介绍</h2>
              {canEdit && editingIntro ? (
                <div className="space-y-2">
                  <textarea
                    aria-label="工作空间介绍"
                    maxLength={2000}
                    rows={8}
                    value={intro}
                    disabled={introSaving}
                    onChange={(event) => setIntro(event.target.value)}
                    className={topicInputClass}
                  />
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs text-muted-foreground">{intro.length}/2000</span>
                    <div className="flex gap-2">
                      <Button
                        className={topicButtonClass}
                        disabled={introSaving}
                        onClick={() => setEditingIntro(false)}
                      >
                        取消
                      </Button>
                      <Button
                        className={topicButtonClass}
                        disabled={introSaving}
                        onClick={() => void saveGroup("instructions")}
                      >
                        {introSaving ? "保存中…" : "保存"}
                      </Button>
                    </div>
                  </div>
                </div>
              ) : group.instructions ? (
                <div className={`text-sm ${introExpanded ? "" : "max-h-36 overflow-hidden"}`}>
                  <MarkdownContent>{group.instructions}</MarkdownContent>
                </div>
              ) : (
                <p className="py-3 text-sm text-muted-foreground">
                  {canEdit ? "介绍这个工作空间的目标、背景和工作要求" : "还没有工作空间介绍"}
                </p>
              )}
              {!(canEdit && editingIntro) ? (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                  {group.instructions ? (
                    <Button
                      className="text-xs text-muted-foreground hover:text-foreground"
                      aria-expanded={introExpanded}
                      onClick={() => setIntroExpanded((value) => !value)}
                    >
                      {introExpanded ? "收起" : "展开全文"}
                    </Button>
                  ) : null}
                  <span className="text-xs text-muted-foreground">会提供给助手作为上下文</span>
                  {canEdit ? (
                    <Button
                      className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
                      onClick={() => {
                        setIntro(group.instructions ?? "")
                        setEditingIntro(true)
                      }}
                    >
                      <Pencil size={14} />
                      编辑
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </section>
            <section className="flex-1 space-y-3 rounded-xl border border-border bg-card p-4" aria-label="我的对话">
              <h2 className="font-semibold">#{group.name}的会话</h2>
              <p className="text-xs text-muted-foreground">只有你能看到这里的对话</p>
              {sessionsQuery.isPending ? (
                <Loader2 className="animate-spin" size={16} />
              ) : sessionsQuery.isError ? (
                <div className="space-y-2 text-sm">
                  <p>对话加载失败</p>
                  <Button className={topicButtonClass} onClick={() => void sessionsQuery.refetch()}>
                    重试
                  </Button>
                </div>
              ) : sessions.length ? (
                <div className="space-y-1 [--hover-row-surface:hsl(var(--card))]">
                  {sessions.map((session) => (
                    <HomeSessionItem
                      key={session.id}
                      compact
                      session={session}
                      isActive={false}
                      isEditing={editingSessionId === session.id}
                      titleDraft={titleDraft}
                      titleSaving={titleSavingId === session.id}
                      onNavigate={() => navigate(`/chat/${session.id}`)}
                      onBeginEdit={() => {
                        setEditingSessionId(session.id)
                        setTitleDraft(getSessionTitleWithoutInternalId(session, ""))
                      }}
                      onCancelEdit={() => setEditingSessionId(null)}
                      onDraftChange={setTitleDraft}
                      onSaveTitle={() => saveSessionTitle(session)}
                      onTogglePin={async () => {
                        await pinSessionEverywhere(session.id, !session.is_pinned)
                        await queryClient.invalidateQueries({
                          queryKey: ["chat-groups", "sessions", groupId],
                        })
                      }}
                      onConfirmDelete={async (deleteWorkspace) => {
                        await deleteSessionEverywhere(session.id, { deleteWorkspace })
                        await queryClient.invalidateQueries({ queryKey: ["chat-groups"] })
                      }}
                      currentGroupId={groupId}
                      onMove={(target) => moveSession(session, target)}
                      onReference={() => addText(`${getSessionTitleWithoutInternalId(session, "新会话")} (/chat/${session.id})`)}
                    />
                  ))}
                  {sessionsQuery.hasNextPage ? (
                    <Button
                      className={`${topicButtonClass} w-full`}
                      disabled={sessionsQuery.isFetchingNextPage}
                      onClick={() => void sessionsQuery.fetchNextPage()}
                    >
                      {sessionsQuery.isFetchingNextPage ? "加载中…" : "加载更多"}
                    </Button>
                  ) : null}
                </div>
              ) : (
                <p className="py-3 text-center text-sm text-muted-foreground">还没有自己的对话</p>
              )}
              <Button
                className={`${topicButtonClass} w-full`}
                disabled={creating}
                onClick={() => void newConversation()}
              >
                {creating ? <Loader2 size={15} className="animate-spin" /> : <MessageSquarePlus size={15} />}
                在本工作空间下新建对话
              </Button>
            </section>
            <div className="sticky bottom-0 z-10 bg-background pt-4">
              <HomeInput fixedTopicId={groupId} insertion={insertion} onInsertionConsumed={consumeInsertion}
                onSend={(text, attachments, isPlanningMode, isAppDevMode, model, thinkingEnabled, reasoningLevel, onUploadProgress, extras) => createSession({ text, attachments, isPlanningMode, isAppDevMode, model, thinkingEnabled, reasoningLevel, onUploadProgress, ...extras, chatGroupId: groupId })} />
            </div>
          </div>
          <aside className="min-w-0 space-y-5">
            <TopicMembers groupId={groupId} memberRole={group.role} memberCount={group.member_count} />
            <TopicTasks groupId={groupId} memberRole={group.role} onReference={(task) => addText(`#${task.number} ${task.title}\n${task.description || ""}`.trim())} />
            <TopicAssets
              groupId={groupId}
              memberRole={group.role}
              selectedPath={preview?.path ?? null}
              onOpen={setSelectedAsset}
              onReference={addAsset}
            />
          </aside>
          {preview ? (
            <TopicAssetPreview
              key={`${groupId}:${preview.path}`}
              groupId={groupId}
              asset={preview}
              onClose={() => setSelectedAsset(null)}
              onReference={() => addAsset(preview)}
              onReferenceText={addText}
              referencing={false}
            />
          ) : null}
        </div>
      </main>
      <Dialog
        open={deleteOpen}
        onOpenChange={(open) => {
          if (!deleting) setDeleteOpen(open)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>删除工作空间“{group.name}”？</DialogTitle>
            <DialogDescription>
              工作空间、共享资产、任务及你在此工作空间下的对话将被删除，无法恢复。其他协作者的对话会保留并解除关联。
            </DialogDescription>
          </DialogHeader>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              checked={deleteWorkspace}
              disabled={deleting}
              onChange={(event) => setDeleteWorkspace(event.target.checked)}
            />
            <span>同时删除我在此工作空间下的私人工作文件。默认保留。</span>
          </label>
          <DialogFooter>
            <Button className={topicButtonClass} disabled={deleting} onClick={() => setDeleteOpen(false)}>
              取消
            </Button>
            <Button
              className={`${topicButtonClass} text-destructive`}
              disabled={deleting}
              onClick={() => void deleteGroup()}
            >
              {deleting ? "删除中…" : "删除工作空间"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={leaveOpen}
        onOpenChange={(open) => {
          if (!leaving) setLeaveOpen(open)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>退出工作空间“{group.name}”？</DialogTitle>
            <DialogDescription>
              你的对话和私人工作文件会保留，对话将解除工作空间关联。退出后无法访问共享介绍、任务和资产。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button className={topicButtonClass} disabled={leaving} onClick={() => setLeaveOpen(false)}>
              取消
            </Button>
            <Button className={topicButtonClass} disabled={leaving} onClick={() => void leaveGroup()}>
              {leaving ? "退出中…" : "退出工作空间"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
