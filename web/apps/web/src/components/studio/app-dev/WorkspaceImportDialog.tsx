import { apiFetchResponse } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { ChevronRight, Folder, GitBranch, Loader2, X } from "lucide-react"
import { useEffect, useMemo, useState } from "react"

interface DirectoryEntry {
  name: string
  path: string
  is_dir: boolean
}

interface WorkspaceRuntime {
  runtime_type: "sandbox" | "daemon"
  home_path: string
  os?: string | null
  native_picker: boolean
}

export interface ImportedWorkspaceProject {
  id: number
  name: string
  workspace_path: string
  initialization_session_id: string
}

async function listDirectories(path: string): Promise<DirectoryEntry[]> {
  const response = await apiFetchResponse(
    `/api/agent-board/ls/${encodeURIComponent(path)}`,
  )
  if (!response.ok) throw new Error("文件夹读取失败")
  const entries = (await response.json()) as DirectoryEntry[]
  return entries.filter((entry) => entry.is_dir && entry.name !== ".blade")
}

export function repositoryFolder(rawUrl: string): string {
  const value = rawUrl.trim()
  if (!value) return ""
  let repositoryPath = value
  if (value.includes("://")) {
    try {
      repositoryPath = new URL(value).pathname
    } catch {
      return ""
    }
  } else {
    repositoryPath = value.split(/[?#]/, 1)[0]
  }
  const tail = repositoryPath.replace(/\/+$/, "").split("/").at(-1) ?? ""
  const name = tail.includes(":") ? tail.slice(tail.lastIndexOf(":") + 1) : tail
  return name.replace(/\.git$/i, "").trim()
}

function joinRuntimePath(parent: string, child: string): string {
  const separator = parent.includes("\\") && !parent.includes("/") ? "\\" : "/"
  return `${parent.replace(/[\\/]+$/, "")}${separator}${child}`
}

export function WorkspaceImportDialog({
  onClose,
  onImported,
}: {
  onClose: () => void
  onImported: (project: ImportedWorkspaceProject) => void | Promise<void>
}) {
  const [mode, setMode] = useState<"local" | "git">("local")
  const [browsePath, setBrowsePath] = useState("")
  const [repoUrl, setRepoUrl] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState("")
  const runtime = useQuery({
    queryKey: ["factory-workspace-runtime"],
    queryFn: async () => {
      const response = await apiFetchResponse("/api/agent-board/workspace-runtime")
      if (!response.ok) throw new Error("无法读取当前工作环境")
      return (await response.json()) as WorkspaceRuntime
    },
  })
  useEffect(() => {
    if (!browsePath && runtime.data?.home_path) {
      setBrowsePath(runtime.data.home_path)
    }
  }, [browsePath, runtime.data?.home_path])
  const directories = useQuery({
    queryKey: ["factory-import-directories", browsePath],
    queryFn: () => listDirectories(browsePath),
    enabled: Boolean(browsePath) && !runtime.data?.native_picker,
  })
  const segments = useMemo(() => {
    const result: Array<{ label: string; path: string }> = [{ label: "Home", path: "/root" }]
    const parts = browsePath.replace(/^\/root\/?/, "").split("/").filter(Boolean)
    let current = "/root"
    for (const part of parts) {
      current += `/${part}`
      result.push({ label: part, path: current })
    }
    return result
  }, [browsePath])
  const cloneFolder = repositoryFolder(repoUrl)
  const cloneTarget =
    cloneFolder && browsePath ? joinRuntimePath(browsePath, cloneFolder) : ""

  const pickDirectory = async () => {
    setError("")
    try {
      const response = await apiFetchResponse("/api/agent-board/pick-directory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ initial_path: browsePath }),
      })
      const result = await response.json().catch(() => null)
      if (!response.ok) throw new Error(result?.detail ?? "没有选择文件夹")
      setBrowsePath(String(result.path ?? ""))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "没有选择文件夹")
    }
  }

  const submit = async () => {
    setSubmitting(true)
    setError("")
    try {
      const path = mode === "local" ? "/projects/import-local" : "/projects/import-git"
      const body =
        mode === "local"
          ? { workspace_path: browsePath }
          : { repo_url: repoUrl.trim(), parent_path: browsePath }
      const response = await apiFetchResponse(`/api/agent-board${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      const result = await response.json().catch(() => null)
      if (!response.ok) throw new Error(result?.detail ?? "导入失败")
      await onImported(result as ImportedWorkspaceProject)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "导入失败")
      setSubmitting(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4">
      <button
        type="button"
        aria-label="关闭"
        className="absolute inset-0"
        onClick={submitting ? undefined : onClose}
      />
      <div className="relative w-full max-w-[620px] rounded-2xl border border-border bg-card p-6 shadow-2xl">
        <button
          type="button"
          aria-label="关闭"
          className="absolute right-4 top-4 rounded-lg p-2 text-muted-foreground hover:bg-accent"
          onClick={onClose}
          disabled={submitting}
        >
          <X size={18} />
        </button>
        <h2 className="text-xl font-bold text-foreground">导入已有项目</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          选择一个现有文件夹，或把 Git 项目克隆到指定文件夹。
        </p>

        <div className="mt-5 grid grid-cols-2 gap-2 rounded-xl bg-muted p-1">
          <button
            type="button"
            className={`rounded-lg px-3 py-2 text-sm font-semibold ${mode === "local" ? "bg-card text-foreground shadow-sm" : "text-muted-foreground"}`}
            onClick={() => setMode("local")}
          >
            <Folder className="mr-2 inline" size={16} />
            选择本地文件夹
          </button>
          <button
            type="button"
            className={`rounded-lg px-3 py-2 text-sm font-semibold ${mode === "git" ? "bg-card text-foreground shadow-sm" : "text-muted-foreground"}`}
            onClick={() => setMode("git")}
          >
            <GitBranch className="mr-2 inline" size={16} />
            从 Git 地址导入
          </button>
        </div>

        {mode === "git" ? (
          <label className="mt-5 block text-sm font-medium text-foreground">
            Git 地址
            <input
              value={repoUrl}
              onChange={(event) => setRepoUrl(event.target.value)}
              placeholder="https://example.com/team/blade-agent.git"
              className="mt-2 w-full rounded-xl border border-border bg-background px-3 py-2.5 outline-none focus:ring-2 focus:ring-primary/30"
            />
          </label>
        ) : null}

        {runtime.data?.native_picker ? (
          <div className="mt-5 rounded-xl border border-border bg-background p-4">
            <p className="text-sm font-medium text-foreground">
              {mode === "local" ? "项目文件夹" : "项目存放位置"}
            </p>
            <p className="mt-2 break-all rounded-lg bg-muted px-3 py-2 font-mono text-sm text-muted-foreground">
              {browsePath || "尚未选择"}
            </p>
            <button
              type="button"
              className="mt-3 inline-flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm font-semibold text-foreground hover:bg-accent"
              onClick={() => void pickDirectory()}
            >
              <Folder size={16} />
              打开系统文件夹选择器
            </button>
          </div>
        ) : (
          <div className="mt-5 overflow-hidden rounded-xl border border-border bg-background">
            <div className="flex flex-wrap items-center gap-1 border-b border-border px-3 py-2 text-xs">
              {segments.map((segment, index) => (
                <span key={segment.path} className="flex items-center gap-1">
                  {index ? <ChevronRight size={12} className="text-muted-foreground" /> : null}
                  <button
                    type="button"
                    className="font-medium text-primary hover:underline"
                    onClick={() => setBrowsePath(segment.path)}
                  >
                    {segment.label}
                  </button>
                </span>
              ))}
            </div>
            <div className="h-[210px] overflow-y-auto p-2">
              {directories.isLoading || runtime.isLoading ? (
                <div className="grid h-full place-items-center text-muted-foreground">
                  <Loader2 className="animate-spin" size={20} />
                </div>
              ) : directories.data?.length ? (
                directories.data.map((entry) => (
                  <button
                    type="button"
                    key={entry.path}
                    className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm text-foreground hover:bg-muted"
                    onClick={() => setBrowsePath(entry.path)}
                  >
                    <Folder size={16} className="text-primary" />
                    <span className="truncate">{entry.name}</span>
                  </button>
                ))
              ) : (
                <div className="grid h-full place-items-center text-sm text-muted-foreground">
                  此文件夹下没有子文件夹
                </div>
              )}
            </div>
          </div>
        )}

        <div className="mt-3 rounded-xl bg-blue-500/10 px-3 py-2 text-sm text-blue-700 dark:text-blue-300">
          {mode === "local"
            ? `将直接在 ${browsePath} 中工作`
            : cloneTarget
              ? `会自动克隆到 ${cloneTarget}`
              : "填写 Git 地址后会显示最终项目路径"}
        </div>
        {error ? <p className="mt-3 text-sm text-destructive">{error}</p> : null}

        <div className="mt-6 flex justify-end gap-2">
          <button
            type="button"
            className="rounded-xl border border-border px-4 py-2 text-sm font-semibold text-muted-foreground hover:bg-accent"
            onClick={onClose}
            disabled={submitting}
          >
            取消
          </button>
          <button
            type="button"
            className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50"
            onClick={() => void submit()}
            disabled={
              submitting ||
              !browsePath ||
              (mode === "git" && !cloneFolder)
            }
          >
            {submitting ? <Loader2 className="animate-spin" size={16} /> : null}
            {mode === "local" ? "使用此文件夹" : "开始导入"}
          </button>
        </div>
      </div>
    </div>
  )
}
