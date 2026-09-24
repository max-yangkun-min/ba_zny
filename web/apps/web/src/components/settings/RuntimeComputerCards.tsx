import { apiFetch } from "@/agent"
import { queryKeys } from "@/lib/query-keys"
import { Button } from "@blade-hq/ui/composites/button"
import { useMutation, useQuery } from "@tanstack/react-query"
import { Monitor, Pencil, Terminal, Trash2 } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"
import { BladeHomeHint, type DaemonInstance } from "./runtime-shared"

// 「我的电脑」里单台电脑的详情卡片（远程电脑、云电脑沙盒）与连接程序升级入口。

type UpgradeCheck = {
  current_version?: string | null
  outdated: boolean
  available: boolean
  busy: boolean
  busy_reason: string
  writable: boolean
  reason: string
}

type CliSessionSummary = { session_id: string; done: boolean }
type CliSessionList = { sessions: CliSessionSummary[] }

/**
 * 「检测升级」。
 *
 * 分两步：先检测再升级，不做成一键。升级会重启连接程序、打断那台电脑上正在跑的
 * 命令和会话，用户有权先知道会付出什么代价再决定。
 *
 * 判断依据是二进制的 sha256 而不是版本号——dev 构建的版本号全是 "dev"，比不出来。
 * 所以文案是「与服务端版本不一致」而不是「有新版本」：哈希判断不了新旧，
 * 开发机上的连接程序完全可能比服务端还新。
 */
function DaemonUpgradeButton({
  instance,
  onDone,
}: {
  instance: DaemonInstance
  onDone: () => void
}) {
  const [check, setCheck] = useState<UpgradeCheck | null>(null)
  const serverVersionQuery = useQuery({
    queryKey: queryKeys.settings.daemonInstallVersion,
    queryFn: () => apiFetch<{ version: string; commit?: string }>("/api/daemon/install-script/version"),
    staleTime: 5 * 60 * 1000,
  })
  const serverVersion = serverVersionQuery.data
  const serverVersionLabel = serverVersion?.version === "dev" && serverVersion.commit
    ? `dev (${serverVersion.commit})`
    : (serverVersion?.version || "development")

  const checkMutation = useMutation({
    mutationFn: () =>
      apiFetch<UpgradeCheck>(`/api/daemon/instances/${instance.id}/upgrade`),
    onSuccess: (data) => setCheck(data),
    onError: (error: Error) => toast.error(error.message || "检测失败"),
  })

  const applyMutation = useMutation({
    mutationFn: (force: boolean) =>
      apiFetch<{ message?: string }>(`/api/daemon/instances/${instance.id}/upgrade`, {
        method: "POST",
        body: JSON.stringify({ force }),
      }),
    onSuccess: (data) => {
      toast.success(data.message || "已升级")
      setCheck(null)
      onDone()
    },
    onError: (error: Error) => toast.error(error.message || "升级失败"),
  })

  const closeTerminalsMutation = useMutation({
    mutationFn: async () => {
      const data = await apiFetch<CliSessionList>(
        `/api/daemon/instances/${encodeURIComponent(instance.id)}/cli-sessions`,
      )
      const active = (data.sessions || []).filter((session) => !session.done)
      await Promise.all(active.map((session) => apiFetch(
        `/api/daemon/instances/${encodeURIComponent(instance.id)}/cli-sessions/${encodeURIComponent(session.session_id)}`,
        { method: "DELETE" },
      )))
    },
    onSuccess: async () => {
      toast.success("已关闭终端会话")
      await checkMutation.mutateAsync()
    },
    onError: (error: Error) => toast.error(error.message || "关闭终端失败"),
  })

  if (!instance.online) return null

  const pending = checkMutation.isPending || applyMutation.isPending

  if (!check) {
    return (
      <Button
        type="button"
        disabled={pending}
        onClick={(event) => {
          event.stopPropagation()
          checkMutation.mutate()
        }}
        className="shrink-0 rounded border border-border px-1.5 py-px text-[10px] transition-colors hover:border-ring hover:text-foreground disabled:opacity-50"
      >
        {checkMutation.isPending ? "检测中…" : "检测升级"}
      </Button>
    )
  }

  if (!check.available || !check.outdated || !check.writable) {
    return (
      <span className="shrink-0 text-[10px]" title={check.reason}>
        {check.reason || "已是最新"}
      </span>
    )
  }

  const hasTerminalBusy = check.busy_reason.includes("终端会话")
  return (
    <span className="flex shrink-0 flex-col items-start gap-1.5 text-[10px]">
      <span className="flex items-center gap-1.5">
        <span className="text-foreground">服务端提供可用版本 {serverVersionLabel}</span>
        <Button
        type="button"
        disabled={pending || closeTerminalsMutation.isPending}
        onClick={(event) => {
          event.stopPropagation()
          applyMutation.mutate(check.busy)
        }}
          className="rounded border border-border px-1.5 py-px transition-colors hover:border-ring hover:text-foreground disabled:opacity-50"
      >
        {applyMutation.isPending ? "升级中…" : check.busy ? `仍然升级到 ${serverVersionLabel}` : `升级到 ${serverVersionLabel}`}
        </Button>
      </span>
      {check.busy ? (
        <span className="flex items-center gap-2 rounded border border-current px-2 py-1 text-destructive">
          <span>{check.busy_reason}</span>
          {hasTerminalBusy ? (
            <span className="flex shrink-0 items-center gap-1.5">
              <a
                href={`/agent-cli/${encodeURIComponent(instance.id)}`}
                target="_blank"
                rel="noreferrer"
                onClick={(event) => event.stopPropagation()}
                className="rounded border border-current px-1.5 py-px font-medium"
              >
                去终端页面
              </a>
              <Button type="button" disabled={closeTerminalsMutation.isPending} onClick={(event) => { event.stopPropagation(); closeTerminalsMutation.mutate() }} className="rounded border border-current px-1.5 py-px font-medium disabled:opacity-50">
                {closeTerminalsMutation.isPending ? "关闭中…" : "关闭终端"}
              </Button>
            </span>
          ) : null}
          {check.busy_reason.includes("智能体会话") ? (
            <a
              href="/sessions"
              target="_blank"
              rel="noreferrer"
              onClick={(event) => event.stopPropagation()}
              className="shrink-0 rounded border border-current px-1.5 py-px font-medium"
            >
              去会话目录
            </a>
          ) : null}
        </span>
      ) : null}
    </span>
  )
}

