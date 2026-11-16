import { getAuthedUrl, apiFetch } from "@/agent/api/client"
import { Button } from "@blade-hq/ui/components/button"
import { Textarea } from "@blade-hq/ui/components/textarea"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowLeft, ImagePlus, Link2, Loader2, MessageSquarePlus, Send, X } from "lucide-react"
import { useMemo, useRef, useState } from "react"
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
}

export interface FeedbackThreadDetail extends FeedbackThread {
  messages: FeedbackMessage[]
}

interface FeedbackList {
  items: FeedbackThread[]
  unread: number
}

const MAX_IMAGES = 5
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const ACCEPTED_IMAGE_TYPES = "image/jpeg,image/png,image/gif,image/webp"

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
function syncThreadUrl(threadId: string | null) {
  if (typeof window === "undefined") return
  const url = new URL(window.location.href)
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
function feedbackForm(body: string, files: File[]) {
  const form = new FormData()
  form.append("body", body)
  for (const file of files) form.append("files", file, file.name)
  return form
}

export async function createFeedback(body: string, files: File[]) {
  return apiFetch<{ thread_id: string; message_id: string }>("/api/feedback", {
    method: "POST",
    body: feedbackForm(body, files),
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

export function FeedbackPage() {
  const client = useQueryClient()
  // 支持直接打开某条反馈（/feedback?thread=xxx）：通知里的链接落到这里，
  // 刷新页面也不会跳回列表。
  const [openId, setOpenId] = useState<string | null>(() => threadFromUrl())
  const [composing, setComposing] = useState(false)
  const list = useQuery({
    queryKey: ["feedback", "unread"],
    queryFn: () => apiFetch<FeedbackList>("/api/feedback"),
  })

  if (openId) {
    return (
      <FeedbackThreadView
        threadId={openId}
        onBack={() => {
          setOpenId(null)
          syncThreadUrl(null)
          void client.invalidateQueries({ queryKey: ["feedback", "unread"] })
        }}
      />
    )
  }

  const items = list.data?.items ?? []
  return (
    <div className="mx-auto flex h-full w-full max-w-3xl flex-col gap-4 p-6">
      <header className="flex items-center justify-between">
        <div>
          <h1 className="text-lg font-semibold">问题反馈</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            遇到问题或想提建议，写在这里。我们会在这里回复你。
          </p>
        </div>
        <Button type="button" size="sm" className="gap-1.5" onClick={() => setComposing(true)}>
          <MessageSquarePlus size={16} aria-hidden="true" />
          反馈问题
        </Button>
      </header>

      {composing ? (
        <NewFeedbackForm
          onCancel={() => setComposing(false)}
          onCreated={(threadId) => {
            setComposing(false)
            void client.invalidateQueries({ queryKey: ["feedback", "unread"] })
            setOpenId(threadId)
            syncThreadUrl(threadId)
          }}
        />
      ) : null}

      {list.isPending ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 size={15} className="animate-spin" aria-hidden="true" />
          正在读取
        </div>
      ) : list.isError ? (
        <div role="alert" className="flex items-center gap-3 text-sm">
          读取失败。
          <Button type="button" variant="ghost" onClick={() => void list.refetch()}>
            重试
          </Button>
        </div>
      ) : items.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
          还没有反馈。
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {items.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                onClick={() => setOpenId(item.id)}
                className="flex w-full items-center gap-3 rounded-lg border border-border bg-card px-4 py-3 text-left hover:bg-accent"
              >
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="truncate text-sm font-medium">{item.title}</span>
                    {item.unread_for_user > 0 ? (
                      <span
                        className="shrink-0 rounded-full bg-[hsl(var(--destructive))] px-1.5 py-0.5 text-[10px] font-medium leading-none text-white"
                        aria-label={`${item.unread_for_user} 条新回复`}
                      >
                        {item.unread_for_user}
                      </span>
                    ) : null}
                    {item.status === "closed" ? (
                      <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">
                        已关闭
                      </span>
                    ) : null}
                  </span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    {item.message_count} 条消息 · 最近 {formatTime(item.last_message_at)}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function NewFeedbackForm({
  onCancel,
  onCreated,
}: {
  onCancel: () => void
  onCreated: (threadId: string) => void
}) {
  const [body, setBody] = useState("")
  const [files, setFiles] = useState<File[]>([])
  const create = useMutation({
    mutationFn: () => createFeedback(body.trim(), files),
    onSuccess: (result) => onCreated(result.thread_id),
  })
  const canSubmit = (body.trim().length > 0 || files.length > 0) && !create.isPending

  return (
    <form
      className="flex flex-col gap-2 rounded-lg border border-border bg-card p-4"
      onSubmit={(event) => {
        event.preventDefault()
        if (canSubmit) create.mutate()
      }}
    >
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
        <Button type="submit" size="sm" className="gap-1.5" disabled={!canSubmit}>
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
}: {
  threadId: string
  onBack: () => void
  admin?: boolean
}) {
  const client = useQueryClient()
  const [body, setBody] = useState("")
  const [files, setFiles] = useState<File[]>([])
  const base = admin ? "/api/admin/feedback" : "/api/feedback"
  const detail = useQuery({
    queryKey: ["feedback", admin ? "admin" : "unread", threadId],
    queryFn: () => apiFetch<FeedbackThreadDetail>(`${base}/${threadId}`),
  })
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
      void client.invalidateQueries({ queryKey: ["feedback", admin ? "admin" : "unread"] })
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
      void client.invalidateQueries({ queryKey: ["feedback", "admin"] })
    },
    onError: (cause) => setError(cause.message),
  })

  const messages = useMemo(() => detail.data?.messages ?? [], [detail.data])
  const canReply = (body.trim().length > 0 || files.length > 0) && !reply.isPending
  const closed = detail.data?.status === "closed"

  return (
    <div className="mx-auto flex h-full w-full max-w-3xl flex-col gap-3 p-6">
      <header className="flex items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="gap-1 text-muted-foreground"
          onClick={onBack}
        >
          <ArrowLeft size={16} aria-hidden="true" />
          返回
        </Button>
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
