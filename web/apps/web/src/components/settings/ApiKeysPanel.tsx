import { apiKeysApi, type ApiKeyPublic, copyToClipboard } from "@/agent"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { AlertTriangle, Check, Copy, KeyRound, Loader2, Pencil, Plus, Trash2, X } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"
import { queryKeys } from "@/lib/query-keys"
import { Button } from "@blade-hq/ui/composites/button"

interface ApiKeysPanelProps {
  active: boolean
}

interface RevealedKey {
  id: string
  name: string
  plaintext: string
}

const API_KEYS_QUERY_KEY = queryKeys.settings.apiKeys

function formatRelative(iso: string | null): string {
  if (!iso) return "从未使用"
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return "—"
  const diffSec = Math.floor((Date.now() - date.getTime()) / 1000)
  if (diffSec < 60) return "刚刚"
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`
  if (diffSec < 86400 * 30) return `${Math.floor(diffSec / 86400)} 天前`
  return date.toLocaleDateString()
}

export function ApiKeysPanel({ active }: ApiKeysPanelProps) {
  const queryClient = useQueryClient()
  const [creating, setCreating] = useState(false)
  const [newKeyName, setNewKeyName] = useState("")
  const [revealed, setRevealed] = useState<RevealedKey | null>(null)
  const [copied, setCopied] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingDraft, setEditingDraft] = useState("")
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [rowCopiedId, setRowCopiedId] = useState<string | null>(null)

  const listQuery = useQuery({
    queryKey: API_KEYS_QUERY_KEY,
    queryFn: apiKeysApi.listApiKeys,
    enabled: active,
  })

  const createMutation = useMutation({
    mutationFn: (name: string) => apiKeysApi.createApiKey(name),
    onSuccess: (data) => {
      setRevealed({ id: data.key.id, name: data.key.name, plaintext: data.plaintext })
      setCreating(false)
      setNewKeyName("")
      setSubmitError(null)
      void queryClient.invalidateQueries({ queryKey: API_KEYS_QUERY_KEY })
    },
    onError: (err: Error) => {
      setSubmitError(err.message || "创建失败，请稍后重试")
    },
  })

  const renameMutation = useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) =>
      apiKeysApi.renameApiKey(id, name),
    onSuccess: () => {
      setEditingId(null)
      setEditingDraft("")
      void queryClient.invalidateQueries({ queryKey: API_KEYS_QUERY_KEY })
    },
    onError: (err: Error) => toast.error(err.message || "重命名失败"),
  })

  const deleteMutation = useMutation({
    mutationFn: (id: string) => apiKeysApi.deleteApiKey(id),
    onSuccess: () => {
      setConfirmDeleteId(null)
      void queryClient.invalidateQueries({ queryKey: API_KEYS_QUERY_KEY })
    },
    onError: (err: Error) => toast.error(err.message || "删除失败"),
  })

  const submitCreate = () => {
    const cleaned = newKeyName.trim()
    if (!cleaned) {
      setSubmitError("名称不能为空")
      return
    }
    if (cleaned.length > 50) {
      setSubmitError("名称不能超过 50 字符")
      return
    }
    setSubmitError(null)
    createMutation.mutate(cleaned)
  }

  const submitRename = (id: string) => {
    const cleaned = editingDraft.trim()
    if (!cleaned) {
      toast.error("名称不能为空")
      return
    }
    renameMutation.mutate({ id, name: cleaned })
  }

  const handleCopy = async () => {
    if (!revealed) return
    const ok = await copyToClipboard(revealed.plaintext)
    if (ok) {
      setCopied(true)
      toast.success("已复制到剪贴板")
      window.setTimeout(() => setCopied(false), 2000)
    } else {
      toast.error("复制失败，请手动选择文本")
    }
  }

  const handleRowCopy = async (key: ApiKeyPublic) => {
    if (!key.plaintext) {
      toast.error("当前 key 没有保存原文，请删除后重新创建")
      return
    }
    const ok = await copyToClipboard(key.plaintext)
    if (ok) {
      setRowCopiedId(key.id)
      toast.success("已复制到剪贴板")
      window.setTimeout(
        () => setRowCopiedId((current) => (current === key.id ? null : current)),
        2000,
      )
    } else {
      toast.error("复制失败，请手动选择文本")
    }
  }

  const keys: ApiKeyPublic[] = listQuery.data ?? []
  const isCreating = createMutation.isPending
  // 只读行（GIT_ACCESS_TOKEN）不算"用户的 key"，不参与"至少保留一个"判断
  const isLastKey = keys.filter((k) => !k.readonly).length <= 1

  return (
    <div className="flex h-full flex-col">
      {/* 顶部说明 + 创建按钮 */}
      <div className="flex items-start justify-between gap-4 border-b border-border px-5 py-4">
        <div className="space-y-1">
          <div className="text-sm font-semibold text-foreground">API Keys</div>
          <div className="text-xs leading-relaxed text-muted-foreground">
            用于以{" "}
            <code className="rounded bg-accent px-1 py-0.5 font-mono text-[10px]">
              Authorization: Bearer …
            </code>{" "}
            调用 Blade Agent API。Key 等同你的身份，请妥善保管。
          </div>
        </div>
        {!creating && !revealed && (
          <Button
            type="button"
            onClick={() => {
              setCreating(true)
              setNewKeyName("")
              setSubmitError(null)
            }}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
          >
            <Plus size={12} />
            创建新 key
          </Button>
        )}
      </div>

      <div className="flex-1 overflow-y-auto">
        {/* 一次性密钥展示横幅（创建成功后） */}
        {revealed && (
          <div className="border-b border-swf-warning/30 bg-swf-warning-soft px-5 py-4">
            <div className="mb-2 flex items-start justify-between gap-2">
              <div className="flex items-start gap-2">
                <AlertTriangle
                  size={14}
                  className="mt-0.5 shrink-0 text-swf-warning"
                />
                <div className="space-y-0.5">
                  <div className="text-xs font-semibold text-foreground">
                    已创建「{revealed.name}」
                  </div>
                  <div className="text-[11px]">
                    完整 key 可在列表中再次查看，请妥善保管。
                  </div>
                </div>
              </div>
              <Button
                type="button"
                onClick={() => {
                  setRevealed(null)
                  setCopied(false)
                }}
                className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                aria-label="关闭密钥展示"
              >
                <X size={13} />
              </Button>
            </div>
            <div className="flex items-center gap-2 rounded-lg border border-swf-warning/30 bg-background px-3 py-2">
              <code className="flex-1 select-all break-all font-mono text-xs text-foreground">
                {revealed.plaintext}
              </code>
              <Button
                type="button"
                onClick={handleCopy}
                className="inline-flex shrink-0 items-center gap-1 rounded-md bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
              >
                {copied ? <Check size={12} /> : <Copy size={12} />}
                {copied ? "已复制" : "复制"}
              </Button>
            </div>
          </div>
        )}

        {/* 创建表单（inline，列表保持可见） */}
        {creating && (
          <div className="border-b border-border bg-card px-5 py-4">
            <div className="space-y-2">
              <label
                htmlFor="api-key-name-input"
                className="block text-[11px] font-medium tracking-wide text-muted-foreground"
              >
                名称
              </label>
              <div className="flex items-center gap-2">
                <input
                  id="api-key-name-input"
                  type="text"
                  value={newKeyName}
                  onChange={(e) => setNewKeyName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !isCreating) {
                      e.preventDefault()
                      submitCreate()
                    }
                    if (e.key === "Escape" && !isCreating) {
                      e.preventDefault()
                      setCreating(false)
                      setSubmitError(null)
                    }
                  }}
                  maxLength={50}
                  ref={(el) => el?.focus()}
                  placeholder="例如：本地脚本、CI 自动化"
                  disabled={isCreating}
                  className="flex-1 rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:border-ring"
                />
                <Button
                  type="button"
                  onClick={() => {
                    setCreating(false)
                    setSubmitError(null)
                  }}
                  disabled={isCreating}
                  className="rounded-md px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent disabled:opacity-50"
                >
                  取消
                </Button>
                <Button
                  type="button"
                  onClick={submitCreate}
                  disabled={isCreating || !newKeyName.trim()}
                  className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {isCreating && <Loader2 className="h-3 w-3 animate-spin" />}
                  创建
                </Button>
              </div>
              {submitError && <p className="text-xs text-swf-danger">{submitError}</p>}
            </div>
          </div>
        )}

        {/* 列表 / 空状态 */}
        {listQuery.isLoading ? (
          <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
            <Loader2 className="h-3 w-3 animate-spin" />
            加载中…
          </div>
        ) : keys.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-16 text-center">
            <KeyRound size={22} className="text-muted-foreground" />
            <div className="text-sm text-foreground">还没有 API key</div>
            <div className="text-xs text-muted-foreground">
              点击右上角「创建新 key」开始
            </div>
          </div>
        ) : (
          <>
            {isLastKey && (
              <div className="border-b border-border px-5 py-2 text-xs text-muted-foreground">
                这是当前唯一的 API key，系统需要保留至少一个 key 用于技能和沙箱访问。
              </div>
            )}
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-[10px] uppercase tracking-wide text-muted-foreground">
                  <th className="px-5 py-2 text-left font-medium">名称</th>
                  <th className="px-2 py-2 text-left font-medium">Key</th>
                  <th className="px-2 py-2 text-left font-medium">创建</th>
                  <th className="px-2 py-2 text-left font-medium">最近使用</th>
                  <th className="w-24 px-5 py-2 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody>
                {keys.map((key) => {
                  const isEditing = editingId === key.id
                  const isConfirming = confirmDeleteId === key.id
                  const canDelete = !isLastKey
                  return (
                    <tr
                      key={key.id}
                      className="group border-b border-border last:border-b-0"
                    >
                    {isEditing ? (
                      <td colSpan={5} className="px-5 py-3">
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            value={editingDraft}
                            onChange={(e) => setEditingDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault()
                                submitRename(key.id)
                              }
                              if (e.key === "Escape") {
                                e.preventDefault()
                                setEditingId(null)
                                setEditingDraft("")
                              }
                            }}
                            maxLength={50}
                            ref={(el) => el?.focus()}
                            className="min-w-0 flex-1 rounded-md border border-ring bg-background px-2 py-1.5 text-sm text-foreground outline-none"
                          />
                          <Button
                            type="button"
                            onClick={() => submitRename(key.id)}
                            disabled={renameMutation.isPending}
                            className="shrink-0 whitespace-nowrap rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
                          >
                            保存
                          </Button>
                          <Button
                            type="button"
                            onClick={() => {
                              setEditingId(null)
                              setEditingDraft("")
                            }}
                            className="shrink-0 whitespace-nowrap rounded-md px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent"
                          >
                            取消
                          </Button>
                        </div>
                      </td>
                    ) : isConfirming ? (
                      <td colSpan={5} className="bg-swf-danger-soft px-5 py-3">
                        <div className="flex items-center gap-3">
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-sm text-foreground">
                              确认撤销「{key.name}」？
                            </div>
                            <div className="truncate font-mono text-[11px] text-muted-foreground">
                              {key.masked}
                            </div>
                          </div>
                          {canDelete ? (
                            <Button
                              type="button"
                              onClick={() => deleteMutation.mutate(key.id)}
                              disabled={deleteMutation.isPending}
                              className="shrink-0 whitespace-nowrap rounded-md bg-swf-danger px-3 py-1.5 text-xs font-medium text-swf-on-semantic hover:opacity-90 disabled:opacity-50"
                            >
                              确认撤销
                            </Button>
                          ) : (
                            <div className="shrink-0 text-xs text-swf-danger">
                              至少需要保留一个 API key
                            </div>
                          )}
                          <Button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="shrink-0 whitespace-nowrap rounded-md px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent"
                          >
                            取消
                          </Button>
                        </div>
                      </td>
                    ) : (
                      <>
                        <td className="px-5 py-3">
                          <div className="text-foreground">{key.name}</div>
                        </td>
                        <td className="px-2 py-3 font-mono text-[11px] text-muted-foreground">
                          {key.masked}
                        </td>
                        <td className="px-2 py-3 text-xs text-muted-foreground">
                          {formatRelative(key.created_at)}
                        </td>
                        <td className="px-2 py-3 text-xs text-muted-foreground">
                          {formatRelative(key.last_used_at)}
                        </td>
                        <td className="px-5 py-3">
                          <div className="flex items-center justify-end gap-1 opacity-0 [@media(hover:none)]:opacity-100 transition-opacity group-hover:opacity-100">
                            <Button
                              type="button"
                              onClick={() => void handleRowCopy(key)}
                              disabled={!key.plaintext}
                              className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
                              aria-label={`复制 ${key.name} 的完整 key`}
                              title={
                                key.plaintext
                                  ? "复制完整 key"
                                  : "原文不可用（旧 hash-only 数据），请删除后重新创建"
                              }
                            >
                              {rowCopiedId === key.id ? <Check size={12} /> : <Copy size={12} />}
                            </Button>
                            {/* 只读行（GIT_ACCESS_TOKEN，由 bo 经纪人管理）不给改名/撤销 */}
                            {!key.readonly && (
                              <>
                                <Button
                                  type="button"
                                  onClick={() => {
                                    setEditingId(key.id)
                                    setEditingDraft(key.name)
                                  }}
                                  className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                                  aria-label={`重命名 ${key.name}`}
                                  title="重命名"
                                >
                                  <Pencil size={12} />
                                </Button>
                                <Button
                                  type="button"
                                  onClick={() => {
                                    if (canDelete) {
                                      setConfirmDeleteId(key.id)
                                    } else {
                                      toast.info("至少需要保留一个 API key")
                                    }
                                  }}
                                  disabled={!canDelete}
                                  className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-swf-danger disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-muted-foreground"
                                  aria-label={`撤销 ${key.name}`}
                                  title={canDelete ? "撤销" : "至少需要保留一个 API key"}
                                >
                                  <Trash2 size={12} />
                                </Button>
                              </>
                            )}
                          </div>
                        </td>
                      </>
                    )}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </>
        )}
      </div>
    </div>
  )
}
