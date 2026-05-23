import {
  listVibeCodingSessionInfos,
  getVibeCodingSessionDebugStatus,
  getVibeCodingDeployStatus,
  listVibeCodingDeployVersions,
  deleteVibeCodingDeployVersion,
  startVibeCodingService,
  startVibeCodingDeployService,
  stopVibeCodingService,
  stopVibeCodingDeployService,
  updateVibeCodingDebugService,
  probeVibeCodingService,
} from "@blade-hq/agent-kit/api/vibe-coding"
import { getSocket, useRuntimeConfig } from "@blade-hq/agent-kit/react"
import { useQuery } from "@tanstack/react-query"
import { CheckCircle2, Download, ExternalLink, Loader2, ScrollText, Square, Triangle, Trash2, Wrench, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"

interface VibeCodingServicePanelProps {
  sessionId: string
}

export function VibeCodingServicePanel({ sessionId }: VibeCodingServicePanelProps) {
  const [toggling, setToggling] = useState(false)
  const [deployToggling, setDeployToggling] = useState(false)
  const [selectedVersion, setSelectedVersion] = useState<string | null>(null)
  const [deletingVersion, setDeletingVersion] = useState<string | null>(null)
  const [showVersionList, setShowVersionList] = useState(false)
  const [logView, setLogView] = useState<"test" | "deploy" | null>(null)
  const [repairing, setRepairing] = useState(false)

  const { data: sessionInfos = [], isLoading: isSessionInfosLoading, refetch: refetchSessionInfos } = useQuery({
    queryKey: ["vibe-coding-sessions"],
    queryFn: listVibeCodingSessionInfos,
    refetchInterval: 30_000,
  })
  const sessionInfo = sessionInfos.find((item) => item.session_id === sessionId)
  const {
    data: debugStatus,
    isLoading: isDebugStatusLoading,
    refetch: refetchDebugStatus,
  } = useQuery({
    queryKey: ["vibe-coding-debug-status", sessionId],
    queryFn: () => getVibeCodingSessionDebugStatus(sessionId),
    refetchInterval: 8_000,
    enabled: Boolean(sessionId),
  })
  const {
    data: deployStatus,
    isLoading: isDeployStatusLoading,
    isFetching: isDeployStatusFetching,
    refetch: refetchDeployStatus,
  } = useQuery({
    queryKey: ["vibe-coding-deploy-status", sessionId],
    queryFn: () => getVibeCodingDeployStatus(sessionId),
    refetchInterval: 8_000,
  })
  const {
    data: deployVersions,
    isLoading: isVersionsLoading,
    refetch: refetchDeployVersions,
    isFetching: isVersionsFetching,
  } = useQuery({
    queryKey: ["vibe-coding-deploy-versions", sessionId],
    queryFn: () => listVibeCodingDeployVersions(sessionId),
    staleTime: 0,
  })
  const isFetchingVersions = isVersionsLoading || isVersionsFetching

  const { data: runtimeConfig } = useRuntimeConfig()
  const bladeOsPath = runtimeConfig.bladeOsPath
  const testPort = sessionInfo?.test_port
  const testBaseUrl = testPort ? `http://${window.location.hostname}:${testPort}` : ""
  const { data: _probeResult } = useQuery({
    queryKey: ["vibe-coding-probe", sessionId, testBaseUrl],
    queryFn: () => probeVibeCodingService(sessionId, `${testBaseUrl}/`),
    refetchInterval: 5_000,
    retry: false,
    enabled: Boolean(testBaseUrl && bladeOsPath),
  })
  const bladeOsInstallUrl =
    bladeOsPath && testBaseUrl ? `${bladeOsPath.replace(/\/$/, "")}/#install-app?name=${encodeURIComponent(`${sessionInfo?.name ?? sessionId}-预览版`)}&url=${encodeURIComponent(testBaseUrl)}&icon=agent&openIn=window`
      : undefined
  console.log(bladeOsInstallUrl)
  useEffect(() => {
    if (!deployStatus) return
    if (!deployVersions || deployVersions.length === 0) {
      if (deployRunning && deployVersion) {
        setSelectedVersion(deployVersion)
      } else {
        setSelectedVersion(null)
      }
      return
    }

    if (
      selectedVersion &&
      deployVersions.some((item) => item.version === selectedVersion)
    ) {
      return
    }

    if (deployVersion && deployVersions.some((item) => item.version === deployVersion)) {
      setSelectedVersion(deployVersion)
      return
    }

    setSelectedVersion(deployVersions[0]!.version)
  }, [deployVersions, deployStatus, selectedVersion])

  async function handleTestToggle() {
    if (!sessionInfo || !debugStatus) return
    setToggling(true)
    try {
      if (debugStatus.running) {
        await stopVibeCodingService(sessionId)
        setLogView(null)
      } else {
        await startVibeCodingService(sessionId)
      }
      void Promise.all([refetchSessionInfos(), refetchDebugStatus()])
    } catch (err) {
      toast.error((err as Error).message || "操作失败")
    } finally {
      setToggling(false)
    }
  }

  async function handleRepairService() {
    setRepairing(true)
    try {
      await updateVibeCodingDebugService(sessionId)
      toast.success("服务修复成功")
      void Promise.all([refetchSessionInfos(), refetchDebugStatus()])
    } catch (err) {
      toast.error(`修复失败: ${(err as Error).message}`)
    } finally {
      setRepairing(false)
    }
  }

  async function handleDeployToggle() {
    if (!deployStatus) return
    if (deployRunning) {
      if (!deployVersion) {
        toast.error("当前未记录到运行中的版本")
        return
      }
      setDeployToggling(true)
      try {
        await stopVibeCodingDeployService(sessionId, deployVersion)
        setLogView(null)
        void Promise.all([refetchSessionInfos(), refetchDeployStatus(), refetchDebugStatus()])
      } catch (err) {
        toast.error((err as Error).message || "操作失败")
      } finally {
        setDeployToggling(false)
      }
      return
    }
    if (!selectedVersion) {
      toast.error("请先选择一个发布版本")
      return
    }
    setDeployToggling(true)
    try {
      await startVibeCodingDeployService(sessionId, selectedVersion)
      setLogView(null)
      void Promise.all([refetchSessionInfos(), refetchDeployStatus(), refetchDebugStatus()])
    } catch (err) {
      toast.error((err as Error).message || "操作失败")
    } finally {
      setDeployToggling(false)
    }
  }

  async function handleRefreshVersions() {
    try {
      await refetchDeployVersions()
    } catch (err) {
      toast.error((err as Error).message || "获取版本列表失败")
    }
  }

  async function handleToggleVersionList() {
    const nextState = !showVersionList
    setShowVersionList(nextState)
    if (!nextState) return
    await handleRefreshVersions()
  }

  async function handleVersionSelectFocus() {
    if (isVersionsFetching || isDeployStatusFetching) return
    await handleRefreshVersions()
  }

  async function handleDeleteVersion(version: string) {
    if (!deployStatus) return
    if (deployRunning && deployVersion === version) {
      toast.error("当前版本正在运行，先停止后再删除")
      return
    }
    if (!window.confirm(`确认删除版本 ${version} 及对应发布文件吗？`)) {
      return
    }
    setDeletingVersion(version)
    try {
      await deleteVibeCodingDeployVersion(sessionId, version)
      if (selectedVersion === version) {
        setSelectedVersion(null)
      }
      await Promise.all([
        refetchDeployVersions(),
        refetchSessionInfos(),
        refetchDeployStatus(),
        refetchDebugStatus(),
      ])
      toast.success(`已删除发布版本 ${version}`)
    } catch (err) {
      toast.error((err as Error).message || "删除版本失败")
    } finally {
      setDeletingVersion(null)
    }
  }

  if (isSessionInfosLoading && !sessionInfo) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-[hsl(var(--muted-foreground))]">
        <Loader2 size={14} className="animate-spin" />
        加载中...
      </div>
    )
  }

  if (!sessionInfo) return null

  const isDebugStatusReady = Boolean(debugStatus)
  const running = debugStatus?.running ?? false
  const deployRunning = deployStatus?.deploy_running ?? false
  const deployPort = deployStatus?.deploy_port ?? null
  const deployVersion = deployStatus?.deploy_version ?? null
  const isSelectedVersionRunning =
    deployRunning && deployVersion === selectedVersion
  const selectedDeployRecord = deployVersions?.find((item) => item.version === selectedVersion)

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 服务信息区 */}
      <div className="flex flex-col gap-4 p-4">
        {/* 调试服务 */}
        <div className="flex flex-col gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
          <p className="text-xs font-medium tracking-wide text-[hsl(var(--muted-foreground))] uppercase">
            调试服务
          </p>
          <div className="flex items-center gap-2">
            <span
              className={[
                "flex items-center gap-1.5 text-sm font-medium",
                isDebugStatusReady && running
                  ? "text-green-400"
                  : "text-[hsl(var(--muted-foreground))]",
              ].join(" ")}
            >
              <span
                className={[
                  "size-2 shrink-0 rounded-full",
                  isDebugStatusReady && running ? "bg-green-400" : "bg-[hsl(var(--muted-foreground))]",
                ].join(" ")}
              />
              {isDebugStatusReady ? (
                running ? (
                  "运行中"
                ) : (
                  "未运行"
                )
              ) : (
                <Loader2 size={10} className="animate-spin" />
              )}
            </span>
            {sessionInfo.test_port && (
              <span className="font-mono text-xs text-[hsl(var(--muted-foreground))]">
                端口:{sessionInfo.test_port}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {isDebugStatusLoading || !isDebugStatusReady ? (
              <span className="flex min-h-[34px] items-center gap-1.5 text-xs text-[hsl(var(--muted-foreground))]">
                <Loader2 size={12} className="animate-spin" />
                加载中...
              </span>
            ) : (
              <button
                type="button"
                disabled={toggling}
                onClick={handleTestToggle}
                className={[
                  "flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50",
                  running
                    ? "bg-red-500/10 text-red-400 hover:bg-red-500/20"
                    : "bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary))]/20",
                ].join(" ")}
              >
                {toggling ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : running ? (
                  <Square size={12} />
                ) : (
                  <Triangle size={12} className="rotate-90" />
                )}
                {running ? "停止服务" : "启动服务"}
              </button>
            )}
            {!running && isDebugStatusReady && (
              <button
                type="button"
                disabled={repairing}
                onClick={handleRepairService}
                className="flex items-center gap-1.5 rounded-lg bg-[hsl(var(--muted))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))]/80 hover:text-[hsl(var(--foreground))] disabled:opacity-50"
              >
                {repairing ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <Wrench size={12} />
                )}
                修复服务
              </button>
            )}
            {running && sessionInfo.test_port && (
              <a
                href={`http://${window.location.hostname}:${sessionInfo.test_port}`}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1.5 rounded-lg bg-[hsl(var(--muted))] px-3 py-1.5 text-xs text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--muted))]/80"
              >
                <ExternalLink size={12} />
                访问
              </a>
            )}
            {running && (
              <button
                type="button"
                onClick={() => setLogView((prev) => (prev === "test" ? null : "test"))}
                className={[
                  "flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors",
                  logView === "test"
                    ? "bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))]"
                    : "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]",
                ].join(" ")}
              >
                <ScrollText size={12} />
                日志
              </button>
            )}
            {running && bladeOsInstallUrl && (
              <a
                href={bladeOsInstallUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1.5 rounded-lg bg-[hsl(var(--muted))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))]/80 hover:text-[hsl(var(--foreground))]"
              >
                <Download size={12} />
                安装到BladeOS
              </a>
            )}
          </div>
        </div>

        {/* 部署服务 */}
        <div className="flex flex-col gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
          <p className="text-xs font-medium tracking-wide text-[hsl(var(--muted-foreground))] uppercase">
            发布服务
          </p>
          <div className="flex items-center gap-2">
            <span
              className={[
                "flex items-center gap-1.5 text-sm font-medium",
                deployRunning ? "text-green-400" : "text-[hsl(var(--muted-foreground))]",
              ].join(" ")}
            >
              <span
                className={[
                  "size-2 shrink-0 rounded-full",
                  deployRunning ? "bg-green-400" : "bg-[hsl(var(--muted-foreground))]",
                ].join(" ")}
              />
              {isDeployStatusLoading || !deployStatus ? (
                <>
                  <Loader2 size={10} className="animate-spin" />
                  加载中...
                </>
              ) : deployRunning ? (
                `运行中（版本：${deployVersion || "未知"}）`
              ) : (
                "未运行"
              )}
            </span>
            {isDeployStatusLoading || !deployStatus ? null : deployPort ? (
              <span className="font-mono text-xs text-[hsl(var(--muted-foreground))]">
                端口:{deployPort}
              </span>
            ) : null}
          </div>
          <div className="flex flex-col gap-2 rounded-lg  bg-[hsl(var(--muted))]/30 p-2 text-xs">
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                {deployRunning ? (
                ""
                ) : deployVersions?.length ? (
                  <select
                    value={selectedVersion ?? ""}
                    onChange={(e) => setSelectedVersion(e.target.value || null)}
                    onFocus={handleVersionSelectFocus}
                    className="min-w-36 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1.5 text-xs outline-none"
                    disabled={deployVersions.length === 0}
                  >
                    {deployVersions.map((item) => (
                      <option key={item.version} value={item.version}>
                        {item.version}
                        {item.note ? ` (${item.note})` : ""}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="rounded-lg border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-2 py-1.5 text-xs text-[hsl(var(--muted-foreground))]">
                    {isFetchingVersions ? "版本列表加载中..." : "还没有发布过版本"}
                  </span>
                )}
                {isDeployStatusLoading || !deployStatus ? (
                  <span className="flex min-h-[34px] items-center gap-1.5 text-xs text-[hsl(var(--muted-foreground))]">
                    <Loader2 size={12} className="animate-spin" />
                    加载中...
                  </span>
                ) : (
                  <button
                    type="button"
                    disabled={
                      deployToggling || (!deployRunning && (deployVersions?.length === 0 || !selectedVersion))
                    }
                    onClick={handleDeployToggle}
                    className={[
                      "flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50",
                      isSelectedVersionRunning
                        ? "bg-red-500/10 text-red-400 hover:bg-red-500/20"
                        : "bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary))]/20",
                    ].join(" ")}
                  >
                    {deployToggling ? (
                      <Loader2 size={12} className="animate-spin" />
                    ) : isSelectedVersionRunning ? (
                      <Square size={12} />
                    ) : (
                      <Triangle size={12} className="rotate-90" />
                    )}
                    {isSelectedVersionRunning ? "停止服务" : "启动服务"}
                  </button>
                )}
                {deployPort && isSelectedVersionRunning && (
                  <a
                    href={`http://${window.location.hostname}:${deployPort}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-1.5 rounded-lg bg-[hsl(var(--muted))] px-3 py-1.5 text-xs text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--muted))]/80"
                  >
                    <ExternalLink size={12} />
                    访问
                  </a>
                )}
                {isSelectedVersionRunning && (
                  <button
                    type="button"
                    onClick={() => setLogView((prev) => (prev === "deploy" ? null : "deploy"))}
                    className={[
                      "flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors",
                      logView === "deploy"
                        ? "bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))]"
                        : "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]",
                    ].join(" ")}
                  >
                    <ScrollText size={12} />
                    日志
                  </button>
                )}
              </div>
              {selectedDeployRecord?.note && (
                <p className="flex items-center gap-1 text-[hsl(var(--muted-foreground))]">
                  <CheckCircle2 size={12} />
                  当前版本说明：{selectedDeployRecord.note}
                </p>
              )}
              <button
                type="button"
                disabled={isVersionsFetching}
                onClick={handleToggleVersionList}
                className="w-fit rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-3 py-1.5 text-xs text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--muted))]/80 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {showVersionList ? "收起版本列表" : "查看版本列表"}
              </button>
              {showVersionList && (
                <div className="rounded-lg border border-[hsl(var(--border))]/80 bg-[hsl(var(--background))] p-2 text-xs">
                  {isVersionsFetching ? (
                    <p className="text-[hsl(var(--muted-foreground))]">加载版本列表...</p>
                  ) : deployVersions?.length ? (
                    <ul className="space-y-1.5">
                      {deployVersions.map((item) => (
                        <li
                          key={item.version}
                          className="flex flex-col gap-1 rounded-lg border border-[hsl(var(--border))]/40 bg-[hsl(var(--muted))]/20 p-2"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-[hsl(var(--foreground))]">{item.version}</span>
                            <span className="text-[hsl(var(--muted-foreground))]">{item.created_at}</span>
                            <button
                              type="button"
                              disabled={
                                deletingVersion === item.version ||
                                (deployRunning && deployVersion === item.version)
                              }
                              onClick={() => handleDeleteVersion(item.version)}
                              className={[
                                "flex items-center gap-1 rounded border border-[hsl(var(--border))] px-2 py-1 text-[10px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                                deployRunning && deployVersion === item.version
                                  ? "text-[hsl(var(--muted-foreground))] bg-[hsl(var(--muted))]/60"
                                  : "text-red-400 hover:bg-red-500/10 hover:text-red-300",
                              ].join(" ")}
                            >
                              {deletingVersion === item.version ? (
                                <Loader2 size={10} className="animate-spin" />
                              ) : (
                                <Trash2 size={10} />
                              )}
                              删除
                            </button>
                          </div>
                          {item.note && (
                            <p className="flex items-center gap-1 text-[hsl(var(--muted-foreground))]">
                              <CheckCircle2 size={12} />
                              {item.note}
                            </p>
                          )}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-xs text-[hsl(var(--muted-foreground))]">
                      还没有发布过版本，请先在页面中创建发布记录。
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* 日志面板 */}
      {logView === "test" && running && (
        <LogPanel
          sessionId={sessionId}
          onClose={() => setLogView(null)}
          title="测试服务日志"
          kind="test"
        />
      )}
      {logView === "deploy" && deployRunning && (
        <LogPanel
          sessionId={sessionId}
          onClose={() => setLogView(null)}
          title="部署服务日志"
          kind="deploy"
          version={deployVersion}
        />
      )}
    </div>
  )
}

// ── 日志面板 ──────────────────────────────────────────────────

interface LogPanelProps {
  sessionId: string
  onClose: () => void
  title: string
  kind: "test" | "deploy"
  version?: string | null
}

function LogPanel({ sessionId, onClose, title, kind, version }: LogPanelProps) {
  const logRef = useRef<HTMLDivElement>(null)
  const [lines, setLines] = useState<string[]>([])
  const [streaming, setStreaming] = useState(false)

  useEffect(() => {
    const socket = getSocket()

    // biome-ignore lint/suspicious/noExplicitAny: socket.io event payload
    const onLine = (data: any) => {
      if (data?.session_id !== sessionId) return
      setStreaming(true)
      const newLines: string[] = (data.line as string).split("\n").filter((l: string) => l.length > 0)
      setLines((prev) => {
        const next = [...prev, ...newLines]
        return next.length > 2000 ? next.slice(next.length - 2000) : next
      })
    }

    // biome-ignore lint/suspicious/noExplicitAny: socket.io event payload
    const onEnd = (data: any) => {
      if (data?.session_id !== sessionId) return
      setStreaming(false)
    }

    socket.on("vibe:logs:line", onLine)
    socket.on("vibe:logs:end", onEnd)
    const payload: {
      session_id: string
      kind: "test" | "deploy"
      version?: string
    } = { session_id: sessionId, kind }
    if (kind === "deploy" && version) {
      payload.version = version
    }
    socket.emit("vibe:logs:start", payload)

    return () => {
      socket.emit("vibe:logs:stop", { session_id: sessionId, kind })
      socket.off("vibe:logs:line", onLine)
      socket.off("vibe:logs:end", onEnd)
    }
  }, [sessionId, kind, version])

  // 自动滚动到底部（lines 变化时触发）
  // biome-ignore lint/correctness/useExhaustiveDependencies: lines change is the trigger for scrolling
  useEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [lines])

  return (
    <div className="flex min-h-0 flex-1 flex-col border-t border-[hsl(var(--border))]">
      {/* 日志 header */}
      <div className="flex items-center justify-between border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-1.5">
        <div className="flex items-center gap-2">
          <span
            className={[
              "size-1.5 rounded-full",
              streaming ? "animate-pulse bg-green-400" : "bg-[hsl(var(--muted-foreground))]",
            ].join(" ")}
          />
          <span className="text-xs font-medium text-[hsl(var(--muted-foreground))]">
            {title}
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded p-0.5 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
        >
          <X size={12} />
        </button>
      </div>

      {/* 日志内容 */}
      <div
        ref={logRef}
        className="min-h-0 flex-1 overflow-y-auto bg-[hsl(var(--background))] p-3 font-mono text-[11px] leading-5 text-[hsl(var(--foreground))]"
      >
        {lines.length === 0 ? (
          <span className="text-[hsl(var(--muted-foreground))]">等待日志输出...</span>
        ) : (
          lines.map((line, i) => (
            <div key={i} className="whitespace-pre-wrap break-all">
              {line}
            </div>
          ))
        )}
      </div>
    </div>
  )
}
