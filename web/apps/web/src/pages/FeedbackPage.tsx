import { FEEDBACK_KINDS, feedbackKindLabel, type FeedbackKind } from "@/lib/feedback-kinds"
import { FeedbackConversationDialog } from "@/components/admin/FeedbackConversationDialog"
import { getAuthedUrl, apiFetch } from "@/agent/api/client"
import { Button } from "@blade-hq/ui/components/button"
import { Input } from "@blade-hq/ui/components/input"
import { Textarea } from "@blade-hq/ui/components/textarea"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowLeft, ImagePlus, Link2, Loader2, MessageSquarePlus, Send, X } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { useIsMobile } from "@/hooks/use-is-mobile"
import { feedbackKeys } from "@/lib/feedback-keys"
import { copyToClipboard } from "@/lib/utils"
import { toast } from "sonner"

/**
 * 问题反馈。
 *
 * 用户在这里提单、补图和跟进；管理员在运营中心的同名分组里看全部并回复。
 * 反馈不走智能体会话——它本来就是要人来回答的，不需要助手先猜一遍，也不该
 * 混进用户自己的对话时间线。
 */

export interface FeedbackAttachment {
  id: string
  filename: string
  mime: string
  size: number
}

export interface FeedbackMessage {
  id: string
  thread_id: string
  author_id: string
  author_name: string
  author_role: "user" | "admin"
  body: string
  created_at: string
  attachments: FeedbackAttachment[]
}

export interface FeedbackThread {
  id: string
  user_id: string
  user_name: string
  title: string
  status: "open" | "closed"
  message_count: number
  unread_for_user: number
  unread_for_admin: number
  created_at: string
  last_message_at: string
  updated_at: string
  /** 出问题的页面地址，选填；没填时是空串。 */
  page_url: string
  kind?: FeedbackKind | null
  session_id?: string | null
}

export interface FeedbackThreadDetail extends FeedbackThread {
  messages: FeedbackMessage[]
}

interface FeedbackList {
  items: FeedbackThread[]
  unread: number
  total: number
  page: number
  page_size: number
  kind_counts?: Partial<Record<FeedbackKind, number>>
}

//: 一页多少条。与后端默认值一致；分页在服务端做，所以这个数字改了不会截断数据。
const PAGE_SIZE = 20

// 列表、详情、侧栏徽标三支 key 的定义与理由见 lib/feedback-keys.ts。
const feedbackListKey = feedbackKeys.list
const feedbackDetailKey = feedbackKeys.detail

const MAX_IMAGES = 5
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const ACCEPTED_IMAGE_TYPES = "image/jpeg,image/png,image/gif,image/webp"

function pageWindow(current: number, totalPages: number): Array<number | "gap"> {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, index) => index + 1)
  }
  const wanted = [...new Set([1, totalPages, current - 1, current, current + 1])]
    .filter((page) => page >= 1 && page <= totalPages)
    .sort((a, b) => a - b)
  const result: Array<number | "gap"> = []
  let previous = 0
  for (const page of wanted) {
    if (previous && page - previous > 1) result.push("gap")
    result.push(page)
    previous = page
  }
  return result
}

/** 列表底部翻页。条数与当前页都来自服务端，不在前端猜还剩多少。 */
function FeedbackPager({
  page,
  pageSize,
  total,
  onPage,
}: {
  page: number
  pageSize: number
  total: number
  onPage: (page: number) => void
}) {
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const pagerButton =
    "grid h-7 min-w-7 place-items-center rounded border border-border px-2 text-xs disabled:opacity-40"
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
      <span>
        共 {total} 条 · 第 {page} / {totalPages} 页
      </span>
      <nav className="flex items-center gap-1" aria-label="反馈分页">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={pagerButton}
          disabled={page <= 1}
          onClick={() => onPage(page - 1)}
        >
          上一页
        </Button>
        {pageWindow(page, totalPages).map((item, index) =>
          item === "gap" ? (
            <span key={`gap-${index}`} className="px-1">
              …
            </span>
          ) : (
            <Button
              key={item}
              type="button"
              variant={item === page ? "secondary" : "ghost"}
              size="sm"
              aria-current={item === page ? "page" : undefined}
              className={pagerButton}
              onClick={() => onPage(item)}
            >
              {item}
            </Button>
          ),
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={pagerButton}
          disabled={page >= totalPages}
          onClick={() => onPage(page + 1)}
        >
          下一页
        </Button>
      </nav>
    </div>
  )
}

/** 只把 http(s) 当可点链接：后端也做同样校验，这里避免把 javascript: 渲染成链接。 */
function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    return parsed.protocol === "http:" || parsed.protocol === "https:"
  } catch {
    return false
  }
}