export function DaemonCard({
  instance,
  selected,
  selectedAgentName,
  embedded = false,
  onSelect,
  onRefresh,
  onOpenCli,
  onOpenRoam,
}: {
  instance: DaemonInstance
  selected: boolean
  selectedAgentName: string | null
  embedded?: boolean
  /** 不传就是纯展示：卡片不可点，运行时由下方的运行时卡片选。 */
  onSelect?: () => void
  onRefresh: () => void
  onOpenCli?: () => void
  onOpenRoam?: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [labelDraft, setLabelDraft] = useState(instance.label)

  const deleteMutation = useMutation({
    mutationFn: () =>
      apiFetch(`/api/daemon/instances/${instance.id}`, { method: "DELETE" }),
    onSuccess: () => {
      onRefresh()
      toast.success("电脑连接已删除")
    },
    onError: () => toast.error("删除失败，电脑可能仍在线"),
  })

  const renameMutation = useMutation({
    mutationFn: (label: string) =>
      apiFetch(`/api/daemon/instances/${instance.id}`, {
        method: "PATCH",
        body: JSON.stringify({ label }),
        headers: { "Content-Type": "application/json" },
      }),
    onSuccess: () => {
      setEditing(false)
      onRefresh()
    },
  })

  // 不可点时不要挂 role="button" / tabIndex：那会让读屏软件报出一个按不动的按钮。
  const clickable = Boolean(onSelect)

  return (
    // 用 div 而不是原生 button：行内嵌了重命名输入框和操作按钮，
    // 套在 button 里是非法嵌套。
    <div
      role={clickable ? "button" : undefined}
      tabIndex={clickable ? 0 : undefined}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (!onSelect) return
        if (event.target !== event.currentTarget) return
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault()
          onSelect()
        }
      }}
      className={`${embedded
        ? "flex w-full items-center gap-3 px-4 py-3 text-left transition-colors"
        : "flex w-full items-center gap-3 rounded-xl border-2 px-4 py-2.5 text-left transition-colors"
      } ${
        selected
          ? embedded
            ? ""
            : "border-primary"
          : instance.online
            // 原来的 hover:border-[hsl(var(--primary))/0.4] 是无效声明，悬停时边框色回到 currentColor，这里写成等价形式
            ? "border-border bg-card hover:border-current"
            : "border-border bg-card opacity-60"
      }`}
    >
      <div
        className={`shrink-0 rounded-lg p-1.5 ${
          selected
            ? "text-primary"
            : "bg-muted text-muted-foreground"
        }`}
      >
        <Monitor size={16} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          {editing ? (
            <input
              type="text"
              value={labelDraft}
              onChange={(e) => setLabelDraft(e.target.value)}
              onBlur={() => {
                if (labelDraft.trim()) renameMutation.mutate(labelDraft.trim())
                else setEditing(false)
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && labelDraft.trim()) renameMutation.mutate(labelDraft.trim())
                if (e.key === "Escape") setEditing(false)
                e.stopPropagation()
              }}
              onClick={(e) => e.stopPropagation()}
              className="rounded border border-ring bg-transparent px-1 py-0.5 text-sm font-medium text-foreground outline-none"
            />
          ) : (
            <>
              <span className="text-sm font-medium text-foreground">
                {instance.label}
              </span>
              <Button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  setLabelDraft(instance.label)
                  setEditing(true)
                }}
                className="rounded p-0.5 text-muted-foreground hover:text-foreground"
              >
                <Pencil size={10} />
              </Button>
            </>
          )}
          {instance.os ? (
            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
              {instance.os}/{instance.arch ?? "?"}
            </span>
          ) : null}
          {instance.online ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-swf-success-soft px-1.5 py-0.5 text-[10px] font-medium text-swf-success">
              <span className="inline-block h-1.5 w-1.5 rounded-full bg-swf-success" />
              在线
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
              离线
            </span>
          )}
          {selectedAgentName ? (
            <span className="rounded px-1.5 py-0.5 text-[10px] font-medium text-primary">
              智能体：{selectedAgentName}
            </span>
          ) : null}
        </div>
        <div className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
          <span className="truncate">
            {instance.workspace || instance.hostname || ""}
          </span>
          {/* 这里是这台电脑在后端的记录号（dmi_ 开头），排查问题时和日志、
              /api/daemon/instances 对得上。整机指纹放右下角的「设备签名」。 */}
          <span className="shrink-0 font-mono text-[10px] opacity-50">{instance.id}</span>
        </div>
        <div className="mt-0.5 flex min-w-0 items-center gap-3 text-[11px] text-muted-foreground">
          <span className="shrink-0">连接程序版本：{(instance.daemon_version || "legacy").replace(/\s*\(built\s+[^)]*\)/i, "")}</span>
          <DaemonUpgradeButton instance={instance} onDone={onRefresh} />
        </div>
        {instance.blade_home ? (
          <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground">
              <span className="min-w-0 truncate" title={instance.blade_home}>
                目录：{instance.blade_home}
              </span>
              <BladeHomeHint />
          </div>
        ) : null}
        {/* 设备签名单独占一行：它是整机指纹，长度接近一个 UUID，
            跟别的信息挤在同一行只会把那些信息压成截断。 */}
        <div className="mt-0.5 flex min-w-0">
          <span
            className="truncate font-mono text-[10px] text-muted-foreground opacity-50"
            title={`设备签名:${instance.machine_id}`}
          >
            设备签名:{instance.machine_id}
          </span>
        </div>
      </div>
      {onOpenCli ? (
        <Button
          type="button"
          onClick={(event) => {
            event.stopPropagation()
            onOpenCli()
          }}
          disabled={!instance.online}
          className="shrink-0 rounded-md p-1.5 text-muted-foreground transition-colors hover:text-primary disabled:cursor-not-allowed disabled:opacity-35"
          title={instance.online ? "打开终端" : "电脑离线，无法打开终端"}
          aria-label={instance.online ? `打开 ${instance.label} 终端` : `${instance.label} 终端不可用`}
        >
          <Terminal size={15} />
        </Button>
      ) : null}
      {onOpenRoam ? (
        <Button type="button" onClick={(event) => { event.stopPropagation(); onOpenRoam() }} disabled={!instance.online}
          className="shrink-0 rounded-md p-1.5 text-muted-foreground transition-colors hover:text-primary disabled:cursor-not-allowed disabled:opacity-35"
          title={instance.online ? "打开 Roam" : "电脑离线，无法打开 Roam"} aria-label="打开 Roam">
          <img src="/images/roam-logo.svg" alt="Roam" className="h-[15px] w-[15px]" />
        </Button>
      ) : null}
      {!instance.online ? (
        <Button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            deleteMutation.mutate()
          }}
          disabled={deleteMutation.isPending}
          className="shrink-0 rounded p-1.5 text-muted-foreground transition-colors hover:text-destructive"
          title="删除"
        >
          <Trash2 size={14} />
        </Button>
      ) : null}
    </div>
  )
}

