import { TopicTextPreview } from "./TopicTextPreview"
import { HoverRowActions } from "../common/HoverRowActions"
import { TopicAddButton, TopicAddToChat } from "./TopicAddToChat"
import { chatGroupsApi } from "@/agent"
import type { ChatGroupAsset, ChatGroupRole } from "@blade-hq/agent-client/internal"
import { CodeBlockPre } from "@blade-hq/agent-react/internal"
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
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ChevronRight,
  Download,
  File,
  FileImage,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Loader2,
  MessageSquarePlus,
  Trash2,
  Upload,
  X,
} from "lucide-react"
import { createContext, useContext, useEffect, useRef, useState, type FormEvent } from "react"
import { toast } from "sonner"
import {
  buildTopicAssetTree,
  formatAssetSize,
  topicAssetFolders,
  topicAssetsKey,
  topicButtonClass,
  topicInputClass,
  type TopicAssetNode,
} from "./topic-utils"

const MAX_ASSET_BYTES = 100 * 1024 * 1024

function AssetIcon({ path }: { path: string }) {
  if (/\.(png|jpe?g|gif|webp|avif|svg)$/i.test(path)) return <FileImage size={15} />
  if (/\.(md|txt|csv|json|ya?ml|pdf|log)$/i.test(path)) return <FileText size={15} />
  return <File size={15} />
}