function formatTime(value: string) {
  return new Intl.DateTimeFormat("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value))
}

/**
 * 一条反馈的独立链接。后端通知里发出去的也是同一个形状，打开就落到这条反馈上。
 *
 * 链接里不带 token：反馈页要求登录，接收方用自己的浏览器打开即可。
 */
export function feedbackThreadUrl(threadId: string): string {
  return new URL(`/feedback?thread=${encodeURIComponent(threadId)}`, window.location.origin)
    .toString()
}

/** 管理员看这条反馈的地址，和通知里发出去的形状一致。 */
export function adminFeedbackThreadUrl(threadId: string): string {
  return new URL(
    `/admin?tab=feedback&thread=${encodeURIComponent(threadId)}`,
    window.location.origin,
  ).toString()
}

function threadFromUrl(): string | null {
  if (typeof window === "undefined") return null
  return new URLSearchParams(window.location.search).get("thread")
}

/** 让地址栏跟上当前打开的反馈，这样刷新、复制地址都还在同一条上。 */
function syncThreadUrl(threadId: string | null, admin = false) {
  if (typeof window === "undefined") return
  const url = new URL(window.location.href)
  if (admin) url.searchParams.set("tab", "feedback")
  if (threadId) url.searchParams.set("thread", threadId)
  else url.searchParams.delete("thread")
  window.history.replaceState(window.history.state, "", url)
}

export function feedbackAttachmentUrl(threadId: string, attachmentId: string) {
  return getAuthedUrl(`/api/feedback/${threadId}/attachments/${attachmentId}`)
}

export function adminFeedbackAttachmentUrl(threadId: string, attachmentId: string) {
  return getAuthedUrl(`/api/admin/feedback/${threadId}/attachments/${attachmentId}`)
}

/** 表单提交统一走 FormData：一条反馈就是"文字 + 若干图片"，不需要额外协议。 */
function feedbackForm(body: string, files: File[], pageUrl = "") {
  const form = new FormData()
  form.append("body", body)
  // 选填：空串也发过去，服务端按"没填"处理，省得两边对空值的含义有分歧。
  form.append("page_url", pageUrl)
  for (const file of files) form.append("files", file, file.name)
  return form
}

export async function createFeedback(
  body: string,
  files: File[],
  pageUrl = "",
  options?: { kind: FeedbackKind; sessionId?: string },
) {
  const form = feedbackForm(body, files, pageUrl)
  if (options?.kind) form.append("kind", options.kind)
  if (options?.sessionId) form.append("session_id", options.sessionId)
  return apiFetch<{ thread_id: string; message_id: string }>("/api/feedback", {
    method: "POST",
    body: form,
  })
}

export async function replyFeedback(threadId: string, body: string, files: File[]) {
  return apiFetch<FeedbackMessage>(`/api/feedback/${threadId}/messages`, {
    method: "POST",
    body: feedbackForm(body, files),
  })
}

export function ImagePicker({
  files,
  onChange,
  disabled,
}: {
  files: File[]
  onChange: (files: File[]) => void
  disabled?: boolean
}) {
  const input = useRef<HTMLInputElement>(null)
  const [error, setError] = useState("")

  function add(selected: FileList | null) {
    if (!selected?.length) return
    const next = [...files]
    // 先按当前选择判定，收集问题后再决定要不要显示。这里不能在中途 set 完又在
    // 末尾无条件清空——那样被拒绝的文件会凭空消失，用户完全不知道发生了什么。
    const problems: string[] = []
    for (const file of Array.from(selected)) {
      if (next.length >= MAX_IMAGES) {
        problems.push(`最多 ${MAX_IMAGES} 张图片`)
        break
      }
      if (file.size > MAX_IMAGE_BYTES) {
        problems.push(`${file.name} 超过 ${MAX_IMAGE_BYTES / (1024 * 1024)}MB`)
        continue
      }
      next.push(file)
    }
    setError(problems.join("；"))
    onChange(next)
    if (input.current) input.current.value = ""
  }

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        {files.map((file, index) => (
          <span
            key={`${file.name}-${index}`}
            className="inline-flex max-w-[12rem] items-center gap-1 rounded-md border border-border bg-muted px-2 py-1 text-xs"
          >
            <span className="truncate">{file.name}</span>
            <button
              type="button"
              aria-label={`移除 ${file.name}`}
              className="shrink-0 text-muted-foreground hover:text-foreground"
              disabled={disabled}
              onClick={() => onChange(files.filter((_, i) => i !== index))}
            >
              <X size={12} />
            </button>
          </span>
        ))}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="gap-1 text-xs text-muted-foreground"
          disabled={disabled || files.length >= MAX_IMAGES}
          onClick={() => input.current?.click()}
        >
          <ImagePlus size={14} aria-hidden="true" />
          图片
        </Button>
        <input
          ref={input}
          type="file"
          accept={ACCEPTED_IMAGE_TYPES}
          multiple
          className="hidden"
          onChange={(event) => add(event.target.files)}
        />
      </div>
      {error ? (
        <p className="text-xs text-[hsl(var(--destructive))]" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  )
}

/**
 * 反馈工作区：左侧列表 + 右侧预览，两边共用一套分页与选中状态。
 *
 * 用户页和运营中心用的是同一份布局，差别只有取数地址、状态筛选和回复身份。
 * 窄屏没有第二栏的余地，退回"列表 → 详情（带返回）"的单栏流。
 */
export function FeedbackWorkspace({ admin = false, sessionId }: { admin?: boolean; sessionId?: string }) {
  const client = useQueryClient()
  const isMobile = useIsMobile()
  const [page, setPage] = useState(1)
  const [kind, setKind] = useState<FeedbackKind | "">("")
  const [status, setStatus] = useState<"" | "open" | "closed">("")
  const [selected, setSelected] = useState<string | null>(() => threadFromUrl())
  const [composing, setComposing] = useState(false)

  const listQuery = useQuery({
    queryKey: [...feedbackListKey(admin), ...(admin ? [status, kind] : []), page],
    queryFn: () => {
      if (!admin) return apiFetch<FeedbackList>(`/api/feedback?page=${page}&page_size=${PAGE_SIZE}`)
      const query = new URLSearchParams({ page: String(page), page_size: String(PAGE_SIZE) })
      if (status) query.set("status", status)
      if (kind) query.set("kind", kind)
      return apiFetch<FeedbackList>(`/api/admin/feedback?${query.toString()}`)
    },
  })

  const items = listQuery.data?.items ?? []
  const total = listQuery.data?.total ?? 0
  const unread = listQuery.data?.unread ?? 0
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))

  // 关掉列表里最后一条（或换筛选后条数变少）会让当前页超出范围，页面变成空白、
  // 只剩翻页器。这里把页码收回最后一页，不要留一个"看起来没有数据"的界面。
  useEffect(() => {
    if (listQuery.isSuccess && page > totalPages) setPage(totalPages)
  }, [listQuery.isSuccess, page, totalPages])

  const select = (threadId: string | null) => {
    setSelected(threadId)
    syncThreadUrl(threadId, admin)
  }

  const listPane = (
    <section className={`flex min-h-0 flex-col gap-3 ${isMobile ? "flex-1" : "w-[22rem] shrink-0"}`}>
      <header className="flex shrink-0 items-start justify-between gap-2">
        <div className="min-w-0">
          <h1 className="flex items-center gap-2 text-base font-semibold">
            {admin ? "用户反馈" : "意见反馈"}
            {unread > 0 ? (
              <span
                className="rounded-full bg-[hsl(var(--destructive))] px-1.5 py-0.5 text-[10px] font-medium leading-none text-white"
                aria-label={`${unread} 条未读`}
              >
                {unread}
              </span>
            ) : null}
          </h1>
          <p className="mt-1 text-xs text-muted-foreground">
            {admin ? "所有用户提交的问题，选中即可回复。" : "遇到问题或想提建议，写在这里。"}
          </p>
        </div>
        {admin ? null : (
          <Button
            type="button"
            size="sm"
            className="shrink-0 gap-1.5"
            onClick={() => {
              setComposing(true)
              select(null)
            }}
          >
            <MessageSquarePlus size={16} aria-hidden="true" />
            反馈问题
          </Button>
        )}
      </header>

      {admin ? (
        <div className="flex shrink-0 gap-1" role="tablist" aria-label="按状态筛选">
          {(
            [
              ["", "全部"],
              ["open", "处理中"],
              ["closed", "已关闭"],
            ] as const
          ).map(([value, label]) => (
            <Button
              key={value || "all"}
              type="button"
              role="tab"
              aria-selected={status === value}
              size="sm"
              variant={status === value ? "secondary" : "ghost"}
              onClick={() => {
                setStatus(value)
                // 换筛选条件后页码重新从第一页算，否则会停在一个可能不存在的页上。
                setPage(1)
              }}
            >
              {label}
            </Button>
          ))}
        </div>
      ) : null}

      {admin && (
        <fieldset className="flex shrink-0 flex-wrap gap-1" aria-label="按类型筛选">
          {([["", "全部类型"], ...FEEDBACK_KINDS] as const).map(([category, label]) => (
              <Button
                key={category}
                type="button"
                size="sm"
                variant={kind === category ? "secondary" : "ghost"}
                aria-pressed={kind === category}
                onClick={() => { setKind(category); setPage(1) }}
              >
                {label}{category && listQuery.data?.kind_counts
                  ? ` ${listQuery.data.kind_counts[category] ?? 0}`
                  : ""}
              </Button>
          ))}
        </fieldset>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {listQuery.isPending ? (
          <p className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
            <Loader2 size={15} className="animate-spin" aria-hidden="true" />
            正在读取
          </p>
        ) : listQuery.isError ? (
          <div role="alert" className="flex items-center gap-3 py-4 text-sm">
            读取失败。
            <Button type="button" variant="ghost" size="sm" onClick={() => void listQuery.refetch()}>
              重试
            </Button>
          </div>
        ) : items.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
            {admin ? "还没有反馈。" : "还没有反馈。"}
          </p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {items.map((item) => (
              <li key={item.id}>
                <FeedbackListRow
                  thread={item}
                  admin={admin}
                  active={item.id === selected}
                  onSelect={() => {
                    setComposing(false)
                    select(item.id)
                  }}
                />
              </li>
            ))}
          </ul>
        )}
      </div>

      <FeedbackPager page={page} pageSize={PAGE_SIZE} total={total} onPage={setPage} />
    </section>
  )

  const detailPane = composing ? (
    <div className={isMobile ? "min-h-0 flex-1 overflow-y-auto" : "min-w-0 flex-1 overflow-y-auto"}>
      <NewFeedbackForm
        sessionId={sessionId}
        onCancel={() => setComposing(false)}
        onCreated={(threadId) => {
          setComposing(false)
          void client.invalidateQueries({ queryKey: feedbackListKey(admin) })
          // 新建的反馈排在最前面：回到第一页，它才会出现在列表里。
          setPage(1)
          select(threadId)
        }}
      />
    </div>
  ) : selected ? (
    <div className={isMobile ? "min-h-0 flex-1" : "min-w-0 flex-1"}>
      <FeedbackThreadView
        // 换了反馈就换实例：回复草稿、附件选择和错误提示都只属于原来那条，
        // 不能像现在这样被带到下一条上。
        key={selected}
        threadId={selected}
        admin={admin}
        pane
        onBack={
          isMobile
            ? () => {
                select(null)
                void client.invalidateQueries({ queryKey: feedbackListKey(admin) })
              }
            : undefined
        }
      />
    </div>
  ) : (
    <div className="hidden min-w-0 flex-1 items-center justify-center rounded-lg border border-dashed border-border text-sm text-muted-foreground md:flex">
      {admin ? "在左侧选中一条反馈查看并回复。" : "在左侧选中一条反馈，或新建一条。"}
    </div>
  )

  // 窄屏一次只显示一栏：选中的详情/表单优先，否则是列表。
  if (isMobile) {
    return <div className="flex h-full min-h-0 flex-col gap-3">{selected || composing ? detailPane : listPane}</div>
  }

  return (
    <div className="flex h-full min-h-0 gap-4">
      {listPane}
      {detailPane}
    </div>
  )
}

function FeedbackListRow({
  thread,
  admin,
  active,
  onSelect,
}: {
  thread: FeedbackThread
  admin: boolean
  active: boolean
  onSelect: () => void
}) {
  const unread = admin ? thread.unread_for_admin : thread.unread_for_user
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={active ? "true" : undefined}
      className={`flex w-full items-start gap-2 rounded-lg border px-3 py-2 text-left ${
        active ? "border-primary/50 bg-accent" : "border-border bg-card hover:bg-accent/60"
      }`}
    >
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="truncate text-sm font-medium">{thread.title}</span>
          {unread > 0 ? (
            <span
              className="shrink-0 rounded-full bg-[hsl(var(--destructive))] px-1.5 py-0.5 text-[10px] font-medium leading-none text-white"
              aria-label={`${unread} 条未读`}
            >
              {unread}
            </span>
          ) : null}
          {thread.status === "closed" ? (
            <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">
              已关闭
            </span>
          ) : null}
        </span>
        <span className="mt-0.5 block truncate text-xs text-muted-foreground">
          {admin ? `${thread.user_name || thread.user_id} · ` : ""}
          {feedbackKindLabel(thread.kind) ? `${feedbackKindLabel(thread.kind)} · ` : ""}
          {thread.message_count} 条 · 最近 {formatTime(thread.last_message_at)}
        </span>
      </span>
    </button>
  )
}