/**
 * 云沙盒那一栏的详情卡片，纯展示。
 *
 * 原来点它就把默认运行时切成沙盒——现在切换只在上面那张卡片右上角的入口里做，
 * 这里再留一个点了就改默认的卡片，用户只是想看看沙盒长什么样就把默认换掉了。
 * `nested` / `version` / 选中圈这些分支跟着智能体卡片一起没了调用方，一并删掉，
 * 免得留着一堆没人用的形态等下一个人照着抄。
 */
export function SandboxCard({
  selected,
  currentAgent,
  description,
  versionLabel,
}: {
  selected: boolean
  currentAgent: string | null
  description: string
  versionLabel: string
}) {
  return (
    <div
      className={`flex w-full items-center gap-3 px-4 py-3 text-left ${
        selected ? "" : ""
      }`}
    >
      <div
        className={`shrink-0 rounded-lg p-1.5 ${
          selected
            ? "text-primary"
            : "bg-muted text-muted-foreground"
        }`}
      >
        <Monitor size={16} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium text-foreground">云电脑沙盒</span>
          <span className="inline-flex items-center gap-1 rounded-full bg-swf-success-soft px-1.5 py-0.5 text-[10px] font-medium text-swf-success">
            <span className="inline-block h-1.5 w-1.5 rounded-full bg-swf-success" />
            默认
          </span>
          {currentAgent ? (
            <span className="rounded px-1.5 py-0.5 text-[10px] font-medium text-primary">
              当前：{currentAgent}
            </span>
          ) : null}
        </div>
        <div className="mt-0.5 text-xs text-muted-foreground">{description}</div>
        <div className="mt-0.5 text-[11px] text-muted-foreground">{versionLabel}</div>
      </div>
    </div>
  )
}