export function TopicAssets({
  groupId,
  memberRole,
  selectedPath,
  onOpen,
  onReference,
}: {
  groupId: string
  memberRole: ChatGroupRole
  selectedPath: string | null
  onReference?: (asset: ChatGroupAsset) => void
  onOpen: (asset: ChatGroupAsset) => void
}) {
  const queryClient = useQueryClient()
  const assets = useQuery({
    queryKey: topicAssetsKey(groupId),
    refetchOnWindowFocus: true,
    queryFn: () => chatGroupsApi.listAssets(groupId),
  })
  const [uploading, setUploading] = useState(false)
  const [deleting, setDeleting] = useState<TopicAssetNode | null>(null)
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const canEdit = memberRole === "owner" || memberRole === "editor"
  const remove = useMutation({
    mutationFn: (path: string) => chatGroupsApi.deleteAsset(groupId, path),
    onSuccess: async () => {
      setDeleting(null)
      await queryClient.invalidateQueries({ queryKey: topicAssetsKey(groupId) })
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : "删除失败，请重试"),
  })
  function openUploaded(asset: ChatGroupAsset) {
    setExpanded((current) => {
      const next = new Set(current)
      const parts = asset.path.split("/")
      for (let index = 1; index < parts.length; index++) next.add(parts.slice(0, index).join("/"))
      return next
    })
    onOpen(asset)
  }
  function renderNodes(nodes: TopicAssetNode[], depth = 0): React.ReactNode {
    return nodes.map((node) => (
      <li key={node.path}>
        <div
          className={`hover-row flex min-w-0 items-center gap-1 rounded-md py-1 ${selectedPath === node.path ? "bg-accent" : "hover:bg-accent"}`}
          style={{ paddingLeft: depth * 12 }}
        >
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-1 text-left text-xs"
            aria-label={
              node.isDirectory
                ? `${expanded.has(node.path) ? "收起" : "展开"}文件夹 ${node.path}`
                : `打开资产 ${node.path}`
            }
            aria-expanded={node.isDirectory ? expanded.has(node.path) : undefined}
            onClick={() => {
              if (node.isDirectory)
                setExpanded((current) => {
                  const next = new Set(current)
                  if (next.has(node.path)) next.delete(node.path)
                  else next.add(node.path)
                  return next
                })
              else if (node.asset) onOpen(node.asset)
            }}
          >
            {node.isDirectory ? (
              <>
                <ChevronRight
                  size={12}
                  className={`shrink-0 ${expanded.has(node.path) ? "rotate-90" : ""}`}
                />
                {expanded.has(node.path) ? (
                  <FolderOpen size={15} className="shrink-0" />
                ) : (
                  <Folder size={15} className="shrink-0" />
                )}
              </>
            ) : (
              <span className="ml-3 shrink-0">
                <AssetIcon path={node.path} />
              </span>
            )}
            <span className="min-w-0 truncate" title={node.path}>
              {node.name}
            </span>
            {node.isDirectory ? (
              <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">{node.fileCount}</span>
            ) : null}
          </button>
          {(!node.isDirectory && node.asset && onReference) || (canEdit && (!node.isDirectory || node.fileCount === 0)) ? <HoverRowActions className="gap-1 pr-1">
          {node.asset && !node.isDirectory && onReference ? <TopicAddButton onAdd={() => onReference(node.asset!)} /> : null}
          {canEdit && (!node.isDirectory || node.fileCount === 0) ? (
            <Button
              className="shrink-0 rounded p-1.5 text-muted-foreground hover:text-destructive"
              aria-label={`删除资产 ${node.path}`}
              title="删除"
              disabled={remove.isPending}
              onClick={() => setDeleting(node)}
            >
              <Trash2 size={13} />
            </Button>
          ) : null}
          </HoverRowActions> : null}
        </div>
        {node.isDirectory && expanded.has(node.path) ? (
          node.children.length ? (
            <ul>{renderNodes(node.children, depth + 1)}</ul>
          ) : (
            <p
              className="py-1 text-[11px] text-muted-foreground"
              style={{ paddingLeft: (depth + 1) * 12 + 20 }}
            >
              空文件夹
            </p>
          )
        ) : null}
      </li>
    ))
  }
  return (
    <section className="space-y-3 rounded-xl border border-border bg-card p-4" aria-label="主题资产" style={{ "--hover-row-surface": "hsl(var(--card))" } as React.CSSProperties}>
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 font-semibold">
          <FolderOpen size={17} />
          资产
        </h2>
        {canEdit ? (
          <Button
            className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
            onClick={() => setUploading(true)}
          >
            <Upload size={14} />
            上传
          </Button>
        ) : null}
      </div>
      <p className="text-xs text-muted-foreground">
        协作者共享的文件。私人工作文件需要提交后才会出现在这里。
      </p>
      {assets.isPending ? (
        <Loader2 className="animate-spin" size={16} />
      ) : assets.isError ? (
        <div role="alert" className="space-y-2">
          <p className="text-sm">资产加载失败</p>
          <Button className={topicButtonClass} onClick={() => void assets.refetch()}>
            重试
          </Button>
        </div>
      ) : assets.data.items.length ? (
        <ul>{renderNodes(buildTopicAssetTree(assets.data.items))}</ul>
      ) : (
        <p className="py-5 text-center text-sm text-muted-foreground">还没有共享资产</p>
      )}
      {canEdit && uploading ? (
        <TopicAssetUploadDialog
          groupId={groupId}
          onClose={() => setUploading(false)}
          onUploaded={openUploaded}
        />
      ) : null}
      <Dialog
        open={Boolean(deleting)}
        onOpenChange={(open) => {
          if (!open && !remove.isPending) setDeleting(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>删除{deleting?.isDirectory ? "文件夹" : "资产"}？</DialogTitle>
            <DialogDescription>
              “{deleting?.path}”将从共享资产中删除，所有协作者都将无法访问。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              className={topicButtonClass}
              disabled={remove.isPending}
              onClick={() => setDeleting(null)}
            >
              取消
            </Button>
            <Button
              className={`${topicButtonClass} text-destructive`}
              disabled={remove.isPending}
              onClick={() => deleting && remove.mutate(deleting.path)}
            >
              {remove.isPending ? "删除中…" : "删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  )
}

export function TopicAssetUploadDialog({
  groupId,
  onClose,
  onUploaded,
}: { groupId: string; onClose: () => void; onUploaded: (asset: ChatGroupAsset) => void }) {
  const queryClient = useQueryClient()
  const assets = useQuery({
    queryKey: topicAssetsKey(groupId),
    refetchOnWindowFocus: true,
    queryFn: () => chatGroupsApi.listAssets(groupId),
  })
  const [file, setFile] = useState<File | null>(null)
  const [folder, setFolder] = useState("")
  const [newFolder, setNewFolder] = useState("")
  const [message, setMessage] = useState("")
  const [error, setError] = useState<string | null>(null)
  const createFolder = useMutation({
    mutationFn: () =>
      chatGroupsApi.createAssetFolder(groupId, [folder, newFolder.trim()].filter(Boolean).join("/")),
    onSuccess: async (_result, _vars) => {
      setFolder([folder, newFolder.trim()].filter(Boolean).join("/"))
      setNewFolder("")
      await queryClient.invalidateQueries({ queryKey: topicAssetsKey(groupId) })
    },
    onError: (cause) => setError(cause instanceof Error ? cause.message : "新建文件夹失败"),
  })
  const upload = useMutation({
    mutationFn: () =>
      chatGroupsApi.uploadAsset(
        groupId,
        file!,
        [folder, file!.name].filter(Boolean).join("/"),
        message.trim(),
      ),
    onSuccess: async ({ file: asset }) => {
      await queryClient.invalidateQueries({ queryKey: topicAssetsKey(groupId) })
      onUploaded(asset)
      onClose()
    },
    onError: (cause) => setError(cause instanceof Error ? cause.message : "上传失败，请重试"),
  })
  const busy = upload.isPending || createFolder.isPending
  function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || !file) return
    if (file.size > MAX_ASSET_BYTES) {
      setError("单个文件不能超过 100MB")
      return
    }
    setError(null)
    upload.mutate()
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
    >
      <DialogContent>
        <form onSubmit={submit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>上传到主题资产</DialogTitle>
            <DialogDescription>单个文件最多 100MB。同名文件会覆盖，所有协作者都能查看。</DialogDescription>
          </DialogHeader>
          <label className="block space-y-1.5 text-sm">
            选择文件
            <input
              type="file"
              required
              disabled={busy}
              className={`${topicInputClass} file:mr-3 file:rounded file:border-0 file:bg-muted file:px-2 file:py-1`}
              onChange={(event) => {
                setFile(event.target.files?.[0] ?? null)
                setError(null)
              }}
            />
          </label>
          <label className="block space-y-1.5 text-sm">
            目标文件夹
            <select
              value={folder}
              onChange={(event) => setFolder(event.target.value)}
              disabled={busy || !assets.isSuccess}
              className={topicInputClass}
            >
              <option value="">根目录</option>
              {topicAssetFolders(assets.data?.items ?? []).map((path) => (
                <option key={path} value={path}>
                  {path}
                </option>
              ))}
            </select>
          </label>
          {assets.isError ? (
            <div role="alert">
              <p className="text-sm text-destructive">文件夹加载失败</p>
              <Button type="button" className={topicButtonClass} onClick={() => void assets.refetch()}>
                重试
              </Button>
            </div>
          ) : null}
          <div className="flex gap-2">
            <input
              aria-label="新文件夹名称"
              placeholder="在当前目录新建文件夹"
              value={newFolder}
              onChange={(event) => setNewFolder(event.target.value)}
              disabled={busy}
              className={topicInputClass}
            />
            <Button
              type="button"
              className={`${topicButtonClass} shrink-0`}
              disabled={busy || !newFolder.trim() || !assets.isSuccess}
              onClick={() => {
                setError(null)
                createFolder.mutate()
              }}
            >
              {createFolder.isPending ? (
                <Loader2 size={15} className="animate-spin" />
              ) : (
                <FolderPlus size={15} />
              )}
              新建
            </Button>
          </div>
          <label className="block space-y-1.5 text-sm">
            说明（可选）
            <textarea
              maxLength={1000}
              rows={3}
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              disabled={busy}
              className={topicInputClass}
            />
          </label>
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" className={topicButtonClass} disabled={busy} onClick={onClose}>
              取消
            </Button>
            <Button
              type="submit"
              className={`${topicButtonClass} bg-primary text-primary-foreground`}
              disabled={busy || !file || !assets.isSuccess}
            >
              {upload.isPending ? <Loader2 size={15} className="animate-spin" /> : <Upload size={15} />}
              {upload.isPending ? "上传中…" : "上传"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function TopicAssetPreview({
  groupId,
  asset,
  onClose,
  onReference,
  referencing,
  onReferenceText,
}: {
  groupId: string
  asset: ChatGroupAsset
  onClose: () => void
  onReference: () => void
  referencing: boolean
  onReferenceText?: (text: string) => void
}) {
  const [loaded, setLoaded] = useState<{ url: string | null; text: string | null; truncated: boolean } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [retry, setRetry] = useState(0)
  const [downloading, setDownloading] = useState(false)
  const download = useRef<{ controller: AbortController; url: string | null } | null>(null)
  const markdown = /\.(md|markdown)$/i.test(asset.path)
  const textFile =
    markdown || /\.(txt|csv|tsv|json|ya?ml|xml|log|py|js|ts|css|sh|sql|toml)$/i.test(asset.path)
  const image = /\.(png|jpe?g|gif|webp|avif|svg)$/i.test(asset.path)
  const pdf = /\.pdf$/i.test(asset.path)
  // biome-ignore lint/correctness/useExhaustiveDependencies: Overwrite and explicit retry must reload the same asset path.
  useEffect(() => {
    const controller = new AbortController()
    let url: string | null = null
    setLoaded(null)
    setError(null)
    setDownloading(false)
    // Text is bounded, supported media needs its bytes, and other formats are download-only.
    if (textFile || image || pdf) {
      const request = textFile
        ? chatGroupsApi.readAssetPreview(groupId, asset.path, controller.signal)
        : chatGroupsApi.readAsset(groupId, asset.path, controller.signal).then((blob) => ({ blob, truncated: false }))
      void request
        .then(async ({ blob, truncated }) => {
          const text = textFile ? await blob.text() : null
          if (controller.signal.aborted) return
          if (!textFile) url = URL.createObjectURL(blob)
          setLoaded({ url, text, truncated })
        })
        .catch((cause) => {
          if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "预览加载失败")
        })
    } else {
      setLoaded({ url: null, text: null, truncated: false })
    }
    return () => {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
      download.current?.controller.abort()
      if (download.current?.url) URL.revokeObjectURL(download.current.url)
      download.current = null
    }
  }, [groupId, asset.path, asset.updated_at, textFile, image, pdf, retry])

  async function downloadFullAsset() {
    if (downloading) return
    if (download.current?.url) URL.revokeObjectURL(download.current.url)
    const current = { controller: new AbortController(), url: null as string | null }
    download.current = current
    setDownloading(true)
    try {
      const blob = await chatGroupsApi.readAsset(groupId, asset.path, current.controller.signal)
      if (current.controller.signal.aborted) return
      current.url = URL.createObjectURL(blob)
      const link = document.createElement("a")
      link.href = current.url
      link.download = asset.path.split("/").pop() ?? asset.path
      link.click()
    } catch (cause) {
      if (!current.controller.signal.aborted) toast.error(cause instanceof Error ? cause.message : "下载失败，请重试")
    } finally {
      if (!current.controller.signal.aborted) setDownloading(false)
    }
  }
  return (
    <aside
      className="flex min-h-96 min-w-0 flex-col rounded-xl border border-border bg-card xl:sticky xl:top-0 xl:max-h-[calc(100dvh-6rem)]"
      aria-label="资产预览"
    >
      <header className="space-y-3 border-b border-border p-4">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="break-all text-sm font-semibold">{asset.path}</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              {asset.submitted_by_name || asset.submitted_by} · 提交于{" "}
              {new Date(asset.updated_at).toLocaleString()} · {formatAssetSize(asset.size)}
            </p>
          </div>
          <Button
            aria-label="关闭资产预览"
            title="关闭预览"
            className="rounded p-1 hover:bg-accent"
            onClick={onClose}
          >
            <X size={16} />
          </Button>
        </div>
        {asset.message ? (
          <p className="whitespace-pre-wrap break-words text-xs text-secondary-foreground">{asset.message}</p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button className={topicButtonClass} disabled={referencing || Boolean(error)} onClick={onReference}>
            {referencing ? <Loader2 size={14} className="animate-spin" /> : <MessageSquarePlus size={14} />}
            添加到对话
          </Button>
          {loaded?.url ? (
            <a href={loaded.url} download={asset.path.split("/").pop()} className={topicButtonClass}>
              <Download size={14} />
              下载
            </a>
          ) : loaded ? (
            <Button className={topicButtonClass} disabled={downloading} onClick={() => void downloadFullAsset()}>
              {downloading ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
              {downloading ? "下载中…" : "下载"}
            </Button>
          ) : null}
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-auto p-4">
        {error ? (
          <div role="alert" className="space-y-3">
            <p className="text-sm text-destructive">{error}</p>
            <Button className={topicButtonClass} onClick={() => setRetry((value) => value + 1)}>
              重试
            </Button>
          </div>
        ) : !loaded ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 size={16} className="animate-spin" />
            加载预览中…
          </p>
        ) : markdown ? (
          <div className="[--hover-row-surface:hsl(var(--card))]">
            <MarkdownContent components={onReferenceText ? {
              p: ({ children }) => <PreviewBlock onReference={onReferenceText}><p>{children}</p></PreviewBlock>,
              h1: ({ children }) => <PreviewBlock onReference={onReferenceText}><h1>{children}</h1></PreviewBlock>,
              h2: ({ children }) => <PreviewBlock onReference={onReferenceText}><h2>{children}</h2></PreviewBlock>,
              h3: ({ children }) => <PreviewBlock onReference={onReferenceText}><h3>{children}</h3></PreviewBlock>,
              h4: ({ children, ...props }) => <PreviewBlock onReference={onReferenceText}><h4 {...props}>{children}</h4></PreviewBlock>,
              h5: ({ children, ...props }) => <PreviewBlock onReference={onReferenceText}><h5 {...props}>{children}</h5></PreviewBlock>,
              h6: ({ children, ...props }) => <PreviewBlock onReference={onReferenceText}><h6 {...props}>{children}</h6></PreviewBlock>,
              li: ({ children, ...props }) => <li {...props} className="hover-row"><PreviewListItem onReference={onReferenceText}>{children}</PreviewListItem></li>,
              pre: (props) => <PreviewBlock onReference={onReferenceText}><CodeBlockPre {...props} /></PreviewBlock>,
              table: ({ children }) => <PreviewBlock onReference={onReferenceText}><table>{children}</table></PreviewBlock>,
            } : undefined}>{loaded.text ?? ""}</MarkdownContent>
          </div>
        ) : textFile ? (
          <TopicTextPreview key={`${asset.path}:${asset.updated_at}`} text={loaded.text ?? ""} onReference={onReferenceText} />
        ) : image ? (
          <img
            src={loaded.url ?? undefined}
            alt={asset.path}
            className="mx-auto max-h-[65dvh] max-w-full object-contain"
          />
        ) : pdf ? (
          <iframe src={loaded.url ?? undefined} title={asset.path} className="h-[65dvh] w-full rounded border-0" />
        ) : (
          <p className="py-12 text-center text-sm text-muted-foreground">此文件暂不支持预览，请下载查看。</p>
        )}
        {loaded?.truncated ? (
          <p className="mt-4 border-t border-border pt-3 text-xs text-muted-foreground">
            仅预览前 1MB，下载可查看完整内容。
          </p>
        ) : null}
      </div>
    </aside>
  )
}

const PreviewBlockContext = createContext(false)

function PreviewBlock({ children, onReference }: { children: React.ReactNode; onReference: (text: string) => void }) {
  const nested = useContext(PreviewBlockContext)
  const content = useRef<HTMLDivElement>(null)
  if (nested) return <>{children}</>
  return <PreviewBlockContext.Provider value={true}><div className="hover-row"><div ref={content}>{children}</div><TopicAddToChat onAdd={() => {
    const code = content.current?.querySelector("pre")
    onReference((code || content.current)?.textContent || "")
  }} /></div></PreviewBlockContext.Provider>
}

function PreviewListItem({ children, onReference }: { children: React.ReactNode; onReference: (text: string) => void }) {
  const nested = useContext(PreviewBlockContext)
  const content = useRef<HTMLDivElement>(null)
  return <PreviewBlockContext.Provider value={true}><div ref={content} className="contents">{children}</div>{!nested ? <TopicAddToChat onAdd={() => onReference(content.current?.textContent || "")} /> : null}</PreviewBlockContext.Provider>
}