export function FeedbackPage() {
  const sessionId = typeof window !== "undefined" && typeof window.history.state?.feedbackSessionId === "string"
    ? window.history.state.feedbackSessionId as string
    : undefined
  return (
    <div className="h-[calc(100vh-var(--desktop-titlebar-height))] min-h-0 w-full px-4 py-4 sm:px-6">
      <FeedbackWorkspace sessionId={sessionId} />
    </div>
  )
}

function NewFeedbackForm({
  sessionId,
  onCancel,
  onCreated,
}: {
  sessionId?: string
  onCancel: () => void
  onCreated: (threadId: string) => void
}) {
  const [body, setBody] = useState("")
  const [files, setFiles] = useState<File[]>([])
  const [pageUrl, setPageUrl] = useState("")
  const [kind, setKind] = useState<FeedbackKind>("error")
  const [includeConversation, setIncludeConversation] = useState(false)
  const create = useMutation({
    mutationFn: () => createFeedback(body.trim(), files, pageUrl.trim(), {
      kind, sessionId: includeConversation ? sessionId : undefined,
    }),
    onSuccess: (result) => onCreated(result.thread_id),
  })
  const canSubmit = (body.trim().length > 0 || files.length > 0) && !create.isPending
  // 先在前端挡一次明显写错的地址，省得填完一大段内容才被服务端退回。
  const pageUrlInvalid = pageUrl.trim().length > 0 && !isHttpUrl(pageUrl.trim())

  return (
    <form
      className="flex flex-col gap-2 rounded-lg border border-border bg-card p-4"
      onSubmit={(event) => {
        event.preventDefault()
        if (canSubmit && !pageUrlInvalid) create.mutate()
      }}
    >
      <fieldset className="flex flex-wrap gap-3 text-sm" disabled={create.isPending}>
        <legend className="mb-2 font-medium">反馈类型</legend>
        {FEEDBACK_KINDS.map(([value, label]) => (
          <label key={value} className="flex items-center gap-1.5">
            <input type="radio" name="feedback-kind" value={value} checked={kind === value}
              onChange={() => setKind(value)} />
            {label}
          </label>
        ))}
      </fieldset>
      <label className="text-sm font-medium" htmlFor="feedback-body">
        问题是什么
      </label>
      <Textarea
        id="feedback-body"
        value={body}
        autoFocus
        rows={5}
        maxLength={8000}
        disabled={create.isPending}
        placeholder="说清楚你操作了什么、看到了什么，最好附一张截图。"
        onChange={(event) => setBody(event.target.value)}
      />
      <label className="text-sm font-medium" htmlFor="feedback-page-url">
        出问题的页面 <span className="font-normal text-muted-foreground">（选填）</span>
      </label>
      <Input
        id="feedback-page-url"
        value={pageUrl}
        disabled={create.isPending}
        maxLength={2048}
        placeholder="把出问题那个页面的地址粘贴进来，方便我们复现"
        aria-invalid={pageUrlInvalid}
        onChange={(event) => setPageUrl(event.target.value)}
      />
      {pageUrlInvalid ? (
        <p className="text-xs text-[hsl(var(--destructive))]" role="alert">
          页面地址需要以 http:// 或 https:// 开头
        </p>
      ) : null}
      {sessionId && (
        <label className="flex items-center gap-2 py-1 text-sm">
          <input type="checkbox" checked={includeConversation} disabled={create.isPending}
            onChange={(event) => setIncludeConversation(event.target.checked)} />
          附上当前对话，运营管理员可以查看提交前的消息
        </label>
      )}
      <ImagePicker files={files} onChange={setFiles} disabled={create.isPending} />
      {create.error ? (
        <p className="text-sm text-[hsl(var(--destructive))]" role="alert">
          {create.error.message}
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="ghost" disabled={create.isPending} onClick={onCancel}>
          取消
        </Button>
        <Button
          type="submit"
          size="sm"
          className="gap-1.5"
          disabled={!canSubmit || pageUrlInvalid}
        >
          {create.isPending ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}
          提交反馈
        </Button>
      </div>
    </form>
  )
}

export function FeedbackThreadView({
  threadId,
  onBack,
  admin = false,
  pane = false,
}: {
  threadId: string
  /** 窄屏是"列表 → 详情"，需要返回；桌面两栏里没有可返回的地方，不传。 */
  onBack?: () => void
  admin?: boolean
  /** 作为右侧预览区渲染：不再自带页面级留白与宽度上限。 */
  pane?: boolean
}) {
  const client = useQueryClient()
  const [body, setBody] = useState("")
  const [files, setFiles] = useState<File[]>([])
  const [showConversation, setShowConversation] = useState(false)
  const base = admin ? "/api/admin/feedback" : "/api/feedback"
  const detail = useQuery({
    queryKey: [...feedbackDetailKey(admin), threadId],
    queryFn: () => apiFetch<FeedbackThreadDetail>(`${base}/${threadId}`),
    // 隔一会儿再点回同一条时要看到最新对话和状态，也顺便把未读清掉；
    // 全局 30s staleTime 会让它直接命中旧缓存。
    staleTime: 0,
  })
  // 详情接口会把这边的未读清零，列表里的行徽标和顶部合计都得跟着更新。
  // 这里只失效列表 key，详情不在同一前缀下，不会自我重拉。
  const markedRead = detail.dataUpdatedAt
  useEffect(() => {
    if (!markedRead) return
    void client.invalidateQueries({ queryKey: feedbackListKey(admin) })
    // 侧栏那个未读徽标是独立 key，不跟着列表一起失效就会一直显示成未读。
    if (!admin) void client.invalidateQueries({ queryKey: feedbackKeys.badge })
  }, [markedRead, admin, client])

  const [error, setError] = useState("")
  const reply = useMutation({
    mutationFn: async () => {
      if (admin) {
        return apiFetch<FeedbackMessage>(`${base}/${threadId}/messages`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ body: body.trim() }),
        })
      }
      return replyFeedback(threadId, body.trim(), files)
    },
    onSuccess: () => {
      setBody("")
      setFiles([])
      setError("")
      void client.invalidateQueries({ queryKey: feedbackListKey(admin) })
      // 列表只显示摘要；右栏的对话来自详情查询，必须一并失效，否则刚发的话看不见。
      void client.invalidateQueries({ queryKey: [...feedbackDetailKey(admin), threadId] })
    },
    onError: (cause) => setError(cause.message),
  })

  const setStatus = useMutation({
    mutationFn: (status: "open" | "closed") =>
      apiFetch<FeedbackThread>(`${base}/${threadId}/status`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      }),
    onSuccess: () => {
      setError("")
      void client.invalidateQueries({ queryKey: feedbackListKey(true) })
      // 状态标签、关闭/重开按钮和"已关闭"提示都读详情，不失效就会一直显示旧状态。
      void client.invalidateQueries({ queryKey: [...feedbackDetailKey(true), threadId] })
    },
    onError: (cause) => setError(cause.message),
  })

  const messages = useMemo(() => detail.data?.messages ?? [], [detail.data])
  const canReply = (body.trim().length > 0 || files.length > 0) && !reply.isPending
  const closed = detail.data?.status === "closed"

  return (
    <div
      className={
        pane
          ? "flex h-full min-h-0 flex-col gap-3"
          : "mx-auto flex h-full w-full max-w-3xl flex-col gap-3 p-6"
      }
    >
      <header className="flex items-center gap-2">
        {onBack ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="shrink-0 gap-1 text-muted-foreground"
            onClick={onBack}
          >
            <ArrowLeft size={16} aria-hidden="true" />
            返回
          </Button>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="gap-1 text-muted-foreground"
          onClick={() => {
            // 复制的是"打开这条反馈"的地址，跟当前所在的视图一致：管理员复制出的是
            // 运营中心链接，用户复制出的是自己的反馈页，不会把对方引到 404 上。
            const link = admin
              ? adminFeedbackThreadUrl(threadId)
              : feedbackThreadUrl(threadId)
            // 走公共辅助函数：非 loopback 的 HTTP 部署里 navigator.clipboard 不存在，
            // 直接调用会在 .catch 之前同步抛错，用户看到的是"点了没反应"。
            void copyToClipboard(link).then((copied) =>
              copied
                ? toast.success("链接已复制")
                : toast.error(`复制失败，可手动复制：${link}`),
            )
          }}
        >
          <Link2 size={16} aria-hidden="true" />
          复制链接
        </Button>
        <h1 className="truncate text-base font-semibold">{detail.data?.title ?? "反馈详情"}</h1>
        {detail.data ? (
          <span className="ml-auto flex shrink-0 items-center gap-2">
            <span className="text-xs text-muted-foreground">
              {detail.data.status === "closed" ? "已关闭" : "处理中"}
            </span>
            {/* 关闭/重开只在管理员侧出现：用户不能自己把话题关掉。 */}
            {admin ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={setStatus.isPending}
                onClick={() =>
                  setStatus.mutate(closed ? "open" : "closed")
                }
              >
                {closed ? "重新打开" : "关闭反馈"}
              </Button>
            ) : null}
          </span>
        ) : null}
      </header>

      {(detail.data?.kind || (admin && detail.data?.session_id)) && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {feedbackKindLabel(detail.data.kind)}
          {admin && detail.data.session_id && (
            <Button type="button" variant="outline" size="sm" onClick={() => setShowConversation(true)}>
              查看附带对话
            </Button>
          )}
        </div>
      )}
      {showConversation && (
        <FeedbackConversationDialog threadId={threadId} onClose={() => setShowConversation(false)} />
      )}
      {detail.data?.page_url ? (
        <p className="flex shrink-0 items-center gap-1.5 rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
          <Link2 size={13} aria-hidden="true" className="shrink-0" />
          问题页面：
          {isHttpUrl(detail.data.page_url) ? (
            <a
              href={detail.data.page_url}
              target="_blank"
              rel="noreferrer"
              className="min-w-0 truncate underline underline-offset-2 hover:text-foreground"
            >
              {detail.data.page_url}
            </a>
          ) : (
            <span className="min-w-0 truncate">{detail.data.page_url}</span>
          )}
        </p>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
        {detail.isPending ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 size={15} className="animate-spin" aria-hidden="true" />
            正在读取
          </div>
        ) : detail.isError ? (
          <p role="alert" className="text-sm">
            读取失败：{detail.error.message}
          </p>
        ) : (
          messages.map((message) => (
            <article
              key={message.id}
              className={`flex flex-col gap-1.5 rounded-lg border border-border p-3 ${
                message.author_role === "admin" ? "bg-accent/60" : "bg-card"
              }`}
            >
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <span className="font-medium text-foreground">
                  {message.author_role === "admin" ? "支持团队" : message.author_name || "我"}
                </span>
                <span>{formatTime(message.created_at)}</span>
              </div>
              {message.body ? (
                <p className="whitespace-pre-wrap break-words text-sm">{message.body}</p>
              ) : null}
              {message.attachments.length ? (
                <div className="flex flex-wrap gap-2">
                  {message.attachments.map((attachment) => (
                    <a
                      key={attachment.id}
                      href={
                        admin
                          ? adminFeedbackAttachmentUrl(threadId, attachment.id)
                          : feedbackAttachmentUrl(threadId, attachment.id)
                      }
                      target="_blank"
                      rel="noreferrer"
                      className="block overflow-hidden rounded-md border border-border"
                    >
                      <img
                        src={
                          admin
                            ? adminFeedbackAttachmentUrl(threadId, attachment.id)
                            : feedbackAttachmentUrl(threadId, attachment.id)
                        }
                        alt={attachment.filename}
                        className="max-h-48 max-w-[16rem] object-contain"
                      />
                    </a>
                  ))}
                </div>
              ) : null}
            </article>
          ))
        )}
      </div>

      {closed ? (
        <p className="rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
          这条反馈已关闭，如有新问题请重新反馈。
        </p>
      ) : (
        <form
          className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3"
          onSubmit={(event) => {
            event.preventDefault()
            if (canReply) reply.mutate()
          }}
        >
          <Textarea
            value={body}
            rows={3}
            maxLength={8000}
            disabled={reply.isPending}
            placeholder={admin ? "回复用户…" : "继续补充信息…"}
            onChange={(event) => setBody(event.target.value)}
          />
          {/* 管理员回复只发文字：图片由提问题的用户补充更贴近现场。 */}
          {admin ? null : (
            <ImagePicker files={files} onChange={setFiles} disabled={reply.isPending} />
          )}
          {error || reply.error ? (
            <p className="text-sm text-[hsl(var(--destructive))]" role="alert">
              {error || reply.error?.message}
            </p>
          ) : null}
          <div className="flex justify-end">
            <Button type="submit" size="sm" className="gap-1.5" disabled={!canReply}>
              {reply.isPending ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}
              {admin ? "回复" : "发送"}
            </Button>
          </div>
        </form>
      )}
    </div>
  )
}

export default FeedbackPage
